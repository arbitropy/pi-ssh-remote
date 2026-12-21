/**
 * Checks a project before it is saved or changed: can ssh log in, and does the directory exist? Shared by the Claude Code
 * server (remote add/edit) and the `ssh-remote add` command, so both say the same things.
 */

import { posix } from "node:path";
import { execRemote } from "../exec.ts";
import { quote } from "../shell.ts";
import { HOME_CWD } from "../catalog.ts";
import { describeLoginError, SshLoginError } from "./login-errors.ts";
import type { RemoteClient } from "./openssh.ts";

export type DirectoryCheck =
  | { exists: true; cwd: string; home: string }
  | { exists: false; home: string; suggestion?: string };

/** Asks the host whether `cwd` exists (`~` always does), and for its home directory and a likely alternative when it does not. */
export async function checkDirectory(client: RemoteClient, cwd: string): Promise<DirectoryCheck> {
  const base = cwd === HOME_CWD ? "" : posix.basename(cwd.replace(/\/+$/, ""));
  const cd = cwd === HOME_CWD ? "cd -- ~" : `cd -- ${quote(cwd)}`;
  const script = [
    'home=$(cd ~ && pwd -P)',
    `if ${cd} 2>/dev/null; then printf 'ok\\n%s\\n%s\\n' "$(pwd -P)" "$home"; else printf 'missing\\n%s\\n' "$home"; ${base && base !== "." && base !== ".." ? `[ -d "$home"/${quote(base)} ] && printf '%s\\n' "$home/"${quote(base)}` : "true"}; fi`,
    "true",
  ].join("\n");
  const lines = (await execRemote(client, script)).toString().split("\n").map((line) => line.trimEnd());
  if (lines[0] === "ok" && lines[1]) return { exists: true, cwd: lines[1], home: lines[2] ?? "" };
  if (lines[0] === "missing" && lines[1]) return { exists: false, home: lines[1], ...(lines[2] ? { suggestion: lines[2] } : {}) };
  throw new Error(`Could not check the directory ${cwd}: unexpected answer from the host`);
}

export type ProjectProbe =
  | { kind: "ok"; cwd: string }
  | { kind: "missing-dir"; cwd: string; home: string; suggestion?: string }
  | { kind: "network"; text: string }
  | { kind: "login"; text: string };

/** Turns a login failure into a probe result: unreachable, or a login that needs the user. Other errors are rethrown. */
export function probeFailure(error: unknown, project: string, loginCommand: string | undefined, idle?: string): ProjectProbe {
  if (!(error instanceof SshLoginError)) throw error;
  const copy = Object.assign(Object.create(Object.getPrototypeOf(error)), error, { command: undefined }) as SshLoginError;
  // The network text stands after "could not reach it now:", so it drops its own "Could not reach <project>:" lead.
  if (error.reason === "network") return { kind: "network", text: `${error.detail.split("\n")[0]}. Check that the host is on and reachable.` };
  return { kind: "login", text: describeLoginError(copy, { project, loginCommand, idle }) };
}

export function probeDirectoryResult(check: DirectoryCheck, cwd: string): ProjectProbe {
  return check.exists ? { kind: "ok", cwd: check.cwd } : { kind: "missing-dir", cwd, home: check.home, suggestion: check.suggestion };
}

/** The message for a probe that did not succeed; `verb` is how the change is described ("add" or "edit"). */
export function probeMessage(verb: "add" | "edit", name: string, probe: Exclude<ProjectProbe, { kind: "ok" }>, summary: string): string {
  switch (probe.kind) {
    case "missing-dir":
      return `Directory ${probe.cwd} does not exist on ${name} (its home is ${probe.home}).${probe.suggestion ? ` Did you mean ${probe.suggestion}?` : ""} Not saved; ask the user which directory to use.`;
    case "network":
      return verb === "add" ? `Saved ${name}, but could not reach it now: ${probe.text}` : `${summary} Could not reach it now: ${probe.text}`;
    case "login":
      return verb === "add" ? `Saved ${name}. Connecting needs the user: ${probe.text}` : `${summary} Connecting needs the user: ${probe.text}`;
  }
}
