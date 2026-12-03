/**
 * Holds at most one SSH connection per server, runs operations on it one after another and
 * closes it when it is idle, when asked to, or when its configuration changes on disk.
 *
 * Security rules this class implements:
 * - A connection exists only in memory. Nothing about it (and never a passphrase or key) is
 *   stored. After any disconnect the next operation connects again and asks for the
 *   passphrase again; there is no automatic reconnect.
 * - Host keys are checked strictly against known_hosts (see `hostKeyPolicy.ts`).
 * - Only the algorithms of `algorithms.ts` are offered. ssh2's `debug` option is never set and
 *   host keys announced by the server after login are ignored.
 * - Remote windows are refused (see `remoteWindow.ts`).
 * - Each operation gets a frozen copy of the server configuration taken when it starts.
 *
 * `vscode` is not used here; the extension passes its adapters in.
 */
import type {
  CipherAlgorithm,
  Client,
  CompressionAlgorithm,
  ConnectConfig,
  KexAlgorithm,
  MacAlgorithm,
  ServerHostKeyAlgorithm,
  SFTPWrapper,
} from 'ssh2';
import type { SftpServer } from '../config/model';
import { SftpTarget } from '../transport/sftpTarget';
import { ConnectionError } from './connectionError';
import type { DeploymentTarget } from '../transport/deploymentTarget';
import { transportAlgorithms } from './algorithms';
import {
  createAuthHandler,
  disposeIdentities,
  loadIdentities,
  type Identity,
} from './authentication';
import {
  agentSocketFor,
  resolveConnectionTarget,
  type ConnectionTarget,
  type SshEnvironment,
} from './connectionTarget';
import type { Disposable, FileWatcher, Watch } from './fileWatcher';
import {
  HostKeyRejectedError,
  MAX_KNOWN_HOSTS_BYTES,
  hostKeyPolicy,
  readKnownHostsFiles,
} from './hostKeyPolicy';
import type { KeyDerivation } from './keyDerivation';
import { serializePrompts, type PassphrasePrompt } from './passphrase';
import { RemoteWindowError, remoteWindowRefusal } from './remoteWindow';
import type * as Ssh2Bundle from './ssh2Bundle';
import { readRegularFile } from './sshConfigFiles';

export type Ssh2Module = typeof Ssh2Bundle;

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

export type DisconnectReason =
  /** Disconnect or Disconnect All was used. */
  | 'requested'
  /** No operation for `idleDisconnectMinutes`. */
  | 'idle'
  /** config.json, an ssh configuration file or known_hosts changed on disk. */
  | 'configurationChanged'
  /** The server's settings were changed in the extension; the next operation reconnects. */
  | 'reconfigured'
  /** The server or the network closed the connection. */
  | 'closed'
  /** Connecting failed. */
  | 'failed'
  /** The extension is shutting down. */
  | 'disposed';

export interface ConnectionStateEvent {
  /** The connection key (`ServerReference.key`, by default the server id). */
  readonly serverId: string;
  readonly serverName: string;
  readonly status: ConnectionStatus;
  /** Set when `status` is `disconnected`. */
  readonly reason?: DisconnectReason;
}

/** What is known about an open connection, for Test Connection and the status bar. */
export interface ConnectionDetails {
  /** The user name used to log in. */
  readonly user: string;
  /** `user@host:port`. */
  readonly description: string;
  /**
   * The login banner exactly as the server sent it, or `undefined` when it sent none.
   * Untrusted text: sanitize before showing it.
   */
  readonly banner: string | undefined;
}

export interface ServerReference {
  readonly server: SftpServer;
  /** The config.json the server comes from; watched while connected. */
  readonly configFile: string | undefined;
  /**
   * Identifies the connection; default `server.id`. Server ids are unique within one
   * config.json only, so servers of several workspace folders need a key that includes the
   * folder: otherwise two folders would share a connection (and only one config.json would be
   * watched). Events and the methods that take a `serverId` use this key.
   */
  readonly key?: string;
}

