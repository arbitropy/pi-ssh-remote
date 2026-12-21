// The Claude Code session runtime used directly (claude-code/src/session.ts) against the local mock sshds: the paths a
// socket test cannot reach, such as a dropped connection whose reconnect failed. Needs: test/harness/mock-env.sh up
import test, { after } from "node:test";
import { exitMasters, SSH_CONFIG } from "./ssh-helpers.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MOCK = "/tmp/pi-ssh-mock";
const probe = (port) => new Promise((resolve) => {
  const socket = connect(port, "127.0.0.1");
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", () => resolve(false));
});
const up = await probe(2231);
const t = (name, fn) => test(name, { skip: up ? false : "mock sshds are not up (test/harness/mock-env.sh up)" }, fn);

const root = mkdtempSync(join(tmpdir(), "claude-session-"));
after(() => { exitMasters(join(root, "xdg")); rmSync(root, { recursive: true, force: true }); });
let session;
const prodApp = join(MOCK, "hosts", "prod", "app");
if (up) {
  // Paths are fixed when the modules load: set the environment first.
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "ssh-remote-config.json"), JSON.stringify({ version: 2, projects: { prod: { ssh: "ssh mock-prod", cwd: prodApp } } }));
  Object.assign(process.env, { HOME: join(MOCK, "home"), SSH_REMOTE_STATE_DIR: state, XDG_RUNTIME_DIR: join(root, "xdg"), CLAUDE_PROJECT_DIR: root, SSH_REMOTE_SSH_CONFIG: SSH_CONFIG, SSH_REMOTE_LOGIN_IDLE: "90s" });
  const { createSession } = await import("../claude-code/src/session.ts");
  session = createSession({ elicit: async () => "accept" });
  after(() => session.shutdown());
}

const notConnected = /is not connected in this session; connect it first/;

t("a project whose connection was lost reconnects with the next call that names it", async () => {
  await session.connect("prod");
  const rt = session.findSession("prod");
  rt.connected = false; // what a dropped connection with a failed reconnect leaves behind (handleConnectionDrop)
  assert.equal(rt.disconnectedByRequest, undefined);
  assert.equal((await session.ensureProject("prod")).connected, true);
  const intro = session.takeIntro("prod");
  assert.match(intro, /^\[remote\] Reconnected prod \(ssh mock-prod, .*\) \(used earlier in this conversation\)\.\n/);
  assert.match(intro, /Project instructions and memory for prod are unchanged since/, "in this process the digest matches");
  assert.equal(session.takeIntro("prod"), undefined, "only once");
});

t("a disconnect on request is not undone by a call; an explicit connect is", async () => {
  await session.disconnect("prod");
  assert.equal(session.findSession("prod").disconnectedByRequest, true);
  await assert.rejects(session.ensureProject("prod"), notConnected);
  await session.connect("prod");
  assert.equal(session.findSession("prod").disconnectedByRequest, undefined);
  await session.disconnect("prod", true);
  await assert.rejects(session.ensureProject("prod"), notConnected, "forget too");
});

t("parallel automatic and explicit connects share one attempt and one session entry", async () => {
  await session.connect("prod");
  session.findSession("prod").connected = false;
  const [a, b, c] = await Promise.all([session.ensureProject("prod"), session.ensureProject("prod"), session.connect("prod")]);
  assert.equal(a, b);
  assert.match(c, /^Connected prod /);
  assert.equal(session.projects.filter((p) => p.name === "prod").length, 1);
  assert.ok(session.takeIntro("prod"));
});

t("reset forgets pending intros and the disconnect flags", async () => {
  session.findSession("prod").connected = false;
  await session.ensureProject("prod");
  await session.reset();
  assert.equal(session.takeIntro("prod"), undefined);
  assert.equal(session.projects.length, 0);
  await assert.rejects(session.ensureProject("prod"), notConnected, "nothing is known to be used");
});

t("validation errors are unchanged", async () => {
  await assert.rejects(session.ensureProject(undefined), /^Error: project is required: the name of a remote project connected in this session\.$/);
  await assert.rejects(session.ensureProject("  "), /project is required/);
  await assert.rejects(session.ensureProject("local"), /"local" is this machine/);
  await assert.rejects(session.ensureProject("nope"), /No remote project named "nope"/);
});
