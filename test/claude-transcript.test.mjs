// Which projects a Claude Code transcript used (claude-code/src/transcript.ts), from hand-written JSONL. Run: node --test test/claude-transcript.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { usedProjects } from "../claude-code/src/transcript.ts";
import { alreadyConnectedLine, chdirLine, connectedLine, cwdOfLine, describeProject, reconnectedLine, savedAndConnectedLine } from "../claude-code/src/text.ts";

const SAVED = { prod: "ssh mock-prod", staging: "ssh -p 2222 me@staging.example", gone: undefined };
const saved = (name) => SAVED[name];
const P = "mcp__plugin_ssh-remote_ssh__";

/** A transcript builder: each call appends a tool_use and its tool_result as chained entries. */
function transcript() {
  const lines = [];
  let n = 0;
  let last = null;
  const add = (entry, parent = last) => { const uuid = `u${++n}`; lines.push(JSON.stringify({ uuid, parentUuid: parent, isSidechain: false, ...entry })); last = uuid; return uuid; };
  const api = {
    lines,
    get last() { return last; },
    set last(value) { last = value; },
    add,
    call(tool, input, result, { error, id = `t${++n}` } = {}) {
      add({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: `${P}${tool}`, input }] } });
      const content = typeof result === "string" ? [{ type: "text", text: result }] : result;
      add({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, ...(error === undefined ? {} : { is_error: error }), content }] } });
      return api;
    },
    text: () => lines.join("\n") + "\n",
  };
  return api;
}
const desc = (name, cwd) => describeProject(name, name === "prod" ? "ssh mock-prod" : "ssh -p 2222 me@staging.example", cwd);
const connectResult = (name, cwd) => `${connectedLine(desc(name, cwd))}\nGuard: readonly\nProject instructions and memory for ${name}: none`;

test("connect then chdir: used, with the chdir directory", () => {
  const t = transcript().call("remote", { action: "connect", name: "prod" }, connectResult("prod", "/srv/app")).call("remote", { action: "chdir", name: "prod", cwd: "src" }, chdirLine("prod", "/srv/app/src"));
  assert.deepEqual([...usedProjects(t.text(), saved)], [["prod", { cwd: "/srv/app/src" }]]);
});

test("connect alone gives the connect directory; an already-connected line counts too", () => {
  const t = transcript().call("remote", { action: "connect", name: "staging" }, connectResult("staging", "/srv/stg (blue)"));
  assert.deepEqual(usedProjects(t.text(), saved).get("staging"), { cwd: "/srv/stg (blue)" });
  t.call("remote", { action: "connect", name: "staging" }, alreadyConnectedLine(desc("staging", "/srv/other")));
  assert.deepEqual(usedProjects(t.text(), saved).get("staging"), { cwd: "/srv/other" });
});

test("disconnect, forget and remove end the use; a later connect starts it again", () => {
  for (const action of ["disconnect", "forget", "remove"]) {
    const t = transcript().call("remote", { action: "connect", name: "prod" }, connectResult("prod", "/srv/app")).call("remote", { action, name: "prod" }, "ok");
    assert.equal(usedProjects(t.text(), saved).size, 0, action);
    t.call("remote", { action: "connect", name: "prod" }, connectResult("prod", "/srv/again"));
    assert.deepEqual(usedProjects(t.text(), saved).get("prod"), { cwd: "/srv/again" }, action);
  }
});

test("failed calls do not count", () => {
  const t = transcript()
    .call("remote", { action: "connect", name: "prod" }, "connection refused", { error: true })
    .call("bash", { project: "staging", command: "ls" }, 'Remote project "staging" is not connected in this session; connect it first', { error: true })
    .call("remote", { action: "connect", name: "prod" }, connectResult("prod", "/srv/app"))
    .call("remote", { action: "disconnect", name: "prod" }, "no such project", { error: true });
  assert.deepEqual([...usedProjects(t.text(), saved).keys()], ["prod"]);
});

test("any ssh tool with a project counts; an unsaved or local project does not", () => {
  for (const tool of ["bash", "read", "edit", "write", "grep", "glob"]) {
    const t = transcript().call(tool, { project: "prod" }, "output", { error: false });
    assert.deepEqual([...usedProjects(t.text(), saved).keys()], ["prod"], tool);
  }
  const t = transcript().call("bash", { project: "gone" }, "x").call("bash", { project: "local" }, "x").call("bash", { project: "nope" }, "x");
  assert.equal(usedProjects(t.text(), saved).size, 0);
});

test("copy and forward count for the projects they name", () => {
  const t = transcript().call("remote", { action: "copy", from: "local:a.txt", to: "prod:/tmp/a.txt" }, "Copied 1 B").call("remote", { action: "forward", name: "staging", forwards: "8080:localhost:80" }, "Forwarding");
  assert.deepEqual([...usedProjects(t.text(), saved).keys()].sort(), ["prod", "staging"]);
});

test("an error result counts only with the reconnect header (the command failed after the reconnect)", () => {
  const reconnect = `${reconnectedLine(desc("prod", "/srv/back"))}\nGuard: none\n\nExit code 1`;
  const t = transcript().call("bash", { project: "prod", command: "grep x y" }, reconnect, { error: true });
  assert.deepEqual(usedProjects(t.text(), saved).get("prod"), { cwd: "/srv/back" });
});

