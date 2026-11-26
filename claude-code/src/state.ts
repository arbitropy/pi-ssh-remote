/** The per-session state file shared with the CLI and status line: one JSON file per Claude Code process. */

import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { atomicWriteFileSync } from "../../src/atomic-write.ts";
import { runtimeDir, sessionFile } from "./paths.ts";

export interface SessionStateProject { name: string; cwd: string; connected: boolean; guard?: string }

export interface SessionStateFile {
  version: 1;
  claudePid: number;
  serverPid: number;
  sessionId: string | null;
  stateDir: string;
  updatedAt: number;
  projects: SessionStateProject[];
}

export function writeSessionState(state: SessionStateFile): void {
  mkdirSync(runtimeDir(), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(sessionFile(state.claudePid), JSON.stringify(state, null, 2) + "\n", 0o600);
}

const alive = (pid: unknown): boolean => {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } // exists, owned by someone else
};

/** The state of a Claude Code session, or undefined when missing, unparseable, or its server process is gone. */
export function readSessionState(claudePid: number): SessionStateFile | undefined {
  try {
    const state = JSON.parse(readFileSync(sessionFile(claudePid), "utf8")) as SessionStateFile;
    return alive(state.serverPid) ? state : undefined;
  } catch { return undefined; }
}

export function removeSessionState(claudePid: number): void {
  try { unlinkSync(sessionFile(claudePid)); } catch { /* already gone */ }
}
