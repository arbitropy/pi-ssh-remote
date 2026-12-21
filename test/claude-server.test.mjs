// Drives the bundled Claude Code MCP server over stdio against the local mock sshds (test/harness/mock-env.sh up).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { chdirLine, connectedLine, describeProject } from "../claude-code/src/text.ts";
import { exitMasters, KNOWN_HOSTS as MOCK_KNOWN_HOSTS, SSH_CONFIG } from "./ssh-helpers.mjs";
import { startPasswordSshd } from "./harness/password-sshd.mjs";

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
after(() => { rmSync(scratch, { recursive: true, force: true }); for (const dir of temps) { exitMasters(dir); rmSync(dir, { recursive: true, force: true }); } });

/** Starts a server on a fresh state dir. `answer` is what the next dialogs get; `elicitation: false` declares no capability. */
async function start({ elicitation = true, knownHosts = true, dropKnownHost, desktop = false, passwordHost, env: extraEnv = {} } = {}) {
  const state = tmp("claude-state-");
  const xdg = tmp("claude-xdg-");
  const local = tmp("claude-local-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: local });
  writeFileSync(join(local, "README"), "x\n");
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "."], { cwd: local });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: local });
  // This server's own known_hosts (the harness's lines, minus the host to drop) and a copy of the harness ssh config that uses it.
  const knownHostsFile = join(state, "known_hosts");
  const lines = knownHosts ? readFileSync(MOCK_KNOWN_HOSTS, "utf8").split("\n").filter((line) => line && !(dropKnownHost && line.startsWith(`[${dropKnownHost.replace(/:(\d+)$/, "]:$1")} `))) : [];
  writeFileSync(knownHostsFile, lines.length ? `${lines.join("\n")}\n` : "");
  const sshConfig = join(state, "ssh_config");
  writeFileSync(sshConfig, readFileSync(SSH_CONFIG, "utf8").replaceAll(MOCK_KNOWN_HOSTS, knownHostsFile));
  if (passwordHost) { // the password-only test server, as alias `pw-box`
    writeFileSync(knownHostsFile, `${readFileSync(knownHostsFile, "utf8")}${passwordHost.hostKeyLine}\n`);
    writeFileSync(sshConfig, `${readFileSync(sshConfig, "utf8")}\nHost pw-box\n  HostName 127.0.0.1\n  Port ${passwordHost.port}\n  User tester\n  PreferredAuthentications password\n  PubkeyAuthentication no\n  NumberOfPasswordPrompts 1\n  IdentityAgent none\n  UserKnownHostsFile ${knownHostsFile}\n  GlobalKnownHostsFile /dev/null\n`);
  }
  // The dialog stand-in: its answer is the file `dialogAnswer` ("accept" prints yes / the secret, "decline" exits 1); every call is logged.
  const dialog = join(state, "dialog.sh");
  const dialogLog = join(state, "dialog.log");
  writeFileSync(dialog, `#!/bin/sh\necho "$1" >> '${dialogLog}'\nanswer=$(cat '${join(state, "dialog-answer")}' 2>/dev/null || echo decline)\n[ "$answer" = decline ] && exit 1\n[ "$1" = hostkey ] && echo yes || echo "$answer"\n`, { mode: 0o755 });
  writeFileSync(join(state, "dialog-answer"), "decline");
  const env = {
    HOME: join(MOCK, "home"), SSH_REMOTE_STATE_DIR: state, CLAUDE_PROJECT_DIR: local, XDG_RUNTIME_DIR: xdg, PATH: process.env.PATH,
    SSH_REMOTE_SSH_CONFIG: sshConfig, SSH_REMOTE_LOGIN_IDLE: "90s", ...extraEnv,
  };
  if (desktop) Object.assign(env, { DISPLAY: ":99", SSH_REMOTE_DIALOG: dialog });
  const transport = new StdioClientTransport({ command: process.execPath, args: [BUNDLE], env, stderr: "pipe" });
  const client = new Client({ name: "test", version: "1" }, { capabilities: elicitation ? { elicitation: {} } : {} });
  const dialogs = [];
  const ctl = { answer: "accept", dialogs, state, xdg, local, client, transport, knownHostsFile, dialogLog, setDialog: (answer) => writeFileSync(join(state, "dialog-answer"), answer) };
  if (elicitation) client.setRequestHandler(ElicitRequestSchema, async (request) => { dialogs.push(request.params.message); return ctl.answer === "hang" ? new Promise(() => {}) : { action: ctl.answer }; });
  await client.connect(transport);
  ctl.pid = transport.pid;
  ctl.call = async (name, args = {}, options) => {
    const result = await client.callTool({ name, arguments: args }, undefined, options);
    // The mock sshds run as the developer, whose login shell may complain on stderr; that is not what is under test.
    // The complaint is cut out wherever it landed: stderr may arrive before or after stdout, even inside a line without newline.
    const text = result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").split("\n")
      .flatMap((line) => { const noise = /(\/\S*)?\.bashrc: line \d+: .*$/.exec(line); return !noise ? [line] : noise.index > 0 ? [line.slice(0, noise.index)] : []; }).join("\n");
    return { ...result, text };
  };
  /** Saves projects straight into the catalog (no login, no directory check), for tests of what happens after saving. */
  ctl.seed = ({ name, ...fields }) => {
    const file = join(state, "ssh-remote-config.json");
    const config = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 2, projects: {} };
    config.projects[name] = { ...fields, ssh: /^ssh\s/.test(fields.ssh) ? fields.ssh : `ssh ${fields.ssh}` };
    writeFileSync(file, JSON.stringify(config));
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
  assert.match(main.client.getInstructions(), /^- Stay connected for the whole session \(connections are pooled and cheap\); disconnect only when the user asks\.$/m);
  const instructions = main.client.getInstructions();
  assert.ok(instructions.length < 4096, `server instructions are ${instructions.length} characters`);
  assert.match(instructions, /^- Logins use the user's OpenSSH \(~\/\.ssh\/config, known_hosts, keys, agent\); when one needs the user, the error says exactly what to ask them to do\.$/m);
  const remote = tools.find((tool) => tool.name === "remote").description;
  assert.match(remote, /disconnect \(only this conversation\)/);
  assert.match(remote, /forget \(ends the shared SSH login for the project's host; every session using it must log in again\)/);
  assert.match(remote, /add \(saves and connects: checks the login and the directory\)\/edit\/remove saved projects/);
  assert.doesNotMatch(JSON.stringify([instructions, tools]), /trust store|cached credentials|known-hosts/);
  const bash = tools.find((tool) => tool.name === "bash");
  assert.match(bash.description, /timeout in ms \(default 120000, max 3600000\)\. For file contents use read, which keeps the beginning and pages with offset\.$/);
  assert.equal(bash.inputSchema.properties.stdin_file.description, "Local file streamed to the command's stdin, e.g. SQL for psql -f -");
  assert.deepEqual(bash.inputSchema.required, ["project", "command"]);
});

t("2. saved projects are listed", async () => {
  for (const args of [
    { name: "bench", ssh: "mock-bench", cwd: scratch },
    { name: "prod", ssh: "mock-prod", cwd: prodApp, guard: "readonly" },
    { name: "staging", ssh: "mock-staging", cwd: stagingApp, guard: "confirm", note: "the staging box" },
  ]) main.seed(args);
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
  assert.match(big.text, /\n5000\n\n\[Showing lines \d+-500[01] of 500[01] .*Full output: (\S+)\]\n\[For remote files, read with offset\/limit keeps the beginning\.\]$/);
  assert.doesNotMatch(exit.text, /For remote files/);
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
  // With stdin_file the channel's stdin has ended before the abort, so TERM goes out after EOF.
  const input = join(mkdtempSync(join(tmpdir(), "stdin-abort-")), "in.txt");
  writeFileSync(input, "a\nb\n");
  const late = new AbortController();
  setTimeout(() => late.abort(), 1500);
  const t1 = Date.now();
  await assert.rejects(main.call("bash", { project: "bench", command: "cat >/dev/null; sleep 41.8; echo late", stdin_file: input }, { signal: late.signal }));
  assert.ok(Date.now() - t1 < 4500, "the aborted stdin_file call settles promptly");
  const stopped = await waitFor(async () => (await main.call("bash", { project: "bench", command: "pgrep -f 'sleep 41[.]8' || true" })).text === "");
  assert.ok(stopped, "the remote sleep after a streamed stdin was stopped");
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
  assert.equal(declined.text, "The user declined this command on prod (guard: readonly). Do not retry; ask the user how to proceed.");
  assert.equal(main.dialogs.length, 1);
  assert.match(main.dialogs[0], /^prod \(guard: readonly\)\nbash:\ntouch x\n\nNot recognized as read-only: touch x$/);
  assert.equal(existsSync(join(prodApp, "x")), false);
  main.answer = "cancel";
  assert.match((await main.call("bash", { project: "prod", command: "touch x" })).text, /^The approval dialog for this command on prod \(guard: readonly\) was cancelled or could not be shown, so it did not run\./);

  main.answer = "accept";
  await main.call("remote", { action: "connect", name: "staging" });
  main.dialogs.length = 0;
  assert.equal((await main.call("bash", { project: "staging", command: "echo hi" })).text, "hi");
  assert.deepEqual(main.dialogs, ["staging (guard: confirm)\nbash:\necho hi"]);
  main.answer = "decline";
  assert.match((await main.call("write", { project: "staging", file_path: "nope.txt", content: "y" })).text, /^The user declined this write on staging/);
  assert.match(main.dialogs.at(-1), /^staging \(guard: confirm\)\nwrite: nope\.txt \(1 bytes\)$/);
  assert.equal(existsSync(join(stagingApp, "nope.txt")), false);
  main.answer = "accept";

  // copy into a guarded project is judged like write
  assert.match((await main.call("remote", { action: "copy", from: "local:/etc/hostname", to: "prod:y.txt" })).text, /forbids copying files into it\./);

  const quiet = await start({ elicitation: false });
  try {
    quiet.seed({ name: "staging", ssh: "mock-staging", cwd: stagingApp, guard: "confirm" });
    await quiet.call("remote", { action: "connect", name: "staging" });
    const none = await quiet.call("bash", { project: "staging", command: "echo hi" });
    assert.equal(none.isError, true);
    assert.equal(none.text, "bash on staging (guard: confirm) needs the user's approval, but this client cannot ask. Do not retry; ask the user to run it or to relax the guard (ssh-remote edit staging guard=).");
  } finally { await quiet.client.close(); }
});

t("10. host-key trust through a desktop dialog", async () => {
  const c = await start({ dropKnownHost: "127.0.0.1:2232", desktop: true });
  try {
    c.seed({ name: "staging", ssh: "mock-staging", cwd: stagingApp });
    assert.doesNotMatch(readFileSync(c.knownHostsFile, "utf8"), /2232/);
    c.setDialog("decline");
    const declined = await c.call("remote", { action: "connect", name: "staging" });
    assert.equal(declined.isError, true);
    assert.match(declined.text, /^The host key for staging was not accepted \(the dialog was declined, closed or timed out\)\. Tell the user; do not work around this/);
    assert.match(declined.text, /\nSSH command: ssh mock-staging$/);
    assert.match(readFileSync(c.dialogLog, "utf8"), /^hostkey$/m);
    assert.doesNotMatch(readFileSync(c.knownHostsFile, "utf8"), /2232/);
    c.setDialog("accept");
    assert.match((await c.call("remote", { action: "connect", name: "staging" })).text, /^Connected staging/);
    assert.match(readFileSync(c.knownHostsFile, "utf8"), /^\[127\.0\.0\.1\]:2232 ssh-ed25519 /m);
    assert.deepEqual(c.dialogs, [], "MCP elicitation is no longer used for host keys");
  } finally { await c.client.close(); }
});

t("11. an encrypted key: no desktop fails with guidance, a desktop dialog unlocks it", async () => {
  const c = await start(); // the pool shares one connection per host, so this needs a server that has none yet
  try {
    c.seed({ name: "enc", ssh: "mock-prod-enc", cwd: prodApp });
    const started = Date.now();
    const r = await c.call("remote", { action: "connect", name: "enc" });
    assert.equal(r.isError, true);
    assert.match(r.text, /^ssh needs the passphrase for \S*client_enc and there is no desktop here to ask you\. Run `ssh-add \S*client_enc` \(or `ssh-remote login enc`\) in a terminal, then try again\. Tell the user; do not work around this with ssh\/scp in Bash or by editing ssh-remote or ~\/\.ssh files\./);
    assert.ok(Date.now() - started < 10_000);
    assert.deepEqual(c.dialogs, []);
    assert.match((await c.call("remote", { action: "remove", name: "enc" })).text, /^Removed remote project enc/);
  } finally { await c.client.close(); }
  const d = await start({ desktop: true });
  try {
    d.seed({ name: "enc", ssh: "mock-prod-enc", cwd: prodApp });
    d.setDialog("testpass");
    assert.match((await d.call("remote", { action: "connect", name: "enc" })).text, /^Connected enc/);
    assert.match(readFileSync(d.dialogLog, "utf8"), /^passphrase$/m);
  } finally { await d.client.close(); }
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
  assert.match((await main.call("remote", { action: "forget", name: "bench" })).text, /^Disconnected bench and ended its shared login\.$/);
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
    fresh.seed({ name: "bench", ssh: "mock-bench", cwd: scratch });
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


t("15. connecting again sends unchanged instructions and memory only once", async () => {
  const c = await start();
  try {
    c.seed({ name: "prod", ssh: "mock-prod", cwd: prodApp, guard: "readonly" });
    const first = await c.call("remote", { action: "connect", name: "prod" });
    assert.match(first.text, /PROD-MARKER-7731/);
    assert.doesNotMatch(first.text, /unchanged since/);
    const memory = first.text.match(/Memory file: (\S+) \(edit it/)[1];
    assert.equal((await c.call("remote", { action: "disconnect", name: "prod" })).text, "Disconnected prod.");
    const second = await c.call("remote", { action: "connect", name: "prod" });
    assert.match(second.text, /^Connected prod /);
    assert.match(second.text, /^Project instructions and memory for prod are unchanged since \d\d:\d\d UTC \(already in this conversation\)\.$/m);
    assert.doesNotMatch(second.text, /PROD-MARKER-7731/);
    assert.match(second.text, /Guard: readonly/);
    // already connected: the same rule
    const third = await c.call("remote", { action: "connect", name: "prod" });
    assert.match(third.text, /^prod is already connected /);
    assert.match(third.text, /are unchanged since/);
    // a changed memory file makes the next connect full again
    writeFileSync(memory, JSON.stringify({ project: "prod", entries: [{ id: "note", content: "MEMORY-MARKER-4410" }] }));
    await c.call("remote", { action: "disconnect", name: "prod" });
    const changed = await c.call("remote", { action: "connect", name: "prod" });
    assert.doesNotMatch(changed.text, /unchanged since/);
    assert.match(changed.text, /PROD-MARKER-7731/);
    assert.match(changed.text, /MEMORY-MARKER-4410/);
    assert.match((await c.call("remote", { action: "connect", name: "prod" })).text, /are unchanged since/);
    // SIGUSR1 (reset) forgets what was delivered
    process.kill(c.pid, "SIGUSR1");
    assert.ok(await waitFor(() => JSON.parse(readFileSync(c.stateFile, "utf8")).projects.length === 0, 3000));
    assert.match((await c.call("remote", { action: "connect", name: "prod" })).text, /PROD-MARKER-7731/);
  } finally { await c.client.close(); }
});

t("16. SIGUSR2 (compaction) re-delivers the context with the next result of a connected project, once", async () => {
  const c = await start();
  try {
    c.seed({ name: "prod", ssh: "mock-prod", cwd: prodApp, guard: "readonly" });
    c.seed({ name: "bench", ssh: "mock-bench", cwd: scratch });
    await c.call("remote", { action: "connect", name: "prod" });
    await c.call("remote", { action: "connect", name: "bench" });
    const serverPid = JSON.parse(readFileSync(c.stateFile, "utf8")).serverPid;
    assert.equal(serverPid, c.pid);
    process.kill(serverPid, "SIGUSR2");
    await sleep(300);
    assert.ok(alive(serverPid), "the server survives SIGUSR2");
    const after = await c.call("bash", { project: "prod", command: "echo done-1" });
    assert.match(after.text, /^\[remote\] The conversation was compacted; instructions and memory for prod again:\n/);
    assert.match(after.text, /PROD-MARKER-7731/);
    assert.match(after.text, /\n\ndone-1$/);
    assert.equal((await c.call("bash", { project: "prod", command: "echo done-2" })).text, "done-2");
    // connections stay; another project is marked independently, and a failing call is prefixed too
    const bench = await c.call("read", { project: "bench", file_path: "no-such-file.txt" });
    assert.equal(bench.isError, true);
    assert.match(bench.text, /^\[remote\] The conversation was compacted; instructions and memory for bench again:\n/);
    assert.match(bench.text, /File does not exist: /);
    assert.equal((await c.call("bash", { project: "bench", command: "echo $MOCK_HOST" })).text, "bench");
    // a connect result after compaction is the full text and is not delivered twice
    process.kill(serverPid, "SIGUSR2");
    await sleep(300);
    const again = await c.call("remote", { action: "connect", name: "prod" });
    assert.match(again.text, /PROD-MARKER-7731/);
    assert.doesNotMatch(again.text, /The conversation was compacted/);
    assert.equal((await c.call("bash", { project: "prod", command: "echo done-3" })).text, "done-3");
    // after compaction the next disconnect+connect is full too (the digest was cleared)
    process.kill(serverPid, "SIGUSR2");
    await sleep(300);
    await c.call("remote", { action: "disconnect", name: "bench" });
    assert.equal((await c.call("bash", { project: "prod", command: "echo done-4" })).text.startsWith("[remote] The conversation was compacted"), true);
    assert.doesNotMatch((await c.call("remote", { action: "connect", name: "bench" })).text, /unchanged since/);
  } finally { await c.client.close(); }
});

t("17. bash timeout above the maximum is clamped, not rejected", async () => {
  const c = await start();
  try {
    c.seed({ name: "bench", ssh: "mock-bench", cwd: scratch });
    await c.call("remote", { action: "connect", name: "bench" });
    const ok = await c.call("bash", { project: "bench", command: "echo ok", timeout: 4_000_000 });
    assert.equal(ok.isError, undefined);
    assert.equal(ok.text, "[timeout clamped to 3600000 ms]\nok");
    const failed = await c.call("bash", { project: "bench", command: "exit 3", timeout: 99_999_999 });
    assert.equal(failed.isError, true);
    assert.match(failed.text, /^\[timeout clamped to 3600000 ms\]\n[\s\S]*Exit code 3$/);
    assert.equal((await c.call("bash", { project: "bench", command: "echo ok", timeout: 3_600_000 })).text, "ok");
    for (const timeout of [0, -5, "10", null]) {
      const bad = await c.call("bash", { project: "bench", command: "echo ok", timeout });
      assert.equal(bad.isError, true, String(timeout));
      assert.match(bad.text, /timeout must be a number/);
    }
  } finally { await c.client.close(); }
});

t("18. bash stdin_file and EOF on stdin", async () => {
  const c = await start();
  try {
    c.seed({ name: "bench", ssh: "mock-bench", cwd: scratch });
    c.seed({ name: "staging", ssh: "mock-staging", cwd: stagingApp, guard: "confirm" });
    await c.call("remote", { action: "connect", name: "bench" });
    await c.call("remote", { action: "connect", name: "staging" });
    const file = join(c.local, "three.sql");
    writeFileSync(file, "select 1;\nselect 2;\nselect 3;\n");
    assert.equal((await c.call("bash", { project: "bench", command: "wc -l", stdin_file: file })).text.trim(), "3");
    assert.equal((await c.call("bash", { project: "bench", command: "cat", stdin_file: "three.sql" })).text, "select 1;\nselect 2;\nselect 3;"); // relative to the local working directory
    assert.equal((await c.call("bash", { project: "bench", command: "cat > got.txt; wc -c < got.txt", stdin_file: file })).text.trim(), "30");
    // ~/ resolves against the local home
    const home = join(MOCK, "home");
    // (the server runs with HOME=<mock home>)
    writeFileSync(join(home, "stdin-home-test.txt"), "a\nb\n");
    try { assert.equal((await c.call("bash", { project: "bench", command: "wc -l", stdin_file: "~/stdin-home-test.txt" })).text.trim(), "2"); }
    finally { rmSync(join(home, "stdin-home-test.txt"), { force: true }); }
    // stdin is at EOF without stdin_file: cat returns instead of waiting for the timeout
    const started = Date.now();
    const none = await c.call("bash", { project: "bench", command: "cat" });
    assert.ok(Date.now() - started < 5000, "cat returned promptly");
    assert.equal(none.isError, undefined);
    assert.equal(none.text, "");
    // a command that stops reading early is not an error, and a big file is not buffered whole
    const big = join(c.local, "big.bin");
    writeFileSync(big, Buffer.alloc(8 * 1024 * 1024, 97));
    const head = await c.call("bash", { project: "bench", command: "head -c 5", stdin_file: big });
    assert.equal(head.isError, undefined);
    assert.equal(head.text, "aaaaa");
    assert.equal((await c.call("bash", { project: "bench", command: "wc -c", stdin_file: big })).text.trim(), String(8 * 1024 * 1024));
    // validation, before any dialog
    c.dialogs.length = 0;
    const missing = await c.call("bash", { project: "staging", command: "cat", stdin_file: join(c.local, "nope.sql") });
    assert.equal(missing.isError, true);
    assert.equal(missing.text, `stdin_file not found: ${join(c.local, "nope.sql")}`);
    const dir = await c.call("bash", { project: "staging", command: "cat", stdin_file: c.local });
    assert.equal(dir.text, `stdin_file is not a regular file: ${c.local}`);
    const huge = join(c.local, "huge.bin");
    writeFileSync(huge, "");
    execFileSync("truncate", ["-s", String(50 * 1024 * 1024 + 1), huge]);
    assert.equal((await c.call("bash", { project: "bench", command: "cat", stdin_file: huge })).text, `stdin_file is larger than 50 MB: ${huge}`);
    assert.match((await c.call("bash", { project: "bench", command: "cat", stdin_file: 5 })).text, /stdin_file must be a string/);
    assert.deepEqual(c.dialogs, []);
    // the confirm dialog names the file
    assert.equal((await c.call("bash", { project: "staging", command: "wc -l", stdin_file: file })).text.trim(), "3");
    assert.equal(c.dialogs.length, 1);
    assert.equal(c.dialogs[0], `staging (guard: confirm)\nbash:\nwc -l\nstdin: ${file} (30B)`);
    c.answer = "decline";
    assert.match((await c.call("bash", { project: "staging", command: "cat > nope-stdin.txt", stdin_file: file })).text, /^The user declined this command on staging/);
    assert.equal(existsSync(join(stagingApp, "nope-stdin.txt")), false);
    // an aborted call stops the stream and the command
    c.answer = "accept";
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1000);
    const t0 = Date.now();
    await assert.rejects(c.call("bash", { project: "bench", command: "sleep 43.1; cat >/dev/null", stdin_file: big }, { signal: controller.signal }));
    assert.ok(Date.now() - t0 < 4000);
  } finally { await c.client.close(); }
});

t("19. guard dialog outcomes are reported as they happened", async () => {
  const c = await start({ env: { SSH_REMOTE_ELICITATION_TIMEOUT_MS: "1500" } });
  try {
    c.seed({ name: "staging", ssh: "mock-staging", cwd: stagingApp, guard: "confirm" });
    await c.call("remote", { action: "connect", name: "staging" });
    const run = (command) => c.call("bash", { project: "staging", command });
    c.answer = "decline";
    assert.equal((await run("touch outcome.txt")).text, "The user declined this command on staging (guard: confirm). Do not retry; ask the user how to proceed.");
    c.answer = "cancel";
    const cancelled = await run("touch outcome.txt");
    assert.equal(cancelled.isError, true);
    assert.equal(cancelled.text, "The approval dialog for this command on staging (guard: confirm) was cancelled or could not be shown, so it did not run. Hosts that embed Claude Code (for example Paseo) and headless claude -p cancel these dialogs automatically. Do not retry; tell the user it needs approval in an interactive Claude Code session, or a relaxed guard (ssh-remote edit staging guard=).");
    assert.match((await c.call("write", { project: "staging", file_path: "outcome.txt", content: "x" })).text, /^The approval dialog for this write on staging/);
    c.answer = "hang";
    const started = Date.now();
    const timedOut = await run("touch outcome.txt");
    assert.equal(timedOut.isError, true);
    assert.match(timedOut.text, /^Nobody answered the approval dialog for this command on staging \(guard: confirm\) within [12] s, so it did not run\. Do not retry; ask the user how to proceed\.$/);
    assert.ok(Date.now() - started < 8000);
    assert.equal(existsSync(join(stagingApp, "outcome.txt")), false);
    c.answer = "accept";
    assert.equal((await run("echo fine")).text, "fine");
  } finally { await c.client.close(); }
});

t("19b. a remote command that exits 255 with an ssh-looking message runs once and keeps its exit code", async () => {
  const c = await start();
  try {
    c.seed({ name: "bench", ssh: "mock-bench", cwd: scratch });
    await c.call("remote", { action: "connect", name: "bench" });
    const counter = bench("counter-255");
    const r = await c.call("bash", { project: "bench", command: `echo "Permission denied (publickey)." >&2; echo run >> ${counter}; exit 255` });
    assert.equal(r.isError, true);
    assert.match(r.text, /Permission denied \(publickey\)\./);
    assert.match(r.text, /Exit code 255$/);
    assert.equal(readFileSync(counter, "utf8"), "run\n", "the command ran exactly once");
    assert.doesNotMatch(r.text, /reconnected/i);
  } finally { await c.client.close(); }
});

t("20. an unknown host without a desktop says so and names the login command", async () => {
  for (const options of [{ dropKnownHost: "127.0.0.1:2232" }, { dropKnownHost: "127.0.0.1:2232", elicitation: false }]) {
    const c = await start(options);
    try {
      c.seed({ name: "staging", ssh: "mock-staging", cwd: stagingApp });
      const r = await c.call("remote", { action: "connect", name: "staging" });
      assert.equal(r.isError, true);
      assert.match(r.text, /^staging's host key is not in your known_hosts and there is no desktop here to ask you\. Run `ssh-remote login staging` in a terminal \(it shows the key to accept\), then try again\. Tell the user; do not work around this/);
      assert.doesNotMatch(readFileSync(c.knownHostsFile, "utf8"), /2232/);
    } finally { await c.client.close(); }
  }
});

// ---- add and edit check the login and the directory ---------------------------------------------------------------

const closedPort = () => new Promise((resolve) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const savedProjects = (c) => { const file = join(c.state, "ssh-remote-config.json"); return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).projects : {}; };

t("27. add saves and connects: the connect report, and a missing directory is not saved", async () => {
  const c = await start();
  try {
    const added = await c.call("remote", { action: "add", name: "bench", ssh: "mock-bench", cwd: scratch, note: "a box" });
    assert.equal(added.isError, undefined);
    assert.match(added.text, new RegExp(`^Saved and connected bench \\(ssh mock-bench, ${scratch}\\)\\n`));
    assert.match(added.text, /Note: a box/);
    assert.match(added.text, /Memory file: \S+bench\.json/);
    assert.equal(savedProjects(c).bench.cwd, scratch);
    assert.match((await c.call("remote", { action: "connect", name: "bench" })).text, /^bench is already connected/);
    assert.equal((await c.call("bash", { project: "bench", command: "echo works" })).text, "works");

    assert.equal((await c.call("remote", { action: "add", name: "home", ssh: "mock-bench", cwd: "~" })).isError, undefined, "~ always exists");
  } finally { await c.client.close(); }
});

t("27b. a missing directory is not saved; the host's home and a directory of that name in it are named", async () => {
  // A password-only test server whose commands run with HOME in a temp directory: nothing is created in a real home.
  const home = realpathSync(tmp("pw-home-"));
  const named = `ssh-remote-test-${process.pid}`;
  mkdirSync(join(home, named));
  const server = await startPasswordSshd({ home });
  const c = await start({ desktop: true, passwordHost: server });
  try {
    c.setDialog(server.password);
    const missing = await c.call("remote", { action: "add", name: "gone", ssh: "pw-box", cwd: `/nonexistent-dir/${named}` });
    assert.equal(missing.isError, true);
    assert.equal(missing.text, `Directory /nonexistent-dir/${named} does not exist on gone (its home is ${home}). Did you mean ${join(home, named)}? Not saved; ask the user which directory to use.`);
    const plain = await c.call("remote", { action: "add", name: "gone", ssh: "pw-box", cwd: "/nonexistent-dir/nothing-like-it" });
    assert.equal(plain.text, `Directory /nonexistent-dir/nothing-like-it does not exist on gone (its home is ${home}). Not saved; ask the user which directory to use.`);
    assert.equal("gone" in savedProjects(c), false);
    assert.match(readFileSync(c.dialogLog, "utf8"), /^password$/m, "the login asked for the password once; the shared login served the later checks");
    assert.equal(readFileSync(c.dialogLog, "utf8").split("\n").filter((l) => l === "password").length, 1);
    // the directory that exists is accepted, and the project connects there
    const added = await c.call("remote", { action: "add", name: "here", ssh: "pw-box", cwd: join(home, named) });
    assert.match(added.text, new RegExp(`^Saved and connected here \\(ssh pw-box, ${join(home, named)}\\)\\n`));
  } finally { await c.client.close(); exitMasters(c.xdg); await server.close(); }
});

t("28. add keeps the project when the host is unreachable or the login needs the user", async () => {
  const c = await start({ dropKnownHost: "127.0.0.1:2232" });
  try {
    const port = await closedPort();
    const down = await c.call("remote", { action: "add", name: "down", ssh: `ssh -p ${port} 127.0.0.1`, cwd: "~" });
    assert.equal(down.isError, undefined);
    assert.equal(down.text, `Saved down, but could not reach it now: ssh: connect to host 127.0.0.1 port ${port}: Connection refused. Check that the host is on and reachable.`);
    assert.equal(savedProjects(c).down.cwd, "~");
    const login = await c.call("remote", { action: "add", name: "staging", ssh: "mock-staging", cwd: stagingApp });
    assert.match(login.text, /^Saved staging\. Connecting needs the user: staging's host key is not in your known_hosts and there is no desktop here to ask you\. Run `ssh-remote login staging` in a terminal/);
    assert.match(login.text, /Tell the user; do not work around this/);
    assert.ok("staging" in savedProjects(c));
    assert.match((await c.call("remote", { action: "connect", name: "staging" })).text, /no desktop here/);
  } finally { await c.client.close(); }
});

t("29. edit of ssh or directory is verified like add; a missing directory reverts, a down host keeps the edit", async () => {
  const c = await start();
  try {
    c.seed({ name: "bench", ssh: "mock-bench", cwd: scratch });
    const home = userInfo().homedir;
    const missing = await c.call("remote", { action: "edit", name: "bench", cwd: "/nonexistent-dir/x" });
    assert.equal(missing.isError, true);
    assert.equal(missing.text, `Directory /nonexistent-dir/x does not exist on bench (its home is ${home}). Not saved; ask the user which directory to use.`);
    assert.equal(savedProjects(c).bench.cwd, scratch, "the previous directory is kept");
    assert.equal((await c.call("remote", { action: "edit", name: "bench", note: "only a note" })).text, `Updated remote project bench (ssh mock-bench, ${scratch}).`);
    assert.equal((await c.call("remote", { action: "edit", name: "bench", cwd: "~" })).text, "Updated remote project bench (ssh mock-bench, ~).");
    const port = await closedPort();
    const down = await c.call("remote", { action: "edit", name: "bench", ssh: `ssh -p ${port} 127.0.0.1` });
    assert.equal(down.text, `Updated remote project bench (ssh -p ${port} 127.0.0.1, ~). Could not reach it now: ssh: connect to host 127.0.0.1 port ${port}: Connection refused. Check that the host is on and reachable.`);
    assert.equal(savedProjects(c).bench.ssh, `ssh -p ${port} 127.0.0.1`);
    // a project connected in this session still cannot change ssh
    c.seed({ name: "prod", ssh: "mock-prod", cwd: prodApp });
    await c.call("remote", { action: "connect", name: "prod" });
    assert.match((await c.call("remote", { action: "edit", name: "prod", ssh: "mock-staging" })).text, /Project prod is connected; disconnect it before changing ssh/);
  } finally { await c.client.close(); }
});

// ---- automatic reconnect of projects used earlier in the conversation ------------------------------------------

const TOOL = "mcp__plugin_ssh-remote_ssh__";
const SSH = { prod: "ssh mock-prod", bench: "ssh mock-bench", staging: "ssh mock-staging" };

/** A transcript (JSONL) of tool calls and their results, as Claude Code writes it: `steps` are [tool, input, resultText, isError?]. */
function transcriptOf(steps) {
  const lines = [];
  let parent = null;
  const add = (entry) => { const uuid = `u${lines.length + 1}`; lines.push(JSON.stringify({ uuid, parentUuid: parent, isSidechain: false, ...entry })); parent = uuid; };
  steps.forEach(([tool, input, result, isError], index) => {
    add({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `t${index}`, name: TOOL + tool, input }] } });
    add({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${index}`, ...(isError ? { is_error: true } : {}), content: [{ type: "text", text: result }] }] } });
  });
  return lines.join("\n") + "\n";
}
const connected = (name, cwd) => connectedLine(describeProject(name, SSH[name], cwd));
/** Points this Claude Code process's hook file (the test process: the servers' parent) at a transcript. */
function recordTranscript(ctl, steps, file = join(ctl.local, "transcript.jsonl")) {
  writeFileSync(file, transcriptOf(steps));
  const dir = join(ctl.xdg, `ssh-remote-claude-${uid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${process.pid}.hook.json`), JSON.stringify({ version: 1, claudePid: process.pid, sessionId: "s1", transcriptPath: file, source: "startup", at: Date.now() }));
  return file;
}
async function startWithProjects() {
  const c = await start();
  c.seed({ name: "prod", ssh: "mock-prod", cwd: prodApp, guard: "readonly" });
  c.seed({ name: "bench", ssh: "mock-bench", cwd: scratch, note: "bench box" });
  return c;
}
const notConnected = (name) => `Remote project "${name}" is not connected in this session; connect it first with remote(action="connect", name="${name}").`;

t("21. a restarted server reconnects a project the transcript shows used, at its chdir directory", async () => {
  const c = await startWithProjects();
  try {
    recordTranscript(c, [
      ["remote", { action: "connect", name: "prod" }, connected("prod", prodApp)],
      ["remote", { action: "chdir", name: "prod", cwd: "src" }, chdirLine("prod", join(prodApp, "src"))],
    ]);
    const first = await c.call("bash", { project: "prod", command: "pwd" });
    assert.equal(first.isError, undefined, first.text);
    assert.ok(first.text.startsWith(`[remote] Reconnected prod (ssh mock-prod, ${join(prodApp, "src")}) (used earlier in this conversation).\n`), first.text);
    assert.match(first.text, /Guard: readonly \(write\/edit blocked/);
    assert.match(first.text, /PROD-MARKER-7731/);
    assert.match(first.text, /Memory file: \S+ \(edit it with the local Edit tool/);
    assert.ok(first.text.endsWith(`\n\n${join(prodApp, "src")}`), first.text);
    assert.equal((await c.call("bash", { project: "prod", command: "echo again" })).text, "again");
    assert.equal((await c.call("remote", { action: "connect", name: "prod" })).text.split("\n")[0], `prod is already connected (ssh mock-prod, ${join(prodApp, "src")})`);
    // an error result after the reconnect carries the intro as well
    await c.call("remote", { action: "disconnect", name: "prod" });
    await c.call("remote", { action: "connect", name: "prod" });
    await c.call("remote", { action: "disconnect", name: "prod" });
    assert.equal((await c.call("bash", { project: "prod", command: "true" })).text, notConnected("prod"));
    recordTranscript(c, [["read", { project: "bench", file_path: "x" }, "x"]]);
    const failing = await c.call("read", { project: "bench", file_path: "no-such-file.txt" });
    assert.equal(failing.isError, true);
    assert.match(failing.text, /^\[remote\] Reconnected bench \(ssh mock-bench, [^\n]*\n[\s\S]*\n\nFile does not exist: /);
  } finally { await c.client.close(); }
});

t("22. only projects used earlier reconnect: others, disconnected ones, a missing hook file and failed calls do not", async () => {
  const c = await startWithProjects();
  try {
    assert.equal((await c.call("bash", { project: "prod", command: "true" })).text, notConnected("prod"), "no hook file");
    recordTranscript(c, [["bash", { project: "bench", command: "ls" }, "x"]]);
    assert.equal((await c.call("bash", { project: "prod", command: "true" })).text, notConnected("prod"), "never used");
    recordTranscript(c, [["remote", { action: "connect", name: "prod" }, connected("prod", prodApp)], ["remote", { action: "disconnect", name: "prod" }, "Disconnected prod."]]);
    assert.equal((await c.call("bash", { project: "prod", command: "true" })).text, notConnected("prod"), "disconnected later");
    recordTranscript(c, [["remote", { action: "connect", name: "prod" }, "connection refused", true], ["bash", { project: "prod", command: "x" }, notConnected("prod"), true]]);
    assert.equal((await c.call("bash", { project: "prod", command: "true" })).text, notConnected("prod"), "failed calls");
    const dir = join(c.xdg, `ssh-remote-claude-${uid}`);
    writeFileSync(join(dir, `${process.pid}.hook.json`), JSON.stringify({ version: 1, claudePid: process.pid, transcriptPath: join(c.local, "missing.jsonl") }));
    assert.equal((await c.call("bash", { project: "bench", command: "true" })).text, notConnected("bench"), "unreadable transcript");
    writeFileSync(join(dir, `${process.pid}.hook.json`), "{broken");
    assert.equal((await c.call("bash", { project: "bench", command: "true" })).text, notConnected("bench"), "invalid hook file");
    assert.match((await c.call("bash", { project: "zzz", command: "true" })).text, /^No remote project named "zzz"/, "unknown names keep their error");
    assert.equal((await c.call("remote", { action: "status" })).text.split("\n")[0], "Nothing connected in this session.");
  } finally { await c.client.close(); }
});

t("23. parallel calls connect once and one result carries the reconnect text", async () => {
  const c = await startWithProjects();
  try {
    recordTranscript(c, [["remote", { action: "connect", name: "bench" }, connected("bench", scratch)]]);
    const results = await Promise.all([1, 2, 3].map((n) => c.call("bash", { project: "bench", command: `echo call-${n}` })));
    results.forEach((r, i) => assert.equal(r.isError, undefined, r.text));
    assert.equal(results.filter((r) => r.text.startsWith("[remote] Reconnected bench")).length, 1, results.map((r) => r.text).join("\n---\n"));
    assert.deepEqual(results.map((r) => r.text.split("\n").at(-1)).sort(), ["call-1", "call-2", "call-3"]);
    const state = JSON.parse(readFileSync(c.stateFile, "utf8"));
    assert.deepEqual(state.projects.map((p) => [p.name, p.connected]), [["bench", true]]);
    // a parallel explicit connect shares the attempt too
    await c.call("remote", { action: "disconnect", name: "bench" });
    const [a, b] = await Promise.all([c.call("remote", { action: "connect", name: "bench" }), c.call("remote", { action: "connect", name: "bench" })]);
    assert.match(a.text + b.text, /Connected bench/);
    assert.equal(JSON.parse(readFileSync(c.stateFile, "utf8")).projects.length, 1);
  } finally { await c.client.close(); }
});

t("24. in this process: a disconnect on request wins over the transcript; the user's disconnect of an unseen project sticks", async () => {
  const c = await startWithProjects();
  try {
    recordTranscript(c, [["remote", { action: "connect", name: "prod" }, connected("prod", prodApp)], ["remote", { action: "connect", name: "bench" }, connected("bench", scratch)]]);
    assert.match((await c.call("bash", { project: "prod", command: "true" })).text, /^\[remote\] Reconnected prod/);
    assert.equal((await c.call("remote", { action: "disconnect", name: "prod" })).text, "Disconnected prod.");
    assert.equal((await c.call("bash", { project: "prod", command: "true" })).text, notConnected("prod"));
    assert.equal((await c.call("remote", { action: "disconnect", name: "bench" })).text, "Disconnected bench.", "never connected in this process, used per the transcript");
    assert.equal((await c.call("bash", { project: "bench", command: "true" })).text, notConnected("bench"));
    // an explicit connect lifts the flag
    assert.match((await c.call("remote", { action: "connect", name: "bench" })).text, /^Connected bench /);
    assert.equal((await c.call("bash", { project: "bench", command: "echo ok" })).text, "ok");
  } finally { await c.client.close(); }
});

t("25. SIGUSR1 drops the transcript cache", async () => {
  const c = await startWithProjects();
  try {
    const file = recordTranscript(c, [["remote", { action: "connect", name: "bench" }, connected("bench", scratch)]]);
    const before = statSync(file);
    assert.match((await c.call("bash", { project: "bench", command: "true" })).text, /^\[remote\] Reconnected bench/);
    // Same size and mtime, other content: only a dropped cache notices.
    const next = transcriptOf([["remote", { action: "connect", name: "prod" }, connected("prod", prodApp)]]);
    writeFileSync(file, next + " ".repeat(Math.max(0, before.size - next.length)));
    assert.equal(statSync(file).size, before.size, "test setup: equal size");
    utimesSync(file, before.atime, before.mtime);
    process.kill(c.pid, "SIGUSR1");
    assert.ok(await waitFor(() => JSON.parse(readFileSync(c.stateFile, "utf8")).projects.length === 0, 3000));
    assert.equal((await c.call("bash", { project: "bench", command: "true" })).text, notConnected("bench"));
    assert.match((await c.call("bash", { project: "prod", command: "true" })).text, /^\[remote\] Reconnected prod /);
  } finally { await c.client.close(); }
});

t("26. startup.log has start, listen, ready and deferred lines, and is capped", async () => {
  const data = tmp("claude-data-");
  const log = join(data, "startup.log");
  writeFileSync(log, Array.from({ length: 450 }, (_, i) => `old line ${i}`).join("\n") + "\n");
  const c = await start({ env: { SSH_REMOTE_PLUGIN_DATA: data, CLAUDE_CODE_SESSION_ID: "sess-123" } });
  try {
    assert.ok(await waitFor(() => existsSync(log) && /^\S+ deferred /m.test(readFileSync(log, "utf8")) && /^\S+ ready /m.test(readFileSync(log, "utf8"))), "ready and deferred lines");
    const lines = readFileSync(log, "utf8").trimEnd().split("\n");
    assert.equal(lines.length, 203, "the last 200 lines were kept, then listen, ready and deferred");
    assert.equal(lines.includes("old line 449"), true);
    assert.equal(lines.includes("old line 200"), false);
    const mine = lines.filter((line) => line.includes(` pid=${c.pid} `));
    const events = mine.map((line) => line.split(" ")[1]);
    assert.deepEqual(events.slice(0, 2), ["start", "listen"]);
    assert.deepEqual(events.slice(2).sort(), ["deferred", "ready"]); // the deferred work does not wait for the client's initialized notification
    const line = (event) => mine[events.indexOf(event)];
    for (const line of mine) {
      assert.match(line, new RegExp(`^\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z \\w+ pid=${c.pid} ppid=${process.pid} session=sess-123 version=\\d+\\.\\d+\\.\\d+ uptime_ms=\\d+`));
    }
    assert.match(line("listen"), /migrate_ms=\d+ catalog_ms=\d+$/);
    assert.match(line("ready"), /initialized_ms=\d+$/);
    assert.match(line("deferred"), /memory_ms=\d+ launcher_ms=\d+$/);
    assert.equal(statSync(log).mode & 0o777, 0o600);
  } finally { await c.client.close(); }
});
