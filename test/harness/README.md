# pi-ssh-remote integration harness

Runs the real `pi` binary against three local mock SSH servers in an isolated pi profile
(own HOME and `PI_CODING_AGENT_DIR`), and can drive pi over its RPC mode.

## Mock environment

    test/harness/mock-env.sh up [--no-known-hosts]   # start sshds, (re)build fixtures; idempotent
    test/harness/mock-env.sh status
    test/harness/mock-env.sh down
    test/harness/mock-env.sh reset-state             # drop ssh-remote-config.json, memories, sessions
    test/harness/mock-env.sh flow                    # rebuild the bug-flow fixture from scratch (needs `up` first)
    test/harness/mock-env.sh prod-sum                # checksum of the prod app tree (without .git)
    eval "$(test/harness/mock-env.sh env)"           # export HOME, PI_CODING_AGENT_DIR, ...

Defaults: `MOCK_ROOT=/tmp/pi-ssh-mock`, `MOCK_PROVIDER=islam`, `MOCK_MODEL=qwen3.8-27b`,
`MOCK_MODELS_JSON=/mnt/data/work/Personal/pi-env/profiles/main/models.json`, `PI_BIN`, `PI_SSH_EXT`.

Servers (127.0.0.1, non-root sshd as the current user, pubkey only): `prod:2231`, `staging:2232`,
`bench:2233`. `echo $MOCK_HOST` on a remote prints the server name (sshd `SetEnv`). The remote
login home is your real home dir; project trees live under `$MOCK_ROOT/hosts/<name>/app`.

SSH aliases in the fake HOME (`$MOCK_ROOT/home/.ssh/config`): `mock-prod`, `mock-staging`,
`mock-bench` (key `keys/client`), and `mock-prod-enc` (same server as prod, key `keys/client_enc`,
passphrase `testpass`).

Known hosts: the OpenSSH client config in the fake HOME gives each alias `UserKnownHostsFile $MOCK_ROOT/home/.ssh/known_hosts`
(`GlobalKnownHostsFile /dev/null`, `IdentityAgent none`); `up` writes the three host keys there. `up --no-known-hosts`
leaves it empty so the first connection asks the host-key question (answered through SSH_ASKPASS). The legacy
`agent/ssh-remote-known-hosts.json` is still written; it only feeds the legacy auto-trust now. OpenSSH ignores `$HOME`
for its config, so every run exports `SSH_REMOTE_SSH_CONFIG=$MOCK_ROOT/home/.ssh/config` (`mock-env.sh env` prints it) and
uses a temp `XDG_RUNTIME_DIR` for the shared-login sockets; `mock-env.sh logout-all DIR...` ends any left over. The sshds
run with `PerSourcePenalties no` (when supported) because tests fail logins on purpose.
No `ssh-remote-config.json` is created; tests add endpoints themselves.

## Interactive pi in the isolated env

    test/harness/pi.sh            # cwd = $MOCK_LOCAL_PROJECT, extension loaded via -e, --no-extensions, --approve
    test/harness/pi.sh -p "..."   # any pi args pass through

`--approve` trusts project-local files for the run so no trust prompt can block automation.
`pi-env/secrets.env` is sourced if present (override with `PI_SECRETS_ENV`).

### Hiding the mock trees from the local side

`isolate.sh CMD...` runs a command with an empty tmpfs mounted over `$MOCK_ROOT/hosts` (unprivileged user
namespaces; the uid/gid are mapped back so files keep their owner). The mock sshds run outside that mount
namespace and still see the real trees, so inside it remote files can be reached only over SSH, and an agent that
forgets to use the remote tools sees an empty directory instead of silently working on the local copy.
`pi.sh` and `claude.sh` run through it unless `MOCK_ISOLATE=0`.

## Claude Code driver

    FAKE_SCRIPT=test/harness/flows/bug-flow.fake.json test/harness/claude.sh -p go --dangerously-skip-permissions \
      --output-format stream-json --verbose < /dev/null > $MOCK_ROOT/out/cc-flow.jsonl

`claude.sh` runs the real `claude` with `--plugin-dir <repo>/claude-code` in the mock env: `HOME` is the mock home
(ssh aliases), `CLAUDE_CONFIG_DIR=$MOCK_ROOT/claude-config` (never `~/.claude`; `.claude.json` is pre-seeded with
onboarding done, dark theme and `$MOCK_LOCAL_PROJECT` trusted), `SSH_REMOTE_STATE_DIR=$MOCK_ROOT/agent`,
`ENABLE_CLAUDEAI_MCP_SERVERS=false`, cwd `$MOCK_LOCAL_PROJECT`, wrapped in `isolate.sh`. Auto-update, telemetry and
non-essential traffic are switched off.

