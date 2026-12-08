// The ssh-remote CLI and status line (claude-code/bin/ssh-remote, dist/cli.mjs), plus the server's status line launcher.
// No SSH is involved: everything runs against temp state and runtime directories.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(root, "claude-code", "bin", "ssh-remote");
const SERVER = join(root, "claude-code", "dist", "server.mjs");
const built = existsSync(CLI) && existsSync(join(root, "claude-code", "dist", "cli.mjs"));
const t = (name, fn) => test(name, { skip: built ? false : "claude-code/dist/cli.mjs is not built (npm run build:claude)" }, fn);

const temps = [];
const tmp = (prefix) => { const dir = mkdtempSync(join(tmpdir(), prefix)); temps.push(dir); return dir; };
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });
const uid = process.getuid?.() ?? "user";

/** A fresh environment: own state dir, runtime dir and home; nothing inherited except PATH. */
function env(extra = {}) {
  const state = tmp("cli-state-");
  const xdg = tmp("cli-xdg-");
  return { state, xdg, env: { PATH: process.env.PATH, HOME: tmp("cli-home-"), SSH_REMOTE_STATE_DIR: state, XDG_RUNTIME_DIR: xdg, ...extra } };
}
const run = (e, args, options = {}) => spawnSync(CLI, args, { env: e, encoding: "utf8", input: options.input ?? "", timeout: 20_000 });
const ok = (e, args) => { const r = run(e, args); assert.equal(r.status, 0, `ssh-remote ${args.join(" ")}: ${r.stderr}`); return r.stdout; };

function writeSession(xdg, claudePid, { serverPid = process.pid, stateDir = "/state", projects = [] } = {}) {
  const dir = join(xdg, `ssh-remote-claude-${uid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${claudePid}.json`), JSON.stringify({ version: 1, claudePid, serverPid, sessionId: null, stateDir, updatedAt: Date.now(), projects }));
}

t("add, list, edit, memory and remove round trip", () => {
  const { env: e, state } = env();
  assert.match(ok(e, []), new RegExp(`^State: ${state}\nNo remote projects are saved`));
  assert.match(ok(e, ["add", "prod", "mock-prod", "/srv/app", "Production", "box"]), /^Saved remote project prod \(ssh mock-prod, \/srv\/app\)/);
  ok(e, ["add", "staging", "me@host.example", "~"]);
  assert.match(ok(e, ["edit", "prod", "guard=readonly", "local=/work/app", "note=Prod box", "2"]), /Updated remote project prod \(ssh mock-prod, \/srv\/app; Prod box 2\)\. Guard changes apply to the running Claude Code session at once/);
  const listing = ok(e, ["list"]);
  assert.match(listing, /^prod \| ssh mock-prod \| \/srv\/app \| saved \| Prod box 2\n {2}guard: readonly; local: \/work\/app$/m);
  assert.match(listing, /^staging \| ssh me@host\.example \| ~ \| saved$/m);
  const catalog = JSON.parse(readFileSync(join(state, "ssh-remote-config.json"), "utf8"));
  assert.equal(catalog.version, 2);
  assert.deepEqual(catalog.projects.prod, { ssh: "ssh mock-prod", cwd: "/srv/app", note: "Prod box 2", guard: "readonly", local: "/work/app" });
  ok(e, ["edit", "prod", "guard=", "local=", "cwd=/srv/other"]);
  assert.match(ok(e, ["list"]), /^prod \| ssh mock-prod \| \/srv\/other \| saved \| Prod box 2$/m);
  const memory = ok(e, ["memory", "prod"]);
  assert.match(memory, new RegExp(`^Memory for prod: ${state}/ssh-remote-memories/projects/prod\\.json\nNo entries`));
  assert.ok(existsSync(join(state, "ssh-remote-memories", "projects", "prod.json")));
  writeFileSync(join(state, "ssh-remote-memories", "projects", "prod.json"), JSON.stringify({ project: "prod", entries: [{ id: "deploy", content: "Deploy with make ship" }] }));
  assert.match(ok(e, ["memory", "prod"]), /deploy.*Deploy with make ship/s);
  assert.match(ok(e, ["remove", "prod"]), /^Removed remote project prod; its memory file was kept/);
  assert.doesNotMatch(ok(e, ["list"]), /^prod \|/m);
  assert.ok(existsSync(join(state, "ssh-remote-memories", "projects", "prod.json")), "memory is kept");
});

