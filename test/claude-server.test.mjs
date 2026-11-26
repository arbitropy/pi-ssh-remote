// Drives the bundled Claude Code MCP server over stdio against the local mock sshds (test/harness/mock-env.sh up).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const BUNDLE = join(root, "claude-code", "dist", "server.mjs");
const MOCK = "/tmp/pi-ssh-mock";
const probe = (port) => new Promise((resolve) => {
  const socket = connect(port, "127.0.0.1");
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", () => resolve(false));
});
const up = (await probe(2231)) && existsSync(BUNDLE);
const t = (name, fn) => test(name, { skip: up ? false : "mock sshds are not up (test/harness/mock-env.sh up) or the bundle is not built" }, fn);

const temps = [];
const tmp = (prefix) => { const dir = mkdtempSync(join(tmpdir(), prefix)); temps.push(dir); return dir; };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (check, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await sleep(100); } return false; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const uid = process.getuid?.() ?? "user";
const scratchBase = join(MOCK, "hosts", "bench", "app");
const scratch = join(scratchBase, `tmp-${Math.random().toString(36).slice(2, 10)}`);
const prodApp = join(MOCK, "hosts", "prod", "app");
const stagingApp = join(MOCK, "hosts", "staging", "app");
if (up) mkdirSync(scratch, { recursive: true });
after(() => { rmSync(scratch, { recursive: true, force: true }); for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

/** Starts a server on a fresh state dir. `answer` is what the next dialogs get; `elicitation: false` declares no capability. */
async function start({ elicitation = true, knownHosts = true, dropKnownHost } = {}) {
  const state = tmp("claude-state-");
  const xdg = tmp("claude-xdg-");
  const local = tmp("claude-local-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: local });
  writeFileSync(join(local, "README"), "x\n");
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "."], { cwd: local });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: local });
  if (knownHosts) {
    const hosts = JSON.parse(readFileSync(join(MOCK, "agent", "ssh-remote-known-hosts.json"), "utf8"));
    if (dropKnownHost) delete hosts[dropKnownHost];
    writeFileSync(join(state, "ssh-remote-known-hosts.json"), JSON.stringify(hosts));
  }
  const env = { HOME: join(MOCK, "home"), SSH_REMOTE_STATE_DIR: state, CLAUDE_PROJECT_DIR: local, XDG_RUNTIME_DIR: xdg, PATH: process.env.PATH };
  const transport = new StdioClientTransport({ command: process.execPath, args: [BUNDLE], env, stderr: "pipe" });
  const client = new Client({ name: "test", version: "1" }, { capabilities: elicitation ? { elicitation: {} } : {} });
  const dialogs = [];
  const ctl = { answer: "accept", dialogs, state, xdg, local, client, transport };
  if (elicitation) client.setRequestHandler(ElicitRequestSchema, async (request) => { dialogs.push(request.params.message); return { action: ctl.answer }; });
  await client.connect(transport);
  ctl.pid = transport.pid;
  ctl.call = async (name, args = {}, options) => {
    const result = await client.callTool({ name, arguments: args }, undefined, options);
    // The mock sshds run as the developer, whose login shell may complain on stderr; that is not what is under test.
    const text = result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").replace(/^.*\.bashrc: line \d+: .*\n?/gm, "");
    return { ...result, text };
  };
  ctl.stateFile = join(xdg, `ssh-remote-claude-${uid}`, `${process.pid}.json`);
  return ctl;
}

let main;
const bench = (path) => join(scratch, path);

t("1. tools/list: seven tools, alwaysLoad on four, project required, instructions", async () => {
  main = await start();
  const { tools } = await main.client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["bash", "edit", "glob", "grep", "read", "remote", "write"]);
  for (const tool of tools) {
    assert.equal(tool._meta?.["anthropic/alwaysLoad"], ["remote", "bash", "read", "edit"].includes(tool.name) ? true : undefined, tool.name);
    if (tool.name !== "remote") assert.ok(tool.inputSchema.required.includes("project"), tool.name);
  }
  assert.deepEqual(tools.find((tool) => tool.name === "remote").inputSchema.required, ["action"]);
  assert.match(main.client.getInstructions(), /Tools for saved remote SSH projects.*0 saved project\(s\)\./s);
});