It always uses a fake model: `FAKE_SCRIPT=<json>` is required (exit 2 with a usage message otherwise; real-model runs are
not part of this script). `fake-anthropic.mjs SCRIPT OUTDIR [PORT]` is a scripted Anthropic Messages endpoint started
on a free port with its request log in `$MOCK_ROOT/out/fake-<timestamp>`; `claude.sh` exports
`ANTHROPIC_API_KEY=sk-ant-fake` and `ANTHROPIC_BASE_URL`, pre-approves the key, and stops the server on exit. Script
format: `{"steps":[{"tool":"<full tool name>","input":{...}} | {"text":"..."}, ...]}`; every main-loop request consumes
the next step (an array runs several tool calls in one turn), side requests get a short text, and when the steps run
out the model answers "done". Plugin tools are named `mcp__plugin_ssh-remote_ssh__<tool>`.

Flows: `flows/bug-flow.fake.json` (the scripted bug flow for `claude.sh`) and `flows/bug-flow.pi.json` (the same task
for `rpc-driver.mjs`, with a real model). After the bug flow on the `flow` fixture, with the `prod` (guard readonly)
and `staging` projects saved in `$MOCK_ROOT/agent` (`claude-code/bin/ssh-remote add ...`, which now also checks the login and the directory, so run it under `eval "$(test/harness/mock-env.sh env)"` and a temp `XDG_RUNTIME_DIR`, then `mock-env.sh logout-all`; with
`SSH_REMOTE_STATE_DIR=$MOCK_ROOT/agent`), `check-flow.sh` prints the short HEADs of `flow/origin.git`, `local/project`
and `hosts/staging/flow`, says whether all three match, and compares the prod tree against
`$MOCK_ROOT/out/prod-before.md5` (written by `mock-env.sh flow`); exit 0 when everything checks out.

## RPC driver

    node test/harness/rpc-driver.mjs script.json --out /tmp/run.jsonl [-- extra pi args]

    {
      "args": ["--no-session"],
      "timeoutMs": 600000,
      "ui": { "autoConfirm": true,
              "inputs":  { "passphrase": "testpass" },
              "selects": { "Choose": "Allow" },
              "cancel":  [] },
      "steps": [
        { "command": "/remote ssh mock-prod" },
        { "prompt": "free text (calls the model)" },
        { "abort_after_ms": 3000, "prompt": "..." },
        { "wait_idle": true }, { "get_state": true }, { "get_commands": true }, { "sleep_ms": 500 }
      ]
    }

- `command` and `prompt` are both sent as an RPC `prompt` message; a leading `/` runs an extension
  command. The driver checks `get_commands` first and refuses unknown slash commands, because pi would
  otherwise send them to the model as free text.
- Dialogs (`confirm`, `input`, `editor`, `select`) are answered per `ui`; unmatched ones are left unanswered
  (the extension's own 30 s dialog timeout then applies).
- stdout: per step `TOOL name args`, `-> result (isError)`, `NOTIFY`/`STATUS`/`UI` lines, `ASSISTANT:` final
  text, and step timing. `--out` gets every raw RPC record as JSONL (with a `_ts` ms field), plus
  `driver_step` markers; pi's stderr goes to `<out>.stderr`.
- Hard per-step timeout (default 600 s, per-step `timeoutMs`) kills pi, exit 3. Exit 1 = a step failed.
  A lock file (`$MOCK_ROOT/rpc-driver.lock`) prevents two drivers/pi processes at once.

## Fixtures

| Tree | Marker |
|---|---|
| `hosts/prod/app` | `PROD-MARKER-7731` (AGENTS.md); also `CLAUDE.md`: "Production rules: never restart services without approval." |
| `hosts/staging/app` | `STAGING-MARKER-7731` |
| `hosts/bench/app` | `BENCH-MARKER-7731` |
| `local/project` (pi cwd) | `LOCAL-MARKER-4410` |

Each remote app is a git repo (one commit) with `src/app.py` (has `def handle_payment(`),
`src/api/{__init__,views}.py`, `node_modules/junk.js` (must be excluded by find/grep), `big.txt` (~40 KB),
and `logs/error.log` (2000 lines; line 1500 = `ERROR PaymentGateway timeout ref=<name>-1500`).

### Bug-flow fixture

`mock-env.sh flow` always rebuilds it into the pre-fix state (running it twice gives the same result):

- origin: bare repo `flow/origin.git` (HEAD `main`)
- local repo: `local/project` (`origin` = that bare repo; HEAD "add payments", `src/payments.py` has `GATEWAY_TIMEOUT = 5`)
- staging clone: `hosts/staging/flow` (clone of origin, committer configured)
- clue: prod `hosts/prod/app/logs/error.log` line 2001, which says the gateway needs timeouts of at least 20s
