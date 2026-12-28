// Smoke test for the pi extension itself (index.ts and the pi-only modules in src/): loads it the way pi does, through pi's
// extension loader (jiti), with the shared code resolved from the ssh-remote-core package. No pi binary and no model are run.
// The shared modules are tested in ssh-remote-core. Run: npm test
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";

const index = fileURLToPath(new URL("../index.ts", import.meta.url));
const dirs = [mkdtempSync(join(tmpdir(), "pi-ext-cwd-")), mkdtempSync(join(tmpdir(), "pi-ext-agent-"))];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const loaded = await discoverAndLoadExtensions([index], dirs[0], dirs[1]);

// The same loader pi uses: jiti, from the copy that comes with pi-coding-agent (the extension itself is plain TypeScript).
const { createJiti } = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"))("jiti");
const jiti = createJiti(import.meta.url, { moduleCache: false });

test("index.ts loads through pi's loader and its default export is the extension function", async () => {
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  assert.equal(typeof (await jiti.import(index, { default: true })), "function");
});

test("the extension registers the remote tool and command, the routed built-in tools, and its event handlers", () => {
  const [extension] = loaded.extensions;
  assert.deepEqual([...extension.tools.keys()].sort(), ["bash", "edit", "find", "grep", "ls", "read", "remote", "write"]);
  assert.deepEqual([...extension.commands.keys()], ["remote"]);
  assert.deepEqual([...extension.handlers.keys()].sort(), ["before_agent_start", "session_shutdown", "session_start", "turn_start", "user_bash"]);
  const bashTool = extension.tools.get("bash");
  assert.ok(bashTool.definition.parameters.properties.stdin_file, "bash tool must expose optional stdin_file parameter");
  assert.equal(bashTool.definition.parameters.required?.includes("stdin_file") ?? false, false);
});

test("the pi-only modules load and use the shared core through its exports", async () => {
  const session = await jiti.import(fileURLToPath(new URL("../src/session.ts", import.meta.url)));
  assert.equal(typeof session.parseSessionState, "function");
  const prompt = await jiti.import(fileURLToPath(new URL("../src/prompt.ts", import.meta.url)));
  assert.equal(typeof prompt.remotePrompt, "function");
  assert.equal(typeof (await import("ssh-remote-core/catalog")).loadCatalog, "function");
  assert.equal(typeof (await import("ssh-remote-core/ssh/openssh")).createOpenSsh, "function");
  const coreSessionEsm = await import("ssh-remote-core/session");
  assert.equal(typeof coreSessionEsm.createSessionRuntime, "function");
  const coreSessionJiti = await jiti.import("ssh-remote-core/session");
  assert.equal(typeof coreSessionJiti.createSessionRuntime, "function");
  const coreOpsEsm = await import("ssh-remote-core/operations");
  assert.equal(typeof coreOpsEsm.remoteRead, "function");
  assert.equal(typeof coreOpsEsm.remoteGrep, "function");
  assert.equal(typeof coreOpsEsm.remoteBash, "function");
  const coreOpsJiti = await jiti.import("ssh-remote-core/operations");
  assert.equal(typeof coreOpsJiti.remoteRead, "function");
  const { SHARED_CONTEXT_GROUPS } = await import("ssh-remote-core/context");
  assert.ok(SHARED_CONTEXT_GROUPS.flat().includes("GEMINI.md"), "SHARED_CONTEXT_GROUPS must include GEMINI.md");
});
