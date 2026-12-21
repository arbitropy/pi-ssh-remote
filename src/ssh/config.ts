import { isAbsolute } from "node:path";
import { shellWords } from "../shell.ts";
import { defaultControlDir, resolveWithSshG, sshConfigFileFromEnv } from "./binary.ts";

export interface ParsedSsh {
  /** Resolved by `ssh -G`: HostName, User and Port after ~/.ssh/config (Match, Include, ...) and the command line. */
  host: string;
  port: number;
  username: string;
  /** Arguments for the ssh client after "ssh": validated flags from the command, ending with the destination. */
  args: string[];
  proxyJump?: string;
  /** The shared-login socket path in the default control directory; only its file name (the %C hash) is used as identity. */
  controlPath: string;
  label: string;
  command: string;
}

function isHomeRelativePath(filePath: string): boolean {
  return filePath === "~" || filePath.startsWith("~/");
}

const RESOLVE_TTL_MS = 30_000;
const resolved = new Map<string, { at: number; value: ParsedSsh }>();

export function parseSshCommand(command: string): ParsedSsh {
  const words = shellWords(command);
  if (words[0] !== "ssh") throw new Error("Command must start with ssh, for example: ssh root@host -p 22");
  let port: number | undefined;
  let username: string | undefined;
  let identityFile: string | undefined;
  let target: string | undefined;
  let proxyJump: string | undefined;
  for (let i = 1; i < words.length; i++) {
    const arg = words[i]!;
    if (arg === "-p") { port = Number(words[++i]); continue; }
    if (arg.startsWith("-p") && arg.length > 2) { port = Number(arg.slice(2)); continue; }
    if (arg === "-l") {
      username = words[++i];
      if (!username || username.startsWith("-")) throw new Error("SSH option -l requires a username");
      continue;
    }
    if (arg === "-i") {
      if (identityFile !== undefined) throw new Error("Only one SSH identity file may be specified");
      identityFile = words[++i];
      if (!identityFile) throw new Error("SSH option -i requires a private key path");
      continue;
    }
    if (arg.startsWith("-i") && arg.length > 2) {
      if (identityFile !== undefined) throw new Error("Only one SSH identity file may be specified");
      identityFile = arg.slice(2);
      continue;
    }
    if (arg.startsWith("-J") || arg.startsWith("-o")) {
      let value = arg.length === 2 ? words[++i] : arg.slice(2);
      if (arg.startsWith("-o")) {
        const option = value?.match(/^ProxyJump(?:=|\s+)(.+)$/i);
        if (!option) throw new Error("Only -o ProxyJump=... is supported");
        value = option[1];
      }
      if (!value || value.startsWith("-")) throw new Error("SSH option -J requires a jump host");
      if (proxyJump !== undefined) throw new Error("Specify one ProxyJump list; separate multiple jump hosts with commas");
      proxyJump = value;
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unsupported SSH option ${arg}; only -p, -l, -i, -J, and -o ProxyJump=... are supported`);
    if (!target) target = arg;
    else throw new Error("Unexpected extra argument in SSH command");
  }
  if (!target) throw new Error("Invalid SSH host or port");
  if (identityFile && !isHomeRelativePath(identityFile) && !isAbsolute(identityFile)) {
    throw new Error("SSH identity file must use an absolute path or ~/...");
  }
  const at = target.lastIndexOf("@");
  const host = (at >= 0 ? target.slice(at + 1) : target).replace(/^\[|\]$/g, "");
  if (at >= 0) username = target.slice(0, at);
  if (!host || username === "") throw new Error("Invalid SSH username or host");
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("Invalid SSH host, username or port");

  const configFile = sshConfigFileFromEnv();
  const cacheKey = `${configFile ?? ""}\0${command}`;
  const cached = resolved.get(cacheKey);
  if (cached && Date.now() - cached.at < RESOLVE_TTL_MS) return cached.value;

  const args = [
    ...(port !== undefined ? ["-p", String(port)] : []),
    ...(username !== undefined && at < 0 ? ["-l", username] : []),
    ...(identityFile ? ["-i", identityFile] : []),
    ...(proxyJump ? ["-J", proxyJump] : []),
    target,
  ];
  const identity = resolveWithSshG(args, defaultControlDir(), configFile);
  const value: ParsedSsh = {
    host: identity.host, port: identity.port, username: identity.username, args,
    ...(identity.proxyJump ? { proxyJump: identity.proxyJump } : {}),
    controlPath: identity.controlPath,
    label: `${identity.username}@${identity.host}:${identity.port}`,
    command,
  };
  resolved.set(cacheKey, { at: Date.now(), value });
  return value;
}

export function cacheId(config: ParsedSsh): string {
  return `${config.username}@${config.host}:${config.port}`;
}

/** Host identity for connection pooling: the shared-login socket path, so identical hosts (aliases, jump chains) share one login. */
export function poolKey(config: ParsedSsh): string {
  return config.controlPath;
}
