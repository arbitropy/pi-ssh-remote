/** Tool schemas, argument validation, and handlers. Handlers throw plain Errors; `callTool` turns them into isError results. */

import type { ClientChannel } from "ssh2";
import { createReadStream, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import { quote } from "../../src/shell.ts";
import { DEFAULT_MAX_BYTES, formatSize } from "../../src/truncate.ts";
import {
  applyProjectFields, configuredOutputLimits, saveCatalog, unknownProjectMessage, validateProjectName, type ProjectFields,
} from "../../src/catalog.ts";
import { formatMemoryEntries, projectMemoryPath } from "../../src/memory.ts";
import { formatSwitchContext, sameInstructionPaths } from "../../src/context.ts";
import {
  DEFAULT_REMOTE_TIMEOUT_SECONDS, execRemote, isDirectoryMode, limitRemoteToolResult, openAbortableExec, OUTPUT_FOOTER_RESERVE_BYTES,
  REMOTE_SEARCH_TIMEOUT_SECONDS, remoteCommandLine, RemoteExecAccumulator, runExecChannel, sftpCall, sftpStat, untilAborted, withSftp, writeRemoteFileAtomic,
} from "../../src/exec.ts";
import { buildFindScript, buildGrepScript, FIND_DEFAULT_LIMIT, GrepCollector, grepLimits, GREP_DEFAULT_LIMIT, LineSplitter, parseFindOutput } from "../../src/remote-search.ts";
import { guardMeaning } from "../../src/guard.ts";
import { MAX_COPY_BYTES } from "../../src/copy.ts";
import { formatSavedList } from "./format.ts";
import { CONFIG_FILE, MEMORY_DIR } from "./paths.ts";
import type { Session, SessionProject } from "./session.ts";
import { PARAM, REMOTE_ACTIONS, toolDescriptions } from "./text.ts";

export type ContentItem = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export interface ToolResult { content: ContentItem[]; isError?: boolean }

type Args = Record<string, unknown>;
type Limits = ReturnType<typeof configuredOutputLimits>;

const IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_EDIT_BYTES = 10 * 1024 * 1024;
const MAX_LINE_CHARS = 2000;
const DEFAULT_BASH_TIMEOUT_MS = 120_000;
const MAX_BASH_TIMEOUT_MS = 3_600_000;
const READ_HINT = "[For remote files, read with offset/limit keeps the beginning.]";

const text = (value: string): ToolResult => ({ content: [{ type: "text", text: value }] });
const fail = (value: string): ToolResult => ({ isError: true, content: [{ type: "text", text: value }] });

/** Puts a line in front of a result's first text (or as its first item when it starts with an image). */
const prependText = (result: ToolResult, line: string, separator = "\n"): ToolResult => {
  const first = result.content[0];
  if (first?.type === "text") return { ...result, content: [{ type: "text", text: `${line}${separator}${first.text}` }, ...result.content.slice(1)] };
  return { ...result, content: [{ type: "text", text: line }, ...result.content] };
};

// ---- schemas ---------------------------------------------------------------------------------------------

const prop = (type: string, description?: string, extra: Record<string, unknown> = {}) => ({ type, ...(description ? { description } : {}), ...extra });
const ALWAYS_LOAD = { "anthropic/alwaysLoad": true };

export function toolList(limits: Limits) {
  const d = toolDescriptions(limits);
  const project = prop("string", PARAM.project);
  const filePath = prop("string", PARAM.file_path);
  return [
    {
      name: "remote", description: d.remote, _meta: ALWAYS_LOAD,
      inputSchema: {
        type: "object", required: ["action"],
        properties: {
          action: { type: "string", enum: [...REMOTE_ACTIONS] },
          name: prop("string", PARAM.name), ssh: prop("string", PARAM.ssh), cwd: prop("string", PARAM.cwd), note: prop("string", PARAM.note),
          guard: prop("string", PARAM.guard), local: prop("string", PARAM.local), forwards: prop("string", PARAM.forwards),
          from: prop("string", PARAM.from), to: prop("string", PARAM.to), overwrite: prop("boolean", PARAM.overwrite),
        },
      },
    },
    {
      name: "bash", description: d.bash, _meta: ALWAYS_LOAD, annotations: { destructiveHint: true },
      inputSchema: { type: "object", required: ["project", "command"], properties: { project, command: prop("string"), timeout: prop("number", PARAM.timeout), stdin_file: prop("string", PARAM.stdin_file) } },
    },
    {
      name: "read", description: d.read, _meta: ALWAYS_LOAD, annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: "object", required: ["project", "file_path"],
        properties: { project, file_path: filePath, offset: prop("integer", PARAM.offset, { minimum: 1 }), limit: prop("integer", PARAM.limit, { minimum: 1 }) },
      },
    },
    {
      name: "edit", description: d.edit, _meta: ALWAYS_LOAD, annotations: { destructiveHint: true },
      inputSchema: {
        type: "object", required: ["project", "file_path", "old_string", "new_string"],
        properties: { project, file_path: filePath, old_string: prop("string", PARAM.old_string), new_string: prop("string", PARAM.new_string), replace_all: prop("boolean", PARAM.replace_all, { default: false }) },
      },
    },
    {
      name: "write", description: d.write, annotations: { destructiveHint: true },
      inputSchema: { type: "object", required: ["project", "file_path", "content"], properties: { project, file_path: filePath, content: prop("string") } },
    },
    {
      name: "grep", description: d.grep, annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: "object", required: ["project", "pattern"],
        properties: {
          project, pattern: prop("string", PARAM.pattern), path: prop("string", PARAM.path), glob: prop("string", PARAM.glob),
          ignore_case: prop("boolean", PARAM.ignore_case), literal: prop("boolean", PARAM.literal),
          context: prop("integer", PARAM.context, { minimum: 0 }), limit: prop("integer", PARAM.grepLimit, { minimum: 1 }),
        },
      },
    },
    {
      name: "glob", description: d.glob, annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: "object", required: ["project", "pattern"],
        properties: { project, pattern: prop("string", PARAM.globPattern), path: prop("string", PARAM.path), limit: prop("integer", PARAM.globLimit, { minimum: 1 }) },
      },
    },
  ];
}

