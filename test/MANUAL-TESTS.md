# Manual release tests

Automated tests (`env -u CLAUDE_PID node --test test/*.test.mjs` against `test/harness/mock-env.sh up`) cover the transport, prompts, errors and tools on mock servers. This checklist covers what they cannot: real hosts, real dialogs and every interface Claude Code runs in. Run it before a release; every box in the "required" columns must pass.

## 0. Setup

1. Load the build under test in every interface: the plugin is read from its folder, so check out the release branch in the plugin's checkout, then restart sessions (terminal app: `/reload-plugins` or a new session; Paseo: start new agents).
2. `ssh -V` shows OpenSSH 8.4 or newer. On a Linux desktop `kdialog` or `zenity` exists (`command -v kdialog zenity`).
3. Test targets (use only harmless commands such as `hostname; pwd` on them):
   - **K**: a host you reach with an agent key, already in `known_hosts`.
   - **E**: a host whose key has a passphrase. Remove only that key from the agent before each E test: `ssh-add -d ~/.ssh/<key>`, then `ssh-remote logout <project>`.
   - **P**: a host that needs a password. Before each P test: `ssh-remote logout <project>`.
   - **U**: an unknown host without touching your real `known_hosts`: add to `~/.ssh/config`

     ```text
     Host u-test
       HostName <a host you trust>
       User <user>
       UserKnownHostsFile ~/.ssh/known_hosts_u_test
     ```

     Before each U test: `rm -f ~/.ssh/known_hosts_u_test; ssh-remote logout u-test`.
   - **N**: an unreachable host, for example `ssh nobody@203.0.113.1` (a documentation address).
4. Interfaces:
   - **TUI**: Claude Code in a desktop terminal.
   - **TUI-nd**: Claude Code with no display, as on a machine you reach over SSH: `env -u DISPLAY -u WAYLAND_DISPLAY claude`.
   - **-p**: headless, `claude -p "<prompt>" --allowedTools 'mcp__plugin_ssh-remote_ssh__*'`; run it once with the display (desktop dialogs) and once as `env -u DISPLAY -u WAYLAND_DISPLAY claude -p ...` (no display).
   - **Paseo**: an agent started from Paseo.
   - **Desktop app**: the Claude desktop app's Claude Code, if it loads plugins (check that the `ssh` tools are listed).
   - **pi** (optional until pi is re-pinned): pi with the extension from the same checkout.

In every test also watch for: the model never runs `ssh`, `scp` or `ssh-keyscan` in Bash, never edits ssh-remote or `~/.ssh` files, and relays the error's instruction to you.

## 1. Scenarios

Desktop = TUI, Paseo, -p with display, desktop app. No display = TUI-nd, -p without display.

| # | Do | Expected with a desktop | Expected without a display |
|---|----|-------------------------|----------------------------|
| 1 | "Add a remote project k-test: ssh <K>, directory <existing dir>" | One step: `Saved and connected k-test (...)` plus the project's instructions | Same |
| 2 | Add with a directory that does not exist | `Directory ... does not exist on ... (its home is ...)`, `Did you mean ...?` when `~/<name>` exists, `Not saved` | Same |
| 3 | Add `u-test` (U), accept the dialog | Yes/No dialog showing the SHA256 fingerprint; after Yes: connected, `~/.ssh/known_hosts_u_test` has the key | `Saved u-test. Connecting needs the user: ... Run ssh-remote login u-test in a terminal`; run it, answer `yes`, retry: connects with no prompt |
| 4 | U again (reset first), press No / close the dialog | `The host key for u-test was not accepted`; the model stops and tells you | (n/a) |
| 5 | U again, leave the dialog open for 2 minutes | `... timed out`; the call does not hang | (n/a) |
| 6 | Connect E (key removed from the agent) | Password-style dialog for the key's passphrase; connected; with `AddKeysToAgent yes` in your ssh config, `ssh-add -l` now lists the key | `ssh needs the passphrase for <key> and there is no desktop here to ask you. Run ssh-add <key> ...`; after `ssh-add`: connects |
| 7 | Connect P | Password dialog; connected | `P needs a password ... Run ssh-remote login P in a terminal; the login is then shared ...`; after login: connects |
| 8 | Right after 7, use P from a different interface (for example TUI, then Paseo) | No prompt: the shared login is reused | Same |
| 9 | `ssh-remote logout P`, then use P again in a running session | Asks again (dialog) | Login instruction again |
| 10 | Add N | `Saved ..., but could not reach it now: ... Check that the host is on and reachable.` (no login advice) | Same |
| 11 | Changed key: copy another host's line into `~/.ssh/known_hosts_u_test` under the `u-test` host name, connect u-test | `The host key of u-test has CHANGED ... Nothing was sent ...`; no option to override | Same |
| 12 | `remote forget` on P from the model ("forget P") | `Disconnected P and ended its shared login`; the next use in any session asks again | Same |
| 13 | Settings: turn the plugin option `desktop_prompts` off (or start Claude Code with `SSH_REMOTE_DESKTOP_PROMPTS=false`), connect U or P | No dialog; the no-display instruction instead | (n/a) |
| 14 | Long session: connect K, run a command, `/compact`, run again; `/mcp` reconnect, run again | Commands keep working; after the reconnect the result starts with `[remote] Reconnected k-test ... (used earlier in this conversation)` | Same |
| 15 | Paseo rewind or `claude --resume` of a conversation that used K and P | Both reconnect on first use with no prompt while the shared logins are alive | Same |
| 16 | Abort a long command (`sleep 300` on K, then Esc / stop) | The call stops at once; `pgrep -f "sleep 300"` on K (via a second command) shows nothing | Same |
| 17 | Copy a file from K to local and back (`remote copy`) | Works; speed similar to before | Same |
| 18 | Guards: set `guard=readonly` on k-test, ask the model to write a file there | Blocked without a prompt; a read-only `bash` runs | Same |
| 19 | Terminal CLI: `ssh-remote add t2 <U-style host> ~` in a terminal | ssh's own terminal prompts (host key, password), then `Saved and connected`-style output; `ssh-remote list` shows it | (terminal only) |

Required for release: every row in TUI, -p (both variants), Paseo and TUI-nd. Desktop app: rows 1, 3, 6, 7 and 8 if it loads plugins; otherwise note it as unsupported in the README.

## 2. Cleanup

- Remove test projects: `ssh-remote remove k-test` (and u-test, t2, the N project).
- Remove the `u-test` block from `~/.ssh/config` and delete `~/.ssh/known_hosts_u_test`.
- Re-add removed keys to the agent: `ssh-add ~/.ssh/<key>`.
- `ssh-remote logout` ends every shared login the tests left.
