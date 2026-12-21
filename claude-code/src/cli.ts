/**
 * `ssh-remote`: manage the saved remote projects from a shell (Claude Code's `!ssh-remote ...`) and feed the status line.
 * Shares catalog, memory and session-state code with the MCP server; plain text out, exit 0 / 1 (error) / 2 (usage).
 */

import { applyProjectFields, loadCatalog, parseAddArgs, parseEditArgs, saveCatalog, unknownProjectMessage, validateProjectName } from "../../src/catalog.ts";
import { ensureProjectMemory, formatMemoryEntries, loadProjectMemory } from "../../src/memory.ts";
import { quote } from "../../src/shell.ts";
import { join } from "node:path";
import { idleText } from "../../src/ssh/login-errors.ts";
import { desktopPromptsAvailable } from "../../src/ssh/binary.ts";
import { checkDirectory, probeDirectoryResult, probeFailure, probeMessage, type ProjectProbe } from "../../src/ssh/verify.ts";
import type { LoginRoute } from "../../src/ssh/openssh.ts";
import { configFile, memoryDir, stateDir, usableDir } from "./paths.ts";
import { formatSavedList, formatStatusline } from "./format.ts";
import { SESSION_RULE } from "./text.ts";
import { pruneHookFiles, readSessionState, writeHookFile, type SessionStateFile } from "./state.ts";

const USAGE = `Usage: ssh-remote [list]
       ssh-remote add NAME SSH CWD [NOTE...]
       ssh-remote edit NAME key=value...    (keys: ssh, cwd, note, guard, local, forwards; "key=" clears it)
       ssh-remote remove NAME
       ssh-remote memory NAME
       ssh-remote login NAME                (log in to the project's host in this terminal; every session then shares the login)
       ssh-remote logout [NAME]             (end the shared login of one project's host, or all shared logins)
       ssh-remote status                    (this Claude Code session's projects)
       ssh-remote statusline                (one line for Claude Code's statusLine command)
       ssh-remote session-start             (used by the plugin's SessionStart hook)
       ssh-remote help`;

class UsageError extends Error {}

const claudePid = (): number | undefined => {
  const pid = Number(process.env.CLAUDE_PID);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
};

/** The live session of the Claude Code process this command runs under, if its MCP server is up. */
const currentSession = (pid = claudePid()): SessionStateFile | undefined => (pid ? readSessionState(pid) : undefined);

/** A state directory set on purpose (SSH_REMOTE_STATE_DIR) wins; else the one the plugin's server of this session uses, else the default the server would resolve. */
const resolveStateDir = (session: SessionStateFile | undefined): string => usableDir(process.env.SSH_REMOTE_STATE_DIR) ?? (session?.stateDir || stateDir());

/** Argv words back into the single string the shared pi argument parsers take. */
const asArgString = (words: string[]): string => words.map(quote).join(" ");