t("2. remote add and list", async () => {
  for (const args of [
    { name: "bench", ssh: "mock-bench", cwd: scratch },
    { name: "prod", ssh: "mock-prod", cwd: prodApp, guard: "readonly" },
    { name: "staging", ssh: "mock-staging", cwd: stagingApp, guard: "confirm", note: "the staging box" },
  ]) assert.match((await main.call("remote", { action: "add", ...args })).text, /^Saved remote project/);
  const list = (await main.call("remote", { action: "list" })).text;
  assert.match(list, /^bench \| ssh mock-bench \| .*tmp-\w+ \| saved$/m);
  assert.match(list, /^prod \| ssh mock-prod \| .* \| saved\n  guard: readonly$/m);
  assert.match(list, /^staging \| ssh mock-staging \| .* \| saved \| the staging box\n  guard: confirm$/m);
});

t("3. project errors", async () => {
  const bad = async (args, tool = "read") => { const r = await main.call(tool, { file_path: "x", command: "true", ...args }); assert.equal(r.isError, true); return r.text; };
  assert.equal(await bad({ project: "prod" }), 'Remote project "prod" is not connected in this session; connect it first with remote(action="connect", name="prod").');
  assert.match(await bad({ project: "pro" }), /^No remote project named "pro"\. Did you mean: prod \(ssh mock-prod, /);
  assert.match(await bad({ project: "zzz" }), /^No remote project named "zzz"\. Use remote\(action="list"\)/);
  assert.equal(await bad({ project: "local" }, "bash"), `"local" is this machine; use Claude Code's own tools for local files and commands.`);
  assert.equal(await bad({}), "project is required: the name of a remote project connected in this session.");
  assert.equal(await bad({ project: "  " }), "project is required: the name of a remote project connected in this session.");
  assert.match((await main.call("nope")).text, /Unknown tool: nope/);
});

t("4. connect prod: instructions, memory path, session state file", async () => {
  const r = await main.call("remote", { action: "connect", name: "prod" });
  assert.equal(r.isError, undefined);
  assert.match(r.text, /^Connected prod \(ssh mock-prod, /);
  assert.match(r.text, /Guard: readonly \(write\/edit blocked; non-read-only bash needs user approval\)/);
  assert.match(r.text, /PROD-MARKER-7731/);
  // Claude Code loads both AGENTS.md and CLAUDE.md of a directory (AGENTS.md first).
  assert.match(r.text, /<instructions path="ssh:\/\/prod\/.*\/AGENTS\.md">/);
  assert.match(r.text, /<instructions path="ssh:\/\/prod\/.*\/CLAUDE\.md">\nProduction rules: never restart services without approval\.\n\n?<\/instructions>/);
  assert.ok(r.text.indexOf("/AGENTS.md") < r.text.indexOf("/CLAUDE.md"));
  const memory = r.text.match(/Memory file: (\S+) \(edit it with the local Edit tool/)?.[1];
  assert.ok(memory?.startsWith(main.state), memory);
  assert.ok(existsSync(memory));
  const state = JSON.parse(readFileSync(main.stateFile, "utf8"));
  assert.equal(state.version, 1);
  assert.equal(state.claudePid, process.pid);
  assert.equal(state.serverPid, main.pid);
  assert.equal(state.stateDir, main.state);
  assert.deepEqual(state.projects, [{ name: "prod", cwd: prodApp, connected: true, guard: "readonly" }]);
  assert.match((await main.call("remote", { action: "connect", name: "prod" })).text, /^prod is already connected \(ssh mock-prod, /);
});

t("5. read", async () => {
  const r = await main.call("read", { project: "prod", file_path: "src/app.py" });
  assert.equal(r.isError, undefined);
  assert.match((await main.call("read", { project: "prod", file_path: 5 })).text, /file_path must be a string/);
  assert.match((await main.call("read", { project: "prod", file_path: "x", offset: 0 })).text, /offset must be an integer >= 1/);
  assert.match(r.text, /^ {5}1\t/);
  assert.match(r.text, /^ *\d+\t.*def handle_payment\(/m);
  const window = (await main.call("read", { project: "prod", file_path: "src/app.py", offset: 3, limit: 2 })).text.split("\n");
  const full = r.text.split("\n");
  assert.deepEqual(window.slice(0, 2), full.slice(2, 4));
  assert.match(window[0], /^ {5}3\t/);
  assert.equal(window.at(-1), "[Showing 2 lines (16.0KB remote read limit). Use offset=5 to continue.]");
  const big = (await main.call("read", { project: "prod", file_path: join(prodApp, "big.txt") })).text;
  assert.match(big, /\[Showing \d+ lines \(.*\). Use offset=\d+ to continue\.\]$/);
  const next = Number(big.match(/offset=(\d+)/)[1]);
  assert.match((await main.call("read", { project: "prod", file_path: "big.txt", offset: next })).text, new RegExp(`^ *${next}\\t`));
  assert.match((await main.call("read", { project: "prod", file_path: "big.txt", offset: 999999 })).text, /^Offset 999999 is beyond the end of /);
  assert.equal((await main.call("read", { project: "prod", file_path: "nope.txt" })).text, `File does not exist: ${prodApp}/nope.txt`);
  assert.equal((await main.call("read", { project: "prod", file_path: "src" })).text, `${prodApp}/src is a directory; use bash ls or glob.`);
  writeFileSync(bench("blob.bin"), Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37 + 11) % 256)));
  await main.call("remote", { action: "connect", name: "bench" });
  const binary = await main.call("read", { project: "bench", file_path: "blob.bin" });
  assert.equal(binary.isError, true);
  assert.match(binary.text, /^Refusing to read binary file \(.+\): .*blob\.bin$/);
  writeFileSync(bench("empty.txt"), "");
  assert.equal((await main.call("read", { project: "bench", file_path: "empty.txt" })).text, "(empty file)");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  writeFileSync(bench("p.png"), png);
  const image = await main.client.callTool({ name: "read", arguments: { project: "bench", file_path: "p.png" } });
  assert.equal(image.content[0].type, "image");
  assert.equal(image.content[0].mimeType, "image/png");
  assert.ok(Buffer.from(image.content[0].data, "base64").equals(png));
});

t("6. write and edit", async () => {
  const w = await main.call("write", { project: "bench", file_path: "a/b/c.txt", content: "hello\nworld\nhello\n" });
  assert.equal(w.text, `Wrote 18 bytes to ${bench("a/b/c.txt")}`);
  assert.equal(readFileSync(bench("a/b/c.txt"), "utf8"), "hello\nworld\nhello\n");
  assert.deepEqual(readdirSync(bench("a/b")), ["c.txt"]);
  const file = "a/b/c.txt";
  const e1 = await main.call("edit", { project: "bench", file_path: file, old_string: "world", new_string: "there $& $1" });
  assert.equal(e1.text, `The file ${bench(file)} has been updated (1 replacement).`);
  assert.equal(readFileSync(bench(file), "utf8"), "hello\nthere $& $1\nhello\n");
  const missing = await main.call("edit", { project: "bench", file_path: file, old_string: "absent", new_string: "x" });
  assert.equal(missing.isError, true);
  assert.equal(missing.text, "String to replace not found in file.\nString: absent");
  const two = await main.call("edit", { project: "bench", file_path: file, old_string: "hello", new_string: "bye" });
  assert.equal(two.isError, true);
  assert.equal(two.text, "Found 2 matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: hello");
  const all = await main.call("edit", { project: "bench", file_path: file, old_string: "hello", new_string: "bye", replace_all: true });
  assert.match(all.text, /\(2 replacements\)\.$/);
  assert.equal(readFileSync(bench(file), "utf8"), "bye\nthere $& $1\nbye\n");
  assert.equal((await main.call("edit", { project: "bench", file_path: file, old_string: "a", new_string: "a" })).text, "No changes to make: old_string and new_string are exactly the same.");
  assert.match((await main.call("edit", { project: "bench", file_path: file, old_string: "", new_string: "a" })).text, /^old_string must not be empty/);
  assert.equal((await main.call("edit", { project: "bench", file_path: "nope.txt", old_string: "a", new_string: "b" })).text, `File does not exist: ${bench("nope.txt")}`);
  writeFileSync(bench("crlf.txt"), "one\r\ntwo\r\nthree\r\n");
  assert.equal((await main.call("edit", { project: "bench", file_path: "crlf.txt", old_string: "one\ntwo", new_string: "uno\ndos" })).isError, undefined);
  assert.equal(readFileSync(bench("crlf.txt"), "utf8"), "uno\r\ndos\r\nthree\r\n");
  writeFileSync(bench("latin1.txt"), Buffer.from([0x61, 0xe9, 0x62]));
  assert.match((await main.call("edit", { project: "bench", file_path: "latin1.txt", old_string: "a", new_string: "b" })).text, /is not UTF-8 text$/);
  assert.deepEqual(readdirSync(scratch).filter((name) => name.includes("pi-tmp")), []);
  // "~" resolves against the remote home, "@" is dropped
  assert.match((await main.call("write", { project: "bench", file_path: "@x.txt", content: "" })).text, new RegExp(`${bench("x.txt")}$`));
});

t("7. bash", async () => {
  assert.equal((await main.call("bash", { project: "bench", command: "echo $MOCK_HOST" })).text, "bench");
  assert.equal((await main.call("bash", { project: "bench", command: "pwd" })).text, scratch);
  const exit = await main.call("bash", { project: "bench", command: "echo out; echo err >&2; exit 3" });
  assert.equal(exit.isError, true);
  assert.match(exit.text, /^out\nerr\n\nExit code 3$/);
  const big = await main.call("bash", { project: "bench", command: "seq 1 5000" });
  assert.equal(big.isError, undefined);
  assert.match(big.text, /^\d+\n/);
  assert.match(big.text, /\n5000\n\n\[Showing lines \d+-500[01] of 500[01] .*Full output: (\S+)\]$/);
  const full = readFileSync(big.text.match(/Full output: ([^\]]+)\]/)[1], "utf8");
  assert.ok(full.split("\n").length >= 5001);
  const started = Date.now();
  const slow = await main.call("bash", { project: "bench", command: "echo before; sleep 5", timeout: 1000 });
  assert.equal(slow.isError, true);
  assert.match(slow.text, /^Command timed out after 1 s\n\nbefore$/);
  assert.ok(Date.now() - started < 10_000);
  assert.match((await main.call("bash", { project: "bench", command: "true", timeout: 0 })).text, /timeout must be a number/);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 1000);
  const t0 = Date.now();
  await assert.rejects(main.call("bash", { project: "bench", command: "sleep 41.7; echo late" }, { signal: controller.signal }));
  assert.ok(Date.now() - t0 < 4000, "the aborted call settles promptly");
  // the bracket keeps this command line from matching its own pattern
  const gone = await waitFor(async () => (await main.call("bash", { project: "bench", command: "pgrep -f 'sleep 41[.]7' || true" })).text === "");
  assert.ok(gone, "the remote sleep was stopped");
});

