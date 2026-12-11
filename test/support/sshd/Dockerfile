# OpenSSH server for integration and extension tests. It only listens on 127.0.0.1 of the
# host (see test/support/sshd.ts). Host and client keys are generated when the container
# starts, so no key is ever stored in the repository or in the image.
FROM alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc

RUN apk add --no-cache openssh-server \
  && adduser -D -h /home/deploy -s /bin/sh deploy \
  && echo 'deploy:*' | chpasswd -e \
  && mkdir -p /var/www/app \
  && chown deploy:deploy /var/www/app

COPY sshd_config /etc/ssh/sshd_config.test
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 0644 /etc/ssh/sshd_config.test && chmod 0755 /usr/local/bin/entrypoint.sh

EXPOSE 2222
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