/** pi-style usage lines name `/remote`; here the command is `ssh-remote`. */
const forCli = (error: unknown): Error => {
  if (error instanceof UsageError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const cli = message.replace(/\/remote /g, "ssh-remote ");
  return /^Usage:/.test(cli) ? new UsageError(cli) : new Error(cli);
};

function list(session: SessionStateFile | undefined, dir: string): string {
  const catalog = loadCatalog(configFile(dir));
  const inSession = new Map((session?.projects ?? []).map((p) => [p.name, p]));
  return `State: ${dir}\n${formatSavedList(catalog.projects, (name) => inSession.get(name), "No remote projects are saved. Add one with: ssh-remote add NAME SSH CWD")}`;
}

const GUARD_NOTE = "Guard changes apply to the running Claude Code session at once.";

/** Logs in like a connect (the terminal, a desktop dialog or nothing answers ssh's questions) and looks for the directory. */
async function probeProject(name: string, ssh: string, cwd: string, dir: string): Promise<ProjectProbe> {
  const { parseSshCommand } = await import("../../src/ssh/config.ts");
  const parsed = parseSshCommand(ssh);
  const transport = await openTransport(dir);
  try {
    const client = await transport.login(parsed, cliRoute());
    try { return probeDirectoryResult(await checkDirectory(client, cwd), cwd); }
    finally { client.end(); }
  } catch (error) { return probeFailure(error, name, `ssh-remote login ${name}`, transport.loginIdle); }
  finally { transport.dispose(); }
}

async function add(words: string[], dir: string): Promise<string> {
  const { name, fields } = parseAddArgs(asArgString(words));
  validateProjectName(name);
  const catalog = loadCatalog(configFile(dir));
  if (catalog.projects[name]) throw new Error(`Project "${name}" already exists; use ssh-remote edit ${name} key=value...`);
  const project = applyProjectFields(undefined, fields);
  const probe = await probeProject(name, project.ssh, project.cwd, dir);
  if (probe.kind === "missing-dir") throw new Error(probeMessage("add", name, probe, ""));
  catalog.projects[name] = project;
  saveCatalog(configFile(dir), catalog);
  if (probe.kind !== "ok") return probeMessage("add", name, probe, "");
  return `Saved remote project ${name} (${project.ssh}, ${project.cwd}). The login and the directory work; ask Claude to connect it (remote connect ${name}).`;
}

async function edit(words: string[], dir: string, session: SessionStateFile | undefined): Promise<string> {
  const { name, fields } = parseEditArgs(asArgString(words));
  const catalog = loadCatalog(configFile(dir));
  const existing = catalog.projects[name];
  if (!existing) throw new Error(unknownProjectMessage(catalog, name));
  const updated = applyProjectFields(existing, fields);
  const connected = session?.projects.some((p) => p.name === name && p.connected) === true;
  if (updated.ssh !== existing.ssh && connected) throw new Error(`Project ${name} is connected; disconnect it before changing ssh`);
  const guardNote = fields.guard !== undefined ? ` ${GUARD_NOTE}` : "";
  const summary = `Updated remote project ${name} (${updated.ssh}, ${updated.cwd}${updated.note ? `; ${updated.note}` : ""}).${guardNote}`;
  // Like the plugin's edit: a changed ssh or directory is checked first; a missing directory on a reachable host reverts the edit.
  const probe = !connected && (updated.ssh !== existing.ssh || updated.cwd !== existing.cwd) ? await probeProject(name, updated.ssh, updated.cwd, dir) : undefined;
  if (probe?.kind === "missing-dir") throw new Error(probeMessage("edit", name, probe, summary));
  catalog.projects[name] = updated;
  saveCatalog(configFile(dir), catalog);
  return probe && probe.kind !== "ok" ? probeMessage("edit", name, probe, summary) : summary;
}

function remove(words: string[], dir: string): string {
  if (words.length !== 1) throw new UsageError("Usage: ssh-remote remove NAME");
  const name = words[0]!;
  const catalog = loadCatalog(configFile(dir));
  if (!catalog.projects[name]) throw new Error(unknownProjectMessage(catalog, name));
  delete catalog.projects[name];
  saveCatalog(configFile(dir), catalog);
  return `Removed remote project ${name}; its memory file was kept. A running Claude Code session keeps its connection to it until it disconnects or ends.`;
}

function memory(words: string[], dir: string): string {
  if (words.length !== 1) throw new UsageError("Usage: ssh-remote memory NAME");
  const name = words[0]!;
  const catalog = loadCatalog(configFile(dir));
  const project = catalog.projects[name];
  if (!project) throw new Error(unknownProjectMessage(catalog, name));
  const path = ensureProjectMemory(memoryDir(dir), name, project.ssh);
  let entries;
  try { entries = loadProjectMemory(memoryDir(dir), name); }
  catch (error) { throw new Error(`Invalid project-memory JSON at ${path}: ${(error as Error).message}`); }
  return `Memory for ${name}: ${path}\n${formatMemoryEntries(entries)}`;
}

const isTerminal = (): boolean => !!process.stdin.isTTY && !!process.stderr.isTTY;

/** Terminal when ssh can ask there, else a desktop dialog when there is one, else nothing can be asked. */
const cliRoute = (): LoginRoute => isTerminal() ? { kind: "terminal" } : { kind: desktopPromptsAvailable() ? "desktop" : "none" };

async function openTransport(dir: string) {
  const { createOpenSsh } = await import("../../src/ssh/openssh.ts");
  return createOpenSsh({ legacyKnownHostsFile: join(dir, "ssh-remote-known-hosts.json") });
}

/** Logs in with the terminal answering ssh's prompts (host key, passphrase, password); the login then serves every Claude Code and pi session. */
async function login(words: string[], dir: string): Promise<string> {
  if (words.length !== 1) throw new UsageError("Usage: ssh-remote login NAME");
  const name = words[0]!;
  const catalog = loadCatalog(configFile(dir));
  const project = catalog.projects[name];
  if (!project) throw new Error(unknownProjectMessage(catalog, name));
  if (!isTerminal()) throw new Error(`ssh-remote login asks its questions in the terminal: run it yourself in a terminal (stdin and stderr must be a terminal), for example \`ssh-remote login ${name}\`.`);
  const { parseSshCommand } = await import("../../src/ssh/config.ts");
  const parsed = parseSshCommand(project.ssh);
  const transport = await openTransport(dir);
  try {
    if (await transport.isLoggedIn(parsed)) return `Already logged in to ${name}.`;
    await transport.login(parsed, { kind: "terminal" });
    return `Logged in to ${name} (${parsed.label}). Claude Code and pi sessions share this login until it has been idle for ${idleText(transport.loginIdle)}.`;
  } finally { transport.dispose(); }
}

/** Ends the shared login of one project's host, or every shared login. */
async function logout(words: string[], dir: string): Promise<string> {
  if (words.length > 1) throw new UsageError("Usage: ssh-remote logout [NAME]");
  const transport = await openTransport(dir);
  try {
    if (words.length === 0) {
      const ended = await transport.logoutAll();
      return `Ended ${ended} shared login${ended === 1 ? "" : "s"}.`;
    }
    const name = words[0]!;
    const catalog = loadCatalog(configFile(dir));
    const project = catalog.projects[name];
    if (!project) throw new Error(unknownProjectMessage(catalog, name));
    const { parseSshCommand } = await import("../../src/ssh/config.ts");
    const parsed = parseSshCommand(project.ssh);
    return await transport.logout(parsed) ? `Ended the shared login for ${name} (${parsed.label}).` : `There was no shared login for ${name}.`;
  } finally { transport.dispose(); }
}

function status(session: SessionStateFile | undefined): string {
  if (!session) return "No ssh-remote session for this Claude Code process.";
  const rows = session.projects.map((p) => `${p.name} | ${p.cwd} | ${p.connected ? "connected" : "disconnected"}${p.guard ? ` | guard: ${p.guard}` : ""}`);
  return [`State: ${session.stateDir}`, ...(rows.length ? rows : ["No projects connected in this session yet."])].join("\n");
}

/** Drains the JSON Claude Code writes to a status line command (so it never sees a broken pipe), waiting at most `ms`. */
const drainStdin = (ms: number): Promise<void> => new Promise((resolve) => {
  if (process.stdin.isTTY) return resolve();
  const done = (): void => { clearTimeout(timer); process.stdin.destroy(); resolve(); };
  const timer = setTimeout(done, ms);
  process.stdin.on("data", () => {});
  process.stdin.on("end", done);
  process.stdin.on("error", done);
  process.stdin.resume();
});

async function statusline(): Promise<void> {
  try {
    await drainStdin(50);
    const session = currentSession(claudePid() ?? process.ppid);
    const line = session ? formatStatusline(session.projects) : "";
    if (line) process.stdout.write(`${line}\n`);
  } catch { /* a status line never fails loudly */ }
}

/** Reads what Claude Code writes to a hook command's stdin, waiting at most `ms`; "" when there is none. */
const readStdin = (ms: number): Promise<string> => new Promise((resolve) => {
  if (process.stdin.isTTY) return resolve("");
  let data = "";
  const done = (): void => { clearTimeout(timer); process.stdin.destroy(); resolve(data); };
  const timer = setTimeout(done, ms);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { data += chunk; });
  process.stdin.on("end", done);
  process.stdin.on("error", done);
  process.stdin.resume();
});

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

