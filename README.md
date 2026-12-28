<!--
Agent-first English documentation for pi-ssh-remote. It explains the extension's design, transparent tool routing, persistent workspace model, safety boundaries, compelling workflows, commands, and installation requirements.
-->

# pi-ssh-remote

**SSH designed for agents—not just for terminals.**

[中文文档](README.zh-CN.md) · [Community](https://linux.do/)

`pi-ssh-remote` keeps a catalog of named **remote projects** and lets Pi focus on one. While a remote project has the focus, the agent keeps using its normal `read`, `write`, `edit`, `bash`, `grep`, `find`, and `ls` tools, but they run on that server. There is no need to wrap every action in `ssh ...`, copy files back and forth, or make the model reason about two unrelated shells.

```text
You: Connect to befaq-prod, find why the latest deploy failed, fix it on
     the server, and tell me what you changed.

Pi:  remote connect befaq-prod → reads logs → edits remote files →
     runs the tests on the server
```

## Designed for agent workflows

### Named remote projects, shared by every session

A remote project is a name plus an SSH command and a working directory, for example `befaq-prod` = `ssh befaq-prod` in `/opt/wifaq-production`, with an optional note, guard label, local checkout path, and port forwards. Projects are global: they are not tied to the folder Pi runs in, and they appear in every session. The agent finds them with `remote list` and connects by exact name; you manage them with `/remote add`, `/remote edit`, and `/remote remove`.

### Focus decides where tools run

Each session keeps an ordered list of the projects it has used and a **focus**: `local` or one of those projects. While a remote project has the focus, Pi's file tools, shell tool, and `!` user shell commands are transparently routed over SSH. Switching is explicit (`/remote focus NAME|local`), so the agent can compare two servers or hop back to the local checkout without reconnecting. If the focused project loses its connection and cannot reconnect, routed tools fail with a clear error; they never silently fall back to the local machine.

### Act on several projects in one turn

`read`, `write`, `edit`, `bash`, `grep`, `find`, and `ls` take an optional `target`: `"local"` or the name of a project connected in this session. Without it they follow the focus. The agent can therefore compare `prod` and `staging`, or copy a snippet from a remote project into the local checkout, without switching focus back and forth. Connect a project without taking the focus with `remote(action="connect", name="staging", focus=false)`. A target that is saved but not connected, or unknown, fails with a message saying how to connect it (or which projects are connected); a target never silently falls back to local. Each call header shows where it ran as a `[project]` prefix (nothing for local), and calls to different projects use their own pooled connections and session directories.

Relative paths resolve against the target's session directory, and absolute paths are used as given: an absolute path under the local folder is no longer rewritten onto the remote (on Windows hosts, paths under the local folder are still mapped to the remote directory). A project's memory file is always read and edited locally, whichever project a call targets.

### Changes you make are visible to the agent

When the remote state changes without the agent's own `remote` tool call (you run `/remote connect`, `focus`, `disconnect`, `forget`, `cd`, `edit`, `remove`, or `ssh`; a dropped connection is re-established or cannot be), a one-line note such as `[remote] User switched focus to local. Focus: local.` is added to the conversation. It never starts a turn, rapid changes are merged into one note, and nothing is added when a session starts or resumes.

### Agent control plane, human control plane

The extension exposes `remote` for the agent and `/remote` for the user. You can ask Pi to connect, switch focus, change directory, run a command, create a tunnel, or return to local work in natural language, and still take direct control whenever you want.

### Resilient and bounded by default

Projects on the same host share one SSH connection. A dropped connection is re-established automatically while any connected project uses it. Sessions remember their project list: `/resume` restores it with every project disconnected and the focus on local (it never connects on its own), while `/reload`, `/new`, and forks reconnect the projects that were connected in the interactive TUI. Remote commands have a 30-second default timeout. Remote text reads fetch focused ranges instead of downloading complete files, command output is streamed through bounded buffers, and a 32 KB per-turn budget prevents parallel tools from flooding model context. Complete oversized command output is preserved in a permission-restricted temporary file.

### Hybrid local/remote workflows

Port forwards attach to a project's connection without changing the focus. This is useful when the backend runs on a GPU server but the client, browser automation, or integration code lives locally.

## Why not just run `ssh` in Bash?

| Plain SSH command | `pi-ssh-remote` |
|---|---|
| Each tool call must wrap or reconstruct SSH | All agent file and shell tools route automatically |
| Working directory is easy to lose between calls | Remote cwd is persistent and visible |
| The model must track whether it is local or remote | Pi's prompt and footer identify the active workspace |
| Disconnects break the workflow | Active-session connections automatically reconnect |
| Tunneling and remote editing are separate setups | Workspace routing and port forwarding share one control plane |
| Large output can flood context | Preview and model-output limits are built in |

## Install

```bash
pi install npm:pi-ssh-remote
```

Requires Node.js 20+. The remote server must provide Bash, SFTP, and GNU `timeout`.

## Quick start

```text
/remote add gpu-box "ssh -p 2202 root@gpu-box.example.com" /srv/project H100 training server
/remote connect gpu-box
/remote cd /srv/train
/remote status
```

`/remote add NAME SSH CWD [NOTE...]` saves a project (quote a full ssh command, or pass a bare target such as `tanim@islam30902` or an `~/.ssh/config` alias). `/remote connect gpu-box` connects and focuses it. From this point, normal Pi operations target the remote server. The footer shows the focus first, then other projects used in the session (`●` connected, `○` disconnected):

```text
gpu-box:/srv/train  ● befaq-prod  ○ staging
```

Switch tools back to this machine, or to another project, with:

```text
/remote focus local
/remote focus befaq-prod
```

`/remote ssh root@host -p 22` is a quick path: it finds or creates a project for that command (named after the alias or `user-host`, with cwd `~`) and connects.

### Project instructions

Pi loads `AGENTS.md` and `CLAUDE.md` only from the local folder tree, so a remote project's own instructions would never reach the model. While the focus is a connected remote project, this extension loads them from the remote and adds them to the system prompt, next to the local ones:

- **Discovery** walks each directory from the project's current directory up to `/` using the shared groups: the first existing regular file in each of `AGENTS.override.md` / `AGENTS.md` / `AGENTS.MD`, `CLAUDE.md` / `CLAUDE.MD`, and `GEMINI.md` / `GEMINI.MD` is included, outermost directory first (groups stay in order within each directory, and `AGENTS.override.md` shadows only the `AGENTS` group). Pi's git-worktree shadowing rule is not reproduced.
- **Limits**: 32 KB per file and 64 KB in total (the nearest directories are kept first). A file cut by a limit ends with `[truncated: N of M bytes; read the file for the rest]`. A UTF-8 byte order mark is removed.
- **Labels**: remote files appear as `ssh://<project>/<absolute remote path>`, so the model can tell them from local files.
- **Refresh**: the files are fetched in one round trip when you connect, focus a project, change its directory (`/remote cd`, `chdir`), or after an automatic reconnect. Before an agent run, a copy older than 5 minutes is refreshed first, waiting at most 5 seconds; if the remote does not answer, the previous copy is used.
- **Visibility**: when the agent runs `remote` with `connect` or `focus` (or a `chdir` that changes the applicable files), the result lists the instructions and the project memory it just received, so they are in the transcript at the moment of the switch. The `/remote connect` and `/remote focus` commands print a one-line summary instead (`Loaded 2 instruction files and 1 memory entry for NAME`). `/remote status` lists the loaded files and the memory entry count.

### Project memory

Tell Pi what to remember for the focused project:

```text
Remember for this project: use /opt/conda/bin/python and never stop shared jobs.
```

List saved entries and their IDs:

```text
/remote memory [NAME]
```

Each project has its own file at `~/.pi/agent/ssh-remote-memories/projects/NAME.json`. While a remote project is focused and connected, its memory entries are part of the system prompt (the `ssh_remote_project_memory` section, together with the short instructions for editing the file), and only that project's memory is applied. Pi edits the file with its normal local tools. Use an ID to update or delete an entry:

```text
Update memory deploy-command to use /opt/deploy/v2/run.sh.
Delete memory obsolete-proxy-rule.
```

Deletion only happens when you explicitly request it. Removing a project keeps its memory file.

### How connecting works

`ssh-remote` uses your OpenSSH: a project connects whenever `ssh <its destination>` connects from your terminal (same `~/.ssh/config`, `known_hosts`, keys, agent and jump hosts). When ssh needs to ask you something (trust a new host, a password, a key passphrase), pi asks in its own UI; where it cannot ask, the connect stops with an error that says what is needed. One login is shared by every pi session, and by Claude Code sessions that use [cc-ssh-remote](https://github.com/arbitropy/cc-ssh-remote), until it has been idle for 4 hours (environment variable `SSH_REMOTE_LOGIN_IDLE`).

- **Requirements:** OpenSSH 8.4 or newer (`ssh` on `PATH`); Linux or macOS (Windows through WSL).
- **Settings:** `SSH_REMOTE_LOGIN_IDLE` (for example `30m`; default `4h`), `SSH_REMOTE_DESKTOP_PROMPTS=false` (never open a desktop dialog) and `SSH_REMOTE_SSH_CONFIG` (an ssh config file passed with `-F` instead of `~/.ssh/config`; OpenSSH ignores `$HOME` for its config).
- **Logins:** `/remote forget` ends the login of a project's host. The `ssh-remote login` and `ssh-remote logout` commands of cc-ssh-remote log in from a terminal and end shared logins, including the ones pi uses.
- **The project's ssh field** takes only `-p`, `-l`, `-i`, `-J` (and `-o ProxyJump=...`); anything else belongs in `~/.ssh/config`. Identity paths are absolute or start with `~/`.
- Hosts trusted in the old `ssh-remote-known-hosts.json` are accepted automatically once (OpenSSH then records them in `known_hosts`).

```text
/remote ssh -i ~/.ssh/id_ed25519 root@gpu-box.example.com -p 2202
```

### Jump hosts (ProxyJump)

Connect through one or more jump hosts without opening a local SSH tunnel:

```text
/remote ssh -J bastion@gateway.example.com:2222 developer@dev.internal
/remote ssh -J bastion@gateway.example.com,relay@relay.internal developer@dev.internal
/remote ssh -o ProxyJump=bastion@gateway.example.com developer@dev.internal
```

OpenSSH makes each hop's host-key check and authentication itself, so every hop's prompts are answered like the destination's. `-i` is passed to ssh for the destination as given. Use brackets for IPv6 jump addresses, for example `user@[2001:db8::1]:2222`.

Reconnects log in through the same route again. Disconnect ends this session's use of the host only; the shared login stays up for other sessions until it has been idle, and `/remote forget` ends it. Jump servers must allow TCP forwarding to the next host. OpenSSH never falls back to a direct connection if a jump fails.

## Examples

### 1. Let the agent investigate and repair a remote failure

```text
Connect to befaq-prod and work in /opt/app. Inspect the failed deployment,
trace the error through the logs and source, make the smallest safe fix,
run the relevant tests, and show me the diff.
```

The agent calls `remote list`, then `remote connect befaq-prod`. Subsequent reads, searches, edits, and tests are ordinary Pi tool calls routed to the server.

### 2. Launch a long GPU job without blocking the agent

```text
On the focused remote project, validate the training command first. Then launch
it with nohup in the background, redirect stdout and stderr from process start,
and report the PID, output directory, and log path. Verify that the process is
still alive and that the log has started.
```

The default foreground timeout prevents an accidental long-running command from occupying the agent indefinitely, while an explicitly backgrounded job continues on the server.

### 3. Keep several machines understandable

```text
/remote add train "ssh root@10.0.0.21" /srv/train 8xH100 training
/remote add staging "ssh -p 2222 ubuntu@staging.example.com" /opt/service staging API
/remote edit staging guard=readonly local=/home/me/service
/remote list
/remote connect train
/remote connect staging
/remote focus train
```

Projects are saved globally, so every session sees them. Both stay connected; `/remote focus` moves the tools between them.

### 4. Expose a remote service while editing locally

```text
/remote edit train forwards="7860:127.0.0.1:7860"
/remote connect train
/remote forward
/remote focus local
```

`/remote forward` starts the focused project's saved `forwards` (or the mappings you pass). Forwards belong to the project's connection and never change the focus, so after `/remote focus local` `localhost:7860` still reaches the service on the SSH server while Pi's file and shell tools work on the local repository. Disconnecting the project, or `/remote unforward`, stops them.

### 5. Ask Pi directly

```text
Connect to the staging project, switch to /srv/api, and inspect its Git status.
```

```text
Save a project named prod-readonly for ssh deploy@prod.example.com in /srv/api
with the note "production, read-only", then focus it.
```

```text
Forward the remote service on port 8000 to localhost:8000, but keep my coding
tools on the local repository.
```

## Command reference

| Command | Purpose |
|---|---|
| `/remote` / `/remote list` | List saved projects (name, ssh, cwd, state, note) and the current focus, as copyable text |
| `/remote add NAME SSH CWD [NOTE...]` | Save a project (probing login and directory; refuses a missing directory); quote a full ssh command or pass a bare target |
| `/remote edit NAME key=value...` | Change `ssh`, `cwd`, `note`, `guard`, `local`, or `forwards` (probes when `ssh`/`cwd` changes while disconnected; refuses a missing directory); `key=` clears an optional field. A value runs until the next `key=`, so `note=Staging server` needs no quotes |
| `/remote remove NAME` | Delete a saved project (its memory file is kept) |
| `/remote connect NAME` | Connect a project (exact name) and focus it (the agent's `connect` also accepts `focus=false`) |
| `/remote focus NAME\|local` | Send tools to a session project or back to local; a disconnected session project is reconnected |
| `/remote disconnect [NAME]` | Disconnect a project (default: the focused one); focus returns to local if it was focused |
| `/remote status` | Show the focus, the session's projects, the focused project's loaded instruction files and memory entry count, and a [Git block](#where-is-the-work-git-status-and-copy) for local and every connected project |
| `/remote copy FROM TO [--overwrite]` | Copy one file (max 50 MB) between `local:PATH` and/or connected `PROJECT:PATH`; not guarded (see [Copying files](#where-is-the-work-git-status-and-copy)) |
| `/remote memory [NAME]` | Show a project's memory entries, IDs, and file |
| `/remote cd PATH` | Change the focused project's working directory for this session |
| `/remote exec [--on NAME] [--timeout S] [--lines N] COMMAND` | Run one command in the focused project, or in session project `NAME` |
| `/remote forward [MAPPING...]` | Forward local ports to the focused project's network (default: its saved `forwards`) |
| `/remote unforward` | Stop extension-managed forwards (the focused project's, or all when the focus is local) |
| `/remote forget [NAME]` | Disconnect and end the project's shared login (every session using the host has to log in again) |
| `/remote ssh ARGS...` | Quick path: find or create a project for `ssh ARGS...` (cwd `~`) and connect |
| `/remote config` | Show output limits, display lines, and the config path |
| `/remote config display-lines 10` | Set default collapsed preview lines (maximum 50) |
| `/remote config read-max-lines 400` / `read-max-bytes 16384` | Set the remote read budgets |
| `/remote config exec-max-lines 200` / `exec-max-bytes 8192` | Set the remote command budgets |
| `/remote config turn-max-bytes 32768` | Set the aggregate per-turn remote output budget |

Project names use lowercase letters, digits, `.`, `_`, and `-` (up to 64 characters, starting with a letter or digit); `local` is reserved. `guard` (`readonly` or `confirm`) and `local` (a local checkout path) are recorded and shown to the agent and in listings; `guard` is enforced for the agent's tool calls (see [Guards](#guards)); `local` is where `/remote status` looks for the matching local repository (see below).

### The `remote` tool

The agent uses one tool with these actions: `list`, `add`, `edit`, `remove`, `connect`, `disconnect`, `focus`, `status`, `chdir`, `memory`, `forward`, `unforward`, `forget`, and `copy`. `add` probes login and directory (refusing a missing directory without saving), saves, and auto-connects when reachable (respecting `focus=false`). `edit` probes when `ssh` or `cwd` changes while disconnected and refuses a missing directory. `connect` needs the exact project name (an unknown name returns a short list of similar saved projects) and takes `focus=false` to connect without changing the focus. Commands run through `bash` (with optional `target` for another project, and optional `stdin_file` to stream a local file into a remote command's stdin); the former `exec` action is gone. `remove` is only for explicit user requests. Passwords and key passphrases are never accepted as arguments.

### Where is the work? Git status and copy

`/remote status` (and `remote(action="status")`) ends with a **Git** block for the local folder Pi runs in and every *connected* project whose directory is inside a git repository. It is read-only (no fetch; `git status` does not touch the index) and costs one short command per project, run in parallel with a 10-second limit:

```text
Git:
- local: main 4a5483d "Fix payment timeout"; clean; ahead 1 of origin/main; github.com/acme/api
- staging: main 9897131 "Raise GATEWAY_TIMEOUT to 20s"; 2 dirty; in sync with origin/main; github.com/acme/api
- prod: git: unavailable (not a git repository)
  staging: 1 behind local (main 4a5483d)
```

Each line shows the branch (or `detached`), the short HEAD and subject, the number of uncommitted entries, ahead/behind versus the upstream, and the normalized origin (`git@host:org/repo.git`, `ssh://git@host/org/repo`, and `https://host/org/repo` all read `host/org/repo`; credentials are never shown). Entries with the same origin form a group, and each remote entry in a group with a local repository gets one comparison line: `same commit as local`, `N behind local`, `N ahead of local`, `N ahead, M behind local`, or `HEAD abc1234 not in local repo (git fetch?)` when that commit is unknown locally. Without a local repository in the group, remote entries are only compared with each other (same or different commit). A project's `local` path (`/remote edit NAME local=~/src/app`) is used as its local comparison repository instead of the local folder Pi runs in; it appears as `local:NAME`. A project that is not a repository, a missing `git`, or a timeout gives that entry a `git: unavailable (...)` line and never fails the status. The local folder is omitted when it is not a repository.

**Copying files.** `/remote copy FROM TO [--overwrite]` and the tool's `copy` action (`from`, `to`, `overwrite`) move one regular file between the local machine and/or connected projects, where each side is `local:PATH` or `PROJECT:PATH`. Relative paths resolve against that side's working directory (the project's session directory, or the local folder Pi runs in) and `~` means that side's home. The file is streamed through a temporary sibling that is renamed into place, so an interrupted or aborted copy never leaves a partial target; remote-to-remote copies relay through this machine. An existing destination is refused unless `--overwrite`/`overwrite=true`, directories are refused (use `bash` with `tar`), and files above 50 MB are refused. The agent's `copy` follows the **destination** project's [guard](#guards) like a `write`; the source's guard does not matter, local destinations are unguarded, and your own `/remote copy` is never guarded, like `!`.

### Guards

A project's `guard` (set with `/remote edit NAME guard=readonly|confirm`; `guard=` clears it) limits what the **agent's** tool calls may do on that project. It applies to `write`, `edit`, and `bash` calls that run on the project, whether they follow the focus or use `target`, and to the agent's `copy` into the project; `read`, `grep`, `find`, and `ls` are always allowed. Local calls and projects without a guard are unchanged, and the commands you type yourself (`!` and `/remote exec`) are never guarded.

| Guard | `write` / `edit` | `bash` |
|---|---|---|
| `confirm` | ask you for every call (also for `copy` into the project) | ask you for every call |
| `readonly` | blocked, with no prompt, also for `copy` into the project; the agent is told to ask you or to relax the guard | runs without asking only when the command is provably read-only; otherwise it asks you |

The confirmation dialog is titled `<project> (guard: <guard>)` and shows the tool with the exact command, the path and size of a write, the path and a short summary of an edit, or the source, destination, and size of a copy. For `readonly`, it also names the first part of the command that was not recognized as read-only. If you decline, the dialog times out (30 seconds on RPC and other non-TUI hosts), or the agent is aborted while the dialog is open, the call fails with an error and nothing runs on the remote; the agent is told not to retry. When the session has no UI (for example print mode), calls that need confirmation are denied with an error saying so. Parallel calls are asked one at a time.

The read-only classifier is a conservative allowlist, not a shell interpreter: when in doubt it answers "not read-only" and you are asked. A command is accepted only if every part of it (split on `|`, `||`, `&&`, `;`, and newlines) is a known read-only program with no dangerous flags, for example `cat`, `grep`, `ls`, `find` (without `-delete`/`-exec`), `sed` without `-i` or write/execute commands, `awk` without output redirection or `system()`, `git status|log|diff|show|branch` (listing only), `docker ps|logs|inspect`, `docker compose ps|logs`, `kubectl get|describe|logs`, `systemctl status|show|is-active`, `journalctl`, `curl` without a body, upload, output file, or a method other than GET/HEAD, and `ps`, `df`, `free`, `ss`, `ip addr`. A leading `sudo -n [-u USER]`, `env`, `nice`, `timeout N`, or `time` is looked through. Output redirection (other than to `/dev/null` or `2>&1`), command or process substitution, backticks, background jobs, subshells, `eval`/`exec`/`source`, `xargs`, `tee`, interpreters, and database clients (`psql`, `mysql`, `redis-cli`) are never accepted.

Guards are a best-effort safety net against agent mistakes, **not a security boundary**: a command can be dangerous in ways no classifier sees (a script that writes files, an alias on the remote, a flag the list does not know). For real protection use a remote account whose permissions enforce it, for example a read-only SSH user for production.

### Slash-command completion

`/remote` supports Pi argument completion. Try `/remote sta` to complete `status`, or `/remote connect ` to choose from saved project names.

## Persistence, output, and security

Remote projects are stored locally in:

```text
~/.pi/agent/ssh-remote-config.json
```

```json
{
  "version": 2,
  "projects": {
    "befaq-prod": {
      "ssh": "ssh befaq-prod",
      "cwd": "/opt/wifaq-production",
      "note": "Production",
      "guard": "readonly",
      "local": "/home/me/wifaqdrf",
      "forwards": ["8080:127.0.0.1:80"]
    }
  },
  "displayLines": 5
}
```

`ssh` and `cwd` are required (`cwd` may be `~`); the other project fields are optional. The same file holds the preview setting and model-output budgets. Each Pi session also stores non-secret metadata (the focus and the session's projects with their current directories), so `/resume` can list them; it never reconnects by itself. Private key contents, passwords, and key passphrases are **never written to this file**. Private keys are read locally only when connecting; prompted passwords and passphrases remain only in process memory.

**Upgrading from 0.1.x:** the first start rewrites the old endpoint-based file in this shape. The original is copied to `ssh-remote-config.v1.backup.json` (only if that backup does not exist yet), each endpoint becomes one project named after its ssh alias (`ssh befaq-prod` becomes `befaq-prod`) or `user-host`, the active endpoint is dropped, and per-host memory is copied into `ssh-remote-memories/projects/NAME.json` (old files are left in place). A file that cannot be parsed is never overwritten.

By default, remote text reads return at most 400 lines or 16 KB, remote command results return the last 200 lines or 8 KB, and all remote tools in one agent turn share a 32 KB output budget. Text reads support `offset`/`limit` continuation without downloading the complete remote file. Oversized command output is streamed to a permission-restricted temporary local file rather than accumulated in memory. Configured limits may be raised only to the extension's hard safety ceilings. Preview-line settings affect only the collapsed UI and never increase model output.

## Current SSH scope

Connections use the system OpenSSH client with a shared ControlMaster login per host in `$XDG_RUNTIME_DIR/ssh-remote` (else `/tmp/ssh-remote-<uid>`, mode 0700). Each command, SFTP session and port forward is a short `ssh` process on that login (about 50 ms, no new authentication). Command options are `-p`, `-l`, `-i`, `-J`, and `-o ProxyJump=...` (including comma-separated jump chains).

`~/.ssh/config` is read by OpenSSH itself (`ssh -G` resolves the host, user, port and jump chain), so `Match`, `Include`, `ProxyCommand`, `IdentityFile`, `IdentityAgent`, `IdentitiesOnly` and the rest work as in a terminal. Command-line options take precedence. For example:

```sshconfig
Host gateway
    HostName gateway.example.com
    User bastion
    IdentityFile ~/.ssh/gateway_key

Host work
    HostName dev.internal
    User developer
    ProxyJump gateway
    IdentityFile ~/.ssh/work_key
```

Connect with `/remote ssh work`. Without `IdentityFile`, OpenSSH tries its default keys and the agent on each host, exactly as `ssh -J ...` does in a terminal.

## Sibling hosts and shared core

The Claude Code plugin lives in https://github.com/arbitropy/cc-ssh-remote and the Antigravity/MCP host in https://github.com/arbitropy/agy-ssh-remote. They share this extension's project catalog, project memory, and shared logins.

The code that does not depend on Pi (the OpenSSH transport with shared logins, project catalog, session runtime, remote file/shell operations, guards, search, copy, git status, memory, instructions, and shared paths) lives in [ssh-remote-core](https://github.com/arbitropy/ssh-remote-core).

## Releases

Latest release: [v0.1.16](https://github.com/petrichor20211/pi-ssh-remote/releases/tag/v0.1.16)

| Version | Date | Highlights |
|---|---|---|
| [0.1.16](CHANGELOG.md#0116---2026-11-12) | 2026-11-12 | Disconnected sessions no longer advertise the saved SSH route, remote commands honor abort signals, and hosts without structured prompt options are supported |
| [0.1.15](CHANGELOG.md#0115---2026-10-11) | 2026-10-11 | Per-host SSH config and default-key discovery, route-preserving reconnects, and UI/autocomplete fixes |
| [0.1.14](CHANGELOG.md#0114---2026-09-28) | 2026-09-28 | ProxyJump connections, `/remote` argument completion, and clearer SSH tool routing |
| [0.1.13](CHANGELOG.md#0113---2026-09-18) | 2026-09-18 | Graceful working-directory fallback, longer SSH handshakes, and Windows path fixes |

See [CHANGELOG.md](CHANGELOG.md) for the complete release history, including additions, behavior changes, and bug fixes.

MIT licensed.

## Contributors

Thank you to all the people who have contributed to pi-ssh-remote!

<a href="https://github.com/petrichor20211/pi-ssh-remote/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=petrichor20211/pi-ssh-remote" alt="Contributors" />
</a>

Contributions are welcome: open an issue or a pull request on [GitHub](https://github.com/petrichor20211/pi-ssh-remote).