test("the reconnect header, also behind [remote] note lines, gives the directory; later results keep it", () => {
  const body = `[remote] Connection reconnected automatically: staging\n${reconnectedLine(desc("prod", "/srv/moved"))}\nProject instructions and memory for prod are unchanged\n\nfile contents`;
  const t = transcript().call("remote", { action: "connect", name: "prod" }, connectResult("prod", "/srv/app")).call("read", { project: "prod", file_path: "x" }, body).call("bash", { project: "prod", command: "ls" }, "a b");
  assert.deepEqual(usedProjects(t.text(), saved).get("prod"), { cwd: "/srv/moved" });
});

test("a connect result prefixed with [remote] lines still yields the directory; the chdir line after a reconnect header wins", () => {
  const redelivered = `[remote] The conversation was compacted; instructions and memory for staging again:\nstuff\n\n${connectResult("prod", "/srv/app")}`;
  const t = transcript().call("remote", { action: "connect", name: "prod" }, `[remote] note one\n[remote] note two\n${redelivered}`);
  assert.deepEqual(usedProjects(t.text(), saved).get("prod"), { cwd: "/srv/app" });
  t.call("remote", { action: "chdir", name: "prod", cwd: "lib" }, `${reconnectedLine(desc("prod", "/srv/app"))}\n\n${chdirLine("prod", "/srv/app/lib")}`);
  assert.deepEqual(usedProjects(t.text(), saved).get("prod"), { cwd: "/srv/app/lib" });
});

test("a result for a changed ssh command gives no directory (the saved one applies)", () => {
  const t = transcript().call("remote", { action: "connect", name: "prod" }, `${connectedLine(describeProject("prod", "ssh old-alias", "/srv/x"))}\n`);
  assert.deepEqual(usedProjects(t.text(), saved).get("prod"), { cwd: undefined });
});

test("an abandoned in-file branch is not used", () => {
  const t = transcript().call("bash", { project: "staging", command: "ls" }, "a");
  const fork = t.last; // the rewind point
  t.call("remote", { action: "connect", name: "prod" }, connectResult("prod", "/srv/abandoned")); // abandoned
  t.last = fork;
  t.call("bash", { project: "staging", command: "pwd" }, "/srv/stg");
  assert.deepEqual([...usedProjects(t.text(), saved).keys()], ["staging"]);
});

test("a compaction boundary links back through logicalParentUuid", () => {
  const t = transcript().call("remote", { action: "connect", name: "prod" }, connectResult("prod", "/srv/before"));
  const before = t.last;
  t.lines.push(JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "boundary", parentUuid: null, logicalParentUuid: before, isSidechain: false }));
  t.last = "boundary";
  t.call("bash", { project: "staging", command: "ls" }, "x");
  assert.deepEqual([...usedProjects(t.text(), saved)].sort(), [["prod", { cwd: "/srv/before" }], ["staging", { cwd: undefined }]]);
});

test("sidechain entries are ignored as the branch tip; unparseable lines are skipped; cycles end", () => {
  const t = transcript().call("bash", { project: "prod", command: "ls" }, "a");
  t.lines.push("{not json");
  t.lines.push("");
  t.lines.push(JSON.stringify({ uuid: "side", parentUuid: t.last, isSidechain: true, type: "assistant", message: { content: [{ type: "tool_use", id: "s1", name: `${P}bash`, input: { project: "staging" } }] } }));
  assert.deepEqual([...usedProjects(t.text(), saved).keys()], ["prod"]);
  const cyclic = [JSON.stringify({ uuid: "a", parentUuid: "b" }), JSON.stringify({ uuid: "b", parentUuid: "a" })].join("\n");
  assert.equal(usedProjects(cyclic, saved).size, 0);
  assert.equal(usedProjects("", saved).size, 0);
});

test("tool names: other servers and tools do not count; a user-level server name does", () => {
  const t = transcript();
  t.add({ type: "assistant", message: { content: [{ type: "tool_use", id: "x1", name: "mcp__other__bash", input: { project: "prod" } }] } });
  t.add({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "x1", content: "ok" }] } });
  t.add({ type: "assistant", message: { content: [{ type: "tool_use", id: "x2", name: "mcp__ssh__bash", input: { project: "staging" } }] } });
  t.add({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "x2", content: "ok" }] } });
  assert.deepEqual([...usedProjects(t.text(), saved).keys()], ["staging"]);
});

test("line builders and the parser agree", () => {
  const d = describeProject("prod", "ssh mock-prod", "/a b/c (d)");
  for (const line of [connectedLine(d), savedAndConnectedLine(d), alreadyConnectedLine(d), reconnectedLine(d)]) assert.equal(cwdOfLine(line, "prod", "ssh mock-prod"), "/a b/c (d)", line);
  assert.equal(cwdOfLine(chdirLine("prod", "/x"), "prod", "ssh mock-prod"), "/x");
  assert.equal(cwdOfLine(connectedLine(d), "staging", "ssh mock-prod"), undefined);
  assert.equal(cwdOfLine("random output", "prod", "ssh mock-prod"), undefined);
});