export interface ConnectionManagerOptions {
  /** Loads the ssh2 bundle (lazily, on the first connection). */
  readonly ssh2: () => Ssh2Module;
  /** Read at the start of every connection attempt. */
  readonly environment: () => SshEnvironment;
  readonly prompt: PassphrasePrompt;
  readonly deriveKey: KeyDerivation;
  readonly watcher: FileWatcher;
  /**
   * Time allowed for the TCP connection and the key exchange, up to the verified host key.
   * Default 20 s.
   */
  readonly handshakeTimeoutMs?: number;
  /**
   * Time allowed for the server's part of user authentication and opening SFTP. Time spent in
   * the passphrase prompt and in decrypting a key is not counted (the server's own login grace
   * time still applies). Default 30 s.
   */
  readonly authenticationTimeoutMs?: number;
  /** Length of a minute for `idleDisconnectMinutes`; tests shorten it. Default 60 000 ms. */
  readonly minuteMs?: number;
}

/** The next operation after an external change reports this once, then connects anew. */
export class ConfigurationChangedError extends Error {
  constructor(serverName: string, file: string) {
    super(
      `The connection to ${serverName} was closed because ${file} changed outside the ` +
        'extension (configuration changed outside the extension). Check the change and try again.',
    );
    this.name = 'ConfigurationChangedError';
  }
}

/** Characters of login banners kept for Test Connection. */
const MAX_BANNER_LENGTH = 8192;

const ALL_METHODS_FAILED = 'All configured authentication methods failed';

/** known_hosts lists key types for the host that the server does not offer (any more). */
export class HostKeyTypeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostKeyTypeUnavailableError';
  }
}

export { ConnectionError };

interface Connection {
  readonly serverId: string;
  readonly serverName: string;
  /** Settings that require a new connection when they change. */
  readonly settingsKey: string;
  readonly idleMinutes: number;
  /** Resolves once connected; rejects when connecting fails. */
  ready: Promise<DeploymentTarget>;
  /** The ssh2 client, from the start of the handshake on. */
  client: Client | undefined;
  /** True once the SFTP session is open. */
  connected: boolean;
  queue: Promise<unknown>;
  pending: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  watch: Watch | undefined;
  /** The config.json the server comes from, if any. */
  readonly configFile: string | undefined;
  /** The id of the server in that file (the key may include the folder). */
  readonly configServerId: string;
  /** Set when config.json changed while the extension was writing it itself. */
  changedDuringOwnWrite: boolean;
  /**
   * The signature of config.json after a save by the extension that happened while connecting,
   * before the watch existed: the baseline taken earlier is out of date.
   */
  ownWriteSignature: string | undefined;
  /** Set once the connection is closed (or failed); it is then out of the map. */
  closedReason: DisconnectReason | undefined;
  /** Set when a watched file changed while connecting. */
  changedFile: string | undefined;
  /** Aborted when the connection closes: ends prompts and key derivation of the attempt. */
  readonly abort: AbortController;
  /** Set once the connection is open. */
  details: ConnectionDetails | undefined;
}

/** A timeout that can be paused while the extension waits for the user. */
class PausableTimeout {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private remaining: number;
  private startedAt = 0;
  private pauses = 0;
  private stopped = false;
  private readonly onTimeout: () => void;

  constructor(ms: number, onTimeout: () => void) {
    this.remaining = ms;
    this.onTimeout = onTimeout;
    this.resume();
  }

  pause(): void {
    this.pauses += 1;
    if (this.pauses === 1 && this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.remaining -= Date.now() - this.startedAt;
    }
  }

  resume(): void {
    if (this.pauses > 0) {
      this.pauses -= 1;
    }
    if (this.pauses > 0 || this.stopped || this.timer !== undefined) {
      return;
    }
    this.startedAt = Date.now();
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.stopped = true;
        this.onTimeout();
      },
      Math.max(this.remaining, 0),
    );
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