t("8. grep and glob", async () => {
  const hit = (await main.call("grep", { project: "prod", pattern: "handle_payment" })).text;
  assert.match(hit, /^src\/app\.py:9: def handle_payment\(/m);
  assert.match((await main.call("grep", { project: "prod", pattern: "HANDLE_PAYMENT", ignore_case: true, literal: true, path: "src" })).text, /^app\.py:9:/m);
  assert.equal((await main.call("grep", { project: "prod", pattern: "no-such-string-xyz" })).text, "No matches found");
  assert.match((await main.call("grep", { project: "prod", pattern: "x", path: "nope" })).text, /^Path not found: /);
  const files = (await main.call("glob", { project: "prod", pattern: "**/*.py" })).text.split("\n");
  assert.ok(files.includes("src/app.py") && files.includes("src/api/views.py"), files.join(","));
  assert.ok(files.every((file) => !file.startsWith("/")));
  assert.equal((await main.call("glob", { project: "prod", pattern: "*.nothing" })).text, "No files found");
  const capped = (await main.call("glob", { project: "prod", pattern: "**/*.py", limit: 1 })).text;
  assert.match(capped, /\n\[Stopped at 1 results; narrow the pattern or raise limit\.\]$/);
});

t("9. guards", async () => {
  main.dialogs.length = 0;
  const blocked = await main.call("write", { project: "prod", file_path: "x", content: "y" });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.text, "Blocked: prod has guard readonly, which forbids write. Ask the user to make this change or to relax the guard (ssh-remote edit prod guard=).");
  assert.match((await main.call("edit", { project: "prod", file_path: "x", old_string: "a", new_string: "b" })).text, /forbids edit\./);
  assert.equal((await main.call("bash", { project: "prod", command: "cat AGENTS.md" })).text.includes("PROD-MARKER-7731"), true);
  assert.deepEqual(main.dialogs, []);

  main.answer = "decline";
  const declined = await main.call("bash", { project: "prod", command: "touch x" });
  assert.equal(declined.isError, true);
  assert.equal(declined.text, "The user did not approve this command on prod (guard: readonly). Do not retry; ask the user how to proceed.");
  assert.equal(main.dialogs.length, 1);
  assert.match(main.dialogs[0], /^prod \(guard: readonly\)\nbash:\ntouch x\n\nNot recognized as read-only: touch x$/);
  assert.equal(existsSync(join(prodApp, "x")), false);
  main.answer = "cancel";
  assert.match((await main.call("bash", { project: "prod", command: "touch x" })).text, /^The user did not approve/);

  main.answer = "accept";
  await main.call("remote", { action: "connect", name: "staging" });
  main.dialogs.length = 0;
  assert.equal((await main.call("bash", { project: "staging", command: "echo hi" })).text, "hi");
  assert.deepEqual(main.dialogs, ["staging (guard: confirm)\nbash:\necho hi"]);
  main.answer = "decline";
  assert.match((await main.call("write", { project: "staging", file_path: "nope.txt", content: "y" })).text, /^The user did not approve this write on staging/);
  assert.match(main.dialogs.at(-1), /^staging \(guard: confirm\)\nwrite: nope\.txt \(1 bytes\)$/);
  assert.equal(existsSync(join(stagingApp, "nope.txt")), false);
  main.answer = "accept";

  // copy into a guarded project is judged like write
  assert.match((await main.call("remote", { action: "copy", from: "local:/etc/hostname", to: "prod:y.txt" })).text, /forbids copying files into it\./);

  const quiet = await start({ elicitation: false });
  try {
    await quiet.call("remote", { action: "add", name: "staging", ssh: "mock-staging", cwd: stagingApp, guard: "confirm" });
    await quiet.call("remote", { action: "connect", name: "staging" });
    const none = await quiet.call("bash", { project: "staging", command: "echo hi" });
    assert.equal(none.isError, true);
    assert.equal(none.text, "bash on staging (guard: confirm) needs the user's approval, but this client cannot ask. Do not retry; ask the user to run it or to relax the guard (ssh-remote edit staging guard=).");
  } finally { await quiet.client.close(); }
});

