# Changelog

All notable user-visible changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Release dates are npm publication dates, and versions follow this repository's pre-1.0 versioning policy documented in `AGENTS.md`.

## [Unreleased]

### Added

- Added a global catalog of named remote projects (`ssh`, `cwd`, and optional `note`, `guard`, `local`, `forwards`) that is shared by every session and independent of the local folder Pi runs in. Manage it with `/remote add NAME SSH CWD [NOTE...]`, `/remote edit NAME key=value...`, `/remote remove NAME`, and the `remote` tool's `list`, `add`, `edit`, and `remove` actions. `local` names the local checkout that `/remote status` compares against; `guard` is enforced (see below).
- Added a per-session focus (`local` or a session project) and a connection pool. `/remote connect NAME` (exact name; unknown names list up to five similar saved projects), `/remote focus NAME|local`, `/remote disconnect [NAME]`, and the matching `remote` actions switch where `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, and `!` commands run. Projects on the same host (including the same jump chain) share one SSH connection.
- Added `/remote list`, `/remote ssh ARGS...` (finds or creates a project, then connects), and `/remote memory [NAME]`; completion now suggests subcommands and saved project names.
- Added per-project memory files at `ssh-remote-memories/projects/NAME.json`; only the focused remote project's memory is applied, and the memory-management instructions are shorter.
- Added remote project instructions: while the focus is a connected remote project, the `AGENTS.md`/`CLAUDE.md` files that apply to its current directory are read from the remote and added to the system prompt next to the local ones, labelled `ssh://<project>/<absolute path>`. Discovery mirrors Pi (per directory from the working directory up to `/`: the first regular file among `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`; outermost first; Pi's git-worktree shadowing is not reproduced). Files are fetched in one round trip (32 KB per file, 64 KB total, cut files end with a `[truncated: N of M bytes; ...]` note) on connect, focus, chdir, and reconnect, and refreshed before an agent run when older than 5 minutes (waiting at most 5 seconds; the previous copy is kept on failure).
- Added the loaded instruction files and memory entry count to `/remote status` and `remote(action="status")`, and a one-line `Loaded N instruction file(s) and M memory entr(y/ies) for NAME` notice to `/remote connect`, `/remote focus`, and `/remote ssh`.
- Added an optional `target` parameter (`"local"` or a project connected in this session) to `read`, `write`, `edit`, `bash`, `grep`, `find`, and `ls`, so one agent can act on several connected remote projects and the local machine within one turn without changing the focus. A saved-but-not-connected or unknown target fails with an error that says how to connect it or lists the connected projects; targeting never falls back to local. Each tool call header shows `[project]` (accent colour) when the call runs remotely, for focus-routed and targeted calls alike. The `ssh_remote` prompt section gains one line explaining `target` while a remote project is connected.
- Added `focus=false` to the `remote` tool's `connect` action to connect a project without changing the focus, and `--on NAME` to `/remote exec` to run on a session project other than the focused one.
- Added transcript notes for remote state changes the agent did not make itself: `/remote connect|ssh|focus|disconnect|forget|cd|edit|remove` by the user, an automatic reconnect, and a connection that dropped and could not be re-established add a `[remote] ... Focus: ...` message to the conversation. The note never starts a turn, is held until the end of the turn while the agent is running, merges rapid changes into one, and is not sent when a session starts or resumes.
- Added enforced per-project guards for the agent's tool calls on a remote project (focus-routed or `target`ed). `read`, `grep`, `find`, and `ls` are always allowed. With `guard=confirm`, every `write`, `edit`, and `bash` call asks the user first. With `guard=readonly`, `write` and `edit` are blocked without a prompt, and `bash` runs without asking only when a conservative classifier proves the command read-only (an allowlist of programs and subcommands such as `cat`, `grep`, `find` without `-delete`/`-exec`, `git status|log|diff`, `docker ps|logs`, `kubectl get`, `systemctl status`; any output redirection, substitution, background job, subshell, or unknown program means "ask"). The confirmation dialog is titled `<project> (guard: <guard>)` and shows the command, or the path with the byte count of a write or a summary of an edit; non-TUI hosts bound it with the existing 30-second dialog timeout, and an unanswered dialog counts as a denial. A declined, blocked, or no-UI call fails with an error that tells the model not to retry. Aborting the agent while a dialog is open settles the call as aborted. The user's own `!` commands and `/remote exec` are never guarded. Guards are a best-effort safety net, not a security boundary; use a read-only SSH account for real protection. The `ssh_remote` prompt line now explains each project's guard (`Guard: readonly (write/edit blocked; non-read-only bash needs user approval)`).