t("errors: validation, duplicates, unknown projects, usage", () => {
  const { env: e } = env();
  ok(e, ["add", "prod", "mock-prod", "/srv/app"]);
  ok(e, ["add", "prod-eu", "mock-prod", "/srv/eu"]);
  const fails = (args, status, pattern) => {
    const r = run(e, args);
    assert.equal(r.status, status, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, pattern);
    assert.equal(r.stdout, "");
  };
  fails(["add", "Bad Name", "mock-prod", "/x"], 1, /^ssh-remote: Invalid project name "Bad Name"/);
  fails(["add", "local", "mock-prod", "/x"], 1, /reserved for the local machine/);
  fails(["add", "prod", "mock-prod", "/x"], 1, /^ssh-remote: Project "prod" already exists; use ssh-remote edit prod key=value/);
  fails(["add", "only-name"], 2, /^ssh-remote: Usage: ssh-remote add NAME SSH CWD/);
  fails(["edit", "pro", "note=x"], 1, /No remote project named "pro"\. Did you mean: prod \(ssh mock-prod, \/srv\/app\); prod-eu/);
  fails(["edit", "nothing-like-it", "note=x"], 1, /No remote project named "nothing-like-it"/);
  fails(["edit", "prod"], 2, /Usage: ssh-remote edit NAME key=value/);
  fails(["edit", "prod", "bogus=1"], 1, /Expected key=value with key one of/);
  fails(["edit", "prod", "guard=maybe"], 1, /guard must be "readonly" or "confirm"/);
  fails(["edit", "prod", "forwards=nope"], 1, /Invalid port-forward specification/);
  fails(["remove"], 2, /Usage: ssh-remote remove NAME/);
  fails(["remove", "ghost"], 1, /No remote project named "ghost"/);
  fails(["memory", "ghost"], 1, /No remote project named "ghost"/);
  fails(["memory"], 2, /Usage: ssh-remote memory NAME/);
  fails(["frobnicate"], 2, /Unknown command "frobnicate"[\s\S]*Usage: ssh-remote \[list\]/);
  const help = run(e, ["help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: ssh-remote \[list\]/);
});

t("status, list and edits use the session's state dir when CLAUDE_PID has a live session", () => {
  const { env: e, xdg } = env();
  const sessionState = tmp("cli-session-state-");
  const other = { ...e, CLAUDE_PID: "4242" };
  writeSession(xdg, 4242, { stateDir: sessionState, projects: [{ name: "prod", cwd: "/srv/app/sub", connected: true, guard: "readonly" }, { name: "staging", cwd: "/w", connected: false }] });
  ok(other, ["add", "prod", "mock-prod", "/srv/app"]);
  ok(other, ["add", "staging", "mock-staging", "/w"]);
  ok(other, ["add", "bench", "mock-bench", "~"]);
  assert.ok(existsSync(join(sessionState, "ssh-remote-config.json")));
  assert.equal(existsSync(join(e.SSH_REMOTE_STATE_DIR, "ssh-remote-config.json")), false, "the env state dir is not used while a session exists");
  const listing = ok(other, ["list"]);
  assert.match(listing, new RegExp(`^State: ${sessionState}\n`));
  assert.match(listing, /^prod \| ssh mock-prod \| \/srv\/app\/sub \| connected$/m);
  assert.match(listing, /^staging \| ssh mock-staging \| \/w \| disconnected$/m);
  assert.match(listing, /^bench \| ssh mock-bench \| ~ \| saved$/m);
  assert.equal(run(other, ["edit", "prod", "ssh=mock-bench"]).status, 1);
  assert.match(run(other, ["edit", "prod", "ssh=mock-bench"]).stderr, /Project prod is connected; disconnect it before changing ssh/);
  assert.equal(run(other, ["edit", "staging", "ssh=mock-bench"]).status, 0);
  assert.equal(ok(other, ["status"]), `State: ${sessionState}\nprod | /srv/app/sub | connected | guard: readonly\nstaging | /w | disconnected\n`);
});

t("a session whose server process is gone is ignored", () => {
  const { env: e, xdg, state } = env();
  const dead = Number(execFileSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }));
  writeSession(xdg, 4343, { serverPid: dead, stateDir: "/nowhere", projects: [{ name: "prod", cwd: "/", connected: true }] });
  const env2 = { ...e, CLAUDE_PID: "4343" };
  assert.equal(ok(env2, ["status"]), "No ssh-remote session for this Claude Code process.\n");
  assert.match(ok(env2, ["list"]), new RegExp(`^State: ${state}\n`));
  assert.equal(ok(env2, ["statusline"]), "");
  assert.equal(ok(e, ["status"]), "No ssh-remote session for this Claude Code process.\n");
});

