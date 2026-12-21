/**
 * SSH transport on the system OpenSSH client.
 *
 * One authenticated "master" connection per host (ControlMaster, ControlPersist) is shared by every session and process of
 * this user; each command, SFTP session and port forward is a short-lived `ssh` that talks to that master over its control
 * socket (about 50 ms, no new authentication). Prompts OpenSSH needs (host-key confirmation, key passphrase, password)
 * go through SSH_ASKPASS to askpass-helper.mjs, which asks the user on the desktop, over a local socket to a UI, or not at all.
 *
 * `RemoteClient` is the subset of the ssh2 `Client` API the rest of the code uses, so tools are unchanged by the transport.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Duplex, PassThrough, type Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import sshSftp from "ssh2/lib/protocol/SFTP.js";
import { quote } from "../shell.ts";
import { checkOpenSsh, defaultControlDir, ensureControlDir, sshConfigArgs, sshConfigFileFromEnv } from "./binary.ts";
import type { ParsedSsh } from "./config.ts";
import { classifyLogin, SshLoginError, type PromptRecord } from "./login-errors.ts";

const { SFTP } = sshSftp as { SFTP: new (client: unknown, chanInfo: unknown, cfg: unknown) => any };

export { SshLoginError } from "./login-errors.ts";

export interface ConnectUi {
  confirm(title: string, message: string): Promise<boolean>;
  secret(label: string, placeholder: string): Promise<string | null>;
}

/** How a login may ask the user: nowhere, a desktop dialog, a UI of the host (pi), or the terminal ssh runs in (`ssh-remote login`). */
export type LoginRoute =
  | { kind: "none" }
  | { kind: "desktop" }
  | { kind: "terminal" }
  | { kind: "ui"; ui: ConnectUi };

export interface RemoteChannel extends Duplex {
  stderr: Readable;
  /** Asks the remote process to stop (TERM only; works after the channel's writable side has ended). */
  signal(name: string): void;
  close(): void;
}

/** The subset of ssh2's `Client` that tools, search, git status and context use. */
export interface RemoteClient {
  exec(command: string, cb: (error: Error | undefined, channel: RemoteChannel) => void): void;
  sftp(cb: (error: Error | undefined, sftp: import("ssh2").SFTPWrapper) => void): void;
  forwardOut(srcIP: string, srcPort: number, dstHost: string, dstPort: number, cb: (error: Error | undefined, stream: RemoteChannel) => void): void;
  /** Ends this client's own channels. The shared login stays up for other sessions. */
  end(): void;
  destroy(): void;
  on(event: "close", listener: () => void): this;
  once(event: "close", listener: () => void): this;
  off(event: "close", listener: () => void): this;
}

export interface OpenSshOptions {
  /** Directory for control sockets; default $XDG_RUNTIME_DIR/ssh-remote or /tmp/ssh-remote-<uid>. */
  controlDir?: string;
  /** ControlPersist value: how long an unused login stays alive (`4h`, `30m`, `600`). */
  loginIdle?: string;
  /** Passed to ssh as -F; default SSH_REMOTE_SSH_CONFIG. */
  sshConfigFile?: string;
  /** Default route for logins that do not name one (`route` is the same option). */
  prompts?: LoginRoute;
  route?: LoginRoute;
  /** The old JSON trust store ({"host:port": "<hex sha256 of the host key blob>"}); only read, to accept hosts trusted before. */
  legacyKnownHostsFile?: string;
  /** Override for the askpass helper path. */
  askpassHelper?: string;
  /** How long a prompt may stay unanswered. */
  promptTimeoutMs?: number;
}

const IDLE_PATTERN = /^\d+[smhdw]?$/;
const LOGIN_CHECK_TIMEOUT_MS = 8000;
// ssh's own messages about its connection to the master or the server. Texts a remote command can plausibly print itself
// (Permission denied, Connection refused, ...) are deliberately absent: after the pid marker only a dead master counts.
const CONNECTION_LOST = /Control socket|mux_client|mux_master|Connection to .* closed|Broken pipe|Connection reset|kex_exchange|client_loop|packet_write|Timeout, server/i;
const PID_MARKER = "\x1essh-remote-pid ";

