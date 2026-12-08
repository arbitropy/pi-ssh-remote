// The committed Claude Code bundles must match what the sources build to, and the plugin files must be complete.
// Run: npm run build:claude
import test from "node:test";
import assert from "node:assert/strict";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const plugin = join(root, "claude-code");
const bundles = ["server.mjs", "cli.mjs"];
const haveEsbuild = existsSync(join(root, "node_modules", "esbuild"));
const json = (file) => JSON.parse(readFileSync(file, "utf8"));

test("claude-code/dist bundles are up to date", { skip: haveEsbuild ? false : "esbuild is not installed" }, async () => {
  const { buildClaude } = await import("../scripts/build-claude.mjs");
  const dir = mkdtempSync(join(tmpdir(), "claude-bundle-"));
  try {
    await buildClaude(dir);
    for (const name of bundles) {
      const committed = join(plugin, "dist", name);
      assert.ok(existsSync(committed), `claude-code/dist/${name} is missing: run npm run build:claude`);
      assert.ok(readFileSync(join(dir, name)).equals(readFileSync(committed)), `claude-code/dist/${name} is stale: run npm run build:claude`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("plugin manifest matches package.json and the files it needs exist", () => {
  const manifest = json(join(plugin, ".claude-plugin", "plugin.json"));
  assert.equal(manifest.name, "ssh-remote");
  assert.equal(manifest.version, json(join(root, "package.json")).version);
  assert.ok(existsSync(join(plugin, ".mcp.json")), ".mcp.json is missing");
  const mcp = json(join(plugin, ".mcp.json"));
  assert.deepEqual(mcp.mcpServers.ssh.args, ["${CLAUDE_PLUGIN_ROOT}/dist/server.mjs"]);
  for (const name of bundles) assert.ok(existsSync(join(plugin, "dist", name)), `dist/${name} is missing`);
  assert.doesNotThrow(() => accessSync(join(plugin, "bin", "ssh-remote"), constants.X_OK), "bin/ssh-remote must be executable");
  const market = json(join(root, ".claude-plugin", "marketplace.json"));
  assert.equal(market.name, "pi-ssh-remote");
  assert.equal(market.plugins[0].source, "./claude-code");
  assert.equal(market.plugins[0].description, manifest.description);
});

test("hooks/hooks.json resets the session on /clear and /resume and re-delivers context after compaction", () => {
  const file = join(plugin, "hooks", "hooks.json");
  assert.ok(existsSync(file), "hooks/hooks.json is missing");
  const [entry, compact, ...others] = json(file).hooks.SessionStart;
  assert.equal(others.length, 0);
  assert.equal(entry.matcher, "clear|resume");
  assert.equal(entry.hooks.length, 1);
  assert.equal(entry.hooks[0].type, "command");
  assert.match(entry.hooks[0].command, /bin\/ssh-remote" reset-session$/);
  assert.match(entry.hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}/);
  assert.equal(compact.matcher, "compact");
  assert.equal(compact.hooks.length, 1);
  assert.equal(compact.hooks[0].type, "command");
  assert.equal(compact.hooks[0].timeout, 5);
  assert.match(compact.hooks[0].command, /^"\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/ssh-remote" reset-session --compact$/);
});
