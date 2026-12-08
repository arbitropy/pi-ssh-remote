/** Claude Code MCP server for pi-ssh-remote: one process per Claude Code session, speaking MCP over stdio. */

import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ElicitResultSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { configuredOutputLimits, loadCatalog, migrateCatalogFile, type Catalog } from "../../src/catalog.ts";
import { atomicWriteFileSync } from "../../src/atomic-write.ts";
import { migrateMemories, projectMemoryPath, serverIdsForSsh } from "../../src/memory.ts";
import { abortedError } from "../../src/exec.ts";
import pkg from "../../package.json" with { type: "json" };
import { CONFIG_FILE, MEMORY_DIR, usableDir } from "./paths.ts";
import { createSession, type Elicited } from "./session.ts";
import { createStartupLog } from "./startup-log.ts";
import { serverInstructions } from "./text.ts";
import { callTool, toolList, type ToolResult } from "./tools.ts";

const startupLog = createStartupLog(pkg.version);
startupLog("start");
const elapsed = (since: number): number => Math.round(performance.now() - since);

const DEFAULT_ELICITATION_TIMEOUT_MS = 120_000;
// Overridable so tests need not wait two minutes for a dialog nobody answers.
const ELICITATION_TIMEOUT_MS = (() => {
  const ms = Number(process.env.SSH_REMOTE_ELICITATION_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_ELICITATION_TIMEOUT_MS;
})();

// Migrate the version 1 catalog (and per-host memory) before anything reads it; warnings go on the first tool result.
const migrateStarted = performance.now();
const startupWarnings = migrateCatalogFile(CONFIG_FILE, MEMORY_DIR);
const migrateMs = elapsed(migrateStarted);

// The catalog is read once here; everything slow (memory import, launcher) waits until the client has its handshake.
const catalogStarted = performance.now();
let catalog: Catalog | undefined;
try { catalog = loadCatalog(CONFIG_FILE); } catch { /* an unreadable catalog shows up when a tool needs it */ }
const catalogMs = elapsed(catalogStarted);

// Claude Code's statusLine.command cannot point into the versioned plugin cache: keep a stable launcher in the plugin's data directory.
function writeStatuslineLauncher(): void {
  try {
    const dataDir = usableDir(process.env.SSH_REMOTE_PLUGIN_DATA);
    if (!dataDir || !isAbsolute(dataDir)) return;
    const here = dirname(fileURLToPath(import.meta.url));
    const cli = join(basename(here) === "dist" ? here : join(here, "..", "dist"), "cli.mjs");
    const script = `#!/bin/sh\nexec node '${cli.replaceAll("'", "'\\''")}' statusline\n`;
    const file = join(dataDir, "statusline.sh");
    mkdirSync(dataDir, { recursive: true });
    let current: string | undefined;
    try { current = readFileSync(file, "utf8"); } catch { /* first run */ }
    if (current !== script) atomicWriteFileSync(file, script, 0o755);
    chmodSync(file, 0o755);
  } catch { /* the status line is optional: never block the server */ }
}

const server = new Server({ name: "ssh", version: pkg.version }, {
  capabilities: { tools: {} },
  instructions: serverInstructions(Object.keys(catalog?.projects ?? {}).length),
});

// Form-mode elicitation with an empty schema: accept = allow. The SDK's elicitInput refuses a client that declared
// a bare `elicitation: {}` (form support is implied then), so the request is sent directly.
async function elicit(message: string, signal?: AbortSignal): Promise<Elicited> {
  const capability = server.getClientCapabilities()?.elicitation;
  if (!capability || (capability.form === undefined && capability.url !== undefined)) return "unsupported";
  try {
    const result = await server.request(
      { method: "elicitation/create", params: { mode: "form", message, requestedSchema: { type: "object", properties: {} } } },
      ElicitResultSchema,
      { signal, timeout: ELICITATION_TIMEOUT_MS },
    );
    return result.action;
  } catch (error) {
    if (signal?.aborted) throw abortedError();
    if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) return "timeout";
    return "cancel"; // transport failure, or a client that rejected the request (hosts that cannot show dialogs): never approved
  }
}

const session = createSession({ elicit, elicitationSeconds: Math.max(1, Math.round(ELICITATION_TIMEOUT_MS / 1000)) });
// SIGUSR1 = reset (sent by `ssh-remote session-start` from Claude Code's SessionStart hook on /clear and /resume).
// Both handlers are installed before the first session state file is written (session.persist() below): the default action of these signals kills the process.
process.on("SIGUSR1", () => { void session.reset().catch(() => {}); });
// SIGUSR2 = the conversation was compacted (`ssh-remote session-start` with source `compact`): connections stay, context is sent again.
process.on("SIGUSR2", () => { session.contextCompacted(); });
for (const warning of startupWarnings) session.announce(warning);

const tools = toolList(configuredOutputLimits(catalog ?? {}));
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

// The next result of any tool starts with the changes the model did not cause (reconnects, drops).
const withNotes = (result: ToolResult): ToolResult => {
  const notes = session.takeNotes();
  if (!notes.length) return result;
  const line = `[remote] ${notes.join("; ")}`;
  const first = result.content[0];
  if (first?.type === "text") return { ...result, content: [{ type: "text", text: `${line}\n${first.text}` }, ...result.content.slice(1)] };
  return { ...result, content: [{ type: "text", text: line }, ...result.content] };
};

server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
  withNotes(await callTool(session, request.params.name, request.params.arguments, extra.signal)));

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  try { await Promise.race([session.shutdown(), new Promise((resolve) => setTimeout(resolve, 3000))]); }
  finally { process.exit(0); }
}
process.stdin.on("end", () => { void shutdown(); });
process.stdin.on("close", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
process.once("SIGINT", () => { void shutdown(); });
server.onclose = () => { void shutdown(); };

session.persist();
const connectStarted = performance.now();
startupLog("listen", { migrate_ms: migrateMs, catalog_ms: catalogMs });
server.oninitialized = () => startupLog("ready", { initialized_ms: elapsed(connectStarted) });
await server.connect(new StdioServerTransport());

// After the handshake: the memory import and the status line launcher are not needed to answer the client.
setImmediate(() => {
  const started = performance.now();
  try {
    const missing = Object.entries(catalog?.projects ?? {}).filter(([name]) => !existsSync(projectMemoryPath(MEMORY_DIR, name)));
    for (const warning of migrateMemories(MEMORY_DIR, missing.map(([name, project]) => ({ name, serverIds: serverIdsForSsh(project.ssh) })))) session.announce(warning);
  } catch { /* memory import is best effort; the lazy path retries per project */ }
  const memoryMs = elapsed(started);
  writeStatuslineLauncher();
  startupLog("deferred", { memory_ms: memoryMs, launcher_ms: elapsed(started) - memoryMs });
});