const aborted = (): Error => new Error("aborted");
const firstLine = (text: string): string => text.split("\n").map((line) => line.trim()).find(Boolean) ?? text;

/** `SHA256:<base64 without padding>` from a hex digest. */
export const fingerprintFromHex = (hex: string): string => `SHA256:${Buffer.from(hex, "hex").toString("base64").replace(/=+$/, "")}`;

const defaultHelper = (): string => fileURLToPath(new URL("./askpass-helper.mjs", import.meta.url));

interface RunResult { code: number | null; stdout: string; stderr: string }

export function createOpenSsh(options: OpenSshOptions = {}) {
  const fromEnv = process.env.SSH_REMOTE_LOGIN_IDLE?.trim();
  // An empty setting (or a plugin placeholder Claude Code left unsubstituted) means the default.
  const loginIdle = options.loginIdle || (fromEnv && !fromEnv.includes("${") ? fromEnv : "4h");
  if (!IDLE_PATTERN.test(loginIdle)) throw new Error(`Invalid login idle time "${loginIdle}"; use a number with an optional unit s, m, h, d or w (for example 4h)`);
  const configFile = options.sshConfigFile ?? sshConfigFileFromEnv();
  const defaultRoute: LoginRoute = options.prompts ?? options.route ?? { kind: "none" };
  const promptTimeoutMs = options.promptTimeoutMs ?? 120_000;
  const cfg = sshConfigArgs(configFile);
  let controlDir: string | undefined;
  let privateDir: string | undefined;
  let wrapper: string | undefined;
  let attempts = 0;
  const logins = new Map<string, Promise<void>>();
  const liveChildren = new Set<ChildProcess>();
  // The user's own askpass (for desktop dialogs), taken before this process's variable is overridden for children.
  const userAskpass = (() => {
    const own = process.env.SSH_REMOTE_USER_ASKPASS ?? process.env.SSH_ASKPASS;
    return own && basename(own) !== "ssh-remote-askpass" ? own : undefined;
  })();

  const ctlDir = (): string => controlDir ??= ensureControlDir(options.controlDir ?? defaultControlDir());
  const socketOf = (parsed: ParsedSsh): string => join(ctlDir(), basename(parsed.controlPath));
  const hasSocket = (path: string): boolean => { try { return statSync(path).isSocket(); } catch { return false; } };

  /** The private directory (0700) with the askpass wrapper; removed when the process exits. */
  function privateRoot(): string {
    if (privateDir) return privateDir;
    const dir = mkdtempSync(join(tmpdir(), "ssh-remote-"));
    privateDir = dir;
    const helper = options.askpassHelper ?? defaultHelper();
    wrapper = join(dir, "ssh-remote-askpass");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(helper)} "$@"\n`, { mode: 0o700 });
    process.once("exit", dispose);
    return dir;
  }

  function dispose(): void {
    if (privateDir) rmSync(privateDir, { recursive: true, force: true });
    privateDir = undefined;
  }

  /** Runs ssh to completion with piped output, in its own session (no controlling terminal). */
  function run(args: string[], { env, signal, timeoutMs }: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(aborted());
      const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"], detached: true, env: env ?? process.env });
      let stdout = "";
      let stderr = "";
      const timer = timeoutMs ? setTimeout(() => killGroup(child), timeoutMs) : undefined;
      const onAbort = () => { killGroup(child); };
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", (error) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); reject(error); });
      child.on("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) reject(aborted());
        else resolve({ code, stdout, stderr });
      });
    });
  }

  const control = (parsed: ParsedSsh, op: "check" | "exit"): Promise<RunResult> =>
    run([...cfg, "-O", op, "-o", `ControlPath=${socketOf(parsed)}`, ...parsed.args], { timeoutMs: LOGIN_CHECK_TIMEOUT_MS });

  async function loggedIn(parsed: ParsedSsh): Promise<boolean> {
    if (!hasSocket(socketOf(parsed))) return false;
    try { return (await control(parsed, "check")).code === 0; } catch { return false; }
  }

  function legacyFingerprint(parsed: ParsedSsh): string | undefined {
    if (!options.legacyKnownHostsFile) return undefined;
    try {
      const hex = JSON.parse(readFileSync(options.legacyKnownHostsFile, "utf8"))?.[`${parsed.host}:${parsed.port}`];
      return typeof hex === "string" && /^[0-9a-f]+$/i.test(hex) ? fingerprintFromHex(hex) : undefined;
    } catch { return undefined; }
  }

  /** Serves the askpass helper's questions for one login attempt from a host UI (pi). */
  function serveUi(ui: ConnectUi, path: string): Server {
    const server = createServer((socket) => {
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        const request = (() => { try { return JSON.parse(buffer.slice(0, newline)); } catch { return {}; } })() as { kind?: string; prompt?: string };
        buffer = "";
        void (async () => {
          const prompt = String(request.prompt ?? "");
          // ssh's prompt ends with ": " (a password, a passphrase) or "? "; UIs add their own punctuation to a label.
          const label = prompt.replace(/[\s:]+$/, "");
          try {
            if (request.kind === "hostkey") return (await ui.confirm("Trust SSH host", prompt.trimEnd())) ? { answer: "yes" } : { declined: true };
            const answer = await ui.secret(label, request.kind === "passphrase" ? "private key passphrase" : "password");
            return answer === null || answer === undefined || answer === "" ? { declined: true } : { answer };
          } catch { return { declined: true }; }
        })().then((reply) => socket.end(`${JSON.stringify(reply)}\n`));
      });
    });
    server.listen(path);
    return server;
  }

  function readPromptLog(file: string): PromptRecord[] {
    try {
      return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line) as PromptRecord]; } catch { return []; } });
    } catch { return []; }
  }

  async function startMaster(parsed: ParsedSsh, route: LoginRoute, signal?: AbortSignal): Promise<void> {
    const socket = socketOf(parsed);
    const common = [
      ...cfg,
      "-o", "ControlMaster=auto", "-o", `ControlPath=${socket}`, "-o", `ControlPersist=${loginIdle}`,
      "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "ConnectTimeout=30",
    ];
    const where = { label: parsed.label, knownHostsName: parsed.port === 22 ? parsed.host : `[${parsed.host}]:${parsed.port}` };
    if (route.kind === "terminal") {
      // The user's terminal answers: ssh keeps its own tty, nothing is captured.
      const code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn("ssh", [...common, ...parsed.args, "true"], { stdio: "inherit" });
        child.on("error", reject);
        child.on("close", resolve);
      });
      if (code !== 0 || !hasSocket(socket)) throw new SshLoginError({ ...where, reason: "other", detail: `ssh exited with code ${code} (see the messages above)` });
      return;
    }
    const root = privateRoot();
    const dir = join(root, `a${++attempts}`);
    mkdirSync(dir, { mode: 0o700 });
    const log = join(dir, "ssh.log");
    const promptLog = join(dir, "prompts.jsonl");
    let ipc: Server | undefined;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SSH_ASKPASS: wrapper,
      SSH_ASKPASS_REQUIRE: "force",
      SSH_REMOTE_PROMPT_LOG: promptLog,
      SSH_REMOTE_PROMPT_TIMEOUT_MS: String(promptTimeoutMs),
      SSH_REMOTE_PROMPT: "none",
    };
    delete env.SSH_REMOTE_TRUSTED_FINGERPRINT;
    if (userAskpass) env.SSH_REMOTE_USER_ASKPASS = userAskpass;
    const legacy = legacyFingerprint(parsed);
    if (legacy) env.SSH_REMOTE_TRUSTED_FINGERPRINT = legacy;
    if (route.kind === "desktop") env.SSH_REMOTE_PROMPT = "desktop";
    else if (route.kind === "ui") {
      const path = join(root, `ui${attempts}.sock`);
      ipc = serveUi(route.ui, path);
      env.SSH_REMOTE_PROMPT = `ipc:${path}`;
    }
    try {
      const child = spawn("ssh", ["-E", log, ...common, ...parsed.args, "true"], { stdio: "ignore", detached: true, env });
      const code = await new Promise<number | null>((resolve, reject) => {
        const onAbort = () => { killGroup(child); };
        signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (error) => { signal?.removeEventListener("abort", onAbort); reject(error); });
        child.on("close", (exit) => { signal?.removeEventListener("abort", onAbort); resolve(exit); });
      });
      if (signal?.aborted) throw aborted();
      if (code === 0 && hasSocket(socket)) return;
      let text = "";
      try { text = readFileSync(log, "utf8"); } catch { /* no log: the message says so */ }
      throw classifyLogin(text, readPromptLog(promptLog), where);
    } finally {
      ipc?.close();
      rmSync(dir, { recursive: true, force: true });
      if (route.kind === "ui") rmSync(join(root, `ui${attempts}.sock`), { force: true });
    }
  }

  function killGroup(child: ChildProcess): void {
    try { if (child.pid) process.kill(-child.pid, "SIGTERM"); else child.kill("SIGTERM"); }
    catch { try { child.kill("SIGTERM"); } catch { /* already gone */ } }
  }

  /** Common arguments of every command that rides on the shared login (never a new authentication). */
  const viaMaster = (parsed: ParsedSsh): string[] => [
    ...cfg, "-o", "ControlMaster=no", "-o", `ControlPath=${socketOf(parsed)}`, "-o", "BatchMode=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
  ];

  // ---- the ssh2-compatible client over one shared login ---------------------------------------------------

  /** A child `ssh` as a duplex stream: stdout is readable, stdin writable. */
  class ChildChannel extends Duplex implements RemoteChannel {
    stderr = new PassThrough();
    private child: ChildProcess;
    private owner: SharedClient;
    private remotePid: number | undefined;
    private termWanted = false;
    private closing = false;
    private expectMarker: boolean;
    private pre = Buffer.alloc(0);
    private errText = "";
    private markerSeen = false;
    private mode: "exec" | "forward";
    private killTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(owner: SharedClient, child: ChildProcess, mode: "exec" | "forward") {
      super({ allowHalfOpen: true, emitClose: false, autoDestroy: false });
      this.owner = owner;
      this.child = child;
      this.mode = mode;
      this.expectMarker = mode === "exec";
      child.stdin!.on("error", () => {});
      child.stdout!.on("data", (chunk: Buffer) => { if (!this.push(chunk)) child.stdout!.pause(); });
      child.stderr!.on("data", (chunk: Buffer) => this.onStderr(chunk));
      child.on("error", (error) => this.finish(null, error));
      child.on("close", (code, sig) => this.finish(code, undefined, sig));
    }

    _read(): void { this.child.stdout?.resume(); }
    _write(chunk: Buffer, _encoding: string, done: (error?: Error | null) => void): void {
      if (!this.child.stdin || this.child.stdin.destroyed) return done();
      this.child.stdin.write(chunk, () => done());
    }
    _final(done: (error?: Error | null) => void): void { try { this.child.stdin?.end(); } catch { /* gone */ } done(); }

    private onStderr(chunk: Buffer): void {
      if (!this.expectMarker) {
        // Before the marker (or on a channel without one) this is ssh's own text; after it, the command's.
        if (!this.markerSeen && this.errText.length < 8192) this.errText += chunk.toString("utf8");
        this.stderr.write(chunk);
        return;
      }
      this.pre = Buffer.concat([this.pre, chunk]);
      const at = this.pre.indexOf(PID_MARKER);
      const end = at < 0 ? -1 : this.pre.indexOf(10, at);
      if (at >= 0 && end >= 0) {
        this.expectMarker = false;
        this.markerSeen = true; // the command started: from here its exit code is its own
        this.remotePid = Number(this.pre.subarray(at + PID_MARKER.length, end).toString());
        this.errText += this.pre.subarray(0, at).toString("utf8");
        const rest = Buffer.concat([this.pre.subarray(0, at), this.pre.subarray(end + 1)]);
        this.pre = Buffer.alloc(0);
        if (rest.length) this.stderr.write(rest);
        if (this.termWanted) this.sendTerm();
      } else if (at < 0 && this.pre.length > 4096) {
        this.expectMarker = false; // no marker: not a command of ours; pass everything on
        this.errText += this.pre.toString("utf8");
        this.stderr.write(this.pre);
        this.pre = Buffer.alloc(0);
      }
    }

    private sendTerm(): void {
      if (this.remotePid === undefined || !Number.isInteger(this.remotePid)) return;
      this.owner.fireAndForget(`kill -TERM ${this.remotePid}`);
      if (this.closing) this.killLocal();
    }

    signal(name: string): void {
      if (name !== "TERM" || this.ended) return;
      this.termWanted = true;
      if (this.remotePid !== undefined) this.sendTerm();
    }

    close(): void {
      if (this.ended) return;
      this.closing = true;
      // A TERM still waiting for the remote pid gets a moment to be delivered before the local ssh goes away.
      if (this.termWanted && this.remotePid === undefined && this.expectMarker) {
        this.killTimer ??= setTimeout(() => this.killLocal(), 2000);
        return;
      }
      this.killLocal();
    }

    private killLocal(): void {
      clearTimeout(this.killTimer);
      this.killTimer = undefined;
      try { this.child.kill("SIGTERM"); } catch { /* gone */ }
    }

    ended = false;
    private finish(code: number | null, spawnError?: Error, sig?: NodeJS.Signals | null): void {
      if (this.ended) return;
      this.ended = true;
      clearTimeout(this.killTimer);
      if (this.pre.length) { this.errText += this.pre.toString("utf8"); this.stderr.write(this.pre); }
      this.pre = Buffer.alloc(0);
      this.owner.untrack(this);
      this.push(null);
      void (async () => {
        const text = this.errText.trim();
        let exit: number | null = code;
        let failure: Error | undefined = spawnError;
        if (!failure && code === 255 && !this.closing) {
          // 255 is ssh's own failure code, but a remote command can exit 255 too (for example by running ssh itself). Once the
          // marker was seen the command ran, so 255 is its exit code unless the master died; reconnecting would run it twice.
          const lost = (detail: string) => new Error(`SSH connection lost: ${detail}`);
          if (!(await this.owner.alive())) failure = lost(`the shared login for ${this.owner.label} ended${this.markerSeen ? " while the command was running" : ""}`);
          else if (!this.markerSeen && CONNECTION_LOST.test(text)) failure = lost(firstLine(text.split("\n").filter((l) => CONNECTION_LOST.test(l)).join("\n") || text));
          else if (!this.markerSeen && this.mode === "forward") failure = new Error(`SSH port forward failed: ${firstLine(text) || "ssh exited with code 255"}`);
        }
        if (failure || /Control socket connect\(/.test(text)) this.owner.noteLost(!(await this.owner.alive()) || /Control socket connect\(/.test(text));
        this.stderr.end();
        if (failure && this.listenerCount("error")) this.emit("error", failure);
        this.emit("close", exit ?? (sig ? null : code));
      })();
    }
  }

  class SharedClient implements RemoteClient {
    private parsed: ParsedSsh;
    private channels = new Set<ChildChannel>();
    private others = new Set<ChildProcess>();
    private listeners = new Set<() => void>();
    private closed = false;
    socketPath: string;
    label: string;

    constructor(parsed: ParsedSsh) {
      this.parsed = parsed;
      this.socketPath = socketOf(parsed);
      this.label = parsed.label;
    }

    /** Whether the shared login still answers (its socket exists and the master responds). */
    alive(): Promise<boolean> { return loggedIn(this.parsed); }

    untrack(channel: ChildChannel): void { this.channels.delete(channel); }

    private emitClose(): void {
      for (const listener of [...this.listeners]) { this.listeners.delete(listener); try { listener(); } catch { /* listener errors are theirs */ } }
    }

    /** The shared login ended under us: tell whoever pools this client (once). */
    noteLost(lost: boolean): void {
      if (this.closed || !lost) return;
      this.closed = true;
      setImmediate(() => this.emitClose());
    }

    private usable(): Error | undefined {
      if (this.closed) return new Error("SSH client is not connected");
      if (!hasSocket(this.socketPath)) {
        this.closed = true;
        setImmediate(() => this.emitClose());
        return new Error(`SSH connection lost: the shared login for ${this.parsed.label} has ended`);
      }
      return undefined;
    }

    private start(args: string[], mode: "exec" | "forward"): ChildChannel {
      const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"], detached: true, env: process.env });
      const channel = new ChildChannel(this, child, mode);
      this.channels.add(channel);
      return channel;
    }

    exec(command: string, cb: (error: Error | undefined, channel: RemoteChannel) => void): void {
      const unusable = this.usable();
      if (unusable) return void setImmediate(() => cb(unusable, undefined as never));
      // The remote login shell may be anything (fish has no $$): sh reports its pid, then `exec`s into the command, so the
      // pid is the process a later TERM must reach (`timeout`, which forwards it to its process group).
      const inner = `printf '\\036ssh-remote-pid %d\\n' $$ >&2; ${command}`;
      const channel = this.start([...viaMaster(this.parsed), "-T", ...this.parsed.args, "--", `exec sh -c ${quote(inner)}`], "exec");
      setImmediate(() => cb(undefined, channel));
    }

    /** Runs a short command through the shared login without waiting for it (the TERM that stops a remote process). */
    fireAndForget(command: string): void {
      if (!hasSocket(this.socketPath)) return;
      const child = spawn("ssh", [...viaMaster(this.parsed), "-T", ...this.parsed.args, "--", command], { stdio: "ignore", detached: true, env: process.env });
      child.on("error", () => {});
      child.unref();
    }

    forwardOut(_srcIP: string, _srcPort: number, dstHost: string, dstPort: number, cb: (error: Error | undefined, stream: RemoteChannel) => void): void {
      const unusable = this.usable();
      if (unusable) return void setImmediate(() => cb(unusable, undefined as never));
      const host = dstHost.includes(":") && !dstHost.startsWith("[") ? `[${dstHost}]` : dstHost;
      const channel = this.start([...viaMaster(this.parsed), "-W", `${host}:${dstPort}`, ...this.parsed.args], "forward");
      setImmediate(() => cb(undefined, channel));
    }

    sftp(cb: (error: Error | undefined, sftp: any) => void): void {
      const unusable = this.usable();
      if (unusable) return void setImmediate(() => cb(unusable, undefined));
      const child = spawn("ssh", [...viaMaster(this.parsed), "-s", ...this.parsed.args, "sftp"], { stdio: ["pipe", "pipe", "pipe"], detached: true, env: process.env });
      this.others.add(child);
      let stderr = "";
      let ready = false;
      let settled = false;
      const settle = (error: Error | undefined, value?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        cb(error, value);
      };
      child.stdin!.on("error", () => {});
      child.stderr!.on("data", (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString("utf8"); });
      const fakeClient = {
        _protocol: {
          _remoteIdentRaw: Buffer.from("SSH-2.0-OpenSSH_10.0"),
          channelData: (_id: number, data: Buffer) => { child.stdin!.write(data); },
          channelClose: () => {
            try { child.stdin!.end(); } catch { /* gone */ }
            setTimeout(() => { try { child.kill("SIGTERM"); } catch { /* gone */ } }, 5000).unref();
          },
        },
      };
      const info = {
        type: "sftp",
        incoming: { id: 0, window: 2 ** 31, packetSize: 32768, state: "open" },
        outgoing: { id: 0, window: 2 ** 31, packetSize: 32768, state: "open" },
      };
      const sftp = new SFTP(fakeClient, info, {});
      child.stdout!.on("data", (chunk: Buffer) => sftp.push(chunk));
      sftp.on("ready", () => { ready = true; settle(undefined, sftp); });
      sftp.on("error", (error: Error) => settle(error));
      const readyTimer = setTimeout(() => { settle(new Error("SFTP session did not start within 30 seconds")); try { child.kill("SIGTERM"); } catch { /* gone */ } }, 30_000);
      child.on("error", (error) => settle(error));
      child.on("close", (code) => {
        this.others.delete(child);
        info.outgoing.state = "closed";
        void (async () => {
          const text = stderr.trim();
          if (!ready) {
            const lost = code === 255 && (CONNECTION_LOST.test(text) || !(await loggedIn(this.parsed)));
            settle(new Error(lost ? `SSH connection lost: ${firstLine(text) || `the shared login for ${this.parsed.label} ended`}` : `SFTP could not start${text ? `: ${firstLine(text)}` : ` (ssh exited with code ${code})`}`));
            if (lost) this.noteLost(true);
          }
          sftp.push(null);
          sftp.emit("close");
        })();
      });
      sftp._init();
    }

    private shutdown(): void {
      for (const channel of [...this.channels]) channel.close();
      for (const child of [...this.others]) { try { child.kill("SIGTERM"); } catch { /* gone */ } }
      if (!this.closed) { this.closed = true; setImmediate(() => this.emitClose()); }
    }
    end(): void { this.shutdown(); }
    destroy(): void { this.shutdown(); }

    on(_event: "close", listener: () => void): this { this.listeners.add(listener); return this; }
    once(event: "close", listener: () => void): this { return this.on(event, listener); }
    off(_event: "close", listener: () => void): this { this.listeners.delete(listener); return this; }
  }

  // ---- public API ------------------------------------------------------------------------------------------

  return {
    controlDir: ctlDir,
    loginIdle,
    socketPath: socketOf,
    userAskpass,

    /** Makes sure the shared login for `parsed` is up (asking the user through `route` when it is not) and returns a client on it. */
    async login(parsed: ParsedSsh, route: LoginRoute = defaultRoute, signal?: AbortSignal): Promise<RemoteClient> {
      checkOpenSsh();
      if (signal?.aborted) throw aborted();
      const key = socketOf(parsed);
      if (!(await loggedIn(parsed))) {
        const inflight = logins.get(key);
        let attempt = inflight;
        if (!attempt) {
          attempt = startMaster(parsed, route, signal).finally(() => logins.delete(key));
          logins.set(key, attempt);
        }
        await attempt;
      }
      return new SharedClient(parsed);
    },

    /** True when the shared login is up. */
    isLoggedIn: loggedIn,

    /** Ends the shared login for this host (every session using it loses it). */
    async logout(parsed: ParsedSsh): Promise<boolean> {
      checkOpenSsh();
      if (!hasSocket(socketOf(parsed))) return false;
      return (await control(parsed, "exit").catch(() => ({ code: 1 }))).code === 0;
    },

    /** Ends every shared login in the control directory. */
    async logoutAll(): Promise<number> {
      checkOpenSsh();
      let dir: string;
      try { dir = ctlDir(); } catch { return 0; }
      let ended = 0;
      for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        const path = join(dir, name);
        if (!hasSocket(path)) continue;
        const result = await run(["-F", "/dev/null", "-O", "exit", "-o", `ControlPath=${path}`, "dummy"], { timeoutMs: LOGIN_CHECK_TIMEOUT_MS }).catch(() => ({ code: 1 }));
        if (result.code === 0) ended++;
      }
      return ended;
    },

    /** Removes this process's private askpass directory. Shared logins are not touched. */
    dispose,
  };
}

export type OpenSsh = ReturnType<typeof createOpenSsh>;
