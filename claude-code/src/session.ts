/**
 * The Claude Code session runtime: the projects connected in this server process (= one Claude Code session),
 * their pooled connections, instruction context, forwards, git status, copy, and guards. A port of the pi
 * extension's logic (index.ts) minus focus, UI, and persistence: nothing survives the process.
 */

import type { Client as SshClient, ClientChannel } from "ssh2";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import { createServer, type Server, type Socket } from "node:net";
import { quote } from "../../src/shell.ts";
import { formatSize } from "../../src/truncate.ts";
import { parseSshCommand, poolKey, type ParsedSsh } from "../../src/ssh/config.ts";
import { createSshAuthenticator } from "../../src/ssh/auth.ts";
import { HOME_CWD, loadCatalog, parseForwardSpec, serializeForward, unknownProjectMessage, type Catalog, type ForwardSpec } from "../../src/catalog.ts";
import { ensureProjectMemory, loadProjectMemory, projectMemorySnapshot } from "../../src/memory.ts";
import {
  buildContextScript, CLAUDE_CODE_CONTEXT_GROUPS, CONTEXT_FETCH_TIMEOUT_SECONDS, formatSwitchContext, newDelimiter, parseContextOutput,
  type InstructionFile, type MemorySnapshot,
} from "../../src/context.ts";
import { abortedError, execRemote, isReconnectable, openAbortableExec, untilAborted, withSftp } from "../../src/exec.ts";
import { createKnownHosts, createPool, resolveCwd, type ConnectUi, type PoolConn } from "../../src/pool.ts";
import { explainUnsafe, guardConfirmBody, guardVerdict } from "../../src/guard.ts";
import { buildGitScript, compareGit, formatGitBlock, gatherLocalGit, GIT_TIMEOUT_SECONDS, LOCAL_LABEL, newGitDelimiter, parseGitScriptOutput, type GitEntry, type GitResult } from "../../src/gitstatus.ts";
import { parseCopyEndpoint } from "../../src/copy.ts";
import { copyFile, localSide, remoteSide, resolveSidePath, type FileSide } from "../../src/transfer.ts";
import { CONFIG_FILE, KNOWN_HOSTS_FILE, MEMORY_DIR, stateDir } from "./paths.ts";
import { removeSessionState, writeSessionState } from "./state.ts";

/** A project connected (or dropped) in this session. `key`/`parsed` identify its pooled connection while connected. */
export interface SessionProject {
  name: string;
  cwd: string;
  connected: boolean;
  key?: string;
  parsed?: ParsedSsh;
  /** Why the last project-instruction refresh failed; cleared by the next success. */
  contextError?: string;
  /** The remote $HOME, fetched on first use of `~` paths. */
  home?: string;
}

/** What a user dialog came back with: "cancel" is a dismissed or failed dialog, "timeout" one nobody answered, "unsupported" a client that cannot show one. */
export type Elicited = "accept" | "decline" | "cancel" | "timeout" | "unsupported";

export interface SessionDeps {
  /** Shows a message with an Accept/Decline dialog (MCP elicitation). */
  elicit(message: string, signal?: AbortSignal): Promise<Elicited>;
  /** How long `elicit` waits before answering "timeout", for the guard message (default 120). */
  elicitationSeconds?: number;
}

interface ForwardEntry { project: string; spec: ForwardSpec; server: Server }

const firstLine = (text: string): string => text.split("\n")[0] ?? text;

export const notConnectedMessage = (name: string): string =>
  `Remote project "${name}" is not connected in this session; connect it first with remote(action="connect", name="${name}").`;

export const SECRETS_MESSAGE = "Claude Code can't ask for secrets (key passphrase or password). Load the key into ssh-agent (ssh-add <key>) or use key login, then connect again.";

const guardBlocked = (project: string, tool: string): string =>
  `Blocked: ${project} has guard readonly, which forbids ${tool === "copy" ? "copying files into it" : tool}. Ask the user to make this change or to relax the guard (ssh-remote edit ${project} guard=).`;
const guardWhat = (tool: string): string => tool === "bash" ? "command" : tool;
const guardDeclined = (project: string, guard: string, tool: string): string =>
  `The user declined this ${guardWhat(tool)} on ${project} (guard: ${guard}). Do not retry; ask the user how to proceed.`;