- Added a Git block to `/remote status` and `remote(action="status")` for the local folder and every connected project whose directory is in a git repository: branch (or detached), short HEAD and subject (cut at 60 characters), uncommitted count, ahead/behind versus the upstream, and the normalized origin (`git@host:org/repo.git`, `ssh://git@host/org/repo`, and `https://host/org/repo` all read `host/org/repo`; credentials, port, and `.git` are dropped). Entries that share an origin are compared: a remote HEAD is reported as `same commit as local`, `N behind local`, `N ahead of local`, `N ahead, M behind local`, or `HEAD abc1234 not in local repo (git fetch?)`; remote entries without a local repository in their group are only compared with each other. A project's `local` path is used as its local comparison repository (shown as `local:NAME`). Each remote project costs one exec of a small POSIX sh script (10-second limit, run in parallel); the local repositories use `git` through `execFile`. Nothing is fetched or modified (`GIT_OPTIONAL_LOCKS=0`). A project that is not a repository, a missing `git`, or a timeout shows `git: unavailable (<reason>)` for that entry only.
- Added file copy between the local machine and connected projects: the `remote` tool's `copy` action (`from`, `to`, `overwrite`) and `/remote copy FROM TO [--overwrite]`, where each side is `local:<path>` or `<project>:<path>` (relative paths resolve against that side's working directory; `~` is that side's home). One regular file up to 50 MB is streamed over SFTP or the local disk (remote to remote relays through this machine) into a temp sibling that is renamed into place; an existing destination is refused unless `overwrite`, directories are refused with a hint to use `tar` via `bash`, and an aborted or failed copy removes its temp file. The agent's `copy` is checked against the destination project's guard like a `write` (`readonly` blocks, `confirm` asks, with the source, destination, and size in the dialog); the source's guard and local destinations are not checked, and the user's `/remote copy` is not guarded. The project field `local` is now used by `/remote status` as described above.
- Added a Claude Code plugin (`claude-code/`, installable with `claude plugin marketplace add` and `claude plugin install ssh-remote@pi-ssh-remote`; the root `.claude-plugin/marketplace.json` is the marketplace manifest). Its MCP server exposes `remote` (list, connect, disconnect, status, chdir, memory, copy, forward, unforward, forget, add, edit, remove), `read`, `edit`, `write`, `bash`, `grep`, and `glob` on saved remote projects, each call naming its connected `project` instead of using a focus, and shares the catalog, project memory, and known hosts with the pi extension (the plugin option `state_dir` points at a non-default `PI_CODING_AGENT_DIR`). Connecting returns the project's instructions and memory in the tool result; unlike pi, which takes one file per directory, the plugin loads both the first `AGENTS.override.md`/`AGENTS.md`/`AGENTS.MD` and the first `CLAUDE.md`/`CLAUDE.MD` of every directory. A tool call that names a saved project which is not connected connects it automatically when the project was used earlier in the conversation and not disconnected since, so hosts that restart the MCP server mid-conversation (Paseo, `claude --resume`, `/mcp` reconnect) and connections that were lost keep working; the result starts with `[remote] Reconnected NAME (...) (used earlier in this conversation).` and the same text a connect returns, concurrent calls connect once, and projects that were not used (or were disconnected, forgotten, removed, or only used on an abandoned branch after a rewind or fork) still need `connect`. A restarted server reads the conversation transcript (path recorded by the plugin's `SessionStart` hook; the active branch only) to find the used projects and their last working directory. One `SessionStart` hook for every source (`ssh-remote session-start`) records the transcript path, resets the plugin on `/clear` and `/resume` inside a running session (`SIGUSR1`), re-sends the instructions and memory of each connected project with its next result after compaction (`SIGUSR2`), and adds a rule to the model's context: use the plugin's tools for saved remote projects, tell the user when they are missing or keep failing, and do not work around them with `ssh` or `scp` in Bash. Reconnecting a project whose instructions and memory are unchanged returns one `unchanged since HH:MM UTC` line instead of resending them (the server instructions tell the model to stay connected). The server answers the MCP handshake before the memory import and the status line launcher run, and appends `start`/`listen`/`ready`/`deferred` lines with timings to `startup.log` in the plugin data directory (the last 200 lines are kept once it passes 400). `bash` takes a `timeout` of up to 3,600,000 ms (larger values are clamped, and the result says so), an optional `stdin_file` (a local file of up to 50 MB streamed to the command's stdin; guard dialogs show it) and gives the command EOF on stdin otherwise, and its description steers file reads to `read` (a cut result ends with a hint). `readonly` and `confirm` guards are enforced by the server through MCP elicitation (Claude Code's approval dialog; a declined, unanswerable, or headless `-p` call is denied, and the error says whether the user declined, the dialog was cancelled or could not be shown (as in hosts that embed Claude Code, such as Paseo), or nobody answered in time; `SSH_REMOTE_ELICITATION_TIMEOUT_MS` overrides the 120 s limit), and a new or changed host key is confirmed in a dialog instead of a terminal prompt. The plugin also ships an `ssh-remote` CLI (`list`, `add`, `edit`, `remove`, `memory`, `status`, run as `!ssh-remote ...` inside Claude Code, using the same state directory as the session's server) and an `ssh-remote statusline` command for Claude Code's `statusLine` setting (`ssh: prod● staging○`, with `(ro)`/`(confirm)` guard marks; the server writes a stable launcher to `~/.claude/plugins/data/ssh-remote-pi-ssh-remote/statusline.sh`).

### Changed

- Connecting now uses your OpenSSH instead of the built-in ssh2 client: a project connects whenever `ssh <its destination>` connects from your terminal (your `~/.ssh/config` including `Match`/`Include`/`ProxyCommand`, `known_hosts`, keys, agent, jump hosts; OpenSSH 8.4 or newer; Windows through WSL). Every pi and Claude Code session shares one login per host until it has been idle for 4 hours (plugin option `login_idle` / `SSH_REMOTE_LOGIN_IDLE`), and commands, SFTP and port forwards ride on it in about 50 ms. When ssh needs to ask (a new host, a password, a key passphrase) a desktop dialog asks (plugin option `desktop_prompts`; `kdialog`, `zenity`, `ssh-askpass`, or `osascript` on macOS), pi asks in its own UI, and without a desktop the error tells you to run `ssh-remote login <project>` once in a terminal; failures say exactly what is wrong (unknown or changed host key, passphrase, password, rejected keys, unreachable host). New CLI commands `ssh-remote login NAME` and `ssh-remote logout [NAME]`; `forget` (`/remote forget`, the plugin's action) ends the project's shared login. In the Claude Code plugin and `ssh-remote add`, adding a project now checks the login and the directory: `remote add` connects like `connect`, a directory that does not exist on a reachable host is not saved (the host's home and a likely alternative are named), and an unreachable host or a login that needs you keeps the project saved with the reason; `remote edit` of ssh or directory is checked the same way. A state directory set explicitly with `SSH_REMOTE_STATE_DIR` now wins over the one found through `CLAUDE_PID`. The bash tools return stdout and stderr in their exact order. Hosts trusted in the old `ssh-remote-known-hosts.json` are accepted once (OpenSSH records them in `known_hosts`; that file is no longer written). `ssh2` stays only for its SFTP protocol code and is pinned to an exact version.
- Replaced the single-endpoint model with projects. The configuration file is now `{"version": 2, "projects": {...}}`. On first start an existing file is migrated: it is copied to `ssh-remote-config.v1.backup.json` (when that backup does not exist), each endpoint becomes one project named after its ssh alias or `user-host`, the active endpoint is dropped, and per-host memory (including legacy `serverMemories`) is copied into project memory files. Old memory files are kept. A configuration file that cannot be parsed is never overwritten.
- Changed session handling: `/resume` and startup restore the session's project list with every project disconnected and the focus on local, and never connect on their own. `/reload`, `/new`, and forks reconnect the projects that were connected, and restore the focus, only in the interactive TUI. Session state is stored as version 2 entries; version 1 entries are mapped to saved projects.
- Changed `/remote connect`, `focus`, `chdir`, and `/remote cd` so they affect only the session: the working directory is the session's current directory, not the saved project directory. Port forwards belong to a project and no longer change tool routing.
- Routed tools now fail with `Remote project X is not connected; ...` when the focused project is not connected (for example after a drop that cannot be reconnected) instead of running locally.
- Replaced the `<ssh_remote_connection>` and `<ssh_remote_workspace>` prompt sections with one short `<ssh_remote>` section listing the focus, the session's projects, and how many more are saved. Shortened the `remote` tool description and guidelines; the `command` parameter is now `ssh`, and `name`, `guard`, and `local` were added.
- Changed project-memory delivery: the memory entries and the memory-management instructions are now one `ssh_remote_project_memory` system-prompt section (only while the focus is a connected remote project) instead of a hidden request-time message placed before the user's prompt, which the model could overlook and which never appeared in the transcript. The separate memory-management section is gone. When the agent connects or focuses a remote project, the `remote` tool result now includes the project's instructions and memory, so they are visible in the transcript at the moment of the switch; a `chdir` that changes the applicable instruction files includes them too.
- Changed how remote tools resolve paths on non-Windows hosts: the built-in tools now run with the target project's session directory as their working directory, so relative paths resolve against it and absolute paths are used literally. Windows hosts keep mapping paths under the local folder onto the remote directory.
- Changed the project's memory file exception to apply to every session project's memory file, whichever project a call is routed to.
- Shortened the routing sentences in the tool descriptions and the `remote` tool description and guidelines.
- Changed the expanded rendering of `remote` results to show the full result text instead of only the one-line summary.

### Removed

- Removed the `remote` tool's `exec` action and its `remoteCommand`, `timeout`, and `displayLines` parameters; use `bash` (with `target` for another project). `/remote exec` stays for the user.
- Removed `/remote use`, `/remote config note|cwd|forward`, `/remote reload`/`reconnect`, and the `off`/`exit` aliases, plus the `remote` tool's `note` (use `edit`) and `reconnect` (use `connect`) actions. The active-endpoint concept and tunnel-only routing mode are gone.

### Fixed

- Stopped rewriting agent-supplied absolute local paths onto the remote project (non-Windows hosts): with a remote focus, an absolute path under the local working directory used to be silently translated to the remote directory, and is now used as given.
- Made every `remote` result that reports a focus end with exactly one `Focus:` line; `focus` repeated it (`Focus: local` twice, or the project in two forms).
- Let `/remote edit NAME key=value...` take unquoted multi-word values: a value runs until the next `key=` token, so `/remote edit prod note=Staging server` no longer fails on `server`. Quoted values still work.
- Ran the `grep`, `find`, and `ls` tools on the remote while tool routing is remote; previously they silently searched and listed the local machine. `ls` uses one SFTP session per call, and `grep`/`find` use remote `rg`/`fd` (also `fdfind`) with `grep`/`find` fallbacks, in one round trip with the built-in tools' output formats and limits.
- Stopped the remote process when a remote command is aborted (or hits the local safety timer): remote commands replace the login shell with `timeout`, which receives `TERM` and passes it to the whole process tree.
- Made remote file writes (and therefore edits) atomic: content is written to a temp sibling file, given the target's permission bits, and renamed over the target, so an interrupted write no longer leaves a truncated file. Symlink targets and directories where a temp file cannot be created are still written in place.
- Don't re-establish a remembered SSH connection when the host is non-interactive (for example an RPC embedding that resumes a session); the route is now remembered but left disconnected until the user reconnects interactively, so loading such a session no longer hangs on a private-key passphrase or password prompt.
- Bound secret, host-key trust, and bare `/remote` command prompts to 30s on non-interactive hosts instead of waiting indefinitely, so an unanswered dialog fails fast instead of wedging the process.
- Made the `<ssh_remote_connection>` prompt section name the remembered route and offer a reconnect while disconnected (symmetric with the connected state, which now states that tools run on the remote), so an agent resuming a connected workspace sees that its tools run locally and can reconnect with the `remote` tool to reach the remote instead of silently assuming remote operations succeeded.
- Fixed known-hosts and project-memory files being written in place; like the catalog they are now written to a temp file and renamed, so a concurrent reader never sees a partial file.

## [0.1.16] - 2026-11-12

### Added

- None.

### Changed

- Made `/remote forget` and `remote(action="forget")` clear the remembered SSH route along with the cached credentials, so a subsequent no-argument `/remote` in the same session no longer reconnects to a forgotten host; the saved endpoint itself stays in the configuration and can be selected again with `/remote use` (#13).
- Stopped defaulting the active endpoint to the first saved entry when none is explicitly set; the active endpoint is now set only by connecting or `/remote use`. A never-connected saved endpoint no longer initialises the remembered route in unrelated sessions, and a bare `/remote` prompts for a command instead of auto-selecting the first saved endpoint (#13).

### Fixed

- Limited the SSH command, remote directory, and reconnect hint in the `<ssh_remote_connection>` system prompt section and in the `remote` tool's connection results to an active connection; while disconnected with a remembered route, the prompt section carries only the one-line disconnected status, so unrelated sessions no longer advertise a saved host's command and cause the model to connect to it unprompted. `/remote status` still shows the remembered route and how to reconnect (#13).
- Re-establishing a route now restarts the port forwards recorded for it instead of silently dropping them, and forwards closed with `unforward` are no longer restarted afterwards. A local port that is already taken is now reported as a warning while the connection and the remaining forwards still come up, and only the forwards that actually restarted are recorded for later reconnects.
- Made remote commands honor the tool-call abort signal — both `remote`'s `exec` action and the shell tool routed to the remote — so a caller's stop request returns immediately instead of hanging until the command finishes, including while the exec channel is opening or the connection is being re-established.
- Stopped `before_agent_start` from failing on hosts that start the agent without structured prompt options, including omp's legacy Pi shim, which reported `undefined is not an object (evaluating 'event.systemPromptOptions.sections')` on every turn. Those hosts now receive the connection, workspace, and server-memory sections as tagged blocks appended to the rendered system prompt.
- Forwarded Pi's tool-call context through the `bash`, `read`, `write`, and `edit` overrides (#12). Local commands again receive `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, and `PI_REASONING_LEVEL` as with Pi's built-in tools, local file tools resolve relative paths against the session directory, and remote image reads honor the current model's image limits. Remote routes still map paths from the local workspace, and remote commands do not receive these variables.

## [0.1.15] - 2026-10-11

### Added

- Added per-host `~/.ssh/config` resolution for host aliases/patterns, connection settings, identity files/agent, and ProxyJump, with independent configuration for every hop.
- Added default Ed25519, ECDSA, and RSA private-key discovery for destinations and jump hosts without requiring OpenSSH.

### Changed

- Try SSH agent and configured/default private keys before cached or prompted passwords; explicit destination `-i` remains exclusive.
- Separated SSH configuration, authentication, and connection handling into focused TypeScript modules, with UI-independent credential prompting.
- Kept connection-result UI to a fixed one-line summary, with full connection details available to the agent and through `/remote status`; jump connections include a compact `via` label.

### Fixed

- Suppressed `/remote` autocomplete while the cursor has non-whitespace command text after it, so Enter runs the existing command instead of inserting a duplicate completion.
- Prevent `this.child.invalidate is not a function` crashes when Pi invalidates connection-result summaries, including historical results in resumed sessions, while preserving their fixed one-line display.
- Avoid unnecessary password prompts on jump routes when a usable local default or configured private key is available.
- Exposed the complete SSH command in agent context, connection/status/disconnect results, and connection failures instead of identifying jump-relative targets only by host and port.
- Retained the saved SSH command and last remote directory after disconnect and session reload, allowing an explicit no-argument reconnect to rebuild the same route without automatically reconnecting a disconnected session.
- Included the attempted SSH hop in connection-setup errors.

## [0.1.14] - 2026-09-28

### Added

- Added `-J` and `-o ProxyJump=...` support for single and multi-hop SSH connections, with per-hop host-key verification and authentication, route-preserving reconnects, and full-chain cleanup.
- Added Pi argument completion for `/remote` subcommands, saved endpoints, config keys, and exec flags, including preserving already-entered `/remote exec` options while completing later flags.

### Changed

- Removed automatic trailing spaces from `/remote` subcommand completions, leaving users to type the separator before entering the next argument.
- Updated both README command examples and tables to use the canonical `/remote disconnect` command.

### Fixed

- Made bare `/remote` connect to the endpoint selected by `/remote use` instead of prompting again for an SSH command.
- Stopped suggesting already-complete `/remote` arguments so Enter submits the command instead of accepting a redundant completion, including when the cursor is immediately after `ssh` before the connection arguments.
- Preserved Pi's configured `shellPath` and `shellCommandPrefix` for local agent Bash commands, including after returning from SSH, and refreshed them when the session starts or reloads.
- Rendered each `remote` tool action and its command or primary argument in the tool-call header instead of showing only the tool name, while omitting supplementary cwd, timeout, and endpoint context.
- Made the active SSH directory and transparent `read`, `write`, `edit`, and `bash` routing explicit through structured prompt state and ordinary tool descriptions, instead of relying on an exact-text system-prompt replacement.

## [0.1.13] - 2026-09-18

### Added

- None.

### Changed

- Increased the SSH handshake timeout to 30 seconds for slower remote connections.

### Fixed

- Stored SSH config, known hosts, and server memory in Pi's agent directory (`~/.pi/agent`, or `PI_CODING_AGENT_DIR`) instead of falling back to the current working directory when `HOME` is unset, which mainly affected Windows.
- Expanded `ssh -i ~/...` identity paths with the user home directory from `os.homedir()`, so private keys resolve on Windows.
- Fell back to the remote login directory with a warning when a saved remote working directory is unavailable, instead of failing the SSH connection.

## [0.1.12] - 2026-08-25

### Added

- None.

### Changed

- Simplified the server-memory documentation to focus on adding, listing, updating, and deleting entries without exposing implementation details.

### Fixed

- Prevented follow-up SSH client errors during a connection loss before handshake from becoming an uncaught exception that exits Pi.

## [0.1.11] - 2026-08-16

### Added

- Added per-`user@host` server-memory JSON files with stable `id` and `content` entries, plus automatic migration from legacy string memories.
- Added a local-path exception so Pi's normal `read`, `edit`, and `write` tools can manage the active server's memory file while other operations remain routed over SSH.
- Added `/remote memory` to display the current server's memory entries, IDs, and JSON file path.

### Changed

- Replaced agent-side append/clear memory mutations with prompt-guided entry-level CRUD on the JSON file. Deletion instructions now require an explicit user request, an exact entry ID, and preservation of unrelated entries.
- Removed `/remote config memory`; the dedicated `/remote memory` command now handles display, while the `remote` tool's `memory` action locates and inspects the JSON file.

### Fixed

- None.

## [0.1.10] - 2026-08-16

### Added

- None.

### Changed

- None.

### Fixed

- Prevented the agent-facing `memory` action from clearing or replacing server memory accidentally: omission now inspects the saved memory, non-empty text appends idempotently, empty text is rejected, and clearing requires an explicit `--clear` value.

## [0.1.9] - 2026-08-12

### Added

- None.

### Changed

- Removed the redundant `SSH remote` prefix from footer status labels.

### Fixed

- Kept injected server memory as a single stable context prefix so tool continuations do not repeatedly move it to the end of the conversation or invalidate cached provider context.

## [0.1.8] - 2026-08-10

### Added

- Added explicit private-key authentication through `ssh -i KEY`, including passphrase-protected keys and in-memory passphrase caching for reconnects.

### Changed

- Renamed the agent-facing `ssh_remote_control` tool to the shorter `remote` name, matching the `/remote` command.
- Server memory is now keyed by `user@host` and shared across SSH ports; existing endpoint memories are migrated automatically.
- `/remote forget` now clears cached private-key passphrases as well as passwords.

### Fixed

- None.

## [0.1.7] - 2026-08-05

### Added

- Added non-secret, session-scoped SSH workspace state for endpoint, remote directory, tool-routing mode, and port forwards.

### Changed

- `/new` now inherits the active SSH workspace, forks and clones retain their source workspace, and `/resume` restores the selected historical session's recorded workspace.
- Session changes close the previous transport cleanly and reconnect the target workspace without storing passwords or other credentials in session files.

### Fixed

- None.

## [0.1.6] - 2026-08-05

### Added

- Added configurable line and byte budgets for remote reads, remote commands, and aggregate per-turn tool output.
- Added bounded range reads for remote text files with normal `offset` and `limit` continuation.

### Changed

- Remote text reads now default to 400 lines or 16 KB, remote command results default to the last 200 lines or 8 KB, and each agent turn defaults to a shared 32 KB remote output budget.
- Remote command output now streams through bounded buffers, with complete oversized stdout written to a permission-restricted local temporary file.
- Collapsed command previews are now limited to at most 50 visual lines and remain independent from model-facing output.
- Moved the complete release history into this changelog and kept concise release indexes in the English and Chinese READMEs.

### Fixed

- Fixed remote text reads downloading complete files over SFTP before applying line and byte limits.
- Fixed `ssh_remote_control exec` accumulating complete stdout in memory before truncation.

## [0.1.5] - 2026-08-04

### Added

- Added persistent, endpoint-specific server memory through `/remote config memory TEXT` and the `ssh_remote_control` `memory` action.
- Added automatic injection of that memory into every model request while the matching endpoint is the active remote workspace.

### Changed

- Server memory is removed from subsequent model requests when remote tool routing is disabled, including disconnect and tunnel-only mode.
- `/remote config` now shows the memory stored for each endpoint.

### Fixed

- None.

## [0.1.4] - 2026-07-31

### Added

- Added persistent endpoint notes through `/remote config note TEXT` and the `ssh_remote_control` `note` action.
- Added per-command timeout overrides through `/remote exec --timeout SECONDS` and the tool's `timeout` parameter.

### Changed

- Remote commands now default to a 30-second timeout and endpoint notes appear in status, connection, reconnection, and footer labels.
- Expanded the documentation around agent-first workflows, multi-server operation, background jobs, and tunnel mode.

### Fixed

- Fixed remote commands that could run without a deadline by enforcing GNU `timeout` remotely and a local fallback timer.
- Fixed timeout reporting for processes terminated with timeout-related exit codes 124 and 137.

## [0.1.3] - 2026-07-24

### Added

- Added configurable collapsed command previews with `/remote config display-lines N`, `/remote exec --lines N`, and the tool's `displayLines` parameter.
- Added expandable custom rendering for remote command results.

### Changed

- Remote command previews default to the last five visual lines while model-facing output remains limited to 2,000 lines or 50 KB.
- Oversized complete output is saved to a permission-restricted local temporary file.

### Fixed

- Fixed `/remote exec` truncating its notification to an arbitrary 4,000 characters without preserving or identifying the full output.

## [0.1.2] - 2026-07-24

### Added

- None.

### Changed

- Republished the 0.1.1 runtime as 0.1.2 to align npm package version metadata; there were no runtime code changes.

### Fixed

- None.

## [0.1.1] - 2026-07-24

### Added

- Added the shorter `/remote ssh USER@HOST [-p PORT]` connection command.

### Changed

- `/remote ssh` now saves, selects, and immediately connects to the endpoint instead of only storing it.

### Fixed

- Fixed help and error text that still instructed users to run the obsolete `/remote config ssh ssh ...` form.

## [0.1.0] - 2026-07-24

### Added

- Initial release with persistent multi-endpoint SSH workspaces and remote working directories.
- Added transparent routing for Pi's `read`, `write`, `edit`, `bash`, and user shell operations.
- Added SSH-agent/password authentication, interactive host-key verification, automatic reconnection, SFTP file access, bounded command output, and local TCP forwarding.

### Changed

- None.

### Fixed

- None.

[Unreleased]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.16...HEAD
[0.1.16]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.15...v0.1.16
[0.1.15]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.14...v0.1.15
[0.1.14]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.13...v0.1.14
[0.1.13]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.12...v0.1.13
[0.1.12]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.11...v0.1.12
[0.1.11]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.10...v0.1.11
[0.1.10]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.9...v0.1.10
[0.1.9]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/petrichor20211/pi-ssh-remote/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/petrichor20211/pi-ssh-remote/releases/tag/v0.1.4
[0.1.3]: https://www.npmjs.com/package/pi-ssh-remote/v/0.1.3
[0.1.2]: https://www.npmjs.com/package/pi-ssh-remote/v/0.1.2
[0.1.1]: https://www.npmjs.com/package/pi-ssh-remote/v/0.1.1
[0.1.0]: https://www.npmjs.com/package/pi-ssh-remote/v/0.1.0