// ---- argument validation -----------------------------------------------------------------------------------

const reqString = (args: Args, name: string): string => {
  const value = args[name];
  if (typeof value !== "string") throw new Error(`Invalid argument: ${name} must be a string.`);
  return value;
};
const optString = (args: Args, name: string): string | undefined => args[name] === undefined ? undefined : reqString(args, name);
const optBool = (args: Args, name: string): boolean | undefined => {
  if (args[name] === undefined) return undefined;
  if (typeof args[name] !== "boolean") throw new Error(`Invalid argument: ${name} must be a boolean.`);
  return args[name] as boolean;
};
const optInt = (args: Args, name: string, min: number): number | undefined => {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) throw new Error(`Invalid argument: ${name} must be an integer >= ${min}.`);
  return value;
};

const fileLimits = (session: Session): Limits => configuredOutputLimits(session.catalog());

// ---- read --------------------------------------------------------------------------------------------------

// One round trip for text: a marker line (missing, dir, or the mime type) and then, for text mimes, the requested line range.
const readScript = (path: string, start: number, end: number, transferBytes: number): string => `p=${quote(path)}
if [ ! -e "$p" ]; then echo @@missing; exit 0; fi
if [ -d "$p" ]; then echo @@dir; exit 0; fi
m=unknown
if command -v file >/dev/null 2>&1; then m=$(file --mime-type -b -- "$p" 2>/dev/null); [ -n "$m" ] || m=unknown; fi
echo "@@mime $m"
case "$m" in
  text/*|*/json|*/ld+json|*/xml|*/javascript|*/x-sh|*/x-shellscript|*/x-empty|unknown) sed -n '${start},${end}p' "$p" | head -c ${transferBytes} ;;
esac`;

