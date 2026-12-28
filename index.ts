/**
 * Pi SSH Remote extension.
 *
 * A global catalog of named remote projects, a pooled SSH connection per host, and a session "focus":
 * while focus is a remote project, Pi's file and shell tools (and user `!` commands) run there over SSH.
 * This file wires the pieces into Pi: session state, tools, the /remote command, and events.
 */

import { existsSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import type { BeforeAgentStartEventResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getAgentDir,
  SettingsManager,
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  createReadToolDefinition,
  createWriteTool,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type EditOperations,
  type FindOperations,
  type LsOperations,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, formatSize } from "ssh-remote-core/truncate";
import { Text, type AutocompleteItem } from "@earendil-works/pi-tui";

import { quote, shellWords } from "ssh-remote-core/shell";
import { parseSshCommand } from "ssh-remote-core/ssh/config";
import { createOpenSsh, type LoginRoute } from "ssh-remote-core/ssh/openssh";
import { probeMessage } from "ssh-remote-core/ssh/verify";
import { buildFindScript, parseFindOutput } from "ssh-remote-core/remote-search";
import {
  HOME_CWD, LOCAL_FOCUS, DEFAULT_READ_MAX_LINES, DEFAULT_READ_MAX_BYTES, DEFAULT_EXEC_MAX_LINES, DEFAULT_EXEC_MAX_BYTES,
  applyProjectFields, configuredDisplayLines, configuredOutputLimits, loadCatalog, migrateCatalogFile, parseAddArgs, parseDisplayLines,
  parseEditArgs, parseOutputBytes, parseOutputLines, projectNameForSsh, saveCatalog, unknownProjectMessage, validateProjectName,
  type Catalog, type ProjectFields,
} from "ssh-remote-core/catalog";
import { migrateMemories, projectMemoryPath, serverIdsForSsh } from "ssh-remote-core/memory";
import {
  contextSummary, formatSwitchContext, instructionLabel, renderInstructionBlocks, sameInstructionPaths, SHARED_CONTEXT_GROUPS,
  toContextFiles, type InstructionFile,
} from "ssh-remote-core/context";
import {
  abortedError, DEFAULT_REMOTE_TIMEOUT_SECONDS, execRemote, execRemoteLimited, isDirectoryMode, limitRemoteToolResult,
  missingAsFalse, openAbortableExec, parseRemoteTimeout, remoteCommandLine, REMOTE_SEARCH_TIMEOUT_SECONDS,
  runExecChannel, sftpCall, sftpStat, untilAborted, withSftp, writeRemoteFileAtomic,
} from "ssh-remote-core/exec";
import { type ConnectUi } from "ssh-remote-core/pool";
import { createSessionRuntime, type GuardConfirmation, type SessionProject } from "ssh-remote-core/session";
import { remoteBash, remoteGrep, remoteRead } from "ssh-remote-core/operations";
import { configFile, knownHostsFile, memoryDir, readUserSettings, usableDir } from "ssh-remote-core/paths";
import { parseCopyArgs } from "ssh-remote-core/copy";
import { focusLabel, formatProjectList, projectMemorySection, remotePrompt, renderPromptSections, type RemoteView } from "./src/prompt.ts";
import { parseSessionState, SESSION_STATE_ENTRY_TYPE, type SessionState } from "./src/session.ts";
import { askSecret, NON_INTERACTIVE_DIALOG_TIMEOUT_MS, previewRemoteOutput, renderRemoteControlCall, renderRemoteControlResult, withProjectPrefix } from "./src/render.ts";
import { remoteArgumentCompletions, suppressRemoteCompletionsBeforeSuffix } from "./src/complete.ts";

/** Process-level state carried across reload, /new and fork, which re-create the extension. */
interface ResumeCache {
  projectsResume?: { focus: string; projects: { name: string; cwd: string; connected: boolean; forwards?: string[] }[] };
}

/**
 * `before_agent_start` payload as hosts actually deliver it.
 *
 * Pi exposes mutable `systemPromptOptions` and replaces the prompt string with complete
 * overrides. Hosts that embed Pi extensions without that structure (omp routes them through a
 * legacy Pi shim) pass only the rendered `systemPrompt` blocks and expect a replacement, so both
 * fields are optional here.
 */
interface PromptSectionHost {
  systemPrompt?: string | string[];
  systemPromptOptions?: {
    cwd?: string;
    sections?: Record<string, string>;
    contextFiles?: { path: string; content: string }[];
  };
}

// Honor SSH_REMOTE_STATE_DIR, PI_CODING_AGENT_DIR, and host-agnostic ~/.config/ssh-remote/settings.json before falling back to Pi's agent dir.
const STATE_DIR = usableDir(process.env.SSH_REMOTE_STATE_DIR) ?? usableDir(process.env.PI_CODING_AGENT_DIR) ?? readUserSettings().stateDir ?? getAgentDir();
const KNOWN_HOSTS_FILE = knownHostsFile(STATE_DIR);
const CONFIG_FILE = configFile(STATE_DIR);
const MEMORY_DIR = memoryDir(STATE_DIR);
const CACHE_KEY = "__piHpcCredentialCacheV1";
const ROUTING = "Runs on the focus unless target is set.";
const TARGET_DESCRIPTION = 'Where to run: "local" or a remote project connected in this session (default: the current focus).';
const REMOTE_ACTIONS = ["list", "add", "edit", "remove", "connect", "disconnect", "focus", "status", "chdir", "memory", "forward", "unforward", "forget", "copy"] as const;
const EVENT_MESSAGE_TYPE = "ssh-remote-event";
const EVENT_COALESCE_MS = 40;
const IS_WINDOWS = process.platform === "win32";
const cacheHost = globalThis as typeof globalThis & { [CACHE_KEY]?: ResumeCache };
const credentialCache = cacheHost[CACHE_KEY] ??= {};

const firstLine = (text: string): string => text.split("\n")[0] ?? text;

export default function sshRemoteExtension(pi: ExtensionAPI) {
  // Migrate the version 1 catalog (and per-host memory) before anything reads it; warnings surface at session_start.
  const startupWarnings = migrateCatalogFile(CONFIG_FILE, MEMORY_DIR);
  try {
    const missing = Object.entries(loadCatalog(CONFIG_FILE).projects).filter(([name]) => !existsSync(projectMemoryPath(MEMORY_DIR, name)));
    startupWarnings.push(...migrateMemories(MEMORY_DIR, missing.map(([name, project]) => ({ name, serverIds: serverIdsForSsh(project.ssh) }))));
  } catch { /* memory import is best effort; the lazy path retries per project */ }

  // Logins use the system OpenSSH client and are shared with every other session until idle; prompts go to this UI.
  const transport = createOpenSsh({ legacyKnownHostsFile: KNOWN_HOSTS_FILE });
  const uiFor = (ctx: any): ConnectUi => ({
    confirm: (title, message) => ctx.ui.confirm(title, message, ctx.mode !== "tui" ? { timeout: NON_INTERACTIVE_DIALOG_TIMEOUT_MS } : undefined),
    secret: (label, placeholder) => askSecret(ctx, label, placeholder),
  });
  const routeFor = (ctx: any): LoginRoute => ctx?.hasUI === false ? { kind: "none" } : { kind: "ui", ui: uiFor(ctx) };
  const localCwd = process.cwd();
  let focus = LOCAL_FOCUS;
  let currentCtx: any;
  let sessionReady = false;
  let restoringSessionState = false;
  const turnBudget = { used: 0 };

  // ---- transcript notes ----------------------------------------------------------------------------------
  // State changes the agent did not make itself (user /remote commands, automatic reconnects, dropped
  // connections) are appended to the conversation so the model and the user see them. One note per burst.

  const pendingNotes: string[] = [];
  let noteTimer: ReturnType<typeof setTimeout> | undefined;

  const focusedProject = (): SessionProject | undefined => focus === LOCAL_FOCUS ? undefined : runtime.findSession(focus);

  const noteFocusLabel = (): string => {
    const focused = focusedProject();
    if (!focused) return LOCAL_FOCUS;
    return focused.connected ? `${focused.name} (${focused.cwd})` : `${focused.name} (not connected)`;
  };

  const flushNotes = (): void => {
    noteTimer = undefined;
    const notes = pendingNotes.splice(0);
    if (!notes.length || !sessionReady) return;
    // triggerTurn:false never starts a run: while idle the message is appended now, while streaming it is held
    // until the current turn's tool results are in (appending earlier would split a tool call from its result).
    try { pi.sendMessage({ customType: EVENT_MESSAGE_TYPE, content: `[remote] ${notes.join("; ")}. Focus: ${noteFocusLabel()}.`, display: true }, { triggerTurn: false }); }
    catch { /* a note is informational; never fail the operation that caused it */ }
  };

  const announce = (text: string): void => {
    if (!sessionReady || restoringSessionState) return;
    if (!pendingNotes.includes(text)) pendingNotes.push(text);
    noteTimer ??= setTimeout(flushNotes, EVENT_COALESCE_MS);
    noteTimer.unref?.();
  };

  // ---- UI status and session persistence -----------------------------------------------------------------

  const status = (ctx: any = currentCtx) => {
    if (!ctx) return;
    currentCtx = ctx;
    if (!runtime.projects.length) return ctx.ui.setStatus("ssh-remote", undefined);
    const theme = ctx.ui.theme;
    const focused = focusedProject();
    const head = focused
      ? theme.fg(focused.connected ? "accent" : "warning", `${focused.connected ? "" : "○ "}${focused.name}:${focused.cwd}`)
      : theme.fg("accent", LOCAL_FOCUS);
    const others = runtime.projects.filter((p) => p !== focused).map((p) => theme.fg(p.connected ? "accent" : "muted", `${p.connected ? "●" : "○"} ${p.name}`));
    ctx.ui.setStatus("ssh-remote", [head, ...others].join("  "));
  };

  const transientStatus = (text: string) => {
    if (currentCtx) currentCtx.ui.setStatus("ssh-remote", currentCtx.ui.theme.fg("warning", text));
  };

  const sessionState = (): SessionState => ({
    version: 2,
    focus,
    projects: runtime.projects.map(({ name, cwd, connected }) => ({ name, cwd, connected })),
  });

  const persistSessionState = (): void => {
    if (!sessionReady || restoringSessionState) return;
    pi.appendEntry(SESSION_STATE_ENTRY_TYPE, sessionState());
  };

  const confirm = async (message: string, signal?: AbortSignal): Promise<GuardConfirmation> => {
    if (!currentCtx?.hasUI) return "unsupported";
    if (signal?.aborted) throw abortedError();
    const split = message.indexOf("\n");
    const title = split === -1 ? message : message.slice(0, split);
    const body = split === -1 ? "" : message.slice(split + 1);
    const options = {
      ...(signal ? { signal } : {}),
      ...(currentCtx.mode !== "tui" ? { timeout: NON_INTERACTIVE_DIALOG_TIMEOUT_MS } : {}),
    };
    const approved = await untilAborted(Promise.resolve(currentCtx.ui.confirm(title, body, options)), signal);
    if (signal?.aborted) throw abortedError();
    return approved === true ? "accept" : "decline";
  };

  const runtime = createSessionRuntime({
    stateDir: STATE_DIR,
    transport,
    route: () => routeFor(currentCtx),
    localCwd,
    confirm,
    relaxGuardCommand: (name) => `/remote edit ${name} guard=`,
    contextGroups: SHARED_CONTEXT_GROUPS,
    onStateChange: () => {
      status();
      persistSessionState();
    },
    onTransientStatus: (text) => transientStatus(text),
    onNotify: (text, level) => currentCtx?.ui.notify(text, level),
    onAnnounce: (text) => announce(text),
    onReconnectFailed: () => {
      // Focus stays where it is: routed tools fail clearly until the user reconnects.
      status();
      persistSessionState();
    },
  });

  const catalog = (): Catalog => runtime.catalog();

  const view = (projects = catalog().projects): RemoteView => ({
    projects,
    session: runtime.projects.map(({ name, cwd, connected }) => ({ name, cwd, connected })),
    focus,
    localCwd,
  });

  const loadSessionState = (ctx: any): SessionState | undefined => {
    const branch = ctx.sessionManager.getBranch();
    for (let index = branch.length - 1; index >= 0; index--) {
      const entry = branch[index] as any;
      if (entry.type !== "custom" || entry.customType !== SESSION_STATE_ENTRY_TYPE) continue;
      return parseSessionState(entry.data, catalog());
    }
    return undefined;
  };

  /** One-line summary for the /remote connect and /remote focus commands. */
  const contextNotice = (rt: SessionProject): { text: string; level: "info" | "warning" } => {
    const memory = runtime.memorySnapshot(rt.name, catalog().projects[rt.name]?.ssh);
    if (rt.contextError) return { text: `Could not load project instructions for ${rt.name}: ${rt.contextError}`, level: "warning" };
    return {
      text: memory.error
        ? `${contextSummary(rt.name, runtime.cachedInstructions(rt), 0)} (memory file is invalid: ${memory.error})`
        : contextSummary(rt.name, runtime.cachedInstructions(rt), memory.entries.length),
      level: memory.error ? "warning" : "info",
    };
  };

  /** Connects (or re-connects) a catalog project, adds it to the session, and by default focuses it. */
  const connectProject = async (name: string, ctx: any, options: { focus?: boolean; signal?: AbortSignal } = {}): Promise<SessionProject> => {
    currentCtx = ctx;
    let outcome;
    try {
      outcome = await runtime.connectNow(name, options.signal, undefined, routeFor(ctx));
    } catch (error) {
      status(ctx);
      throw error;
    }
    const { rt, already, unavailableCwd } = outcome;
    if (options.focus !== false) focus = name;
    status(ctx);
    persistSessionState();
    if (already) {
      if (options.focus !== false) ctx.ui.notify(`SSH remote ${name} is already connected; focus set to it`, "info");
    } else {
      ctx.ui.notify(unavailableCwd
        ? `SSH remote directory unavailable: ${unavailableCwd}; connected ${name} in default directory ${rt.cwd}`
        : `SSH remote connected: ${runtime.describe(rt)}`, unavailableCwd ? "warning" : "info");
    }
    return rt;
  };

  const setFocus = (name: string, ctx: any) => {
    focus = name;
    status(ctx);
    persistSessionState();
  };

  /** Switches the focus; returns the project, or undefined for local. A disconnected project is reconnected first. */
  const focusProject = async (name: string, ctx: any): Promise<SessionProject | undefined> => {
    if (name === LOCAL_FOCUS) {
      setFocus(LOCAL_FOCUS, ctx);
      return undefined;
    }
    const rt = runtime.findSession(name);
    if (!rt) {
      const projects = catalog();
      throw new Error(projects.projects[name]
        ? `Project "${name}" is not in this session; connect it with remote(action="connect", name="${name}")`
        : unknownProjectMessage(projects, name));
    }
    if (!rt.connected) await connectProject(name, ctx);
    else {
      setFocus(name, ctx);
      await runtime.loadContext(rt);
    }
    return rt;
  };

  const disconnectProject = async (name: string, ctx: any, endLogin = false): Promise<void> => {
    currentCtx = ctx;
    const prevFocus = focus;
    if (focus === name) focus = LOCAL_FOCUS;
    try {
      await runtime.disconnect(name, endLogin);
    } catch (error) {
      focus = prevFocus;
      throw error;
    }
    status(ctx);
    persistSessionState();
    ctx.ui.notify(endLogin
      ? `SSH remote ${name} disconnected and its shared login ended`
      : `SSH remote ${name} disconnected (its shared login stays up for other sessions until idle)`, "info");
  };

  const removeProject = async (name: string, ctx: any): Promise<void> => {
    currentCtx = ctx;
    const projects = catalog();
    if (!projects.projects[name]) throw new Error(unknownProjectMessage(projects, name));
    if (focus === name) focus = LOCAL_FOCUS;
    await runtime.remove(name);
    delete projects.projects[name];
    saveCatalog(CONFIG_FILE, projects);
    status(ctx);
    persistSessionState();
  };

  const changeCwd = async (rt: SessionProject, requested: string, ctx: any): Promise<string> => {
    currentCtx = ctx;
    const resolved = await runtime.chdir(rt, requested);
    status(ctx);
    persistSessionState();
    return resolved;
  };

  const standaloneCdTarget = (command: string): string | undefined => {
    try {
      const words = shellWords(command);
      if (words[0] !== "cd" || words.length > 3) return undefined;
      if (words.length === 3 && words[1] !== "--") return undefined;
      return words.at(-1) === "cd" || words.at(-1) === "--" ? HOME_CWD : words.at(-1);
    } catch {
      return undefined;
    }
  };

  // ---- remote file and shell operations ----------------------------------------------------------------

  // Windows only: a POSIX remote path cannot go through path.resolve there, so the built-in tools keep resolving
  // against the local cwd and paths under it are rewritten onto the remote cwd.
  const mapLocalPath = (rt: SessionProject, path: string): string => {
    if (path === localCwd) return rt.cwd;
    const prefix = localCwd.endsWith(sep) ? localCwd : localCwd + sep;
    if (path.startsWith(prefix)) return rt.cwd.replace(/\/$/, "") + "/" + relative(localCwd, path).split(sep).join("/");
    return path;
  };

  // Elsewhere the built-in tools run with the remote cwd as their cwd, so relative paths resolve against it and
  // absolute paths arrive literally; nothing is rewritten.
  const toRemote = (rt: SessionProject, path: string): string => IS_WINDOWS ? mapLocalPath(rt, path) : path;
  const toolCwd = (rt: SessionProject): string => IS_WINDOWS ? localCwd : rt.cwd;

  // Object.create keeps Pi's lazy context getters and non-enumerable members that a spread would drop.
  const remoteToolContext = <T extends { cwd: string }>(ctx: T, rt: SessionProject): T =>
    ctx && Object.create(ctx, { cwd: { value: toolCwd(rt), enumerable: true } });

  // AgentTool types execute with four parameters, but Pi's wrapper forwards a fifth context argument to the
  // tool definition, which reads the PI_* session variables, model, and cwd from it.
  type WithContext<T> = T & { execute(id: string, params: any, signal: AbortSignal | undefined, update: any, ctx: any): Promise<any> };
  const withContext = <T extends object>(tool: T): WithContext<T> => tool as WithContext<T>;

  const limitResult = (result: any, kind: "read" | "exec" | "search", startLine = 1, requestedMaxLines?: number) =>
    limitRemoteToolResult(result, kind, configuredOutputLimits(catalog()), turnBudget, startLine, requestedMaxLines);

  const executeRemoteRead = async (rt: SessionProject, params: any, signal: AbortSignal | undefined) => {
    const offset = params.offset === undefined ? undefined : Math.max(1, Math.floor(Number(params.offset)));
    const limit = params.limit === undefined ? undefined : Math.max(1, Math.floor(Number(params.limit)));
    const result = await remoteRead(runtime, rt, {
      filePath: toRemote(rt, params.path),
      offset,
      limit,
      numbered: false,
      turnBudget,
    }, signal);
    return { content: result.content, details: {} };
  };

  const remoteWriteOps = (rt: SessionProject): WriteOperations => ({
    writeFile: (path, content) => runtime.withReconnect(rt, (client) => withSftp(client, (sftp) => writeRemoteFileAtomic(client, sftp, toRemote(rt, path), content))),
    mkdir: async (path) => { await runtime.withReconnect(rt, (client) => execRemote(client, `mkdir -p -- ${quote(toRemote(rt, path))}`)); },
  });

  const remoteEditOps = (rt: SessionProject): EditOperations => ({
    readFile: (path) => runtime.withReconnect(rt, (client) => withSftp(client, (sftp) =>
      new Promise<Buffer>((resolve, reject) => sftp.readFile(toRemote(rt, path), (error, data) => error ? reject(error) : resolve(data))))),
    access: (path) => runtime.withReconnect(rt, (client) => withSftp(client, (sftp) =>
      new Promise<void>((resolve, reject) => sftp.stat(toRemote(rt, path), (error) => error ? reject(error) : resolve())))),
    writeFile: (path, content) => runtime.withReconnect(rt, (client) => withSftp(client, (sftp) => writeRemoteFileAtomic(client, sftp, toRemote(rt, path), content))),
  });

  type BashExecOptions = Parameters<BashOperations["exec"]>[2];
  const execOnProject = async (rt: SessionProject, command: string, remoteCwd: string, { onData, signal, timeout }: BashExecOptions) => {
    const timeoutSeconds = parseRemoteTimeout(timeout ?? DEFAULT_REMOTE_TIMEOUT_SECONDS);
    const full = remoteCommandLine(command, timeoutSeconds, remoteCwd, { mergeStderr: true }); // onData gets both streams
    const stream = await runtime.withReconnect(rt, (client) => openAbortableExec(client, full, signal), signal);
    const { code, timedOut } = await runExecChannel(stream, timeoutSeconds, onData, onData, signal);
    if (timedOut || code === 124 || code === 137) throw new Error(`timeout:${timeoutSeconds}`);
    return { exitCode: code };
  };

  const remoteBashOps = (rt: SessionProject): BashOperations => ({
    exec: (command, cwd, options) => execOnProject(rt, command, toRemote(rt, cwd), options),
  });

  // User `!` commands arrive with the local cwd; they always run in the project's session directory.
  const userBashOps = (rt: SessionProject): BashOperations => ({
    exec: (command, _cwd, options) => execOnProject(rt, command, rt.cwd, options),
  });

  // One SFTP session per ls call. readdir remembers each entry's type, so the built-in's per-entry stat
  // is answered from memory; symlinks are not remembered because the built-in follows them with stat.
  const executeRemoteLs = async (rt: SessionProject, id: string, params: any, signal: AbortSignal | undefined, update: any, ctx: any) => {
    const result = await runtime.withReconnect(rt, (client) => withSftp(client, async (sftp) => {
      const isDirectoryByPath = new Map<string, boolean>();
      const operations: LsOperations = {
        exists: (path) => sftpStat(sftp, toRemote(rt, path)).then(() => true, missingAsFalse),
        stat: async (path) => {
          const known = isDirectoryByPath.get(path);
          if (known !== undefined) return { isDirectory: () => known };
          const attrs = await sftpStat(sftp, toRemote(rt, path));
          return { isDirectory: () => isDirectoryMode(attrs.mode) };
        },
        readdir: async (path) => {
          const entries = await sftpCall<any[]>((done) => sftp.readdir(toRemote(rt, path), done));
          const names: string[] = [];
          for (const entry of entries) {
            if (entry.filename === "." || entry.filename === "..") continue;
            names.push(entry.filename);
            if ((entry.attrs.mode & 0o170000) !== 0o120000) isDirectoryByPath.set(join(path, entry.filename), isDirectoryMode(entry.attrs.mode));
          }
          return names;
        },
      };
      return withContext(createLsTool(toolCwd(rt), { operations })).execute(id, params, signal, update, remoteToolContext(ctx, rt));
    }), signal);
    return limitResult(result, "search");
  };

  // Runs a shell script in `cwd` on one exec channel and returns its stdout; abort signals the remote process.
  const captureRemoteScript = async (rt: SessionProject, script: string, cwd: string, signal?: AbortSignal): Promise<string> => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const { code, timedOut } = await runtime.withReconnect(rt, async (client) => {
      stdout.length = 0;
      stderr.length = 0;
      const stream = await openAbortableExec(client, remoteCommandLine(script, REMOTE_SEARCH_TIMEOUT_SECONDS, cwd), signal);
      return runExecChannel(stream, REMOTE_SEARCH_TIMEOUT_SECONDS, (chunk) => stdout.push(chunk), (chunk) => stderr.push(chunk), signal);
    }, signal);
    if (timedOut || code === 124 || code === 137) throw new Error(`Remote search timed out after ${REMOTE_SEARCH_TIMEOUT_SECONDS} seconds`);
    const text = Buffer.concat(stdout).toString("utf8");
    if (code !== 0 && !text.trim()) throw new Error(Buffer.concat(stderr).toString().trim() || `Remote search exited with code ${code}`);
    return text;
  };

  const executeRemoteFind = async (rt: SessionProject, id: string, params: any, signal: AbortSignal | undefined, update: any, ctx: any) => {
    const operations: FindOperations = {
      exists: (path) => runtime.withReconnect(rt, (client) => withSftp(client, (sftp) => sftpStat(sftp, toRemote(rt, path))), signal).then(() => true, missingAsFalse),
      glob: async (pattern, cwd, { limit }) => {
        const dir = toRemote(rt, cwd);
        return parseFindOutput(await captureRemoteScript(rt, buildFindScript(pattern, dir, limit), dir, signal), dir);
      },
    };
    const result = await withContext(createFindTool(toolCwd(rt), { operations })).execute(id, params, signal, update, remoteToolContext(ctx, rt));
    return limitResult(result, "search");
  };

  const executeRemoteGrep = async (rt: SessionProject, params: any, signal: AbortSignal | undefined) => {
    const result = await remoteGrep(runtime, rt, {
      pattern: params.pattern,
      path: params.path ? toRemote(rt, params.path) : undefined,
      glob: params.glob,
      ignoreCase: params.ignoreCase,
      literal: params.literal,
      context: params.context,
      limit: params.limit,
      turnBudget,
    }, signal);
    return { content: result.content, details: {} };
  };

  // ---- tool routing ------------------------------------------------------------------------------------

  // A project's memory file is always read and edited locally, whichever project a call is routed to.
  const targetsLocalProjectMemory = (path: unknown): boolean => {
    if (typeof path !== "string" || !runtime.projects.length) return false;
    const resolved = resolve(path.replace(/^@/, ""));
    return runtime.projects.some((p) => resolved === projectMemoryPath(MEMORY_DIR, p.name));
  };

  const notConnectedMessage = (name: string): string =>
    `Remote project "${name}" is not connected in this session. Connect it first with remote(action="connect", name="${name}", focus=false); targeting does not change the focus.`;

  /**
   * The project a built-in tool call runs on, or undefined to run locally. Without `target` that is the focus
   * (a remote focus that is not connected throws); with one, "local" or a connected session project. A named
   * target never falls back to the local machine.
   */
  const resolveTarget = (target: unknown, path?: unknown): SessionProject | undefined => {
    const name = typeof target === "string" ? target.trim() : "";
    if (!name) {
      if (focus === LOCAL_FOCUS || targetsLocalProjectMemory(path)) return undefined;
      const rt = focusedProject();
      if (!rt) throw new Error(`Remote project ${focus} is not connected; reconnect with remote(action="connect", name="${focus}") or switch focus to local`);
      return runtime.requireConnected(rt);
    }
    if (name === LOCAL_FOCUS) return undefined;
    const rt = runtime.findSession(name);
    if (!rt?.connected) {
      if (rt || catalog().projects[name]) throw new Error(notConnectedMessage(name));
      const connected = runtime.projects.filter((p) => p.connected).map((p) => p.name);
      throw new Error(`Unknown target "${name}". Use "local"${connected.length ? ` or a connected project: ${connected.join(", ")}` : ""}.`);
    }
    return targetsLocalProjectMemory(path) ? undefined : rt;
  };

  // Where each call ran (project name, or undefined for local), keyed by tool call id, so a call header keeps
  // its prefix after the focus changes. Bounded; only the recent calls are ever re-rendered.
  const ranOn = new Map<string, string | undefined>();
  const recordRoute = (toolCallId: string, rt: SessionProject | undefined): void => {
    ranOn.set(toolCallId, rt?.name);
    if (ranOn.size > 500) ranOn.delete(ranOn.keys().next().value!);
  };

  /** The project a call header should name, or undefined for a local call. */
  const callLabel = (args: any, context: { toolCallId?: string; executionStarted?: boolean }): string | undefined => {
    if (context.toolCallId && ranOn.has(context.toolCallId)) return ranOn.get(context.toolCallId);
    const target = typeof args?.target === "string" ? args.target.trim() : "";
    if (target) return target === LOCAL_FOCUS ? undefined : target;
    // Before the call has started, the focus is where it will run; later (resumed sessions) it is unknown.
    return !context.executionStarted && focus !== LOCAL_FOCUS ? focus : undefined;
  };

  const targetSchema = Type.Optional(Type.String({ description: TARGET_DESCRIPTION }));

  interface RoutedTool {
    local: () => WithContext<any>;
    definition: any;
    description: string;
    promptGuidelines?: string[];
    defaultActive?: false;
    extraParams?: Record<string, any>;
    /** Set when the remote handler checks/enforces the guard itself (e.g., bash with stdin_file). */
    selfGuarded?: (rt: SessionProject, params: any) => boolean;
    prepareLocal?: (params: any) => any;
    remote: (rt: SessionProject, id: string, params: any, signal: AbortSignal | undefined, update: any, ctx: any) => Promise<any>;
  }

  // Registers a built-in tool with the optional `target` parameter, a call header that names the project it
  // runs on, and routing to the target (or the focus) over its pooled connection.
  const registerRoutedTool = ({ local, definition, description, promptGuidelines, defaultActive, extraParams, selfGuarded, prepareLocal, remote }: RoutedTool): void => {
    const builtIn = local();
    pi.registerTool({
      ...builtIn,
      description,
      ...(promptGuidelines ? { promptGuidelines } : {}),
      // Like the built-in, active only when enabled (defaultTools / --tools), not on registration.
      ...(defaultActive === false ? { defaultActive } : {}),
      parameters: Type.Object({ ...(builtIn.parameters as any).properties, ...extraParams, target: targetSchema }),
      renderShell: definition.renderShell,
      renderCall: definition.renderCall && withProjectPrefix(definition.renderCall, callLabel),
      renderResult: definition.renderResult,
      execute: async (id: string, params: any, signal: AbortSignal | undefined, update: any, ctx: any) => {
        currentCtx = ctx;
        const { target, ...rest } = params ?? {};
        const rt = resolveTarget(target, rest.path);
        recordRoute(id, rt);
        if (rt && !selfGuarded?.(rt, rest)) {
          await runtime.enforceGuard(builtIn.name as "write" | "edit" | "bash", rt, rest, signal);
        }
        if (rt) return remote(rt, id, rest, signal, update, ctx);
        return local().execute(id, prepareLocal ? prepareLocal(rest) : rest, signal, update, ctx);
      },
    } as any);
  };

  const localRead = withContext(createReadTool(localCwd));
  const localWrite = withContext(createWriteTool(localCwd));
  const localEdit = withContext(createEditTool(localCwd));
  let localBash = withContext(createBashTool(localCwd));
  const localGrep = withContext(createGrepTool(localCwd));
  const localFind = withContext(createFindTool(localCwd));
  const localLs = withContext(createLsTool(localCwd));
  registerRoutedTool({
    local: () => localRead,
    definition: createReadToolDefinition(localCwd),
    description: `Read file contents. Remote text reads fetch only the requested range and return at most ${DEFAULT_READ_MAX_LINES} lines or ${formatSize(DEFAULT_READ_MAX_BYTES)} by default; use offset/limit to continue. ${ROUTING}`,
    promptGuidelines: ["Use read with offset/limit for remote code and logs; inspect large files in focused chunks instead of reading them wholesale."],
    remote: (rt, _id, params, signal) => executeRemoteRead(rt, params, signal),
  });
  registerRoutedTool({
    local: () => localWrite,
    definition: createWriteToolDefinition(localCwd),
    description: `${localWrite.description} ${ROUTING}`,
    remote: (rt, id, params, signal, update, ctx) =>
      withContext(createWriteTool(toolCwd(rt), { operations: remoteWriteOps(rt) })).execute(id, params, signal, update, remoteToolContext(ctx, rt)),
  });
  registerRoutedTool({
    local: () => localEdit,
    definition: createEditToolDefinition(localCwd),
    description: `${localEdit.description} ${ROUTING}`,
    remote: (rt, id, params, signal, update, ctx) =>
      withContext(createEditTool(toolCwd(rt), { operations: remoteEditOps(rt) })).execute(id, params, signal, update, remoteToolContext(ctx, rt)),
  });
  registerRoutedTool({
    local: () => localGrep,
    definition: createGrepToolDefinition(localCwd),
    defaultActive: false,
    description: `${localGrep.description} ${ROUTING}`,
    remote: (rt, _id, params, signal) => executeRemoteGrep(rt, params, signal),
  });
  registerRoutedTool({
    local: () => localFind,
    definition: createFindToolDefinition(localCwd),
    defaultActive: false,
    description: `${localFind.description} ${ROUTING}`,
    remote: executeRemoteFind,
  });
  registerRoutedTool({
    local: () => localLs,
    definition: createLsToolDefinition(localCwd),
    defaultActive: false,
    description: `${localLs.description} ${ROUTING}`,
    remote: executeRemoteLs,
  });
  registerRoutedTool({
    local: () => localBash,
    definition: createBashToolDefinition(localCwd),
    description: `Execute a shell command. Remote model-facing output returns at most the last ${DEFAULT_EXEC_MAX_LINES} lines or ${formatSize(DEFAULT_EXEC_MAX_BYTES)} by default; complete oversized output is saved locally. ${ROUTING}`,
    promptGuidelines: ["When using bash for remote logs and broad searches, use bounded commands such as tail, sed, or rg with limits instead of cat or unbounded find output."],
    extraParams: {
      stdin_file: Type.Optional(Type.String({ description: "Remote only: local file streamed to the command's stdin" })),
    },
    selfGuarded: (_rt, params) => typeof params?.stdin_file === "string" && params.stdin_file.trim().length > 0,
    prepareLocal: ({ stdin_file, ...rest }) => {
      if (typeof stdin_file === "string" && stdin_file.trim()) throw new Error("stdin_file is only supported for remote bash calls");
      return rest;
    },
    remote: async (rt, id, params, signal, update, ctx) => {
      const { stdin_file, ...rest } = params ?? {};
      if (typeof stdin_file === "string" && stdin_file.trim()) {
        const timeoutMs = parseRemoteTimeout(rest.timeout ?? DEFAULT_REMOTE_TIMEOUT_SECONDS) * 1000;
        const result = await remoteBash(runtime, rt, {
          command: rest.command,
          timeoutMs,
          stdinFile: stdin_file,
          guarded: true,
        }, signal);
        if (result.isError) {
          throw new Error(result.content.find((item) => item.type === "text")?.text ?? "Remote command failed");
        }
        return limitResult({ content: result.content, details: {} }, "exec");
      }
      return limitResult(await withContext(createBashTool(toolCwd(rt), { operations: remoteBashOps(rt) })).execute(id, rest, signal, update, remoteToolContext(ctx, rt)), "exec");
    },
  });

  // ---- the remote tool and /remote command -------------------------------------------------------------

  const statusText = (): string => {
    const projects = catalog().projects;
    const focused = focusedProject();
    const lines = [`Focus: ${focus === LOCAL_FOCUS ? `local (${localCwd})` : runtime.describe(focused ?? { name: focus, cwd: "?", connected: false }, projects)}`];
    if (!runtime.projects.length) lines.push("No remote projects in this session.");
    for (const rt of runtime.projects) {
      const ports = runtime.forwardsOf(rt.name);
      lines.push(`- ${runtime.describe(rt, projects)}: ${rt.connected ? "connected" : "disconnected"}${ports.length ? `; forwards: ${ports.join(", ")}` : ""}${projects[rt.name]?.guard ? `; guard: ${projects[rt.name]!.guard}` : ""}`);
    }
    const more = Object.keys(projects).filter((name) => !runtime.findSession(name)).length;
    if (more) lines.push(`${more} more saved: remote(action="list")`);
    if (focused?.connected) {
      const files = runtime.cachedInstructions(focused);
      const memory = runtime.memorySnapshot(focused.name, projects[focused.name]?.ssh);
      const fetchedAt = runtime.contextFetchedAt(focused);
      lines.push(
        `Project instructions (${focused.name}): ${files.length ? files.map((file) => instructionLabel(focused.name, file.path)).join(", ") : "none loaded"}${fetchedAt ? ` (fetched ${Math.round((Date.now() - fetchedAt) / 1000)}s ago)` : ""}${focused.contextError ? `; last refresh failed: ${focused.contextError}` : ""}`,
        `Project memory (${focused.name}): ${memory.error ? `invalid JSON (${memory.error})` : `${memory.entries.length} ${memory.entries.length === 1 ? "entry" : "entries"}`}; ${memory.path}`,
      );
    }
    return lines.join("\n");
  };

  const statusReport = async (signal?: AbortSignal): Promise<string> =>
    [statusText(), ...await runtime.gitStatusLines(signal)].join("\n");

  const contextDetails = (rt: SessionProject) => ({
    instructions: runtime.cachedInstructions(rt).map((file) => instructionLabel(rt.name, file.path)),
  });

  // Every result built here ends with exactly one `Focus:` line; `extra` (project context) goes before it.
  const actionResult = (summary: string, details: Record<string, unknown> = {}, extra = "") => ({
    content: [{ type: "text" as const, text: [summary, extra, `Focus: ${focusLabel(view())}`].filter(Boolean).join("\n") }],
    details: { summary, focus, ...details },
  });

  /** The project a name (or the focus) refers to; rejects projects that are not in this session. */
  const sessionTarget = (name: string | undefined, what: string): SessionProject => {
    const target = name ? runtime.findSession(name) : focusedProject();
    if (target) return target;
    if (name) throw new Error(`Project "${name}" is not in this session; connect it first with remote(action="connect", name="${name}")`);
    throw new Error(`The focus is local; pass name to choose the project to ${what}`);
  };

  const runForward = async (rt: SessionProject, mappings: string | undefined, ctx: any): Promise<string> => {
    const message = await runtime.forward(rt, mappings);
    status(ctx);
    const [head, ...rest] = message.split(". Not started: ");
    return rest.length
      ? `${head}; tool routing is unchanged. Not started: ${rest.join(". Not started: ")}`
      : `${head}; tool routing is unchanged`;
  };

  const memoryReport = (name: string, ssh?: string): { path: string; text: string; entries: unknown[] } => {
    const report = runtime.memoryReport(name, ssh);
    const entries = report.entries?.entries ?? [];
    const text = entries.length
      ? entries.map((entry) => `- ${entry.id}: ${entry.content}`).join("\n")
      : "(none)";
    return { path: report.path, text: `Memory for ${name}: ${report.path}\n${text}`, entries };
  };

  /** Runs a command on a connected project and returns the formatted, bounded result. */
  const runExec = async (rt: SessionProject, command: string, options: { timeout?: number; cwd?: string; signal?: AbortSignal }) => {
    const timeoutSeconds = parseRemoteTimeout(options.timeout ?? DEFAULT_REMOTE_TIMEOUT_SECONDS);
    const limits = configuredOutputLimits(catalog());
    return runtime.withReconnect(rt, (client) => execRemoteLimited(
      client, command, timeoutSeconds, limits.execMaxLines, limits.execMaxBytes, options.signal, options.cwd ?? rt.cwd,
    ), options.signal);
  };

  pi.registerTool({
    name: "remote",
    label: "Remote",
    description: "Manage saved remote SSH projects and the focus, where read, write, edit, bash, grep, find, and ls run by default. connect focuses the project unless focus=false; focus local returns to this machine. status compares git state (branch, HEAD, ahead/behind vs local) across connected projects. copy sends one file (max 50 MB) between local and connected projects.",
    promptSnippet: "Manage remote SSH projects and the tool focus",
    promptGuidelines: [
      "Find saved projects with remote list and connect by exact name; switch with focus. Use chdir to change a project's directory.",
      "Use remote add or edit only when the user asks to save or change a project; use remove only on an explicit user request.",
      "remote memory returns a project's memory file path; read/edit that file directly and delete entries only on an explicit user request.",
    ],
    parameters: Type.Object({
      action: StringEnum(REMOTE_ACTIONS),
      name: Type.Optional(Type.String({ description: "Exact project name (focus also accepts local)" })),
      ssh: Type.Optional(Type.String({ description: "ssh command or target, e.g. me@host or an ~/.ssh/config alias" })),
      cwd: Type.Optional(Type.String({ description: "Remote directory (~ ok), for add, edit, and chdir" })),
      note: Type.Optional(Type.String({ description: "One-line note; empty clears" })),
      guard: Type.Optional(Type.String({ description: "readonly (write/edit blocked, non-read-only bash asks the user) or confirm (write/edit/bash ask the user); empty clears" })),
      local: Type.Optional(Type.String({ description: "Local checkout path (status compares git HEADs against it); empty clears" })),
      forwards: Type.Optional(Type.String({ description: "Space-separated LOCAL_PORT:REMOTE_HOST:REMOTE_PORT" })),
      focus: Type.Optional(Type.Boolean({ description: "connect only: false keeps the current focus" })),
      from: Type.Optional(Type.String({ description: "copy source: local:<path> or <project>:<path>" })),
      to: Type.Optional(Type.String({ description: "copy destination, same form (a file path)" })),
      overwrite: Type.Optional(Type.Boolean({ description: "copy: replace an existing destination" })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      currentCtx = ctx;
      const projects = catalog();
      switch (params.action) {
        case "list":
          return { content: [{ type: "text", text: formatProjectList(view(projects.projects)) }], details: { focus, projects: Object.keys(projects.projects) } };
        case "status":
          return { content: [{ type: "text", text: await statusReport(signal) }], details: { focus, projects: runtime.projects.map(({ name, cwd, connected }) => ({ name, cwd, connected })) } };
        case "copy": {
          const text = await runtime.copy(params.from, params.to, params.overwrite === true, signal, { guarded: true });
          return { content: [{ type: "text", text }], details: { summary: text, from: params.from, to: params.to } };
        }
        case "add": {
          const name = validateProjectName(params.name);
          if (projects.projects[name]) throw new Error(`Project "${name}" already exists; use action "edit" to change it`);
          if (!params.ssh || !params.cwd) throw new Error("add requires name, ssh, and cwd");
          const project = applyProjectFields(undefined, { ssh: params.ssh, cwd: params.cwd, note: params.note, guard: params.guard, local: params.local, forwards: params.forwards });
          const probe = await runtime.probeProject(name, project.ssh, project.cwd, signal, true, routeFor(ctx));
          if (probe.kind === "missing-dir") throw new Error(probeMessage("add", name, probe, ""));
          projects.projects[name] = project;
          saveCatalog(CONFIG_FILE, projects);
          if (probe.kind !== "ok") return actionResult(probeMessage("add", name, probe, ""));
          const rt = await connectProject(name, ctx, { focus: params.focus, signal });
          return actionResult(`Saved and connected${params.focus === false ? " (focus unchanged)" : ""}: ${runtime.describe(rt)}`, contextDetails(rt), runtime.switchContextText(rt));
        }
        case "edit": {
          const name = params.name ?? "";
          const existing = projects.projects[name];
          if (!existing) throw new Error(unknownProjectMessage(projects, name));
          const fields: ProjectFields = { ssh: params.ssh, cwd: params.cwd, note: params.note, guard: params.guard, local: params.local, forwards: params.forwards };
          if (!Object.values(fields).some((value) => value !== undefined)) throw new Error("edit needs at least one of ssh, cwd, note, guard, local, forwards");
          const updated = applyProjectFields(existing, fields);
          if (updated.ssh !== existing.ssh && runtime.findSession(name)?.connected) throw new Error(`Project ${name} is connected; disconnect it before changing ssh`);
          const summary = `Updated remote project ${name} (${updated.ssh}, ${updated.cwd}).`;
          let probeNote: string | undefined;
          if ((updated.ssh !== existing.ssh || updated.cwd !== existing.cwd) && !runtime.findSession(name)?.connected) {
            const probe = await runtime.probeProject(name, updated.ssh, updated.cwd, signal, false, routeFor(ctx));
            if (probe.kind === "missing-dir") throw new Error(probeMessage("edit", name, probe, summary));
            if (probe.kind !== "ok") probeNote = probeMessage("edit", name, probe, summary);
          }
          projects.projects[name] = updated;
          saveCatalog(CONFIG_FILE, projects);
          return actionResult(probeNote ?? summary);
        }
        case "remove": {
          const name = params.name ?? "";
          if (!name) throw new Error("remove requires name");
          await removeProject(name, ctx);
          return actionResult(`Removed remote project ${name}; its memory file was kept.`);
        }
        case "connect": {
          if (!params.name) throw new Error("connect requires name");
          const rt = await connectProject(params.name, ctx, { focus: params.focus, signal });
          return actionResult(`Connected${params.focus === false ? " (focus unchanged)" : ""}: ${runtime.describe(rt)}`, contextDetails(rt), runtime.switchContextText(rt));
        }
        case "focus": {
          if (!params.name) throw new Error('focus requires name (a session project or "local")');
          const rt = await focusProject(params.name, ctx);
          return rt
            ? actionResult(`Tools now run on ${runtime.describe(rt)}.`, contextDetails(rt), runtime.switchContextText(rt))
            : actionResult("Tools now run on this machine.");
        }
        case "disconnect": {
          const name = params.name ?? (focus !== LOCAL_FOCUS ? focus : undefined);
          if (!name) return actionResult("Focus is already local; pass name to disconnect a specific project.");
          await disconnectProject(name, ctx);
          return actionResult(`Disconnected ${name}.`);
        }
        case "forget": {
          const name = params.name ?? (focus !== LOCAL_FOCUS ? focus : undefined);
          if (!name) throw new Error("forget requires name when the focus is local");
          await disconnectProject(name, ctx, true);
          return actionResult(`Disconnected ${name} and ended its shared login.`);
        }
        case "chdir": {
          if (!params.cwd) throw new Error("cwd is required for chdir");
          const rt = runtime.requireConnected(sessionTarget(params.name, "change directory for"));
          const before = runtime.cachedInstructions(rt);
          const resolved = await changeCwd(rt, params.cwd, ctx);
          const after = runtime.cachedInstructions(rt);
          let extra = "";
          if (rt.contextError) extra = `Project instructions for ${rt.name} could not be refreshed for ${resolved}: ${rt.contextError}`;
          else if (!sameInstructionPaths(before, after)) extra = after.length ? formatSwitchContext(rt.name, after, undefined) : `No project instructions found for ${resolved}.`;
          return { content: [{ type: "text", text: [`${rt.name} working directory: ${resolved}`, extra].filter(Boolean).join("\n") }], details: { project: rt.name, cwd: resolved, ...contextDetails(rt) } };
        }
        case "memory": {
          const name = params.name ?? (focus !== LOCAL_FOCUS ? focus : undefined);
          if (!name) throw new Error("memory requires name when the focus is local");
          const project = projects.projects[name];
          if (!project) throw new Error(unknownProjectMessage(projects, name));
          const report = memoryReport(name, project.ssh);
          return { content: [{ type: "text", text: report.text }], details: { project: name, path: report.path, entries: report.entries } };
        }
        case "forward": {
          const rt = sessionTarget(params.name, "forward ports for");
          return { content: [{ type: "text", text: await runForward(rt, params.forwards, ctx) }], details: { project: rt.name, forwards: runtime.forwardsOf(rt.name) } };
        }
        case "unforward": {
          const name = params.name ?? (focus !== LOCAL_FOCUS ? focus : undefined);
          await runtime.stopForwards(name);
          persistSessionState();
          return { content: [{ type: "text", text: name ? `Closed port forwards for ${name}.` : "Closed all extension-managed port forwards." }], details: { project: name } };
        }
      }
    },
    renderCall(params, theme) {
      return renderRemoteControlCall(params, theme);
    },
    renderResult(result, { expanded }, theme) {
      return renderRemoteControlResult(result, expanded, theme);
    },
  });

  const projectCompletionItems = (): AutocompleteItem[] =>
    Object.entries(catalog().projects).map(([name, project]) => {
      const rt = runtime.findSession(name);
      const state = name === focus ? "focus" : rt ? (rt.connected ? "connected" : "disconnected") : "saved";
      return { value: name, label: name, description: `${state}: ${project.ssh}, ${project.cwd}` };
    });

  const REMOTE_USAGE = "Usage: /remote [list] | add NAME SSH CWD [NOTE...] | edit NAME key=value... | remove NAME | connect NAME | focus NAME|local | disconnect [NAME] | status | copy FROM TO [--overwrite] | memory [NAME] | cd PATH | exec [--on NAME] [--timeout S] [--lines N] COMMAND | forward [MAPPINGS] | unforward | forget [NAME] | ssh ARGS... | config [KEY N]";

  pi.registerCommand("remote", {
    description: "Manage remote SSH projects: /remote [list] | add NAME SSH CWD [NOTE] | edit NAME key=value... | remove NAME | connect NAME | focus NAME|local | disconnect [NAME] | status | copy FROM TO [--overwrite] | memory [NAME] | cd PATH | exec [--on NAME] [--timeout S] [--lines N] COMMAND | forward [MAPPINGS] | unforward | forget [NAME] | ssh ARGS... | config",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => remoteArgumentCompletions(prefix, projectCompletionItems),
    handler: async (args, ctx) => {
      currentCtx = ctx;
      const input = args.trim().replace(/^\/?remote(?:\s+|$)/i, "").trim();
      const match = input.match(/^(\S+)\s*([\s\S]*)$/);
      const sub = match?.[1]?.toLowerCase() ?? "list";
      const rest = (match?.[2] ?? "").trim();
      const info = (text: string) => ctx.ui.notify(text, "info");
      const fail = (error: unknown) => ctx.ui.notify(firstLine((error as Error).message), "error");
      try {
        switch (sub) {
          case "list":
            return info(formatProjectList(view()));
          case "status":
            return info(await statusReport());
          case "copy": {
            const { from, to, overwrite } = parseCopyArgs(shellWords(rest));
            const message = await runtime.copy(from, to, overwrite, undefined, { guarded: false });
            announce(`User copied ${from} to ${to}`);
            return info(message);
          }
          case "add": {
            const { name, fields } = parseAddArgs(rest);
            validateProjectName(name);
            const projects = catalog();
            if (projects.projects[name]) throw new Error(`Project "${name}" already exists; use /remote edit ${name} key=value...`);
            const project = applyProjectFields(undefined, fields);
            const probe = await runtime.probeProject(name, project.ssh, project.cwd, undefined, false, routeFor(ctx));
            if (probe.kind === "missing-dir") throw new Error(probeMessage("add", name, probe, ""));
            projects.projects[name] = project;
            saveCatalog(CONFIG_FILE, projects);
            if (probe.kind !== "ok") return ctx.ui.notify(probeMessage("add", name, probe, ""), "warning");
            return info(`Saved remote project ${name} (${project.ssh}, ${project.cwd}). Connect with /remote connect ${name}`);
          }
          case "edit": {
            const { name, fields } = parseEditArgs(rest);
            const projects = catalog();
            const existing = projects.projects[name];
            if (!existing) throw new Error(unknownProjectMessage(projects, name));
            const updated = applyProjectFields(existing, fields);
            if (updated.ssh !== existing.ssh && runtime.findSession(name)?.connected) throw new Error(`Project ${name} is connected; disconnect it before changing ssh`);
            const summary = `Updated remote project ${name} (${updated.ssh}, ${updated.cwd}${updated.note ? `; ${updated.note}` : ""})`;
            let probeNote: string | undefined;
            if ((updated.ssh !== existing.ssh || updated.cwd !== existing.cwd) && !runtime.findSession(name)?.connected) {
              const probe = await runtime.probeProject(name, updated.ssh, updated.cwd, undefined, false, routeFor(ctx));
              if (probe.kind === "missing-dir") throw new Error(probeMessage("edit", name, probe, summary));
              if (probe.kind !== "ok") probeNote = probeMessage("edit", name, probe, summary);
            }
            projects.projects[name] = updated;
            saveCatalog(CONFIG_FILE, projects);
            status(ctx);
            announce(`User edited project ${name} (${updated.ssh}, ${updated.cwd})`);
            return probeNote ? ctx.ui.notify(probeNote, "warning") : info(summary);
          }
          case "remove": {
            if (!rest) throw new Error("Usage: /remote remove NAME");
            await removeProject(rest, ctx);
            announce(`User removed project ${rest}`);
            return info(`Removed remote project ${rest}; its memory file was kept`);
          }
          case "connect": {
            if (!rest) throw new Error("Usage: /remote connect NAME");
            const rt = await connectProject(rest, ctx);
            announce(`User connected ${runtime.describe(rt)}`);
            const notice = contextNotice(rt);
            return ctx.ui.notify(notice.text, notice.level);
          }
          case "focus": {
            if (!rest) throw new Error("Usage: /remote focus NAME|local");
            const rt = await focusProject(rest, ctx);
            announce(`User switched focus to ${rt ? runtime.describe(rt) : LOCAL_FOCUS}`);
            if (!rt) return info("Focus: local");
            const notice = contextNotice(rt);
            return ctx.ui.notify(`Focus: ${runtime.describe(rt)}. ${notice.text}`, notice.level);
          }
          case "disconnect": {
            const name = rest || (focus !== LOCAL_FOCUS ? focus : "");
            if (!name) return info("Focus is already local; use /remote disconnect NAME");
            await disconnectProject(name, ctx);
            return announce(`User disconnected ${name}`);
          }
          case "forget": {
            const name = rest || (focus !== LOCAL_FOCUS ? focus : "");
            if (!name) throw new Error("Usage: /remote forget NAME");
            await disconnectProject(name, ctx, true);
            return announce(`User disconnected ${name} and ended its shared login`);
          }
          case "memory": {
            const name = rest || (focus !== LOCAL_FOCUS ? focus : "");
            if (!name) throw new Error("Usage: /remote memory NAME (the focus is local)");
            const projects = catalog();
            if (!projects.projects[name]) throw new Error(unknownProjectMessage(projects, name));
            return info(memoryReport(name, projects.projects[name]!.ssh).text);
          }
          case "cd": {
            const rt = runtime.requireConnected(sessionTarget(undefined, "change directory for"));
            const resolved = await changeCwd(rt, rest || HOME_CWD, ctx);
            announce(`User changed ${rt.name} directory to ${resolved}`);
            return info(`${rt.name} path: ${resolved}`);
          }
          case "exec": {
            let execInput = rest;
            let displayLines = configuredDisplayLines(catalog());
            let timeoutSeconds = DEFAULT_REMOTE_TIMEOUT_SECONDS;
            let onName: string | undefined;
            while (execInput.startsWith("--")) {
              const option = execInput.match(/^--(lines|timeout|on)\s+(\S+)\s+([\s\S]+)$/i);
              if (!option) throw new Error("Expected --on NAME, --lines N or --timeout SECONDS followed by a command");
              const flag = option[1]!.toLowerCase();
              if (flag === "lines") displayLines = parseDisplayLines(option[2]);
              else if (flag === "on") onName = option[2];
              else timeoutSeconds = parseRemoteTimeout(option[2]);
              execInput = option[3]!;
            }
            if (!execInput) throw new Error("Usage: /remote exec [--on NAME] [--timeout S] [--lines N] COMMAND");
            if (!onName && focus === LOCAL_FOCUS) throw new Error("The focus is local; use /remote exec --on NAME COMMAND");
            const rt = runtime.requireConnected(sessionTarget(onName, "run the command on"));
            const formatted = await runExec(rt, execInput, { timeout: timeoutSeconds });
            const omitted = formatted.truncation.totalLines > displayLines
              ? `\n\n[Showing last ${Math.min(displayLines, formatted.truncation.totalLines)} of ${formatted.truncation.totalLines} lines]`
              : "";
            const fullOutput = formatted.fullOutputPath ? `\n[Full output: ${formatted.fullOutputPath}]` : "";
            return info(`${previewRemoteOutput(formatted.content, displayLines)}${omitted}${fullOutput}`);
          }
          case "forward": {
            const rt = runtime.requireConnected(sessionTarget(undefined, "forward ports for"));
            return info(await runForward(rt, rest, ctx));
          }
          case "unforward": {
            await runtime.stopForwards(focus !== LOCAL_FOCUS ? focus : undefined);
            return info(focus !== LOCAL_FOCUS ? `Closed port forwards for ${focus}` : "Closed all extension-managed port forwards");
          }
          case "ssh": {
            if (!rest) throw new Error("Usage: /remote ssh USER@HOST [-p PORT] [-i KEY] [-J [USER@]JUMP[:PORT][,...]]");
            const ssh = `ssh ${rest}`;
            parseSshCommand(ssh);
            const projects = catalog();
            let name = Object.entries(projects.projects).find(([, project]) => project.ssh === ssh)?.[0];
            if (!name) {
              name = projectNameForSsh(ssh, Object.keys(projects.projects));
              projects.projects[name] = { ssh, cwd: HOME_CWD };
              saveCatalog(CONFIG_FILE, projects);
            }
            const rt = await connectProject(name, ctx);
            announce(`User connected ${runtime.describe(rt)}`);
            const notice = contextNotice(rt);
            return ctx.ui.notify(notice.text, notice.level);
          }
          case "config": {
            const outputConfig = rest.match(/^(display-lines|read-max-lines|read-max-bytes|exec-max-lines|exec-max-bytes|turn-max-bytes)\s+(\S+)$/i);
            if (outputConfig) {
              const key = outputConfig[1]!.toLowerCase();
              const value = outputConfig[2]!;
              const projects = catalog();
              if (key === "display-lines") projects.displayLines = parseDisplayLines(value);
              else if (key === "read-max-lines") projects.readMaxLines = parseOutputLines(value, "Read max lines");
              else if (key === "read-max-bytes") projects.readMaxBytes = parseOutputBytes(value, "Read max bytes");
              else if (key === "exec-max-lines") projects.execMaxLines = parseOutputLines(value, "Exec max lines");
              else if (key === "exec-max-bytes") projects.execMaxBytes = parseOutputBytes(value, "Exec max bytes");
              else projects.turnMaxBytes = parseOutputBytes(value, "Turn max bytes", DEFAULT_MAX_BYTES * 4);
              saveCatalog(CONFIG_FILE, projects);
              return info(`SSH remote setting updated: ${key}=${value}`);
            }
            if (rest) throw new Error("Usage: /remote config [display-lines|read-max-lines|read-max-bytes|exec-max-lines|exec-max-bytes|turn-max-bytes N]");
            const projects = catalog();
            const limits = configuredOutputLimits(projects);
            return info(`SSH remote configuration: ${CONFIG_FILE}\nDisplay lines: ${configuredDisplayLines(projects)}\nRead output: ${limits.readMaxLines} lines / ${formatSize(limits.readMaxBytes)}\nExec output: ${limits.execMaxLines} lines / ${formatSize(limits.execMaxBytes)}\nPer-turn output: ${formatSize(limits.turnMaxBytes)}\nSaved projects: ${Object.keys(projects.projects).length} (see /remote list)`);
          }
          default:
            throw new Error(REMOTE_USAGE);
        }
      } catch (error) {
        if (sub === "connect" || sub === "ssh" || sub === "focus") status(ctx);
        fail(error);
      }
    },
  });

  // ---- events ------------------------------------------------------------------------------------------

  // Optional (older hosts may lack it): a muted one-line note instead of the default labelled box.
  pi.registerMessageRenderer?.(EVENT_MESSAGE_TYPE, (message: any, options: any, theme: any) => {
    const text = typeof message.content === "string" ? message.content : (message.content ?? []).map((part: any) => part.text ?? "").join("\n");
    return new Text(theme.fg("muted", text), options?.outputPad ?? 1, 0);
  });

  pi.on("turn_start", () => { turnBudget.used = 0; });
  pi.on("session_start", async (event, ctx) => {
    const settings = SettingsManager.create(ctx.cwd, getAgentDir(), {
      projectTrusted: ctx.isProjectTrusted(),
    });
    localBash = withContext(createBashTool(ctx.cwd, {
      shellPath: settings.getShellPath(),
      commandPrefix: settings.getShellCommandPrefix(),
    }));
    currentCtx = ctx;
    sessionReady = true;
    ctx.ui.addAutocompleteProvider(suppressRemoteCompletionsBeforeSuffix);
    for (const warning of startupWarnings.splice(0)) ctx.ui.notify(warning, warning.includes("migrated to projects") ? "info" : "warning");

    // Startup and resume never connect: the session's projects come back disconnected with focus local.
    // Reload, /new and fork carry the previous process's connections and, on a TUI host that can answer
    // prompts, re-establish them.
    const carry = event.reason === "reload" || event.reason === "new" || event.reason === "fork";
    const cached = carry ? credentialCache.projectsResume : undefined;
    credentialCache.projectsResume = undefined;
    const saved = loadSessionState(ctx);
    const target: SessionState | undefined = saved ?? (cached ? {
      version: 2, focus: cached.focus, projects: cached.projects.map(({ name, cwd, connected }) => ({ name, cwd, connected })),
    } : undefined);
    runtime.projects.length = 0;
    focus = LOCAL_FOCUS;
    if (!target) return status(ctx);
    const saveable = catalog().projects;
    const dropped: string[] = [];
    for (const project of target.projects) {
      if (saveable[project.name]) runtime.projects.push({ name: project.name, cwd: project.cwd, connected: false });
      else dropped.push(project.name);
    }
    if (dropped.length) ctx.ui.notify(`Remote project(s) no longer saved, dropped from this session: ${dropped.join(", ")}`, "warning");
    status(ctx);
    if (!carry || ctx.mode !== "tui") return;

    restoringSessionState = true;
    try {
      for (const project of target.projects.filter((p) => p.connected && runtime.findSession(p.name))) {
        try {
          const rt = await connectProject(project.name, ctx, { focus: false });
          const forwardValues = cached?.projects.find((p) => p.name === project.name)?.forwards ?? [];
          if (forwardValues.length) await runtime.startForwards(rt, forwardValues);
        } catch (error) {
          ctx.ui.notify(`SSH remote session restore failed for ${project.name}: ${firstLine((error as Error).message)}`, "error");
        }
      }
      if (target.focus !== LOCAL_FOCUS && runtime.findSession(target.focus)?.connected) focus = target.focus;
    } finally {
      restoringSessionState = false;
    }
    status(ctx);
    if (!saved) persistSessionState();
  });
  pi.on("session_shutdown", async (event) => {
    sessionReady = false;
    clearTimeout(noteTimer);
    noteTimer = undefined;
    pendingNotes.length = 0;
    ranOn.clear();
    const preserve = event.reason === "reload" || event.reason === "new" || event.reason === "fork";
    if (preserve && runtime.projects.length) {
      credentialCache.projectsResume = {
        focus,
        projects: runtime.projects.map(({ name, cwd, connected }) => ({ name, cwd, connected, forwards: runtime.forwardsOf(name) })),
      };
    } else {
      credentialCache.projectsResume = undefined;
    }
    await runtime.reset();
    await runtime.shutdown();
  });
  pi.on("user_bash", async (event, ctx) => {
    currentCtx = ctx;
    if (focus === LOCAL_FOCUS) return undefined;
    const rt = focusedProject();
    const failure = (message: string) => ({ result: { output: message, exitCode: 1, cancelled: false, truncated: false } });
    try {
      if (!rt) throw new Error(`Remote project ${focus} is not connected; reconnect with remote(action="connect", name="${focus}") or switch focus to local`);
      runtime.requireConnected(rt);
    } catch (error) { return failure((error as Error).message); }
    const cdTarget = standaloneCdTarget(event.command);
    if (cdTarget === undefined) return { operations: userBashOps(rt) };
    try {
      const resolved = await changeCwd(rt, cdTarget, ctx);
      return { result: { output: resolved, exitCode: 0, cancelled: false, truncated: false } };
    } catch (error) {
      return failure((error as Error).message);
    }
  });
  pi.on("before_agent_start", async (event) => {
    const host = event as unknown as PromptSectionHost;
    const sections: Record<string, string> = {};
    const projects = catalog().projects;
    sections.ssh_remote = remotePrompt(view(projects));
    // Project context (remote instruction files and project memory) is added only while the focus is a connected
    // remote project. Nothing here may throw or wait on the user: failures leave the prompt without that part.
    const focused = focusedProject()?.connected ? focusedProject() : undefined;
    let instructions: InstructionFile[] = [];
    if (focused) {
      try { sections.ssh_remote_project_memory = projectMemorySection(focused.name, runtime.memorySnapshot(focused.name, projects[focused.name]?.ssh)); }
      catch { /* the prompt goes ahead without the memory section */ }
      try { instructions = await runtime.ensureFreshContext(focused); }
      catch { /* keep going without instruction files */ }
    }
    const options = host.systemPromptOptions;
    if (options?.sections) {
      Object.assign(options.sections, sections);
      if (focused) {
        options.cwd = focused.cwd;
        // Keep the local files: the local project stays relevant. Remote ones are labelled ssh://<project>/<path>.
        options.contextFiles = [...(options.contextFiles ?? []), ...toContextFiles(focused.name, instructions)];
      }
      return undefined;
    }
    // Hosts that start the agent without structured prompt options (for example omp, which loads
    // Pi extensions through a legacy Pi shim) expose only the rendered system prompt and replace it
    // wholesale with the blocks they handed out. Append the same sections as tagged blocks.
    if (focused && instructions.length) {
      sections.ssh_remote_project_instructions = `Project instructions for ${focused.name} (apply while working on this project):\n${renderInstructionBlocks(focused.name, instructions)}`;
    }
    const blocks = renderPromptSections(sections);
    if (blocks.length === 0) return undefined;
    const rendered = host.systemPrompt;
    const systemPrompt = Array.isArray(rendered)
      ? [...rendered, ...blocks]
      : typeof rendered === "string"
        ? [rendered, ...blocks].join("\n\n")
        : undefined;
    // The Pi handler contract declares a string prompt; those hosts accept the block array.
    return systemPrompt === undefined ? undefined : { systemPrompt } as unknown as BeforeAgentStartEventResult;
  });
}