t("10. host-key trust through a dialog", async () => {
  const c = await start({ dropKnownHost: "127.0.0.1:2232" });
  try {
    await c.call("remote", { action: "add", name: "staging", ssh: "mock-staging", cwd: stagingApp });
    const file = join(c.state, "ssh-remote-known-hosts.json");
    assert.equal("127.0.0.1:2232" in JSON.parse(readFileSync(file, "utf8")), false);
    c.answer = "decline";
    const declined = await c.call("remote", { action: "connect", name: "staging" });
    assert.equal(declined.isError, true);
    assert.match(declined.text, /was not trusted/);
    assert.match(c.dialogs[0], /^Trust SSH host\n.*\nHost key: SHA256:\S+\nTrust and save this key\?$/s);
    assert.equal("127.0.0.1:2232" in JSON.parse(readFileSync(file, "utf8")), false);
    c.answer = "accept";
    assert.match((await c.call("remote", { action: "connect", name: "staging" })).text, /^Connected staging/);
    assert.equal(JSON.parse(readFileSync(file, "utf8"))["127.0.0.1:2232"], JSON.parse(readFileSync(join(MOCK, "agent", "ssh-remote-known-hosts.json"), "utf8"))["127.0.0.1:2232"]);
  } finally { await c.client.close(); }
});

