#!/usr/bin/env bash
# pi's wrapper around ssh-remote-core's shared mock environment (node_modules/ssh-remote-core/harness/mock-env.sh).
# Every subcommand is the core's: up [--no-known-hosts] | down | status | env | reset-state | flow | prod-sum | logout-all DIR...
# On top of that, `up` writes the pi agent dir (models.json with only the selected provider, settings.json) into $MOCK_STATE_DIR,
# and `env` adds PI_CODING_AGENT_DIR, PI_SSH_EXT (this repo's index.ts) and PI_BIN.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
CORE_HARNESS="${CORE_HARNESS:-$REPO/node_modules/ssh-remote-core/harness}"
[[ -x $CORE_HARNESS/mock-env.sh ]] || { echo "mock-env: $CORE_HARNESS/mock-env.sh not found: run npm install" >&2; exit 2; }

ROOT="${MOCK_ROOT:-/tmp/pi-ssh-mock}"
export MOCK_ROOT="$ROOT" MOCK_STATE_DIR="${MOCK_STATE_DIR:-$ROOT/agent}"
MOCK_PROVIDER="${MOCK_PROVIDER:-islam}"
MOCK_MODEL="${MOCK_MODEL:-qwen3.8-27b}"
MOCK_MODELS_JSON="${MOCK_MODELS_JSON:-/mnt/data/work/Personal/pi-env/profiles/main/models.json}"
PI_SSH_EXT="${PI_SSH_EXT:-$REPO/index.ts}"
PI_BIN="${PI_BIN:-/mnt/data/work/Personal/pi-env/node_modules/.bin/pi}"

build_pi_agent() {
  local a="$MOCK_STATE_DIR"
  mkdir -p "$a"
  # models.json: only the selected provider (never echoed)
  node -e '
    const fs = require("fs");
    const [src, dst, prov] = process.argv.slice(1);
    const j = JSON.parse(fs.readFileSync(src, "utf8"));
    if (!j.providers || !j.providers[prov]) { console.error("provider not found: " + prov); process.exit(1); }
    const out = { ...j, providers: { [prov]: j.providers[prov] } };
    fs.writeFileSync(dst, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  ' "$MOCK_MODELS_JSON" "$a/models.json" "$MOCK_PROVIDER" || { echo "mock-env: failed to build models.json" >&2; exit 1; }
  node -e '
    const [dst, prov, model] = process.argv.slice(1);
    require("fs").writeFileSync(dst, JSON.stringify({
      defaultProvider: prov, defaultModel: model, quietStartup: "header",
      enableInstallTelemetry: false, defaultTools: ["+grep", "+find", "+ls"], packages: []
    }, null, 2) + "\n");
  ' "$a/settings.json" "$MOCK_PROVIDER" "$MOCK_MODEL"
}

case "${1:-}" in
  up)
    build_pi_agent
    exec "$CORE_HARNESS/mock-env.sh" "$@" ;;
  env)
    "$CORE_HARNESS/mock-env.sh" env
    cat <<ENV
export PI_CODING_AGENT_DIR='$MOCK_STATE_DIR'
export PI_SSH_EXT='$PI_SSH_EXT'
export PI_BIN='$PI_BIN'
ENV
    ;;
  *) exec "$CORE_HARNESS/mock-env.sh" "$@" ;;
esac
