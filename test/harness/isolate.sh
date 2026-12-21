#!/usr/bin/env bash
# Runs a command where the mock servers' trees ($MOCK_ROOT/hosts) are hidden from the local side, so an agent
# can reach them only over SSH. The mock sshds run outside this mount namespace and still see the real trees.
# Uses unprivileged user namespaces: an outer root-mapped namespace mounts an empty tmpfs over the hosts
# directory, and a nested namespace maps the current uid/gid back so files keep their owner.
# Usage: isolate.sh CMD [ARGS...]
set -euo pipefail
ROOT="${MOCK_ROOT:-/tmp/pi-ssh-mock}"
[[ $# -gt 0 ]] || { echo "usage: $0 CMD [ARGS...]" >&2; exit 2; }
[[ -d $ROOT/hosts ]] || { echo "isolate: $ROOT/hosts missing; run mock-env.sh up first" >&2; exit 1; }
# OpenSSH ignores $HOME for its config: the command uses the mock client config (and its known_hosts) unless told otherwise.
export SSH_REMOTE_SSH_CONFIG="${SSH_REMOTE_SSH_CONFIG:-$ROOT/home/.ssh/config}"
export ISOLATE_ROOT="$ROOT" ISOLATE_UID="$(id -u)" ISOLATE_GID="$(id -g)"
exec unshare --user --map-root-user --mount -- bash -c '
  mount -t tmpfs -o mode=755 none "$ISOLATE_ROOT/hosts" || exit 1
  exec unshare --user --map-user="$ISOLATE_UID" --map-group="$ISOLATE_GID" -- "$@"
' isolate "$@"