t("statusline: one line per session, never throws, fast", () => {
  const { env: e, xdg } = env();
  const stdin = JSON.stringify({ session_id: "x", model: { display_name: "m" } });
  const line = (extra) => { const r = spawnSync(CLI, ["statusline"], { env: { ...e, ...extra }, encoding: "utf8", input: stdin }); assert.equal(r.status, 0); assert.equal(r.stderr, ""); return r.stdout; };
  assert.equal(line({}), "", "no CLAUDE_PID and no session of the parent");
  writeSession(xdg, 5151, { projects: [] });
  assert.equal(line({ CLAUDE_PID: "5151" }), "", "no projects");
  writeSession(xdg, 5151, { projects: [
    { name: "prod", cwd: "/", connected: true, guard: "readonly" }, { name: "staging", cwd: "/", connected: false },
    { name: "db", cwd: "/", connected: true, guard: "confirm" }, { name: "bench", cwd: "/", connected: false, guard: "readonly" },
  ] });
  assert.equal(line({ CLAUDE_PID: "5151" }), "ssh: prod●(ro) staging○ db●(confirm) bench○(ro)\n");
  // without CLAUDE_PID the parent process is the Claude Code process: run the bundle directly so the parent is this test
  writeSession(xdg, process.pid, { projects: [{ name: "p", cwd: "/", connected: true }] });
  const direct = spawnSync(process.execPath, [join(root, "claude-code", "dist", "cli.mjs"), "statusline"], { env: e, encoding: "utf8", input: stdin });
  assert.equal(direct.stdout, "ssh: p●\n");
  // garbage in the session file, or an unreadable runtime dir: still silent and exit 0
  writeFileSync(join(xdg, `ssh-remote-claude-${uid}`, "6161.json"), "{not json");
  assert.equal(line({ CLAUDE_PID: "6161" }), "");
  assert.equal(line({ CLAUDE_PID: "abc", XDG_RUNTIME_DIR: "/proc/nonexistent" }), "");
  // closed or silent stdin must not hang the command
  const silent = spawnSync(CLI, ["statusline"], { env: { ...e, CLAUDE_PID: "5151" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(silent.status, 0);
  // latency: best of a few warm runs stays well under the 100 ms budget (asserted loosely to survive a loaded machine)
  const times = [];
  for (let i = 0; i < 5; i++) { const start = process.hrtime.bigint(); line({ CLAUDE_PID: "5151" }); times.push(Number(process.hrtime.bigint() - start) / 1e6); }
  assert.ok(Math.min(...times) < 250, `statusline took ${times.map((x) => x.toFixed(0)).join(", ")} ms`);
});

test("paths: unsubstituted placeholders count as unset and ~/ expands", { skip: built ? false : "not built" }, () => {
  const home = tmp("cli-home-");
  const base = { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: tmp("cli-xdg-") };
  const stateOf = (extra) => spawnSync(CLI, ["list"], { env: { ...base, ...extra }, encoding: "utf8" }).stdout.split("\n")[0];
  assert.equal(stateOf({ SSH_REMOTE_STATE_DIR: "${user_config.state_dir}" }), `State: ${home}/.pi/agent`);
  assert.equal(stateOf({ SSH_REMOTE_STATE_DIR: "${user_config.state_dir}", PI_CODING_AGENT_DIR: "/pi/agent" }), "State: /pi/agent");
  assert.equal(stateOf({ SSH_REMOTE_STATE_DIR: "" }), `State: ${home}/.pi/agent`);
  assert.equal(stateOf({ SSH_REMOTE_STATE_DIR: "~/custom/state", PI_CODING_AGENT_DIR: "/pi/agent" }), `State: ${home}/custom/state`);
});

test("server: writes the status line launcher into SSH_REMOTE_PLUGIN_DATA and shares its state dir with the CLI", { skip: built && existsSync(SERVER) ? false : "not built" }, async () => {
  const { env: e, xdg, state } = env();
  const data = join(tmp("cli-data-"), "plugin-data");
  const client = new Client({ name: "test", version: "1" }, { capabilities: {} });
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...e, SSH_REMOTE_PLUGIN_DATA: data }, stderr: "pipe" });
  await client.connect(transport);
  try {
    const launcher = join(data, "statusline.sh");
    const expected = `#!/bin/sh\nexec node '${join(root, "claude-code", "dist", "cli.mjs")}' statusline\n`;
    assert.equal(readFileSync(launcher, "utf8"), expected);
    assert.equal(statSync(launcher).mode & 0o777, 0o755);
    // the launcher prints the session line for the Claude Code process (this test is the server's parent)
    const sessionPath = join(xdg, `ssh-remote-claude-${uid}`, `${process.pid}.json`);
    assert.equal(JSON.parse(readFileSync(sessionPath, "utf8")).stateDir, state);
    const shown = spawnSync(launcher, [], { env: { ...e, CLAUDE_PID: String(process.pid) }, encoding: "utf8", input: "{}" });
    assert.equal(shown.status, 0);
    assert.equal(shown.stdout, "", "no projects yet");
    // the CLI follows the session file, not its own environment
    ok({ ...e, SSH_REMOTE_STATE_DIR: "/nonexistent-elsewhere", CLAUDE_PID: String(process.pid) }, ["add", "prod", "mock-prod", "/srv/app"]);
    assert.ok(existsSync(join(state, "ssh-remote-config.json")));
    const listed = await client.callTool({ name: "remote", arguments: { action: "list" } });
    assert.match(listed.content[0].text, /^prod \| ssh mock-prod \| \/srv\/app \| saved$/m, "the server sees the project the CLI saved");
  } finally { await client.close(); }
  // restart: identical content is not rewritten
  const before = statSync(join(data, "statusline.sh")).mtimeMs;
  await new Promise((r) => setTimeout(r, 20));
  const second = new Client({ name: "test", version: "1" }, { capabilities: {} });
  await second.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...e, SSH_REMOTE_PLUGIN_DATA: data }, stderr: "pipe" }));
  await second.close();
  assert.equal(statSync(join(data, "statusline.sh")).mtimeMs, before);
  // an unsubstituted placeholder is not a directory
  const cwd = tmp("cli-cwd-");
  const third = new Client({ name: "test", version: "1" }, { capabilities: {} });
  await third.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], cwd, env: { ...e, SSH_REMOTE_PLUGIN_DATA: "${CLAUDE_PLUGIN_DATA}" }, stderr: "pipe" }));
  await third.close();
  assert.equal(existsSync(join(cwd, "${CLAUDE_PLUGIN_DATA}")), false);
});

