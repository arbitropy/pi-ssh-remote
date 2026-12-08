/** `<plugin data>/startup.log`: one line per start / ready / deferred event with timings. Claude Code does not keep server stderr, so this is how a slow or failed start gets diagnosed. */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { atomicWriteFileSync } from "../../src/atomic-write.ts";
import { usableDir } from "./paths.ts";

const MAX_LINES = 400;
const KEEP_LINES = 200;

export function createStartupLog(version: string): (event: string, fields?: Record<string, number | string>) => void {
  const dir = usableDir(process.env.SSH_REMOTE_PLUGIN_DATA);
  const file = dir && isAbsolute(dir) ? join(dir, "startup.log") : undefined;
  return (event, fields = {}) => {
    if (!file) return;
    try {
      const parts: (string | number)[] = [new Date().toISOString(), event, `pid=${process.pid}`, `ppid=${process.ppid}`, `session=${process.env.CLAUDE_CODE_SESSION_ID || "-"}`, `version=${version}`, `uptime_ms=${Math.round(process.uptime() * 1000)}`];
      for (const [key, value] of Object.entries(fields)) parts.push(`${key}=${value}`);
      mkdirSync(dir!, { recursive: true });
      appendFileSync(file, `${parts.join(" ")}\n`, { mode: 0o600 });
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      if (lines.length > MAX_LINES) atomicWriteFileSync(file, `${lines.slice(-KEEP_LINES).join("\n")}\n`, 0o600);
    } catch { /* logging never affects the server */ }
  };
}
