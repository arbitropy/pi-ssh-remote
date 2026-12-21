/**
 * The system OpenSSH client: version check, the per-user directory for shared-login (ControlMaster) sockets, the
 * optional private ssh config file, and `ssh -G` resolution. OpenSSH ignores $HOME for its config, so tests and
 * harnesses point it at their own file with SSH_REMOTE_SSH_CONFIG.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const MIN_OPENSSH = { major: 8, minor: 4 };

/** The ssh config file ssh-remote passes with -F, from SSH_REMOTE_SSH_CONFIG; undefined means OpenSSH's own default. */
export const sshConfigFileFromEnv = (): string | undefined => process.env.SSH_REMOTE_SSH_CONFIG?.trim() || undefined;

/**
 * Whether a desktop dialog may be used for ssh's prompts: not switched off with SSH_REMOTE_DESKTOP_PROMPTS=false|0, and a
 * desktop to show it on (macOS, or an X11/Wayland display).
 */
export const desktopPromptsAvailable = (env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean =>
  !/^(?:false|0)$/i.test(env.SSH_REMOTE_DESKTOP_PROMPTS?.trim() ?? "") && (platform === "darwin" || !!env.DISPLAY || !!env.WAYLAND_DISPLAY);

export const sshConfigArgs = (file: string | undefined = sshConfigFileFromEnv()): string[] => file ? ["-F", file] : [];

let checkedVersion: string | undefined;

/** Throws unless the `ssh` on PATH is OpenSSH 8.4 or newer; returns its version text. Checked once per process. */
export function checkOpenSsh(): string {
  if (checkedVersion) return checkedVersion;
  const result = spawnSync("ssh", ["-V"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw new Error(`ssh-remote needs the OpenSSH client (ssh) on PATH: ${result.error.message}`);
  const text = `${result.stderr}${result.stdout}`.trim().split("\n")[0] ?? "";
  const match = /OpenSSH_(\d+)\.(\d+)/.exec(text);
  if (!match) throw new Error(`ssh-remote needs OpenSSH ${MIN_OPENSSH.major}.${MIN_OPENSSH.minor} or newer (found ${text || "unknown ssh"})`);
  const [major, minor] = [Number(match[1]), Number(match[2])];
  if (major < MIN_OPENSSH.major || (major === MIN_OPENSSH.major && minor < MIN_OPENSSH.minor)) {
    throw new Error(`ssh-remote needs OpenSSH ${MIN_OPENSSH.major}.${MIN_OPENSSH.minor} or newer (found ${text})`);
  }
  return checkedVersion = text;
}

/** $XDG_RUNTIME_DIR/ssh-remote, else /tmp/ssh-remote-<uid>. */
export function defaultControlDir(): string {
  const runtime = process.env.XDG_RUNTIME_DIR?.trim();
  return runtime ? join(runtime, "ssh-remote") : join("/tmp", `ssh-remote-${process.getuid?.() ?? "user"}`);
}

/** Creates the control directory (mode 0700) and refuses one that is not ours alone. */
export function ensureControlDir(dir: string): string {
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  if (!stat.isDirectory()) throw new Error(`SSH control directory ${dir} is not a directory`);
  if (uid !== undefined && stat.uid !== uid) throw new Error(`SSH control directory ${dir} is owned by another user; refusing to use it`);
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`SSH control directory ${dir} is accessible by other users (mode ${(stat.mode & 0o777).toString(8)}); run chmod 700 on it or remove it`);
  }
  try { chmodSync(dir, 0o700); } catch { /* already ours and private */ }
  return dir;
}

export interface SshResolved { host: string; username: string; port: number; proxyJump?: string; controlPath: string }

/** `ssh -G`: what OpenSSH would use for these arguments (config files, Match, Include and all). */
export function resolveWithSshG(args: string[], controlDir: string, configFile?: string): SshResolved {
  checkOpenSsh();
  const result = spawnSync("ssh", ["-G", ...sshConfigArgs(configFile), "-o", `ControlPath=${controlDir}/%C`, ...args], {
    encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw new Error(`ssh could not resolve the host: ${result.error.message}`);
  if (result.status !== 0) {
    const reason = result.stderr.split("\n").map((line) => line.trim()).filter((line) => line && !/^Pseudo-terminal/.test(line))[0];
    throw new Error(`ssh could not resolve the host${reason ? `: ${reason}` : ""}`);
  }
  const values = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0 && !values.has(line.slice(0, space))) values.set(line.slice(0, space), line.slice(space + 1).trim());
  }
  const host = values.get("hostname");
  const username = values.get("user");
  const port = Number(values.get("port"));
  const controlPath = values.get("controlpath");
  if (!host || !username || !Number.isInteger(port) || port < 1 || port > 65535 || !controlPath || controlPath === "none") throw new Error("Invalid SSH host, username or port");
  const proxyJump = values.get("proxyjump");
  return { host, username, port, controlPath, ...(proxyJump && proxyJump !== "none" ? { proxyJump } : {}) };
}
