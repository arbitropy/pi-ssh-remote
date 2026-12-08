/**
 * `ssh-remote`: manage the saved remote projects from a shell (Claude Code's `!ssh-remote ...`) and feed the status line.
 * Shares catalog, memory and session-state code with the MCP server; plain text out, exit 0 / 1 (error) / 2 (usage).
 */

import { applyProjectFields, loadCatalog, parseAddArgs, parseEditArgs, saveCatalog, unknownProjectMessage, validateProjectName } from "../../src/catalog.ts";
import { ensureProjectMemory, formatMemoryEntries, loadProjectMemory } from "../../src/memory.ts";
import { quote } from "../../src/shell.ts";
import { configFile, memoryDir, stateDir } from "./paths.ts";
import { formatSavedList, formatStatusline } from "./format.ts";
import { readSessionState, type SessionStateFile } from "./state.ts";

const USAGE = `Usage: ssh-remote [list]
       ssh-remote add NAME SSH CWD [NOTE...]
       ssh-remote edit NAME key=value...    (keys: ssh, cwd, note, guard, local, forwards; "key=" clears it)
       ssh-remote remove NAME
       ssh-remote memory NAME
       ssh-remote status                    (this Claude Code session's projects)
       ssh-remote statusline                (one line for Claude Code's statusLine command)
       ssh-remote reset-session             (used by the plugin's /clear hook)
       ssh-remote reset-session --compact   (used by the plugin's compaction hook)
       ssh-remote help`;

class UsageError extends Error {}

const claudePid = (): number | undefined => {
  const pid = Number(process.env.CLAUDE_PID);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
};

/** The live session of the Claude Code process this command runs under, if its MCP server is up. */
const currentSession = (pid = claudePid()): SessionStateFile | undefined => (pid ? readSessionState(pid) : undefined);

/** The directory the plugin's server uses when there is a session, else the same default the server would resolve. */
const resolveStateDir = (session: SessionStateFile | undefined): string => session?.stateDir || stateDir();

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

function add(words: string[], dir: string): string {
  const { name, fields } = parseAddArgs(asArgString(words));
  validateProjectName(name);
  const catalog = loadCatalog(configFile(dir));
  if (catalog.projects[name]) throw new Error(`Project "${name}" already exists; use ssh-remote edit ${name} key=value...`);
  const project = applyProjectFields(undefined, fields);
  catalog.projects[name] = project;
  saveCatalog(configFile(dir), catalog);
  return `Saved remote project ${name} (${project.ssh}, ${project.cwd}). Ask Claude to connect it (remote connect ${name}).`;
}

function edit(words: string[], dir: string, session: SessionStateFile | undefined): string {
  const { name, fields } = parseEditArgs(asArgString(words));
  const catalog = loadCatalog(configFile(dir));
  const existing = catalog.projects[name];
  if (!existing) throw new Error(unknownProjectMessage(catalog, name));
  const updated = applyProjectFields(existing, fields);
  if (updated.ssh !== existing.ssh && session?.projects.some((p) => p.name === name && p.connected)) {
    throw new Error(`Project ${name} is connected; disconnect it before changing ssh`);
  }
  catalog.projects[name] = updated;
  saveCatalog(configFile(dir), catalog);
  const guardNote = fields.guard !== undefined ? ` ${GUARD_NOTE}` : "";
  return `Updated remote project ${name} (${updated.ssh}, ${updated.cwd}${updated.note ? `; ${updated.note}` : ""}).${guardNote}`;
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

/** Tells this Claude Code session's server to reset (disconnect everything), or with `compact` that the conversation was compacted (SIGUSR2: send the context again). Silent and exit 0 whatever happens. */
function resetSession(compact: boolean): void {
  try {
    const session = currentSession();
    if (session) process.kill(session.serverPid, compact ? "SIGUSR2" : "SIGUSR1");
  } catch { /* nothing to reset, or not ours to signal */ }
}

async function main(argv: string[]): Promise<number> {
  const [command = "list", ...rest] = argv;
  if (command === "help" || command === "--help" || command === "-h") { console.log(USAGE); return 0; }
  if (command === "statusline") { await statusline(); return 0; }
  if (command === "reset-session") { resetSession(rest.includes("--compact")); return 0; }
  const session = currentSession();
  const dir = resolveStateDir(session);
  try {
    switch (command) {
      case "list": console.log(list(session, dir)); return 0;
      case "add": console.log(add(rest, dir)); return 0;
      case "edit": console.log(edit(rest, dir, session)); return 0;
      case "remove": console.log(remove(rest, dir)); return 0;
      case "memory": console.log(memory(rest, dir)); return 0;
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