const guardCancelled = (project: string, guard: string, tool: string): string =>
  `The approval dialog for this ${guardWhat(tool)} on ${project} (guard: ${guard}) was cancelled or could not be shown, so it did not run. Hosts that embed Claude Code (for example Paseo) and headless claude -p cancel these dialogs automatically. Do not retry; tell the user it needs approval in an interactive Claude Code session, or a relaxed guard (ssh-remote edit ${project} guard=).`;
const guardTimedOut = (project: string, guard: string, tool: string, seconds: number): string =>
  `Nobody answered the approval dialog for this ${guardWhat(tool)} on ${project} (guard: ${guard}) within ${seconds} s, so it did not run. Do not retry; ask the user how to proceed.`;
const guardCannotAsk = (project: string, guard: string, tool: string, unsafe?: string): string =>
  `${tool} on ${project} (guard: ${guard}) needs the user's approval, but this client cannot ask.${unsafe ? ` ${unsafe}` : ""} Do not retry; ask the user to run it or to relax the guard (ssh-remote edit ${project} guard=).`;

export function createSession(deps: SessionDeps) {
  const localCwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  // Verified: Claude Code spawns stdio servers directly. CLAUDE_PID is deliberately not read: it can be inherited from an outer session.
  const claudePid = process.ppid;
  const credentials = { passwords: new Map<string, string>(), keyPassphrases: new Map<string, string>() };
  const auth = createSshAuthenticator(credentials);
  const projects: SessionProject[] = [];
  const forwards = new Map<number, ForwardEntry>();
  const reconnecting = new Map<string, Promise<PoolConn>>();
  const contextCache = new Map<string, InstructionFile[]>();
  const pendingNotes: string[] = [];
  /** What the model has been given per project (digest of instruction files + memory) and when; cleared by reset() and compaction. */
  const delivered = new Map<string, { digest: string; at: number }>();
  /** Connected projects whose context must be sent again with their next tool result (the conversation was compacted). */
  const redeliver = new Set<string>();
  let generation = 0; // bumped by reset(): work that started before it must not leak into the fresh state

  const catalog = (): Catalog => loadCatalog(CONFIG_FILE);
  const findSession = (name: string): SessionProject | undefined => projects.find((p) => p.name === name);
  const connectedUsing = (key: string | undefined): SessionProject[] => key ? projects.filter((p) => p.connected && p.key === key) : [];

  // ---- state file and notes ----------------------------------------------------------------------------

  const persist = (): void => {
    try {
      const saved = catalog().projects;
      writeSessionState({
        version: 1,
        claudePid,
        serverPid: process.pid,
        sessionId: process.env.CLAUDE_CODE_SESSION_ID || null,
        stateDir: stateDir(),
        updatedAt: Date.now(),
        projects: projects.map(({ name, cwd, connected }) => ({ name, cwd, connected, ...(saved[name]?.guard ? { guard: saved[name]!.guard } : {}) })),
      });
    } catch { /* the state file is informational; never fail the operation that changed state */ }
  };

  // State changes the model did not cause (automatic reconnect, failed reconnect) go on the next tool result.
  const announce = (text: string): void => { if (!pendingNotes.includes(text)) pendingNotes.push(text); };
  const takeNotes = (): string[] => pendingNotes.splice(0);

  // ---- dialogs -------------------------------------------------------------------------------------------

  let dialogQueue: Promise<unknown> = Promise.resolve(); // one dialog at a time when calls run in parallel

  const ask = (message: string, signal?: AbortSignal): Promise<Elicited> => {
    const run = async (): Promise<Elicited> => {
      if (signal?.aborted) throw abortedError();
      return deps.elicit(message, signal);
    };
    const turn = dialogQueue.then(run, run);
    dialogQueue = turn.then(() => undefined, () => undefined);
    return untilAborted(turn, signal);
  };

  const uiFor = (signal?: AbortSignal): ConnectUi => ({
    confirm: async (title, message) => {
      const answer = await ask(`${title}\n${message}`, signal);
      if (answer === "accept") return true;
      if (answer === "decline") return false;
      throw new Error(`Could not confirm the host key for ${firstLine(message)}: the dialog was cancelled or cannot be shown here. Connect once from an interactive Claude Code session (or pi) to trust it.`);
    },
    secret: async (label) => { throw new Error(`${label}: ${SECRETS_MESSAGE}`); },
  });

  const pool = createPool({
    auth,
    knownHosts: createKnownHosts(KNOWN_HOSTS_FILE),
    onClose: (conn) => { void handleConnectionDrop(conn); },
  });

  // ---- connections ---------------------------------------------------------------------------------------

  const closeIfUnused = (key: string | undefined): void => {
    if (key && !connectedUsing(key).length) pool.close(key);
  };

  // Replaces a dead pooled connection (cached credentials only, no prompts) and re-resolves the cwd of every
  // connected project that uses it. Concurrent callers share one attempt per host.
  const reconnectConn = (rt: SessionProject, stale: SshClient | undefined): Promise<PoolConn> => {
    const key = rt.key!;
    const inflight = reconnecting.get(key);
    if (inflight) return inflight;
    const started = generation;
    const attempt = (async () => {
      const conn = await pool.reconnect(rt.parsed!, stale);
      if (generation !== started) { pool.close(key); throw new Error("The session was reset"); }
      const notes: string[] = [];
      for (const project of connectedUsing(key)) {
        const resolved = await resolveCwd(conn.client, project.cwd);
        project.cwd = resolved.cwd;
        project.home = undefined;
        if (resolved.unavailableCwd) notes.push(`${project.name}: directory unavailable: ${resolved.unavailableCwd}; using ${resolved.cwd}`);
      }
      persist();
      for (const project of connectedUsing(key)) void loadContext(project, conn.client); // in the background; never fails
      announce(`Connection reconnected automatically: ${connectedUsing(key).map((p) => p.name).join(", ")}${notes.length ? ` (${notes.join("; ")})` : ""}`);
      return conn;
    })().finally(() => reconnecting.delete(key));
    reconnecting.set(key, attempt);
    return attempt;
  };

  async function handleConnectionDrop(conn: PoolConn): Promise<void> {
    const users = connectedUsing(conn.key);
    if (!users.length) return;
    const started = generation;
    try { await reconnectConn(users[0]!, conn.client); }
    catch (error) {
      if (generation !== started) return; // reset() already dropped these projects
      for (const project of users) {
        project.connected = false;
        void stopForwards(project.name);
      }
      persist();
      announce(`Connection lost and automatic reconnection failed (${firstLine((error as Error).message)}); now disconnected: ${users.map((p) => p.name).join(", ")}`);
    }
  }

  const requireConnected = (rt: SessionProject): SessionProject => {
    if (!rt.connected) throw new Error(notConnectedMessage(rt.name));
    return rt;
  };

  const withReconnect = async <T>(rt: SessionProject, operation: (client: SshClient) => Promise<T>, signal?: AbortSignal): Promise<T> => {
    requireConnected(rt);
    if (signal?.aborted) throw abortedError();
    const first = (rt.key ? pool.get(rt.key) : undefined) ?? await untilAborted(reconnectConn(rt, undefined), signal);
    try { return await operation(first.client); }
    catch (error) {
      if (signal?.aborted || !isReconnectable(error)) throw error;
      const next = await untilAborted(reconnectConn(rt, first.client), signal);
      return operation(next.client);
    }
  };

  // ---- project context: remote instruction files + project memory ---------------------------------------

  const contextKey = (rt: SessionProject): string => `${rt.name}\0${rt.cwd}`;
  const cachedInstructions = (rt: SessionProject): InstructionFile[] => contextCache.get(contextKey(rt)) ?? [];
  const dropContext = (name: string): void => {
    for (const key of [...contextCache.keys()]) if (key.startsWith(`${name}\0`)) contextCache.delete(key);
  };

  // One round trip: a POSIX sh script prints every applicable AGENTS.md/CLAUDE.md. A failure rejects and leaves the previous entry.
  const refreshContext = async (rt: SessionProject, client: SshClient): Promise<void> => {
    const delimiter = newDelimiter();
    const timeoutSeconds = CONTEXT_FETCH_TIMEOUT_SECONDS;
    // execRemote has no timer until the channel opens; the deadline also covers a remote that never answers.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const output = await Promise.race([
      execRemote(client, buildContextScript(rt.cwd, delimiter, undefined, CLAUDE_CODE_CONTEXT_GROUPS), false, timeoutSeconds),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`remote did not answer within ${timeoutSeconds + 2} seconds`)), (timeoutSeconds + 2) * 1000); }),
    ]).finally(() => clearTimeout(timer));
    contextCache.set(contextKey(rt), parseContextOutput(output, delimiter));
  };

  /** Refreshes the project's instruction files; never throws. A failure is kept in `rt.contextError` and the stale cache stays. */
  const loadContext = async (rt: SessionProject, client?: SshClient): Promise<void> => {
    try {
      if (client) await refreshContext(rt, client);
      else await withReconnect(rt, (live) => refreshContext(rt, live));
      rt.contextError = undefined;
    } catch (error) {
      rt.contextError = firstLine((error as Error).message);
    }
  };

  const memorySnapshot = (name: string, ssh?: string): MemorySnapshot => {
    try { ensureProjectMemory(MEMORY_DIR, name, ssh); }
    catch { /* the snapshot still names the path; the model can create the file */ }
    return projectMemorySnapshot(MEMORY_DIR, name);
  };

  /** The project's instructions and memory as the model should see them now, with the digest that identifies this content. */
  const contextNow = (rt: SessionProject): { text: string; digest: string } => {
    const files = cachedInstructions(rt);
    const memory = memorySnapshot(rt.name, catalog().projects[rt.name]?.ssh);
    const digest = createHash("sha256").update(JSON.stringify({
      files: files.map(({ path, content }) => ({ path, content })),
      memory: memory.error === undefined ? { entries: memory.entries } : { error: memory.error },
      fetchError: rt.contextError ?? null,
    })).digest("hex");
    return { text: formatSwitchContext(rt.name, files, memory, { fetchError: rt.contextError }), digest };
  };

  /** The full instructions and memory text; records what the model has been given. */
  const switchContextText = (rt: SessionProject): string => {
    const { text, digest } = contextNow(rt);
    delivered.set(rt.name, { digest, at: Date.now() });
    redeliver.delete(rt.name);
    return text;
  };

  /** For a connect result: the full text, or one line when the model already has exactly this content. */
  const connectContextText = (rt: SessionProject): string => {
    const { digest } = contextNow(rt);
    const last = delivered.get(rt.name);
    if (last?.digest === digest) {
      redeliver.delete(rt.name);
      return `Project instructions and memory for ${rt.name} are unchanged since ${new Date(last.at).toISOString().slice(11, 16)} UTC (already in this conversation).`;
    }
    return switchContextText(rt);
  };

  /** Records the current content as delivered (a chdir result showed new instruction files). */
  const markContextDelivered = (rt: SessionProject): void => { delivered.set(rt.name, { digest: contextNow(rt).digest, at: Date.now() }); };

  /** Claude Code compacted the conversation: the model no longer has what connect results delivered. */
  const contextCompacted = (): void => {
    delivered.clear();
    redeliver.clear();
    for (const rt of projects) if (rt.connected) redeliver.add(rt.name);
  };

  /** The text to put in front of this project's next tool result after a compaction, once. */
  const takeRedelivery = (name: string): string | undefined => {
    const rt = redeliver.has(name) ? findSession(name) : undefined;
    redeliver.delete(name);
    if (!rt?.connected) return undefined;
    return `[remote] The conversation was compacted; instructions and memory for ${name} again:\n${switchContextText(rt)}`;
  };

  const describe = (rt: SessionProject, saved = catalog().projects): string =>
    `${rt.name} (${rt.parsed?.command ?? saved[rt.name]?.ssh ?? "not saved"}, ${rt.cwd})`;

  /** Connects (or re-connects) a catalog project and adds it to the session. */
  const connect = async (name: string, signal?: AbortSignal): Promise<{ rt: SessionProject; already: boolean; unavailableCwd?: string }> => {
    const saved = catalog();
    const project = saved.projects[name];
    if (!project) throw new Error(unknownProjectMessage(saved, name));
    const parsed = parseSshCommand(project.ssh);
    const key = poolKey(parsed);
    let rt = findSession(name);
    if (rt?.connected && rt.key === key && pool.get(key)) {
      await loadContext(rt);
      return { rt, already: true };
    }
    let resolved: { cwd: string; unavailableCwd?: string };
    const started = generation;
    try {
      const conn = await untilAborted(pool.acquire(parsed, uiFor(signal)), signal);
      resolved = await resolveCwd(conn.client, rt?.cwd ?? project.cwd);
      if (generation !== started) throw new Error("The session was reset while connecting; connect again.");
    } catch (error) {
      if (!connectedUsing(key).length) pool.close(key);
      throw error;
    }
    const previousKey = rt?.connected ? rt.key : undefined;
    if (rt) Object.assign(rt, { cwd: resolved.cwd, connected: true, key, parsed, home: undefined });
    else projects.push(rt = { name, cwd: resolved.cwd, connected: true, key, parsed });
    if (previousKey && previousKey !== key) closeIfUnused(previousKey);
    persist();
    await loadContext(rt);
    return { rt, already: false, unavailableCwd: resolved.unavailableCwd };
  };

  const disconnect = async (name: string, forgetCredentials = false): Promise<void> => {
    const rt = findSession(name);
    const parsed = rt?.parsed ?? (() => { try { return parseSshCommand(catalog().projects[name]?.ssh ?? ""); } catch { return undefined; } })();
    if (!rt && !(forgetCredentials && parsed)) throw new Error(`Project "${name}" is not in this session`);
    if (rt) {
      rt.connected = false;
      redeliver.delete(name);
      dropContext(name);
      await stopForwards(name);
      closeIfUnused(rt.key);
    }
    if (forgetCredentials && parsed) for (const hop of [...(parsed.jumps ?? []), parsed]) auth.forget(hop);
    persist();
  };

  /** Drops the project from the session (the caller removes it from the catalog). */
  const remove = async (name: string): Promise<void> => {
    const rt = findSession(name);
    if (rt) {
      rt.connected = false;
      redeliver.delete(name);
      dropContext(name);
      await stopForwards(name);
      closeIfUnused(rt.key);
      projects.splice(projects.indexOf(rt), 1);
    }
    persist();
  };

  const chdir = async (rt: SessionProject, requested: string): Promise<string> => {
    const target = requested.trim() || HOME_CWD;
    const targetCommand = target === HOME_CWD ? "cd -- ~" : `cd -- ${quote(target)}`;
    const resolved = (await withReconnect(rt, (client) => execRemote(client, `cd -- ${quote(rt.cwd)} && ${targetCommand} && pwd -P`))).toString().trim();
    rt.cwd = resolved;
    persist();
    await loadContext(rt);
    return resolved;
  };

  // ---- project lookup ------------------------------------------------------------------------------------

  /** The connected project a tool call names; never falls back to local. */
  const resolveProject = (value: unknown): SessionProject => {
    if (typeof value !== "string" || !value.trim()) throw new Error("project is required: the name of a remote project connected in this session.");
    if (value === "local") throw new Error(`"local" is this machine; use Claude Code's own tools for local files and commands.`);
    const rt = findSession(value);
    if (rt?.connected) return rt;
    const saved = catalog();
    if (rt || saved.projects[value]) throw new Error(notConnectedMessage(value));
    throw new Error(unknownProjectMessage(saved, value));
  };

  /** `~` and `~/x` resolve against the remote home (fetched once per project), a leading `@` is dropped, relative paths against the project directory. */
  const remotePath = async (rt: SessionProject, path: string): Promise<string> => {
    const normalized = path.replace(/^@/, "");
    if (normalized === "~" || normalized.startsWith("~/")) {
      rt.home ??= (await withReconnect(rt, (client) => execRemote(client, 'printf %s "$HOME"'))).toString();
      return posix.join(rt.home, normalized.slice(1));
    }
    return normalized.startsWith("/") ? normalized : posix.join(rt.cwd, normalized);
  };

  // ---- port forwards -------------------------------------------------------------------------------------

  const forwardsOf = (name: string): string[] => [...forwards.values()].filter((f) => f.project === name).map((f) => serializeForward(f.spec));

  const startForward = async (rt: SessionProject, spec: ForwardSpec): Promise<void> => {
    const existing = forwards.get(spec.localPort);
    if (existing) {
      if (existing.project === rt.name) return;
      throw new Error(`Local port ${spec.localPort} is already forwarded for project ${existing.project}`);
    }
    const server = createServer((socket: Socket) => {
      void withReconnect(rt, (client) => new Promise<ClientChannel>((resolve, reject) =>
        client.forwardOut("127.0.0.1", 0, spec.remoteHost, spec.remotePort, (error, stream) =>
          error ? reject(error) : resolve(stream)))).then((stream) => {
            socket.on("error", () => stream.close());
            stream.on("error", () => socket.destroy());
            socket.pipe(stream).pipe(socket);
          }, () => socket.destroy());
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { server.close(); reject(error); };
      server.once("error", onError);
      server.listen(spec.localPort, "127.0.0.1", () => {
        server.off("error", onError);
        server.on("error", () => {});
        resolve();
      });
    });
    forwards.set(spec.localPort, { project: rt.name, spec, server });
  };

  /** Stops one project's forwards, or all of them when no name is given. */
  const stopForwards = async (name?: string): Promise<void> => {
    const stopped = [...forwards.entries()].filter(([, f]) => name === undefined || f.project === name);
    for (const [port] of stopped) forwards.delete(port);
    await Promise.all(stopped.map(([, f]) => new Promise<void>((resolve) => f.server.close(() => resolve()))));
  };

  const parsedForwardValues = (value: string | undefined, fallback: string[] | undefined): string[] => {
    const values = value?.trim() ? value.trim().split(/[\s,]+/) : fallback ?? [];
    values.forEach(parseForwardSpec);
    return values;
  };

  const forward = async (rt: SessionProject, mappings: string | undefined): Promise<string> => {
    requireConnected(rt);
    const values = parsedForwardValues(mappings, catalog().projects[rt.name]?.forwards);
    if (!values.length) throw new Error(`No port mappings given and project ${rt.name} has none saved; pass LOCAL_PORT:REMOTE_HOST:REMOTE_PORT or set forwards with edit`);
    const started: string[] = [];
    const failures: string[] = [];
    for (const value of values) {
      try { await startForward(rt, parseForwardSpec(value)); started.push(`127.0.0.1:${parseForwardSpec(value).localPort}`); }
      catch (error) { failures.push(`${value} (${(error as Error).message})`); }
    }
    if (!started.length) throw new Error(`Port forwarding failed for ${rt.name}: ${failures.join("; ")}`);
    return `Forwarding for ${rt.name}: ${started.join(", ")}${failures.length ? `. Not started: ${failures.join("; ")}` : ""}`;
  };

  // ---- git status: where is the work? --------------------------------------------------------------------
  // One exec per connected project plus execFile for the local repositories, all in parallel and read-only.
  // A failure is one `git: unavailable (...)` line for that entry; it never fails the status.

  const gitFailureReason = (error: unknown): string => {
    const message = firstLine((error as Error)?.message ?? String(error));
    return /timed out/i.test(message) ? `timed out after ${GIT_TIMEOUT_SECONDS} s` : message;
  };

  const remoteGit = async (rt: SessionProject, signal?: AbortSignal): Promise<GitResult> => {
    const delimiter = newGitDelimiter();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // execRemote has no timer until the channel opens; the deadline also covers a remote that never answers.
      const output = await Promise.race([
        withReconnect(rt, (client) => execRemote(client, buildGitScript(rt.cwd, delimiter), true, GIT_TIMEOUT_SECONDS), signal),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${GIT_TIMEOUT_SECONDS} s`)), (GIT_TIMEOUT_SECONDS + 2) * 1000); }),
      ]);
      return parseGitScriptOutput(output.toString("utf8"), delimiter);
    } catch (error) {
      if (signal?.aborted) throw abortedError();
      return { ok: false, reason: gitFailureReason(error) };
    } finally { clearTimeout(timer); }
  };

  /** The project's `local` link as an absolute path (`~` and relative paths allowed), if one is set. */
  const linkedLocalPath = (link: string | undefined): string | undefined => {
    const value = link?.trim();
    if (!value) return undefined;
    return resolve(localCwd, value === "~" || value.startsWith("~/") ? join(homedir(), value.slice(1)) : value);
  };

  const gitStatusLines = async (signal?: AbortSignal): Promise<string[]> => {
    try {
      const saved = catalog().projects;
      const connected = projects.filter((p) => p.connected);
      const sessionRepo = resolve(localCwd);
      const linkLabels = new Map<string, string>(); // linked local path -> entry label
      const linkOf = new Map<string, string>();     // project -> entry label
      for (const rt of connected) {
        const path = linkedLocalPath(saved[rt.name]?.local);
        if (!path || path === sessionRepo) continue;
        if (!linkLabels.has(path)) linkLabels.set(path, `${LOCAL_LABEL}:${rt.name}`);
        linkOf.set(rt.name, linkLabels.get(path)!);
      }
      const [local, linked, remote] = await Promise.all([
        gatherLocalGit(localCwd),
        Promise.all([...linkLabels.keys()].map((path) => gatherLocalGit(path))),
        Promise.all(connected.map((rt) => remoteGit(rt, signal))),
      ]);
      if (signal?.aborted) throw abortedError();
      const entries: GitEntry[] = [];
      // The session folder not being a repository is the common case and not worth a line; other failures are.
      if (local.ok || local.reason !== "not a git repository") entries.push({ label: LOCAL_LABEL, result: local, repo: localCwd });
      [...linkLabels].forEach(([path, label], index) => entries.push({ label, result: linked[index]!, repo: path }));
      connected.forEach((rt, index) => entries.push({ label: rt.name, result: remote[index]!, ...(linkOf.has(rt.name) ? { link: linkOf.get(rt.name)! } : {}) }));
      return formatGitBlock(entries, await compareGit(entries));
    } catch (error) {
      if (signal?.aborted) throw abortedError();
      return [`Git: unavailable (${gitFailureReason(error)})`];
    }
  };

  const statusText = async (signal?: AbortSignal): Promise<string> => {
    const saved = catalog().projects;
    const lines: string[] = [];
    if (!projects.length) lines.push("Nothing connected in this session.");
    for (const rt of projects) {
      const ports = forwardsOf(rt.name);
      lines.push(`- ${describe(rt, saved)}: ${rt.connected ? "connected" : "disconnected"}${saved[rt.name]?.guard ? `; guard: ${saved[rt.name]!.guard}` : ""}${ports.length ? `; forwards: ${ports.join(", ")}` : ""}`);
    }
    const more = Object.keys(saved).filter((name) => !findSession(name)).length;
    if (more) lines.push(`${more} more saved: remote(action="list")`);
    return [...lines, ...await gitStatusLines(signal)].join("\n");
  };

  // ---- guards --------------------------------------------------------------------------------------------
  // Best-effort safety net against agent mistakes, not a security boundary (see src/guard.ts). `readonly` blocks
  // write/edit/copy and asks for bash that is not provably read-only; `confirm` asks for write/edit/bash/copy.

  /** `params` has the shape src/guard.ts's dialog text expects (path/content, path/edits, command, from/to). */
  const enforceGuard = async (tool: "write" | "edit" | "bash" | "copy", rt: SessionProject, params: Record<string, unknown>, signal?: AbortSignal): Promise<void> => {
    const guard = catalog().projects[rt.name]?.guard;
    const command = typeof params.command === "string" ? params.command : undefined;
    const verdict = guardVerdict(guard, tool, command);
    if (verdict === "allow") return;
    if (verdict === "block") throw new Error(guardBlocked(rt.name, tool));
    if (signal?.aborted) throw abortedError();
    const unsafe = guard === "readonly" && tool === "bash" ? explainUnsafe(command ?? "") : undefined;
    const stdin = typeof params.stdin === "string" ? `\nstdin: ${params.stdin}` : "";
    const answer = await ask(`${rt.name} (guard: ${guard})\n${guardConfirmBody(tool, params, unsafe)}${stdin}`, signal)
      .catch((error) => { if (signal?.aborted) throw abortedError(); throw error; });
    if (answer === "accept") return;
    if (answer === "unsupported") throw new Error(guardCannotAsk(rt.name, guard!, tool, unsafe));
    if (answer === "decline") throw new Error(guardDeclined(rt.name, guard!, tool));
    if (answer === "timeout") throw new Error(guardTimedOut(rt.name, guard!, tool, deps.elicitationSeconds ?? 120));
    throw new Error(guardCancelled(rt.name, guard!, tool));
  };

  // ---- copy between local and projects -------------------------------------------------------------------

  /** Copies one regular file between this machine (`local:`) and/or connected projects (see src/transfer.ts). */
  const copy = async (fromSpec: unknown, toSpec: unknown, overwrite: boolean, signal?: AbortSignal): Promise<string> => {
    const from = parseCopyEndpoint(fromSpec, "from");
    const to = parseCopyEndpoint(toSpec, "to");
    const endpoint = (name: string): SessionProject | undefined => name === "local" ? undefined : resolveProject(name);
    const fromRt = endpoint(from.project);
    const toRt = endpoint(to.project);
    // A readonly destination is refused before anything is opened; a confirm guard asks once the copy is known to be valid.
    if (toRt && guardVerdict(catalog().projects[toRt.name]?.guard, "copy") === "block") throw new Error(guardBlocked(toRt.name, "copy"));
    const fromLabel = `${from.project}:${from.path}`;
    const toLabel = `${to.project}:${to.path}`;
    const withSide = async <T>(rt: SessionProject | undefined, use: (side: FileSide, cwd: string) => Promise<T>): Promise<T> => {
      if (!rt) return use(localSide(), localCwd);
      const client = await withReconnect(rt, async (live) => live, signal);
      return withSftp(client, (sftp) => use(remoteSide(rt.name, client, sftp), rt.cwd));
    };
    const bytes = await withSide(fromRt, (fromSide, fromCwd) => withSide(toRt, async (toSide, toCwd) => {
      const fromPath = await resolveSidePath(fromSide, fromCwd, from.path);
      const toPath = await resolveSidePath(toSide, toCwd, to.path);
      return copyFile(
        { side: fromSide, path: fromPath, label: fromLabel },
        { side: toSide, path: toPath, label: toLabel },
        {
          overwrite, signal, formatSize,
          beforeWrite: async (size) => {
            if (toRt) await enforceGuard("copy", toRt, { from: fromLabel, to: toLabel, overwrite, size: formatSize(size) }, signal);
          },
        },
      );
    }));
    return `Copied ${formatSize(bytes)} from ${fromLabel} to ${toLabel}.`;
  };

  // ---- memory ------------------------------------------------------------------------------------------

  const memoryReport = (name: string, ssh?: string): { path: string; entries: ReturnType<typeof loadProjectMemory> } => {
    const path = ensureProjectMemory(MEMORY_DIR, name, ssh);
    try { return { path, entries: loadProjectMemory(MEMORY_DIR, name) }; }
    catch (error) { throw new Error(`Invalid project-memory JSON at ${path}: ${(error as Error).message}`); }
  };

  // ---- reset ----------------------------------------------------------------------------------------------

  /** Back to the startup state (Claude Code's /clear or /resume): nothing connected, no cached credentials, notes or context. */
  const reset = async (): Promise<void> => {
    generation++;
    const stopping = stopForwards();
    for (const rt of projects) rt.connected = false;
    projects.length = 0;
    pool.closeAll(); // deliberate close: onClose, and so the reconnect path, is not called
    contextCache.clear();
    delivered.clear();
    redeliver.clear();
    reconnecting.clear();
    pendingNotes.length = 0;
    credentials.passwords.clear();
    credentials.keyPassphrases.clear();
    persist();
    await stopping;
  };

  // ---- shutdown ----------------------------------------------------------------------------------------

  const shutdown = async (): Promise<void> => {
    await stopForwards();
    pool.closeAll();
    removeSessionState(claudePid);
  };

  return {
    localCwd, claudePid, catalog, projects, findSession, requireConnected, withReconnect, resolveProject, remotePath,
    connect, disconnect, remove, chdir, describe, switchContextText, connectContextText, markContextDelivered, takeRedelivery, contextCompacted, cachedInstructions, memorySnapshot, memoryReport,
    forward, forwardsOf, stopForwards, persist, statusText, enforceGuard, copy, announce, takeNotes, reset, shutdown,
  };
}

export type Session = ReturnType<typeof createSession>;
