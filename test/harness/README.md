# pi-ssh-remote integration harness

Runs the real `pi` binary against three local mock SSH servers in an isolated pi profile
(own HOME and `PI_CODING_AGENT_DIR`), and can drive pi over its RPC mode. The mock servers, fixtures and the isolation
wrapper come from ssh-remote-core's shared harness (`node_modules/ssh-remote-core/harness/`; read its README for the
servers, ssh aliases, known hosts and fixture trees). This directory holds what is specific to pi.

## Mock environment

`test/harness/mock-env.sh` wraps the core's script: every subcommand is the core's, and `up` also writes pi's agent dir.

    test/harness/mock-env.sh up [--no-known-hosts]   # start sshds, (re)build fixtures, write models.json and settings.json
    test/harness/mock-env.sh status | down | reset-state | flow | prod-sum | logout-all DIR...
    eval "$(test/harness/mock-env.sh env)"           # export HOME, MOCK_*, SSH_REMOTE_SSH_CONFIG, PI_CODING_AGENT_DIR, PI_SSH_EXT, PI_BIN

Defaults: `MOCK_ROOT=/tmp/pi-ssh-mock`, `MOCK_STATE_DIR=$MOCK_ROOT/agent` (pi's agent dir), `MOCK_PROVIDER=islam`,
`MOCK_MODEL=qwen3.8-27b`, `MOCK_MODELS_JSON=/mnt/data/work/Personal/pi-env/profiles/main/models.json` (only the selected
provider is copied into the agent dir), `PI_BIN`, and `PI_SSH_EXT` (this repository's `index.ts`).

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
`pi.sh` runs through it unless `MOCK_ISOLATE=0`.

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

## Bug-flow check

After `mock-env.sh flow` and a run of `flows/bug-flow.pi.json`, `check-flow.sh` prints the short HEADs of `flow/origin.git`,
`local/project` and `hosts/staging/flow`, says whether all three match, and compares the prod tree against
`$MOCK_ROOT/out/prod-before.md5` (written by `mock-env.sh flow`); exit 0 when everything checks out.
