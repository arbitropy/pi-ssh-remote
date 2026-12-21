#!/usr/bin/env bash
# Run the real pi in the isolated mock environment (HOME, PI_CODING_AGENT_DIR from mock-env.sh).
# Extra args are passed to pi (e.g. --mode rpc --no-session, -p "prompt").
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
eval "$("$HERE/mock-env.sh" env)"
SECRETS="${PI_SECRETS_ENV:-/mnt/data/work/Personal/pi-env/secrets.env}"
if [[ -f $SECRETS ]]; then set -a; . "$SECRETS"; set +a; fi
# Shared logins (ControlMaster sockets) live in a temp runtime directory that is cleaned up, and ended, on exit.
export SSH_REMOTE_SSH_CONFIG="${SSH_REMOTE_SSH_CONFIG:-$MOCK_ROOT/home/.ssh/config}"
XDG_RUNTIME_DIR="$(mktemp -d /tmp/pi-ssh-xdg-XXXXXX)"; export XDG_RUNTIME_DIR
trap '"$HERE/mock-env.sh" logout-all "$XDG_RUNTIME_DIR"; rm -rf "$XDG_RUNTIME_DIR"' EXIT
cd "$MOCK_LOCAL_PROJECT"
# --approve trusts project-local files (.pi/ etc.) for this run so no trust prompt blocks automation.
# The mock trees are hidden from the local side (isolate.sh) so remote work must go over SSH; MOCK_ISOLATE=0 opts out.
ISOLATE=(); [[ ${MOCK_ISOLATE:-1} == 0 ]] || ISOLATE=("$HERE/isolate.sh")
status=0
"${ISOLATE[@]}" "$PI_BIN" --approve --no-extensions -e "$PI_SSH_EXT" "$@" || status=$?
exit "$status"