function settingsKey(server: SftpServer): string {
  return JSON.stringify([server.connection, server.keepAliveSeconds]);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

/** Removes control characters from text that may come from the server or the network. */
function plain(text: string): string {
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ');
}

type Listener = (event: ConnectionStateEvent) => void;

export class ConnectionManager {
  private readonly connections = new Map<string, Connection>();
  /** Servers whose connection was closed by an external change, with the changed file. */
  private readonly changedOutside = new Map<string, { name: string; file: string }>();
  private readonly listeners = new Set<Listener>();
  /** config.json files the extension is writing itself, with the number of writes. */
  private readonly ownWrites = new Map<string, number>();
  private readonly prompt: PassphrasePrompt;
  private ssh2Module: Ssh2Module | undefined;
  private disposed = false;

  private readonly options: ConnectionManagerOptions;

  constructor(options: ConnectionManagerOptions) {
    this.options = options;
    this.prompt = serializePrompts(options.prompt);
  }

  /** Subscribes to connection state changes (for the status bar). */
  onDidChangeState(listener: Listener): Disposable {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  /** The current state of a server's connection. */
  status(serverId: string): ConnectionStatus {
    const connection = this.connections.get(serverId);
    if (connection === undefined) {
      return 'disconnected';
    }
    return connection.connected ? 'connected' : 'connecting';
  }

  /** User, address and login banner of an open connection; `undefined` when not connected. */
  details(serverId: string): ConnectionDetails | undefined {
    const connection = this.connections.get(serverId);
    return connection?.connected === true ? connection.details : undefined;
  }

  /** Ids of the servers with an open or opening connection. */
  activeServerIds(): string[] {
    return [...this.connections.keys()];
  }

  /**
   * Runs `operation` on the server's connection, connecting first when needed. Operations on
   * the same server run one after another. `operation` gets a frozen copy of the server
   * configuration as it was when this call was made.
   */
  run<T>(
    reference: ServerReference,
    operation: (target: DeploymentTarget, server: Readonly<SftpServer>) => Promise<T>,
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new ConnectionError('The extension is shutting down.'));
    }
    const server = deepFreeze(structuredClone(reference.server));
    const key = reference.key ?? server.id;
    const changed = this.changedOutside.get(key);
    if (changed !== undefined) {
      this.changedOutside.delete(key);
      return Promise.reject(new ConfigurationChangedError(changed.name, changed.file));
    }
    let connection = this.connections.get(key);
    if (connection !== undefined && connection.settingsKey !== settingsKey(server)) {
      this.close(connection, 'reconfigured');
      connection = undefined;
    }
    if (connection === undefined) {
      connection = this.open(key, server, reference.configFile);
    }
    const current = connection;
    const result = current.queue.then(async () => {
      const target = await current.ready;
      if (current.closedReason !== undefined) {
        throw new ConnectionError(`The connection to ${server.name} was closed.`);
      }
      this.stopIdleTimer(current);
      current.pending += 1;
      try {
        return await operation(target, server);
      } finally {
        current.pending -= 1;
        this.startIdleTimer(current);
      }
    });
    current.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Runs `write`, which saves `configFile` from within the extension and returns the SFTP
   * servers it now holds. That change is not treated as one from outside: a connection whose
   * server is unchanged stays open, and one whose server was removed or whose connection
   * settings changed is closed as reconfigured (the next operation connects anew, without an
   * error). When `write` fails, a change seen meanwhile counts as one from outside.
   *
   * A change by another process while `write` runs is taken for the extension's own.
   */
  async writeConfiguration(
    configFile: string,
    write: () => Promise<readonly SftpServer[]>,
  ): Promise<void> {
    this.ownWrites.set(configFile, (this.ownWrites.get(configFile) ?? 0) + 1);
    let servers: readonly SftpServer[] | undefined;
    try {
      servers = await write();
    } finally {
      const count = (this.ownWrites.get(configFile) ?? 1) - 1;
      if (count === 0) {
        this.ownWrites.delete(configFile);
      } else {
        this.ownWrites.set(configFile, count);
      }
      this.afterOwnWrite(configFile, servers);
    }
  }

  private afterOwnWrite(configFile: string, servers: readonly SftpServer[] | undefined): void {
    const signature = this.options.watcher.signature(configFile);
    for (const connection of [...this.connections.values()]) {
      if (connection.configFile !== configFile || connection.closedReason !== undefined) {
        continue;
      }
      const changed = connection.changedDuringOwnWrite;
      connection.changedDuringOwnWrite = false;
      if (servers === undefined) {
        if (changed) {
          this.onExternalChange(connection, configFile);
        }
        continue;
      }
      if (connection.watch === undefined) {
        // Still connecting: the watch is created later, from this baseline.
        connection.ownWriteSignature = signature;
      } else {
        connection.watch.accept(configFile, signature);
      }
      const server = servers.find((candidate) => candidate.id === connection.configServerId);
      if (
        server === undefined ||
        settingsKey(server) !== connection.settingsKey ||
        server.idleDisconnectMinutes !== connection.idleMinutes
      ) {
        this.close(connection, 'reconfigured');
      }
    }
  }

  /** Closes the connection of one server, if any. */
  disconnect(serverId: string): void {
    const connection = this.connections.get(serverId);
    if (connection !== undefined) {
      this.close(connection, 'requested');
    }
  }

  /**
   * Closes the connection of `serverId` and forgets a pending "changed outside the extension"
   * report for it. For connections that only lasted for one operation (Test Connection with
   * unsaved settings): nobody is left to get the report, and the next use of the key would fail
   * with it.
   */
  discard(serverId: string): void {
    this.disconnect(serverId);
    this.changedOutside.delete(serverId);
  }

  /** Closes every connection. */
  disconnectAll(): void {
    for (const connection of [...this.connections.values()]) {
      this.close(connection, 'requested');
    }
  }

  /** Closes everything; later operations fail. */
  dispose(): void {
    this.disposed = true;
    for (const connection of [...this.connections.values()]) {
      this.close(connection, 'disposed');
    }
    this.listeners.clear();
  }

  private emit(event: ConnectionStateEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  private ssh2(): Ssh2Module {
    this.ssh2Module ??= this.options.ssh2();
    return this.ssh2Module;
  }

  private open(key: string, server: SftpServer, configFile: string | undefined): Connection {
    const connection: Connection = {
      serverId: key,
      serverName: server.name,
      settingsKey: settingsKey(server),
      idleMinutes: server.idleDisconnectMinutes,
      ready: Promise.resolve(undefined as unknown as DeploymentTarget),
      client: undefined,
      connected: false,
      queue: Promise.resolve(),
      pending: 0,
      idleTimer: undefined,
      watch: undefined,
      configFile,
      configServerId: server.id,
      changedDuringOwnWrite: false,
      ownWriteSignature: undefined,
      closedReason: undefined,
      changedFile: undefined,
      abort: new AbortController(),
      details: undefined,
    };
    this.connections.set(key, connection);
    this.emit({ serverId: key, serverName: server.name, status: 'connecting' });
    connection.ready = this.connect(connection, server, configFile).then(
      (target) => {
        if (connection.closedReason === undefined) {
          this.emit({ serverId: key, serverName: server.name, status: 'connected' });
          this.startIdleTimer(connection);
        }
        return target;
      },
      (error: unknown) => {
        this.close(connection, 'failed');
        // The attempt may have been closed earlier, before its watch existed.
        connection.watch?.dispose();
        connection.watch = undefined;
        throw error;
      },
    );
    return connection;
  }

  private close(connection: Connection, reason: DisconnectReason): void {
    if (connection.closedReason !== undefined) {
      return;
    }
    connection.closedReason = reason;
    connection.abort.abort();
    this.stopIdleTimer(connection);
    connection.watch?.dispose();
    connection.watch = undefined;
    // Also ends a handshake in progress (which may be waiting for an unresponsive server); the
    // attempt then fails as cancelled.
    if (connection.connected) {
      connection.client?.end();
    } else {
      connection.client?.destroy();
    }
    connection.connected = false;
    connection.client = undefined;
    connection.details = undefined;
    if (this.connections.get(connection.serverId) === connection) {
      this.connections.delete(connection.serverId);
    }
    this.emit({
      serverId: connection.serverId,
      serverName: connection.serverName,
      status: 'disconnected',
      reason,
    });
  }

  private startIdleTimer(connection: Connection): void {
    if (
      connection.idleMinutes <= 0 ||
      connection.pending > 0 ||
      connection.closedReason !== undefined
    ) {
      return;
    }
    this.stopIdleTimer(connection);
    const minute = this.options.minuteMs ?? 60_000;
    connection.idleTimer = setTimeout(() => {
      connection.idleTimer = undefined;
      if (connection.pending === 0) {
        this.close(connection, 'idle');
      }
    }, connection.idleMinutes * minute);
    connection.idleTimer.unref();
  }

  private stopIdleTimer(connection: Connection): void {
    if (connection.idleTimer !== undefined) {
      clearTimeout(connection.idleTimer);
      connection.idleTimer = undefined;
    }
  }

  private onExternalChange(connection: Connection, file: string): void {
    if (connection.closedReason !== undefined) {
      return;
    }
    if (file === connection.configFile && this.ownWrites.has(file)) {
      // Decided when the write ends (see writeConfiguration).
      connection.changedDuringOwnWrite = true;
      return;
    }
    connection.changedFile ??= file;
    // While connecting, the attempt itself fails with the change; afterwards the next
    // operation reports it.
    if (connection.connected) {
      this.changedOutside.set(connection.serverId, { name: connection.serverName, file });
    }
    this.close(connection, 'configurationChanged');
  }

  private async connect(
    connection: Connection,
    server: SftpServer,
    configFile: string | undefined,
  ): Promise<DeploymentTarget> {
    const env = this.options.environment();
    const refusal = remoteWindowRefusal(env.remoteName);
    if (refusal !== undefined) {
      throw new RemoteWindowError(refusal);
    }
    const ssh2 = this.ssh2();
    const watcher = this.options.watcher;
    // Signatures from before each read, so that a change between reading a file and starting
    // the watch is noticed too.
    const baseline = new Map<string, string>();
    if (configFile !== undefined) {
      baseline.set(configFile, watcher.signature(configFile));
    }
    const target = await resolveConnectionTarget(server.connection, env, (path) => {
      if (!baseline.has(path)) {
        baseline.set(path, watcher.signature(path));
      }
    });
    const watched = [
      ...(configFile === undefined ? [] : [configFile]),
      ...target.configFiles,
      ...target.knownHostsFiles,
    ];
    this.throwIfClosed(connection, server);
    if (configFile !== undefined && connection.ownWriteSignature !== undefined) {
      baseline.set(configFile, connection.ownWriteSignature);
    }
    connection.watch = watcher.watch(
      watched,
      (file) => {
        this.onExternalChange(connection, file);
      },
      baseline,
    );

    const knownHosts = await readKnownHostsFiles(target.knownHostsFiles, (path) =>
      readRegularFile(path, MAX_KNOWN_HOSTS_BYTES),
    );
    const policy = hostKeyPolicy(
      knownHosts,
      target.knownHostsFiles,
      target.resolved.knownHostsName,
      {
        alias: target.alias,
        hostName: target.resolved.hostName,
        port: target.resolved.port,
        user: target.resolved.user,
      },
      ssh2.supportedServerHostKeyAlgorithms,
    );
    const algorithms = transportAlgorithms({
      kex: ssh2.supportedKexAlgorithms,
      cipher: ssh2.supportedCipherAlgorithms,
      mac: ssh2.supportedMacAlgorithms,
    });

    const { identities, skipped } = await loadIdentities(
      target.resolved.identityFiles,
      target.resolved.identityFilesAreDefaults,
      (path) => env.readFile(path),
    );
    try {
      this.throwIfClosed(connection, server);
      const agentSocket = server.connection.useSshAgent
        ? agentSocketFor(target.resolved, env)
        : undefined;
      if (server.connection.useSshAgent && agentSocket === undefined) {
        throw new ConnectionError(
          `${server.name} is set to use the SSH agent, but no agent is available ` +
            '(SSH_AUTH_SOCK is not set and IdentityAgent is not configured).',
        );
      }
      if (identities.length === 0 && agentSocket === undefined) {
        const tried = target.resolved.identityFiles.join(', ');
        const problems = skipped.map((entry) => entry.reason).join(' ');
        throw new ConnectionError(
          `No usable private key for ${server.name} (looked for ${tried}).${problems === '' ? '' : ` ${problems}`}`,
        );
      }
      return await this.handshake(connection, server, target, {
        identities,
        agentSocket,
        hostKeyAlgorithms: [...policy.algorithms],
        algorithms,
        checkHostKey: (key) => policy.check(key),
        knownKeyTypes: policy.knownKeyTypes,
      });
    } finally {
      disposeIdentities(identities);
    }
  }

  private throwIfClosed(connection: Connection, server: SftpServer): void {
    if (connection.changedFile !== undefined) {
      throw new ConfigurationChangedError(server.name, connection.changedFile);
    }
    if (connection.closedReason !== undefined) {
      throw new ConnectionError(`Connecting to ${server.name} was cancelled.`);
    }
  }

  private handshake(
    connection: Connection,
    server: SftpServer,
    target: ConnectionTarget,
    settings: {
      identities: readonly Identity[];
      agentSocket: string | undefined;
      hostKeyAlgorithms: string[];
      algorithms: ReturnType<typeof transportAlgorithms>;
      checkHostKey: (key: Buffer) => HostKeyRejectedError | undefined;
      knownKeyTypes: readonly string[];
    },
  ): Promise<DeploymentTarget> {
    const ssh2 = this.ssh2();
    const client = new ssh2.Client();
    connection.client = client;
    const where = `${server.name} (${target.description})`;
    let failure: Error | undefined;
    /** Problems that did not end the attempt (agent errors, refused SHA-1), for the message. */
    const problems: string[] = [];
    const end = (error: Error): void => {
      failure ??= error;
      client.end();
    };
    // For timeouts: the server may not answer at all, so close the socket without a goodbye.
    const destroy = (error: Error): void => {
      failure ??= error;
      client.destroy();
    };
    // Covers TCP and key exchange only; ssh2's own readyTimeout would also count the time the
    // user spends in the passphrase prompt.
    const handshakeTimeout = new PausableTimeout(this.options.handshakeTimeoutMs ?? 20_000, () => {
      destroy(new ConnectionError(`Timed out connecting to ${where} (no SSH key exchange).`));
    });
    let authenticationTimeout: PausableTimeout | undefined;
    const stopTimers = (): void => {
      handshakeTimeout.stop();
      authenticationTimeout?.stop();
    };
    const { handler, methodCount } = createAuthHandler({
      username: target.resolved.user,
      target: target.description,
      identities: settings.identities,
      agentSocket: settings.agentSocket,
      identitiesOnly: target.resolved.identitiesOnly,
      prompt: this.prompt,
      parser: ssh2.utils,
      deriveKey: this.options.deriveKey,
      BaseAgent: ssh2.BaseAgent,
      createAgent: (socket) => ssh2.createAgent(socket),
      onFatalError: end,
      signal: connection.abort.signal,
      onAuthenticationStarted: () => {
        handshakeTimeout.stop();
        authenticationTimeout = new PausableTimeout(
          this.options.authenticationTimeoutMs ?? 30_000,
          () => {
            destroy(new ConnectionError(`Timed out logging in to ${where}.`));
          },
        );
      },
      localWork: async (work) => {
        authenticationTimeout?.pause();
        try {
          return await work();
        } finally {
          authenticationTimeout?.resume();
        }
      },
    });
    if (methodCount === 0) {
      stopTimers();
      return Promise.reject(new ConnectionError(`No authentication method for ${server.name}.`));
    }

    return new Promise<DeploymentTarget>((resolve, reject) => {
      let settled = false;
      /**
       * The banners the server sent during authentication (SSH_MSG_USERAUTH_BANNER), joined and
       * limited in length (a server may send any number of them).
       */
      let banner: string | undefined;
      client.on('banner', (message: string) => {
        banner = `${banner ?? ''}${message}`.slice(0, MAX_BANNER_LENGTH);
      });
      const fail = (error: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        stopTimers();
        client.end();
        reject(error);
      };
      client.on('error', (error: Error & { level?: string; code?: string }) => {
        if (failure !== undefined) {
          fail(failure);
          return;
        }
        // ssh2 goes on with the next key or method after these; they only explain a later
        // "all methods failed".
        if (
          error.level === 'agent' ||
          (error.level === 'client-authentication' && error.message !== ALL_METHODS_FAILED)
        ) {
          problems.push(plain(error.message));
          return;
        }
        if (error.level === 'handshake' && error.message.includes('no matching host key format')) {
          fail(
            new HostKeyTypeUnavailableError(
              `${where} no longer offers the key type that known_hosts lists for this host ` +
                `(${settings.knownKeyTypes.join(', ')}). The server may have been reinstalled, ` +
                'or someone may be intercepting the connection: verify with the server ' +
                'administrator. Not connected.',
            ),
          );
          return;
        }
        fail(this.describeError(error, where, settings.identities, problems));
      });
      client.on('close', () => {
        if (!settled) {
          fail(
            failure ??
              (connection.changedFile === undefined
                ? new ConnectionError(
                    `The connection to ${server.name} was closed while connecting.`,
                  )
                : new ConfigurationChangedError(server.name, connection.changedFile)),
          );
          return;
        }
        // Closed later by the server, the network or us. Never reconnect automatically.
        if (connection.client === client) {
          this.close(connection, 'closed');
        }
      });
      client.on('ready', () => {
        // SFTP is request and answer, one small packet each way. With Nagle's algorithm on,
        // a request can wait for the delayed acknowledgement of the previous answer, about
        // 40 ms per request on Linux, which makes many small files many times slower.
        client.setNoDelay(true);
        client.sftp((error: Error | undefined, sftp: SFTPWrapper) => {
          if (error instanceof Error) {
            fail(new ConnectionError(`${server.name}: the server refused the SFTP subsystem.`));
            return;
          }
          if (connection.closedReason !== undefined) {
            fail(
              connection.changedFile === undefined
                ? new ConnectionError(`Connecting to ${server.name} was cancelled.`)
                : new ConfigurationChangedError(server.name, connection.changedFile),
            );
            return;
          }
          settled = true;
          stopTimers();
          connection.connected = true;
          connection.details = {
            user: target.resolved.user,
            description: target.description,
            banner,
          };
          resolve(new SftpTarget(sftp, target.description));
        });
      });

      const config: ConnectConfig = {
        host: target.resolved.hostName,
        port: target.resolved.port,
        username: target.resolved.user,
        authHandler: handler,
        hostVerifier: (key: Buffer) => {
          const rejection = settings.checkHostKey(key);
          if (rejection !== undefined) {
            failure ??= rejection;
            return false;
          }
          return true;
        },
        // Exact lists (arrays replace ssh2's defaults); see algorithms.ts.
        algorithms: {
          kex: settings.algorithms.kex as KexAlgorithm[],
          cipher: settings.algorithms.cipher as CipherAlgorithm[],
          hmac: settings.algorithms.hmac as MacAlgorithm[],
          compress: settings.algorithms.compress as CompressionAlgorithm[],
          serverHostKey: settings.hostKeyAlgorithms as ServerHostKeyAlgorithm[],
        },
        keepaliveInterval: server.keepAliveSeconds * 1000,
        keepaliveCountMax: 3,
        // Disabled: the timeouts above replace it (see there).
        readyTimeout: 0,
        tryKeyboard: false,
      };
      client.connect(config);
    });
  }

  private describeError(
    error: Error & { level?: string; code?: string },
    where: string,
    identities: readonly Identity[],
    problems: readonly string[],
  ): Error {
    if (error.level === 'client-authentication') {
      const keys = identities.map((identity) => identity.file).join(', ');
      const details = problems.length === 0 ? '' : ` ${problems.join(' ')}`;
      return new ConnectionError(
        `${where} did not accept any of the keys${keys === '' ? '' : ` (${keys})`}.${details}`,
      );
    }
    if (error.code !== undefined && error.level === 'client-socket') {
      return new ConnectionError(`Cannot connect to ${where}: ${plain(error.code)}.`);
    }
    return new ConnectionError(`Connection to ${where} failed: ${plain(error.message)}`);
  }
}
