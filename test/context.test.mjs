// Instruction discovery script: runs the generated POSIX sh script on a temp tree and parses its output.
// Run: node --test test/context.test.mjs  (Node 22.18+/24 strips types)
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContextScript, CLAUDE_CODE_CONTEXT_GROUPS, CONTEXT_FILE_NAMES, parseContextOutput } from "../src/context.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "context-test-")));
after(() => rmSync(root, { recursive: true, force: true }));

const put = (rel, content) => { const file = join(root, rel); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, content); };
/** Runs the script for `cwd` and returns [relative path, content] pairs in the parser's order. */
function discover(rel, groups, limits = { file: 32768, total: 65536 }) {
  const delimiter = "__CTX_TEST__";
  const out = execFileSync("sh", ["-c", buildContextScript(join(root, rel), delimiter, limits, groups)], { encoding: "utf8" });
  return parseContextOutput(out, delimiter, limits).map((f) => [f.path.slice(root.length + 1), f.content]);
}

test("default groups keep pi's rule: one file per directory", () => {
  put("a/AGENTS.md", "agents a\n");
  put("a/CLAUDE.md", "claude a\n");
  assert.deepEqual(discover("a"), [["a/AGENTS.md", "agents a\n"]]);
  assert.deepEqual(CONTEXT_FILE_NAMES.slice(0, 2), ["AGENTS.override.md", "AGENTS.md"]);
});

test("Claude Code groups load AGENTS.md then CLAUDE.md of one directory", () => {
  assert.deepEqual(discover("a", CLAUDE_CODE_CONTEXT_GROUPS), [["a/AGENTS.md", "agents a\n"], ["a/CLAUDE.md", "claude a\n"]]);
});

test("parent and child directories: outermost first, AGENTS before CLAUDE within each", () => {
  put("p/AGENTS.md", "agents p\n");
  put("p/CLAUDE.md", "claude p\n");
  put("p/c/CLAUDE.md", "claude c\n");
  put("p/c/AGENTS.md", "agents c\n");
  assert.deepEqual(discover("p/c", CLAUDE_CODE_CONTEXT_GROUPS).map(([path]) => path), ["p/AGENTS.md", "p/CLAUDE.md", "p/c/AGENTS.md", "p/c/CLAUDE.md"]);
  assert.deepEqual(discover("p/c").map(([path]) => path), ["p/AGENTS.md", "p/c/AGENTS.md"]);
  put("only/CLAUDE.md", "only claude\n");
  assert.deepEqual(discover("only", CLAUDE_CODE_CONTEXT_GROUPS), [["only/CLAUDE.md", "only claude\n"]]);
});

test("AGENTS.override.md shadows AGENTS.md but not CLAUDE.md", () => {
  put("o/AGENTS.override.md", "override\n");
  put("o/AGENTS.md", "plain\n");
  put("o/CLAUDE.md", "claude o\n");
  put("o/CLAUDE.MD", "upper claude\n");
  assert.deepEqual(discover("o", CLAUDE_CODE_CONTEXT_GROUPS), [["o/AGENTS.override.md", "override\n"], ["o/CLAUDE.md", "claude o\n"]]);
});

test("the caps are shared by all files", () => {
  put("cap/AGENTS.md", "A".repeat(60));
  put("cap/CLAUDE.md", "C".repeat(60));
  const limits = { file: 50, total: 80 };
  const files = discover("cap", CLAUDE_CODE_CONTEXT_GROUPS, limits);
  assert.deepEqual(files.map(([path]) => path), ["cap/AGENTS.md", "cap/CLAUDE.md"]);
  assert.match(files[0][1], /^A{50}\n\[truncated: 50 of 60 bytes/);
  assert.match(files[1][1], /^C{30}\n\[truncated: 30 of 60 bytes/);
  const spent = discover("cap", CLAUDE_CODE_CONTEXT_GROUPS, { file: 50, total: 50 });
  assert.match(spent[0][1], /^A{50}\n\[truncated/);
  assert.match(spent[1][1], /^\[truncated: 0 of 60 bytes/); // still listed, no content
});

test("invalid group names are refused", () => {
  assert.throws(() => buildContextScript("/x", undefined, undefined, [["a b; rm"]]), /Invalid instruction file name/);
});