t("11. an encrypted key without an agent fails with guidance", async () => {
  const c = await start(); // the pool shares one connection per host, so this needs a server that has none yet
  try {
    await c.call("remote", { action: "add", name: "enc", ssh: "mock-prod-enc", cwd: prodApp });
    const started = Date.now();
    const r = await c.call("remote", { action: "connect", name: "enc" });
    assert.equal(r.isError, true);
    assert.match(r.text, /ssh-agent/);
    assert.match(r.text, /Claude Code can't ask for secrets/);
    assert.ok(Date.now() - started < 10_000);
    assert.deepEqual(c.dialogs, []);
    assert.match((await c.call("remote", { action: "remove", name: "enc" })).text, /^Removed remote project enc/);
  } finally { await c.client.close(); }
});

t("12. status, copy, disconnect", async () => {
  const status = (await main.call("remote", { action: "status" })).text;
  assert.match(status, /^- bench \(ssh mock-bench, .*\): connected$/m);
  assert.match(status, /^- prod \(ssh mock-prod, .*\): connected; guard: readonly$/m);
  assert.match(status, /^- staging \(ssh mock-staging, .*\): connected; guard: confirm$/m);
  assert.match(status, /git/i);
  assert.match(status, /main/);
  const source = join(main.local, "payload.bin");
  const bytes = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7 + 3) % 251));
  writeFileSync(source, bytes);
  const out = await main.call("remote", { action: "copy", from: `local:${source}`, to: `bench:${bench("x")}` });
  assert.match(out.text, /^Copied .* from local:.* to bench:.*\.$/);
  assert.ok(readFileSync(bench("x")).equals(bytes));
  const back = join(main.local, "back.bin");
  await main.call("remote", { action: "copy", from: `bench:${bench("x")}`, to: "local:back.bin" });
  assert.ok(readFileSync(back).equals(bytes));
  assert.match((await main.call("remote", { action: "copy", from: "local:payload.bin", to: "bench:x" })).text, /Destination already exists/);
  assert.match((await main.call("remote", { action: "copy", from: "local:payload.bin", to: "bench:x", overwrite: true })).text, /^Copied/);

  assert.equal((await main.call("remote", { action: "chdir", name: "bench", cwd: "a" })).text, `bench working directory: ${bench("a")}`); // the same ancestor AGENTS.md applies: nothing new to show
  assert.equal((await main.call("bash", { project: "bench", command: "pwd" })).text, bench("a"));
  assert.equal((await main.call("read", { project: "bench", file_path: "b/c.txt" })).text.includes("bye"), true);
  const memory = (await main.call("remote", { action: "memory", name: "prod" })).text;
  assert.match(memory, /^Memory for prod: .*\.json\n/);
  assert.match(memory, /Edit this local JSON file with Claude Code's Read\/Edit tools: \{"project":"prod"/);

  assert.equal((await main.call("remote", { action: "disconnect", name: "bench" })).text, "Disconnected bench.");
  const after = await main.call("read", { project: "bench", file_path: "x" });
  assert.equal(after.isError, true);
  assert.match(after.text, /^Remote project "bench" is not connected in this session; connect it first/);
  assert.match((await main.call("remote", { action: "status" })).text, /^- bench \(.*\): disconnected$/m);
  assert.match((await main.call("remote", { action: "forget", name: "bench" })).text, /cleared its cached credentials/);
});

