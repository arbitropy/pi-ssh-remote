// Bundles the Claude Code MCP server (claude-code/src/server.ts) and CLI (cli.ts) into the deterministic files the plugin
// ships: claude-code/dist/{server,cli,askpass-helper}.mjs. Run via `npm run build:claude`; `outdir` lets the test rebuild into a temp dir.
import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const BUNDLES = ["server", "cli"];
/** Files copied next to the bundles: the askpass helper OpenSSH runs (resolved relative to the bundle by src/ssh/openssh.ts). */
export const ASSETS = ["askpass-helper.mjs"];

export async function buildClaude(outdir = join(root, "claude-code", "dist")) {
  await build({
    entryPoints: Object.fromEntries(BUNDLES.map((name) => [name, join(root, "claude-code", "src", `${name}.ts`)])),
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    sourcemap: false,
    minify: false,
    legalComments: "none",
    logLevel: "warning",
    // ssh2 loads its native accelerators in try/catch and falls back to JS, so they stay unresolved.
    external: ["cpu-features", "*.node"],
    // ssh2 and its dependencies are CommonJS: give the ESM bundle `require`, `__filename` and `__dirname`.
    banner: {
      js: [
        'import { createRequire as __createRequire } from "node:module";',
        'import { fileURLToPath as __fileURLToPath } from "node:url";',
        'import { dirname as __dirname_of } from "node:path";',
        "const require = __createRequire(import.meta.url);",
        "const __filename = __fileURLToPath(import.meta.url);",
        "const __dirname = __dirname_of(__filename);",
      ].join("\n"),
    },
  });
  mkdirSync(outdir, { recursive: true });
  for (const asset of ASSETS) copyFileSync(join(root, "src", "ssh", asset), join(outdir, asset));
  return outdir;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildClaude();
