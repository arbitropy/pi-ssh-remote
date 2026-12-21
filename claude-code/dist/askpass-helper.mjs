// SSH_ASKPASS helper for ssh-remote: OpenSSH runs it (through a private wrapper script) with the prompt as argv[1] and reads the
// answer from stdout; a non-zero exit means "declined". Plain JavaScript with no imports beyond node builtins, so it runs standalone.
//
// Environment (set by src/ssh/openssh.ts):
//   SSH_REMOTE_PROMPT            "desktop" | "none" | "ipc:<unix socket path>"
//   SSH_REMOTE_PROMPT_LOG        file; one JSON line {kind, prompt, outcome} is appended per prompt (never the answer)
//   SSH_REMOTE_TRUSTED_FINGERPRINT  legacy trust: a host-key prompt naming exactly this SHA256:... fingerprint is answered "yes"
//   SSH_REMOTE_PROMPT_TIMEOUT_MS the longest a dialog or the other side may take (default 120000)
//   SSH_REMOTE_USER_ASKPASS      the user's own SSH_ASKPASS program, preferred for desktop dialogs on Linux
//   SSH_REMOTE_DIALOG            test override: a program run as `<prog> <kind> <prompt>`; stdout is the answer, non-zero exit = declined

import { spawn } from "node:child_process";
import { accessSync, appendFileSync, constants } from "node:fs";
import { connect } from "node:net";
import { delimiter, join } from "node:path";

const prompt = process.argv[2] ?? "";
const kind = /\(yes\/no/.test(prompt) ? "hostkey" : /passphrase/i.test(prompt) ? "passphrase" : /password/i.test(prompt) ? "password" : "secret";
const timeoutMs = Number(process.env.SSH_REMOTE_PROMPT_TIMEOUT_MS) > 0 ? Number(process.env.SSH_REMOTE_PROMPT_TIMEOUT_MS) : 120_000;

function finish(outcome, answer) {
  try {
    if (process.env.SSH_REMOTE_PROMPT_LOG) appendFileSync(process.env.SSH_REMOTE_PROMPT_LOG, `${JSON.stringify({ kind, prompt, outcome })}\n`);
  } catch { /* the log is diagnostic only */ }
  if (answer === undefined) process.exit(1);
  process.stdout.write(`${answer}\n`, () => process.exit(0));
}

const onPath = (name) => {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try { accessSync(join(dir, name), constants.X_OK); return join(dir, name); } catch { /* next */ }
  }
  return undefined;
};
const executable = (path) => { try { accessSync(path, constants.X_OK); return path; } catch { return undefined; } };

/** Runs a dialog program. Resolves {answer} (stdout, trimmed of one trailing newline), {declined} or {timeout}. */
function runDialog(program, args, extraEnv = {}) {
  return new Promise((resolve) => {
    let out = "";
    let timedOut = false;
    let child;
    try { child = spawn(program, args, { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...extraEnv } }); }
    catch { return resolve({ declined: true }); }
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("error", () => { clearTimeout(timer); resolve({ declined: true }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) resolve({ timeout: true });
      else if (code !== 0) resolve({ declined: true });
      else resolve({ answer: out.replace(/\r?\n$/, "") });
    });
  });
}

const yesNo = (result) => result.answer === undefined ? result : { answer: "yes" };

const appleString = (text) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

async function desktop() {
  if (process.env.SSH_REMOTE_DIALOG) {
    const result = await runDialog(process.env.SSH_REMOTE_DIALOG, [kind, prompt]);
    return kind === "hostkey" ? yesNo(result) : result;
  }
  if (process.platform === "darwin") {
    if (kind === "hostkey") {
      const result = await runDialog("osascript", ["-e", `button returned of (display dialog ${appleString(prompt)} with title "ssh-remote" buttons {"No", "Yes"} default button "No")`]);
      return result.answer === "Yes" ? { answer: "yes" } : result.answer === undefined ? result : { declined: true };
    }
    return runDialog("osascript", ["-e", `text returned of (display dialog ${appleString(prompt)} with title "ssh-remote" default answer "" with hidden answer buttons {"Cancel", "OK"} default button "OK")`]);
  }
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return { outcome: "no-desktop" };
  const own = process.env.SSH_REMOTE_USER_ASKPASS;
  const askpassEnv = { SSH_ASKPASS_PROMPT: kind === "hostkey" ? "confirm" : "secret" };
  if (own) {
    const result = await runDialog(own, [prompt], askpassEnv);
    return kind === "hostkey" ? (result.answer === undefined ? result : { answer: result.answer === "" ? "yes" : result.answer }) : result;
  }
  const kdialog = onPath("kdialog");
  if (kdialog) return kind === "hostkey" ? yesNo(await runDialog(kdialog, ["--yesno", prompt])) : runDialog(kdialog, ["--password", prompt]);
  const zenity = onPath("zenity");
  if (zenity) {
    return kind === "hostkey"
      ? yesNo(await runDialog(zenity, ["--question", "--no-markup", "--text", prompt]))
      : runDialog(zenity, ["--password", "--title", prompt]);
  }
  for (const candidate of [onPath("ksshaskpass"), onPath("ssh-askpass"), executable("/usr/lib/ssh/ssh-askpass"), executable("/usr/libexec/openssh/ssh-askpass")]) {
    if (!candidate) continue;
    const result = await runDialog(candidate, [prompt], askpassEnv);
    return kind === "hostkey" ? (result.answer === undefined ? result : { answer: result.answer === "" ? "yes" : result.answer }) : result;
  }
  return { outcome: "no-dialog-program" };
}

function ipc(path) {
  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); socket.destroy(); resolve(value); } };
    const socket = connect(path);
    const timer = setTimeout(() => done({ timeout: true }), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ kind, prompt })}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const reply = JSON.parse(buffer.slice(0, newline));
        done(typeof reply.answer === "string" ? { answer: reply.answer } : { declined: true });
      } catch { done({ declined: true }); }
    });
    socket.on("error", () => done({ outcome: "error" }));
    socket.on("close", () => done({ declined: true }));
  });
}

async function main() {
  const trusted = process.env.SSH_REMOTE_TRUSTED_FINGERPRINT;
  if (kind === "hostkey" && trusted && prompt.includes(trusted)) return finish("legacy-trusted", "yes");
  const route = process.env.SSH_REMOTE_PROMPT ?? "none";
  let result;
  if (route.startsWith("ipc:")) result = await ipc(route.slice(4));
  else if (route === "desktop") result = await desktop();
  else result = { outcome: "no-desktop" };
  if (result.answer !== undefined) return finish("answered", result.answer);
  if (result.timeout) return finish("timeout");
  if (result.declined) return finish("declined");
  return finish(result.outcome ?? "declined");
}

main().catch(() => finish("error"));
