#!/usr/bin/env bash
# Run the real Claude Code against the mock environment in an isolated config (never ~/.claude), with the plugin
# loaded from this repo and a scripted fake Anthropic endpoint instead of a model.
#   FAKE_SCRIPT=flows/bug-flow.fake.json test/harness/claude.sh -p go --dangerously-skip-permissions < /dev/null
# Real-model runs are not part of this script. MOCK_ISOLATE=0 skips the hosts-hiding wrapper (isolate.sh).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
if [[ -z ${FAKE_SCRIPT:-} ]]; then
  echo "usage: FAKE_SCRIPT=<script.json> $0 [claude args...]" >&2
  echo "  runs claude with --plugin-dir $REPO/claude-code against a scripted fake model (see test/harness/flows/*.fake.json)" >&2
  exit 2
fi
[[ -f $FAKE_SCRIPT ]] || { echo "claude.sh: FAKE_SCRIPT $FAKE_SCRIPT not found" >&2; exit 2; }
FAKE_SCRIPT="$(cd "$(dirname "$FAKE_SCRIPT")" && pwd)/$(basename "$FAKE_SCRIPT")"

eval "$("$HERE/mock-env.sh" env)"
# Shared logins (ControlMaster sockets) live in a temp runtime directory that is cleaned up, and ended, on exit.
export SSH_REMOTE_SSH_CONFIG="${SSH_REMOTE_SSH_CONFIG:-$MOCK_ROOT/home/.ssh/config}"
XDG_RUNTIME_DIR="$(mktemp -d /tmp/pi-ssh-xdg-XXXXXX)"; export XDG_RUNTIME_DIR
export CLAUDE_CONFIG_DIR="$MOCK_ROOT/claude-config"
export SSH_REMOTE_STATE_DIR="$MOCK_ROOT/agent"
export ENABLE_CLAUDEAI_MCP_SERVERS=false
# Nothing but the fake endpoint may be contacted.
export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1
mkdir -p "$CLAUDE_CONFIG_DIR" "$MOCK_ROOT/out"

FAKE_DIR="$MOCK_ROOT/out/fake-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$FAKE_DIR"
FAKE_PORT="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
export ANTHROPIC_API_KEY="sk-ant-fake" ANTHROPIC_BASE_URL="http://127.0.0.1:$FAKE_PORT"

# Onboarding done, dark theme, the mock local project trusted, the fake key pre-approved (Claude keeps the last 20 chars).
node -e '
  const fs = require("fs");
  const [file, project, key] = process.argv.slice(1);
  let c = {}; try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  c.hasCompletedOnboarding = true; c.theme = "dark";
  c.projects = { ...c.projects, [project]: { ...c.projects?.[project], hasTrustDialogAccepted: true } };
  const approved = new Set(c.customApiKeyResponses?.approved ?? []); approved.add(key.slice(-20));
  c.customApiKeyResponses = { rejected: [], ...c.customApiKeyResponses, approved: [...approved] };
  fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n");
' "$CLAUDE_CONFIG_DIR/.claude.json" "$MOCK_LOCAL_PROJECT" "$ANTHROPIC_API_KEY"

node "$HERE/fake-anthropic.mjs" "$FAKE_SCRIPT" "$FAKE_DIR" "$FAKE_PORT" > "$FAKE_DIR/fake.log" 2>&1 &
FAKE_PID=$!
trap '"$HERE/mock-env.sh" logout-all "$XDG_RUNTIME_DIR"; rm -rf "$XDG_RUNTIME_DIR"; kill "$FAKE_PID" 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do (exec 3<>"/dev/tcp/127.0.0.1/$FAKE_PORT") 2>/dev/null && break; sleep 0.1; done
echo "claude.sh: fake model on 127.0.0.1:$FAKE_PORT, requests in $FAKE_DIR" >&2

cd "$MOCK_LOCAL_PROJECT"
ISOLATE=(); [[ ${MOCK_ISOLATE:-1} == 0 ]] || ISOLATE=("$HERE/isolate.sh")
status=0
"${ISOLATE[@]}" claude --plugin-dir "$REPO/claude-code" "$@" || status=$?
exit "$status"
