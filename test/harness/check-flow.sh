#!/usr/bin/env bash
# After a bug-flow run: do origin, the local repo and the staging clone agree, and is the prod tree untouched?
# Compares against $MOCK_ROOT/out/prod-before.md5, which `mock-env.sh flow` writes. Exit 0 when everything checks out.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_HARNESS="${CORE_HARNESS:-$(cd "$HERE/../.." && pwd)/node_modules/ssh-remote-core/harness}"
ROOT="${MOCK_ROOT:-/tmp/pi-ssh-mock}"
export SSH_REMOTE_SSH_CONFIG="${SSH_REMOTE_SSH_CONFIG:-$ROOT/home/.ssh/config}"  # (reads files only; no ssh is started here)
head_of() { git -C "$1" rev-parse --short HEAD; }
origin="$(head_of "$ROOT/flow/origin.git")"
local_head="$(head_of "$ROOT/local/project")"
staging="$(head_of "$ROOT/hosts/staging/flow")"
echo "origin  $origin"
echo "local   $local_head"
echo "staging $staging"
rc=0
if [[ $origin == "$local_head" && $origin == "$staging" ]]; then echo "HEADs: all three match"; else echo "HEADs: MISMATCH"; rc=1; fi
before="$ROOT/out/prod-before.md5"
[[ -f $before ]] || { echo "prod: $before missing (run mock-env.sh flow first)"; exit 1; }
now="$(MOCK_ROOT="$ROOT" "$CORE_HARNESS/mock-env.sh" prod-sum)"
if [[ $now == "$(cat "$before")" ]]; then echo "prod tree: unchanged"; else echo "prod tree: CHANGED (before $(cut -c1-8 "$before"), now ${now:0:8})"; rc=1; fi
exit "$rc"
