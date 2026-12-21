/** Server instructions and every model-facing tool and parameter description. They cost tokens on every request: keep them short. */

import { formatSize } from "../../src/truncate.ts";
import type { configuredOutputLimits } from "../../src/catalog.ts";

export const REMOTE_ACTIONS = ["list", "connect", "disconnect", "status", "chdir", "memory", "copy", "forward", "unforward", "forget", "add", "edit", "remove"] as const;

export function serverInstructions(savedCount: number): string {
  return `Tools for saved remote SSH projects. Claude Code's built-in tools act only on this machine: use these tools, with project=<name>, for anything on a remote project, and never reach remote paths through local tools.
- remote(action="list") shows saved projects; remote(action="connect", name=<exact name>) connects one and returns its AGENTS.md and CLAUDE.md instructions and memory: follow them while working there. A project already used in this conversation reconnects by itself when a tool names it (its instructions come back with that result); any other project needs connect first.
- Stay connected for the whole session (connections are pooled and cheap); disconnect only when the user asks.
- Logins use the user's OpenSSH (~/.ssh/config, known_hosts, keys, agent); when one needs the user, the error says exactly what to ask them to do.
- Relative paths resolve against the project's directory (change it with remote action="chdir"); every bash call starts there.
- Guards: readonly blocks write/edit and asks the user before bash that is not read-only; confirm asks before write/edit/bash. Never retry a blocked or declined call.
- Add, edit or remove saved projects, or delete memory entries, only when the user asks. ${savedCount} saved project(s).`;
}

export function toolDescriptions(limits: ReturnType<typeof configuredOutputLimits>) {
  return {
    remote: "Manage remote SSH projects: list; connect by exact name; disconnect (only this conversation); status (connections plus git state of local and connected projects); chdir; memory (the project's memory file); copy one file between local:<path> and <project>:<path>; forward/unforward local ports; forget (ends the shared SSH login for the project's host; every session using it must log in again); add (saves and connects: checks the login and the directory)/edit/remove saved projects (only when the user asks).",
    read: `Read a file on a connected remote project. Returns numbered lines (cat -n format), at most ${limits.readMaxLines} lines / ${formatSize(limits.readMaxBytes)} per call; page with offset (1-based line) and limit. Images are returned as images.`,
    edit: "Exact string replacement in a file on a connected remote project, like the local Edit tool: old_string must occur exactly once unless replace_all is true. Read the file first.",
    write: "Create or overwrite a file on a connected remote project (parent directories are created; the write is atomic).",
    bash: `Run a bash command on a connected remote project, starting in its directory (cd does not persist between calls). Returns the last ${limits.execMaxLines} lines / ${formatSize(limits.execMaxBytes)} of combined stdout and stderr; when cut, the full output is saved to a local file. timeout in ms (default 120000, max 3600000). For file contents use read, which keeps the beginning and pages with offset.`,
    grep: "Search file contents on a connected remote project (ripgrep, or grep -r when rg is missing). Returns matching lines as file:line, up to limit matches (default 100).",
    glob: "Find files by glob pattern (for example **/*.py) on a connected remote project. Returns paths relative to path (default: the project directory).",
  };
}

/** Param descriptions; omitted where they would only repeat the name. */
export const PARAM = {
  project: "Connected remote project",
  file_path: "Absolute, ~/ or project-relative path",
  path: "Directory or file (default: project directory)",
  offset: "First line, 1-based",
  limit: "Max lines",
  old_string: "Text to replace",
  new_string: "Replacement text",
  replace_all: "Replace every occurrence",
  timeout: "Milliseconds",
  stdin_file: "Local file streamed to the command's stdin, e.g. SQL for psql -f -",
  pattern: "Regex",
  globPattern: "Glob, e.g. **/*.py",
  glob: "Only files matching this glob",
  ignore_case: "Case-insensitive",
  literal: "Fixed string, not regex",
  context: "Lines around each match",
  grepLimit: "Max matches (default 100)",
  globLimit: "Max results (default 1000)",
  name: "Exact project name",
  ssh: "ssh command or target, e.g. me@host or a config alias",
  cwd: "Remote directory (~ ok), for add, edit, chdir",
  note: "One-line note; empty clears",
  guard: "readonly or confirm; empty clears",
  local: "Local checkout path for git comparison; empty clears",
  forwards: "Space-separated LOCAL_PORT:REMOTE_HOST:REMOTE_PORT",
  from: "copy source: local:<path> or <project>:<path>",
  to: "copy destination file, same form",
  overwrite: "copy: replace an existing destination",
} as const;

// ---- project lines ---------------------------------------------------------------------------------------
// Connect results are what a transcript scan reads the working directory back from (transcript.ts): builders and parser live together.

export const describeProject = (name: string, sshCommand: string, cwd: string): string => `${name} (${sshCommand}, ${cwd})`;
export const connectedLine = (description: string): string => `Connected ${description}`;
export const savedAndConnectedLine = (description: string): string => `Saved and connected ${description}`;
export const alreadyConnectedLine = (description: string): string => description.replace(" (", " is already connected (");
const RECONNECT_HEAD = "[remote] Reconnected ";
const RECONNECT_TAIL = " (used earlier in this conversation).";
export const reconnectedLine = (description: string): string => `${RECONNECT_HEAD}${description}${RECONNECT_TAIL}`;
export const reconnectedPrefix = (name: string): string => `${RECONNECT_HEAD}${name} (`;
export const chdirLine = (name: string, cwd: string): string => `${name} working directory: ${cwd}`;

/** The working directory a result line states for `name` (a connect, already-connected, reconnect or chdir line), else undefined. */
export function cwdOfLine(line: string, name: string, sshCommand: string): string | undefined {
  const chdir = chdirLine(name, "");
  if (line.startsWith(chdir)) return line.slice(chdir.length) || undefined;
  const described = describeProject(name, sshCommand, "").slice(0, -1); // `name (ssh, `
  for (const prefix of [connectedLine(described), savedAndConnectedLine(described), alreadyConnectedLine(described), RECONNECT_HEAD + described]) {
    if (!line.startsWith(prefix)) continue;
    let rest = line.slice(prefix.length);
    if (rest.endsWith(RECONNECT_TAIL)) rest = rest.slice(0, -RECONNECT_TAIL.length);
    return rest.length > 1 && rest.endsWith(")") ? rest.slice(0, -1) : undefined;
  }
  return undefined;
}

/** Added to the model's context by the SessionStart hook on every start, resume, clear and compaction. */
export const SESSION_RULE = "ssh-remote plugin: for saved remote SSH projects use its tools (mcp__plugin_ssh-remote_ssh__*). If they are missing or keep failing, tell the user (in the terminal app, /mcp reconnects them); do not work around them with ssh or scp in Bash.";
