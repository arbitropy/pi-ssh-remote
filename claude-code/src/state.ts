/** The per-session state file shared with the CLI and status line: one JSON file per Claude Code process. */

import { mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { atomicWriteFileSync } from "../../src/atomic-write.ts";
import { hookFile, runtimeDir, sessionFile } from "./paths.ts";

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

export const alive = (pid: unknown): boolean => {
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

/** What the SessionStart hook knows about a Claude Code process; `transcriptPath` is where its conversation is recorded. */
export interface HookFile {
  version: 1;
  claudePid: number;
  sessionId: string | null;
  transcriptPath: string;
  source: string | null;
  at: number;
}

export function writeHookFile(file: HookFile): void {
  mkdirSync(runtimeDir(), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(hookFile(file.claudePid), JSON.stringify(file) + "\n", 0o600);
}

export function readHookFile(claudePid: number): HookFile | undefined {
  try {
    const file = JSON.parse(readFileSync(hookFile(claudePid), "utf8")) as HookFile;
    return file?.version === 1 && file.claudePid === claudePid && typeof file.transcriptPath === "string" && file.transcriptPath ? file : undefined;
  } catch { return undefined; }
}

/** Deletes the hook files of Claude Code processes that are gone (all but `keepPid`'s). */
export function pruneHookFiles(keepPid: number): void {
  try {
    for (const name of readdirSync(runtimeDir())) {
      const pid = /^(\d+)\.hook\.json$/.exec(name)?.[1];
      if (pid && Number(pid) !== keepPid && !alive(Number(pid))) { try { unlinkSync(hookFile(Number(pid))); } catch { /* raced with another hook */ } }
    }
  } catch { /* no runtime directory yet */ }
}
