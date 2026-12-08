import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

/**
 * A directory setting that is really set: non-empty, and not a placeholder Claude Code left unsubstituted
 * (`${user_config.state_dir}` when the plugin option is unset). A leading `~/` expands to the home directory.
 */
export function usableDir(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (!text || text.includes("${")) return undefined;
  return text === "~" ? homedir() : text.startsWith("~/") ? join(homedir(), text.slice(2)) : text;
}

/** Same state as the pi extension: the first set of SSH_REMOTE_STATE_DIR and PI_CODING_AGENT_DIR, else ~/.pi/agent. */
export const stateDir = (): string =>
  usableDir(process.env.SSH_REMOTE_STATE_DIR) ?? (process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"));

export const configFile = (dir: string): string => join(dir, "ssh-remote-config.json");
export const memoryDir = (dir: string): string => join(dir, "ssh-remote-memories");

export const CONFIG_FILE = configFile(stateDir());
export const MEMORY_DIR = memoryDir(stateDir());
export const KNOWN_HOSTS_FILE = join(stateDir(), "ssh-remote-known-hosts.json");

/** Per-session state for the CLI and status line; created with mode 0700 by state.ts. */
export const runtimeDir = (): string => join(process.env.XDG_RUNTIME_DIR || tmpdir(), `ssh-remote-claude-${process.getuid?.() ?? "user"}`);

export const sessionFile = (claudePid: number): string => join(runtimeDir(), `${claudePid}.json`);
/** Written by the SessionStart hook (`ssh-remote session-start`): where this Claude Code process's conversation transcript is. Belongs to Claude Code's process, not to a server. */
export const hookFile = (claudePid: number): string => join(runtimeDir(), `${claudePid}.hook.json`);
