/**
 * The shape of the paths the writing operations accept, checked before any request: absolute,
 * already normalized (no `.`, `..` or empty segment, no trailing slash) and without NUL or
 * control characters, and below the root. A path the server would resolve differently from
 * how it reads (`<root>/link/../x`) is refused instead of being normalized here, because
 * normalizing it would silently drop the link.
 */
import { posix } from 'node:path';
import type { UnsafeRemotePathReason } from './deploymentTarget';

const CONTROL = /\p{Cc}/u;

function isPlain(path: string): boolean {
  return (
    posix.isAbsolute(path) &&
    !CONTROL.test(path) &&
    posix.normalize(path) === path &&
    (path === '/' || !path.endsWith('/'))
  );
}

/**
 * Why `path` may not be used below `root`, or `undefined` when it may. With `allowRoot` the
 * root itself is accepted (a folder); without it the path must be strictly below (a file).
 */
export function remotePathProblem(
  path: string,
  root: string,
  allowRoot: boolean,
): UnsafeRemotePathReason | undefined {
  if (!isPlain(path) || !isPlain(root)) {
    return 'invalidPath';
  }
  if (path === root) {
    return allowRoot ? undefined : 'outsideRoot';
  }
  const prefix = root === '/' ? '/' : `${root}/`;
  return path.startsWith(prefix) ? undefined : 'outsideRoot';
}