/**
 * The plugin's SessionStart hook (every source). Records where this Claude Code process's transcript is (the server reads it when a
 * restarted server must find out which projects the conversation used), then tells the session's server what happened: SIGUSR1 on
 * /clear and /resume (reset), SIGUSR2 on compaction (send the context again). Prints the rule the model gets as context.
 * Never fails: exit 0 whatever happens.
 */
async function sessionStart(): Promise<void> {
  try {
    let input: Record<string, unknown> = {};
    try { input = JSON.parse(await readStdin(1000)) ?? {}; } catch { /* missing or invalid input: nothing to record */ }
    const pid = claudePid();
    const source = text(input.source);
    const transcriptPath = text(input.transcript_path);
    if (pid) {
      if (transcriptPath) writeHookFile({ version: 1, claudePid: pid, sessionId: text(input.session_id) ?? null, transcriptPath, source: source ?? null, at: Date.now() });
      pruneHookFiles(pid);
      // After the file: a reset must find the new transcript there.
      const session = source === "clear" || source === "resume" || source === "compact" ? currentSession(pid) : undefined;
      if (session) process.kill(session.serverPid, source === "compact" ? "SIGUSR2" : "SIGUSR1");
    }
  } catch { /* the hook never blocks the session */ }
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: SESSION_RULE } })}\n`);
}

async function main(argv: string[]): Promise<number> {
  const [command = "list", ...rest] = argv;
  if (command === "help" || command === "--help" || command === "-h") { console.log(USAGE); return 0; }
  if (command === "statusline") { await statusline(); return 0; }
  if (command === "session-start") { await sessionStart(); return 0; }
  const session = currentSession();
  const dir = resolveStateDir(session);
  try {
    switch (command) {
      case "list": console.log(list(session, dir)); return 0;
      case "add": console.log(await add(rest, dir)); return 0;
      case "edit": console.log(await edit(rest, dir, session)); return 0;
      case "remove": console.log(remove(rest, dir)); return 0;
      case "memory": console.log(memory(rest, dir)); return 0;
      case "login": console.log(await login(rest, dir)); return 0;
      case "logout": console.log(await logout(rest, dir)); return 0;
      case "status": console.log(status(session)); return 0;
      default: throw new UsageError(`Unknown command "${command}".\n${USAGE}`);
    }
  } catch (error) {
    const failure = forCli(error);
    console.error(`ssh-remote: ${failure.message}`);
    return failure instanceof UsageError ? 2 : 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