t("reset-session signals the live server of this Claude Code session, silently", async () => {
  const { env: e, xdg } = env();
  // A stand-in server: prints a marker on SIGUSR1 and exits.
  const child = spawn(process.execPath, ["-e", 'process.on("SIGUSR1", () => { console.log("RESET-MARKER"); process.exit(0); }); console.log("ready"); setInterval(() => {}, 1000);'], { stdio: ["ignore", "pipe", "inherit"] });
  after(() => child.kill());
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  const until = async (check) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); };
  await until(() => output.includes("ready"));
  writeSession(xdg, 4242, { serverPid: child.pid });
  const r = run({ ...e, CLAUDE_PID: "4242" }, ["reset-session"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
  await until(() => output.includes("RESET-MARKER"));
  assert.match(output, /RESET-MARKER/);
  assert.match(ok(e, ["help"]), /ssh-remote reset-session +\(used by the plugin's \/clear hook\)/);
});

t("reset-session is silent with exit 0 without a session, without CLAUDE_PID, and with a dead server", () => {
  const { env: e, xdg } = env();
  for (const extra of [{}, { CLAUDE_PID: "4243" }, { CLAUDE_PID: "nonsense" }]) {
    const r = run({ ...e, ...extra }, ["reset-session"]);
    assert.equal(r.status, 0);
    assert.equal(r.stdout + r.stderr, "");
  }
  writeSession(xdg, 4244, { serverPid: 2 ** 22 + 12345 }); // no such process
  const r = run({ ...e, CLAUDE_PID: "4244" }, ["reset-session"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, "");
});

t("reset-session --compact sends SIGUSR2 (not SIGUSR1) and stays silent", async () => {
  const { env: e, xdg } = env();
  const child = spawn(process.execPath, ["-e", 'process.on("SIGUSR1", () => console.log("RESET-MARKER")); process.on("SIGUSR2", () => { console.log("COMPACT-MARKER"); process.exit(0); }); console.log("ready"); setInterval(() => {}, 1000);'], { stdio: ["ignore", "pipe", "inherit"] });
  after(() => child.kill());
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  const until = async (check) => { for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50)); };
  await until(() => output.includes("ready"));
  writeSession(xdg, 4245, { serverPid: child.pid });
  const r = run({ ...e, CLAUDE_PID: "4245" }, ["reset-session", "--compact"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, "");
  await until(() => output.includes("COMPACT-MARKER"));
  assert.match(output, /COMPACT-MARKER/);
  assert.doesNotMatch(output, /RESET-MARKER/);
  assert.match(ok(e, ["help"]), /ssh-remote reset-session --compact +\(used by the plugin's compaction hook\)/);
  // silent with exit 0 without a session too
  const none = run({ ...e, CLAUDE_PID: "4246" }, ["reset-session", "--compact"]);
  assert.equal(none.status, 0);
  assert.equal(none.stdout + none.stderr, "");
});
