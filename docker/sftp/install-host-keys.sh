#!/bin/sh
# Installs the committed dev-only host keys so WP-403 can pin them. The keys are
# copied rather than mounted in place because sshd rejects a key file readable by
# others, and a bind mount keeps the file mode from git.
set -eu
for key in ssh_host_ed25519_key ssh_host_rsa_key; do
  cp "/spur-host-keys/$key" "/etc/ssh/$key"
  cp "/spur-host-keys/$key.pub" "/etc/ssh/$key.pub"
  chmod 600 "/etc/ssh/$key"
done