async function read(session: Session, args: Args, signal?: AbortSignal): Promise<ToolResult> {
  const rt = session.resolveProject(args.project);
  const filePath = reqString(args, "file_path");
  const offset = optInt(args, "offset", 1);
  const limit = optInt(args, "limit", 1);
  const path = await session.remotePath(rt, filePath);
  const limits = fileLimits(session);
  const start = offset ?? 1;
  const requested = Math.min(limit ?? limits.readMaxLines, limits.readMaxLines);
  const transferBytes = Math.min(DEFAULT_MAX_BYTES, limits.readMaxBytes + OUTPUT_FOOTER_RESERVE_BYTES + 4096);
  // One line more than asked, so a cut is detected and the footer can say how to continue.
  const output = (await untilAborted(session.withReconnect(rt, (client) => execRemote(client, readScript(path, start, start + requested, transferBytes), false, DEFAULT_REMOTE_TIMEOUT_SECONDS), signal), signal)).toString("utf8");
  const marker = /(?:^|\n)@@(missing|dir|mime ([^\n]*))(?:\n|$)/.exec(output);
  if (!marker) throw new Error(`Could not read ${path}: unexpected output from the remote.`);
  if (marker[1] === "missing") throw new Error(`File does not exist: ${path}`);
  if (marker[1] === "dir") throw new Error(`${path} is a directory; use bash ls or glob.`);
  const mime = marker[2]!;
  if (IMAGE_MIME_TYPES.includes(mime)) return readImage(session, rt, path, mime, signal);
  if (!/^text\/|\/(?:json|ld\+json|xml|javascript|x-sh|x-shellscript|x-empty)$/.test(mime) && mime !== "unknown") throw new Error(`Refusing to read binary file (${mime}): ${path}`);
  const body = output.slice(marker.index + marker[0].length);
  if (!body.length) {
    if (start > 1) throw new Error(`Offset ${start} is beyond the end of ${path}`);
    return text("(empty file)");
  }
  const lines = body.replace(/\n$/, "").split("\n");
  const numbered = lines.map((line, index) =>
    `${String(start + index).padStart(6)}\t${line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}… [line truncated]` : line}`).join("\n");
  const limited = limitRemoteToolResult({ content: [{ type: "text", text: numbered }] }, "read", limits, undefined, start, requested);
  return { content: limited.content };
}

async function readImage(session: Session, rt: SessionProject, path: string, mimeType: string, signal?: AbortSignal): Promise<ToolResult> {
  const data = await untilAborted(session.withReconnect(rt, (client) => withSftp(client, async (sftp) => {
    const attrs = await sftpStat(sftp, path);
    if (Number(attrs.size) > MAX_IMAGE_BYTES) return undefined;
    return sftpCall<Buffer>((done) => sftp.readFile(path, done));
  }), signal), signal);
  if (!data) throw new Error(`Refusing to read image over ${MAX_IMAGE_BYTES / 1024 / 1024} MB: ${path}`);
  return { content: [{ type: "image", data: data.toString("base64"), mimeType }] };
}

// ---- write and edit ----------------------------------------------------------------------------------------

async function write(session: Session, args: Args, signal?: AbortSignal): Promise<ToolResult> {
  const rt = session.resolveProject(args.project);
  const filePath = reqString(args, "file_path");
  const content = reqString(args, "content");
  await session.enforceGuard("write", rt, { path: filePath, content }, signal);
  const path = await session.remotePath(rt, filePath);
  const put = () => session.withReconnect(rt, (client) => withSftp(client, (sftp) => writeRemoteFileAtomic(client, sftp, path, content)), signal);
  try { await put(); }
  catch (error) {
    if ((error as { code?: unknown }).code !== 2) throw error; // SSH_FX_NO_SUCH_FILE: the parent directory is missing
    await session.withReconnect(rt, (client) => execRemote(client, `mkdir -p -- ${quote(posix.dirname(path))}`), signal);
    await put();
  }
  return text(`Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${path}`);
}

const countOccurrences = (haystack: string, needle: string): number => {
  let count = 0;
  for (let index = haystack.indexOf(needle); index !== -1; index = haystack.indexOf(needle, index + needle.length)) count++;
  return count;
};
const toCrlf = (value: string): string => value.replace(/\r?\n/g, "\r\n");
const cut = (value: string): string => value.slice(0, 200);

async function edit(session: Session, args: Args, signal?: AbortSignal): Promise<ToolResult> {
  const rt = session.resolveProject(args.project);
  const filePath = reqString(args, "file_path");
  const oldString = reqString(args, "old_string");
  const newString = reqString(args, "new_string");
  const replaceAll = optBool(args, "replace_all") === true;
  if (oldString === newString) throw new Error("No changes to make: old_string and new_string are exactly the same.");
  if (!oldString) throw new Error("old_string must not be empty; use write to create or replace a whole file.");
  await session.enforceGuard("edit", rt, { path: filePath, edits: [{ oldText: oldString, newText: newString }] }, signal);
  const path = await session.remotePath(rt, filePath);
  // Failures that are the model's to fix come back as data so they never look like a dropped connection to withReconnect.
  const outcome = await session.withReconnect(rt, (client) => withSftp(client, async (sftp): Promise<{ error: string } | { replaced: number }> => {
    let attrs;
    try { attrs = await sftpStat(sftp, path); }
    catch (error) {
      if ((error as { code?: unknown }).code === 2) return { error: `File does not exist: ${path}` };
      throw error;
    }
    if (isDirectoryMode(attrs.mode)) return { error: `${path} is a directory.` };
    if (Number(attrs.size) > MAX_EDIT_BYTES) return { error: `${path} is larger than ${MAX_EDIT_BYTES / 1024 / 1024} MB; edit it with bash instead.` };
    const bytes = await sftpCall<Buffer>((done) => sftp.readFile(path, done));
    const content = bytes.toString("utf8");
    if (!Buffer.from(content, "utf8").equals(bytes)) return { error: `${path} is not UTF-8 text` };
    let from = oldString;
    let to = newString;
    let count = countOccurrences(content, from);
    if (count === 0 && content.includes("\r\n") && from.includes("\n") && !from.includes("\r\n")) {
      from = toCrlf(from);
      to = toCrlf(to);
      count = countOccurrences(content, from);
    }
    if (count === 0) return { error: `String to replace not found in file.\nString: ${cut(oldString)}` };
    if (count > 1 && !replaceAll) {
      return { error: `Found ${count} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${cut(oldString)}` };
    }
    // split/join: the replacement text is literal (no `$` patterns).
    await writeRemoteFileAtomic(client, sftp, path, content.split(from).join(to));
    return { replaced: count };
  }), signal);
  if ("error" in outcome) throw new Error(outcome.error);
  return text(`The file ${path} has been updated (${outcome.replaced} ${outcome.replaced === 1 ? "replacement" : "replacements"}).`);
}

// ---- bash --------------------------------------------------------------------------------------------------

/** A bash `stdin_file`, checked before the guard: absolute, `~/` or relative to the local working directory. */
function checkStdinFile(session: Session, value: string): { path: string; size: number } {
  const home = (path: string): string => path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
  const path = resolve(session.localCwd, home(value));
  let stat;
  try { stat = statSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") throw new Error(`stdin_file not found: ${path}`);
    throw new Error(`stdin_file could not be read: ${path} (${(error as Error).message})`);
  }
  if (!stat.isFile()) throw new Error(`stdin_file is not a regular file: ${path}`);
  if (stat.size > MAX_COPY_BYTES) throw new Error(`stdin_file is larger than ${MAX_COPY_BYTES / 1024 / 1024} MB: ${path}`);
  return { path, size: stat.size };
}

/**
 * ssh2's `signal()` does nothing once the channel's writable side has ended (SSH itself allows a signal request after
 * EOF), but abort and timeout must still send TERM to the remote process (closing a channel alone does not stop it).
 * After a streamed stdin_file has ended the channel, this sends it through ssh2's protocol object, as signal() does.
 */
function signalAfterEof(stream: ClientChannel): void {
  const channel = stream as unknown as { outgoing?: { id: number; state: string }; _client?: { _protocol?: { signal(id: number, name: string): void } } };
  const viaWritable = stream.signal.bind(stream);
  stream.signal = (name: string): void => {
    viaWritable(name);
    if (stream.writable || !channel.outgoing || !["open", "eof"].includes(channel.outgoing.state)) return;
    try { channel._client?._protocol?.signal(channel.outgoing.id, name); } catch { /* channel may already be gone */ }
  };
}

/**
 * Streams a local file into the exec channel's stdin and ends it at EOF. Stops quietly when the command exits
 * without reading everything (the channel closes) and when the call is aborted.
 */
function streamStdin(stream: ClientChannel, path: string, signal?: AbortSignal): void {
  const source = createReadStream(path);
  const stop = (): void => { source.unpipe(stream); source.destroy(); };
  source.on("error", () => { stop(); try { stream.end(); } catch { /* channel may already be gone */ } });
  source.once("close", () => { signal?.removeEventListener("abort", stop); stream.off("close", stop); });
  stream.once("close", stop);
  signal?.addEventListener("abort", stop, { once: true });
  source.pipe(stream); // ends the channel's stdin at EOF
}

async function bash(session: Session, args: Args, signal?: AbortSignal): Promise<ToolResult> {
  const rt = session.resolveProject(args.project);
  const command = reqString(args, "command");
  const requested = args.timeout === undefined ? DEFAULT_BASH_TIMEOUT_MS : args.timeout;
  if (typeof requested !== "number" || !(requested > 0)) throw new Error("Invalid argument: timeout must be a number of milliseconds greater than 0.");
  const clamped = requested > MAX_BASH_TIMEOUT_MS;
  const timeout = clamped ? MAX_BASH_TIMEOUT_MS : requested;
  const stdinValue = optString(args, "stdin_file");
  const stdin = stdinValue?.trim() ? checkStdinFile(session, stdinValue.trim()) : undefined;
  try {
    const result = await runBash(session, rt, command, timeout, stdin, signal);
    return clamped ? prependText(result, `[timeout clamped to ${MAX_BASH_TIMEOUT_MS} ms]`) : result;
  } catch (error) {
    if (!clamped || signal?.aborted) throw error;
    return prependText(fail(error instanceof Error ? error.message : String(error)), `[timeout clamped to ${MAX_BASH_TIMEOUT_MS} ms]`);
  }
}

async function runBash(session: Session, rt: SessionProject, command: string, timeout: number, stdin: { path: string; size: number } | undefined, signal?: AbortSignal): Promise<ToolResult> {
  await session.enforceGuard("bash", rt, { command, ...(stdin ? { stdin: `${stdin.path} (${formatSize(stdin.size)})` } : {}) }, signal);
  const seconds = Math.ceil(timeout / 1000);
  const limits = fileLimits(session);
  const output = new RemoteExecAccumulator(limits.execMaxLines, limits.execMaxBytes);
  let result: { code: number | null; timedOut: boolean };
  try {
    // Without stdin_file the command reads /dev/null, so it gets EOF at once while the channel stays writable and
    // abort/timeout can use ssh2's public signal(). Only a streamed stdin_file ends the channel and needs signalAfterEof.
    const line = stdin ? remoteCommandLine(command, seconds, rt.cwd) : `${remoteCommandLine(command, seconds, rt.cwd)} </dev/null`;
    const stream = await session.withReconnect(rt, (client) => openAbortableExec(client, line, signal), signal);
    if (stdin) signalAfterEof(stream);
    const finished = runExecChannel(stream, seconds, (chunk) => output.append(chunk), (chunk) => output.append(chunk), signal);
    // Listeners are attached before the file is streamed in.
    if (stdin) streamStdin(stream, stdin.path, signal);
    result = await finished;
  } catch (error) {
    output.close();
    if (signal?.aborted) return fail("Command aborted");
    throw error;
  }
  const { code, timedOut } = result;
  const done = output.finish();
  done.text = done.text.replace(/\n+$/, ""); // the model gets the output without its final newline
  if (done.truncation.truncated) done.text += `\n${READ_HINT}`;
  const hasOutput = done.truncation.totalBytes > 0;
  if (timedOut || code === 124 || code === 137) return fail(`Command timed out after ${seconds} s${hasOutput ? `\n\n${done.text}` : ""}`);
  if (code !== 0) return fail(`${hasOutput ? `${done.text}\n\n` : ""}Exit code ${code ?? "unknown (killed by a signal)"}`);
  return text(done.text);
}

// ---- grep and glob -----------------------------------------------------------------------------------------

// Runs a shell script in `cwd` on one exec channel and returns its stdout; abort signals the remote process.
async function captureScript(session: Session, rt: SessionProject, script: string, cwd: string, signal?: AbortSignal): Promise<string> {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const { code, timedOut } = await session.withReconnect(rt, async (client) => {
    stdout.length = 0;
    stderr.length = 0;
    const stream = await openAbortableExec(client, remoteCommandLine(script, REMOTE_SEARCH_TIMEOUT_SECONDS, cwd), signal);
    return runExecChannel(stream, REMOTE_SEARCH_TIMEOUT_SECONDS, (chunk) => stdout.push(chunk), (chunk) => stderr.push(chunk), signal);
  }, signal);
  if (timedOut || code === 124 || code === 137) throw new Error(`Remote search timed out after ${REMOTE_SEARCH_TIMEOUT_SECONDS} seconds`);
  const output = Buffer.concat(stdout).toString("utf8");
  if (code !== 0 && !output.trim()) throw new Error(Buffer.concat(stderr).toString().trim() || `Remote search exited with code ${code}`);
  return output;
}

// Reproduces ripgrep's output (or GNU grep's when rg is missing) over one exec channel; the remote process is
// stopped as soon as the match limit and its trailing context are satisfied.
async function grep(session: Session, args: Args, signal?: AbortSignal): Promise<ToolResult> {
  const rt = session.resolveProject(args.project);
  const pattern = reqString(args, "pattern");
  if (!pattern) throw new Error("Invalid argument: pattern must not be empty.");
  const params = {
    pattern, path: optString(args, "path"), glob: optString(args, "glob"), ignoreCase: optBool(args, "ignore_case"),
    literal: optBool(args, "literal"), context: optInt(args, "context", 0), limit: optInt(args, "limit", 1),
  };
  const searchPath = await session.remotePath(rt, params.path || ".");
  let isDirectory: boolean;
  try {
    isDirectory = isDirectoryMode((await session.withReconnect(rt, (client) => withSftp(client, (sftp) => sftpStat(sftp, searchPath)), signal)).mode);
  } catch (error) {
    if ((error as { code?: unknown }).code === 2) throw new Error(`Path not found: ${searchPath}`);
    throw error;
  }
  const { limit, context } = grepLimits({ context: params.context, limit: params.limit ?? GREP_DEFAULT_LIMIT });
  const script = buildGrepScript(params, isDirectory ? "." : posix.basename(searchPath));
  const cwd = isDirectory ? searchPath : posix.dirname(searchPath);

  let collector!: GrepCollector;
  let stderr = "";
  let stoppedEarly = false;
  const { code, timedOut } = await session.withReconnect(rt, async (client) => {
    collector = new GrepCollector(limit, context, isDirectory);
    stderr = "";
    stoppedEarly = false;
    const splitter = new LineSplitter();
    const early = new AbortController();
    const stop = signal ? AbortSignal.any([signal, early.signal]) : early.signal;
    const feed = (lines: string[]) => {
      for (const line of lines) {
        if (collector.addLine(line)) { stoppedEarly = true; early.abort(); return; }
      }
    };
    const stream = await openAbortableExec(client, remoteCommandLine(script, REMOTE_SEARCH_TIMEOUT_SECONDS, cwd), stop);
    try {
      const outcome = await runExecChannel(stream, REMOTE_SEARCH_TIMEOUT_SECONDS, (chunk) => { if (!stoppedEarly) feed(splitter.push(chunk)); },
        (chunk) => { if (stderr.length < 16384) stderr += chunk.toString(); }, stop);
      feed(splitter.flush());
      return outcome;
    } catch (error) {
      if (stoppedEarly && !signal?.aborted) return { code: 0, timedOut: false };
      throw error;
    }
  }, signal);
  if (timedOut || code === 124 || code === 137) throw new Error(`Remote search timed out after ${REMOTE_SEARCH_TIMEOUT_SECONDS} seconds`);
  // rg and grep exit 1 for "no matches" and 2 for partial errors (for example unreadable directories).
  if (code !== 0 && code !== 1 && !(code === 2 && collector.matchCount > 0)) throw new Error(stderr.trim() || `Remote search exited with code ${code}`);
  const limited = limitRemoteToolResult({ content: [{ type: "text", text: collector.finish().text }] }, "search", fileLimits(session), undefined);
  return { content: limited.content };
}

async function glob(session: Session, args: Args, signal?: AbortSignal): Promise<ToolResult> {
  const rt = session.resolveProject(args.project);
  const pattern = reqString(args, "pattern");
  if (!pattern) throw new Error("Invalid argument: pattern must not be empty.");
  const limit = optInt(args, "limit", 1) ?? FIND_DEFAULT_LIMIT;
  const dir = await session.remotePath(rt, optString(args, "path") || ".");
  const results = parseFindOutput(await captureScript(session, rt, buildFindScript(pattern, dir, limit), dir, signal), dir).sort();
  const body = results.length ? results.join("\n") + (results.length >= limit ? `\n[Stopped at ${limit} results; narrow the pattern or raise limit.]` : "") : "No files found";
  const limited = limitRemoteToolResult({ content: [{ type: "text", text: body }] }, "search", fileLimits(session), undefined);
  return { content: limited.content };
}

// ---- remote ------------------------------------------------------------------------------------------------

async function remote(session: Session, args: Args, signal?: AbortSignal): Promise<ToolResult> {
  const action = args.action;
  if (typeof action !== "string" || !(REMOTE_ACTIONS as readonly string[]).includes(action)) throw new Error(`Invalid argument: action must be one of ${REMOTE_ACTIONS.join(", ")}.`);
  const name = optString(args, "name") ?? "";
  const fields: ProjectFields = {
    ssh: optString(args, "ssh"), cwd: optString(args, "cwd"), note: optString(args, "note"),
    guard: optString(args, "guard"), local: optString(args, "local"), forwards: optString(args, "forwards"),
  };
  const catalog = session.catalog();
  const need = (what: string): string => { if (!name) throw new Error(`${action} requires ${what}`); return name; };

  switch (action) {
    case "list":
      return text(formatSavedList(catalog.projects, (saved) => session.findSession(saved)));
    case "status":
      return text(await session.statusText(signal));
    case "connect": {
      need("name");
      const { rt, already, unavailableCwd } = await session.connect(name, signal);
      const project = session.catalog().projects[name];
      const lines = [already ? session.describe(rt).replace(" (", " is already connected (") : `Connected ${session.describe(rt)}`];
      if (unavailableCwd) lines.push(`SSH remote directory unavailable: ${unavailableCwd}; connected ${name} in default directory ${rt.cwd}`);
      if (project?.guard) lines.push(`Guard: ${project.guard} (${guardMeaning(project.guard)})`);
      if (project?.note) lines.push(`Note: ${project.note}`);
      lines.push(session.connectContextText(rt));
      lines.push(`Memory file: ${projectMemoryPath(MEMORY_DIR, name)} (edit it with the local Edit tool only when the user asks to remember or forget something).`);
      return text(lines.join("\n"));
    }
    case "disconnect":
      await session.disconnect(need("name"));
      return text(`Disconnected ${name}.`);
    case "forget":
      await session.disconnect(need("name"), true);
      return text(`Disconnected ${name} and cleared its cached credentials.`);
    case "chdir": {
      need("name");
      if (!fields.cwd) throw new Error("cwd is required for chdir");
      const rt = session.resolveProject(name);
      const before = session.cachedInstructions(rt);
      const resolved = await session.chdir(rt, fields.cwd);
      const after = session.cachedInstructions(rt);
      let extra = "";
      if (rt.contextError) extra = `Project instructions for ${rt.name} could not be refreshed for ${resolved}: ${rt.contextError}`;
      else if (!sameInstructionPaths(before, after)) {
        extra = after.length ? formatSwitchContext(rt.name, after, undefined) : `No project instructions found for ${resolved}.`;
        if (after.length) session.markContextDelivered(rt);
      }
      return text([`${rt.name} working directory: ${resolved}`, extra].filter(Boolean).join("\n"));
    }
    case "memory": {
      need("name");
      const project = catalog.projects[name];
      if (!project) throw new Error(unknownProjectMessage(catalog, name));
      const { path, entries } = session.memoryReport(name, project.ssh);
      return text(`Memory for ${name}: ${path}\n${formatMemoryEntries(entries)}\nEdit this local JSON file with Claude Code's Read/Edit tools: {"project":"${name}","entries":[{"id":"unique-id","content":"text"}]}. Keep valid JSON and unrelated entries; delete an entry only when the user explicitly asks.`);
    }
    case "copy":
      return text(await session.copy(args.from, args.to, optBool(args, "overwrite") === true, signal));
    case "forward":
      need("name");
      return text(await session.forward(session.resolveProject(name), fields.forwards));
    case "unforward":
      await session.stopForwards(name || undefined);
      return text(name ? `Closed port forwards for ${name}.` : "Closed all port forwards.");
    case "add": {
      const added = validateProjectName(args.name);
      if (catalog.projects[added]) throw new Error(`Project "${added}" already exists; use action "edit" to change it`);
      if (!fields.ssh || !fields.cwd) throw new Error("add requires name, ssh, and cwd");
      const project = applyProjectFields(undefined, fields);
      catalog.projects[added] = project;
      saveCatalog(CONFIG_FILE, catalog);
      session.persist();
      return text(`Saved remote project ${added} (${project.ssh}, ${project.cwd}). Not connected; connect with remote(action="connect", name="${added}").`);
    }
    case "edit": {
      const existing = catalog.projects[name];
      if (!existing) throw new Error(unknownProjectMessage(catalog, name));
      if (!Object.values(fields).some((value) => value !== undefined)) throw new Error("edit needs at least one of ssh, cwd, note, guard, local, forwards");
      const updated = applyProjectFields(existing, fields);
      if (updated.ssh !== existing.ssh && session.findSession(name)?.connected) throw new Error(`Project ${name} is connected; disconnect it before changing ssh`);
      catalog.projects[name] = updated;
      saveCatalog(CONFIG_FILE, catalog);
      session.persist();
      return text(`Updated remote project ${name} (${updated.ssh}, ${updated.cwd}).`);
    }
    default: { // remove
      if (!catalog.projects[need("name")]) throw new Error(unknownProjectMessage(catalog, name));
      await session.remove(name);
      delete catalog.projects[name];
      saveCatalog(CONFIG_FILE, catalog);
      return text(`Removed remote project ${name}; its memory file was kept.`);
    }
  }
}

// ---- dispatch ----------------------------------------------------------------------------------------------

const HANDLERS: Record<string, (session: Session, args: Args, signal?: AbortSignal) => Promise<ToolResult>> = { remote, bash, read, edit, write, grep, glob };

export async function callTool(session: Session, name: string, args: unknown, signal?: AbortSignal): Promise<ToolResult> {
  const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name]! : undefined;
  if (!handler) return fail(`Unknown tool: ${name}`);
  if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) return fail("Invalid arguments: expected an object.");
  let result: ToolResult;
  try { result = await handler(session, (args ?? {}) as Args, signal); }
  catch (error) {
    if (signal?.aborted) return fail("Aborted");
    result = fail(error instanceof Error ? error.message : String(error));
  }
  // After a compaction the first result for a project starts with its instructions and memory again.
  const input = (args ?? {}) as Args;
  const target = typeof input.project === "string" ? input.project : name === "remote" && typeof input.name === "string" ? input.name : undefined;
  const again = target === undefined ? undefined : session.takeRedelivery(target);
  return again === undefined ? result : prependText(result, again, "\n\n");
}