t("13. closing the client stops the server and removes its state file", async () => {
  assert.ok(existsSync(main.stateFile));
  await main.client.close();
  assert.ok(await waitFor(() => !alive(main.pid)), "server exited");
  assert.equal(existsSync(main.stateFile), false);
});

t("14. SIGUSR1 resets the server to its startup state (the /clear hook)", async () => {
  const fresh = await start();
  try {
    await fresh.call("remote", { action: "add", name: "bench", ssh: "mock-bench", cwd: scratch });
    assert.match((await fresh.call("remote", { action: "connect", name: "bench" })).text, /^Connected bench /);
    assert.equal(JSON.parse(readFileSync(fresh.stateFile, "utf8")).projects.length, 1);
    const serverPid = JSON.parse(readFileSync(fresh.stateFile, "utf8")).serverPid;
    assert.equal(serverPid, fresh.pid);
    process.kill(serverPid, "SIGUSR1");
    assert.ok(await waitFor(() => JSON.parse(readFileSync(fresh.stateFile, "utf8")).projects.length === 0, 3000), "session list emptied");
    assert.ok(alive(serverPid), "the server survives the reset");
    const after = await fresh.call("read", { project: "bench", file_path: "x" });
    assert.equal(after.isError, true);
    assert.match(after.text, /^Remote project "bench" is not connected in this session; connect it first/);
    assert.match((await fresh.call("remote", { action: "status" })).text, /^Nothing connected in this session\./);
    assert.match((await fresh.call("remote", { action: "connect", name: "bench" })).text, /^Connected bench /);
    assert.equal((await fresh.call("bash", { project: "bench", command: "echo $MOCK_HOST" })).text, "bench");
  } finally {
    await fresh.client.close();
  }
});
