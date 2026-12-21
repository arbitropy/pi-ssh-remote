// Shared by the tests that talk to the mock sshds (test/harness/mock-env.sh up) through the OpenSSH transport.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

export const MOCK = "/tmp/pi-ssh-mock";
/** The client config and known_hosts the harness writes; OpenSSH ignores $HOME for its config, so tests point at it explicitly. */
export const SSH_CONFIG = join(MOCK, "home", ".ssh", "config");
export const KNOWN_HOSTS = join(MOCK, "home", ".ssh", "known_hosts");

export const probe = (port) => new Promise((resolve) => {
  const socket = connect(port, "127.0.0.1");
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", () => resolve(false));
});

/** Ends every shared login (ControlMaster) whose control socket is in `dir` or in `<dir>/ssh-remote`. */
export function exitMasters(dir) {
  for (const base of [dir, join(dir, "ssh-remote")]) {
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      const path = join(base, name);
      try {
        if (!statSync(path).isSocket()) continue;
        execFileSync("ssh", ["-F", "/dev/null", "-O", "exit", "-o", `ControlPath=${path}`, "dummy"], { stdio: "ignore", timeout: 10_000 });
      } catch { /* already gone */ }
    }
  }
}

/** Environment for a child that must use the mock client config, a private control directory and short-lived logins. */
export const sshEnv = (xdg, extra = {}) => ({
  HOME: join(MOCK, "home"), XDG_RUNTIME_DIR: xdg, SSH_REMOTE_SSH_CONFIG: SSH_CONFIG, SSH_REMOTE_LOGIN_IDLE: "90s", ...extra,
});

/**
 * A private key-only sshd on an ephemeral port with the mock "prod" host key and authorized keys, so a test can count the
 * authentications that really happened (the shared mock sshds also serve every other test running at the same time).
 */
export async function startPrivateSshd(dir) {
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
  const { createServer } = await import("node:net");
  const port = await new Promise((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const work = mkdtempSync(join(dir, "sshd-"));
  const me = execFileSync("id", ["-un"]).toString().trim();
  const sftp = ["/usr/lib/ssh/sftp-server", "/usr/lib/openssh/sftp-server", "/usr/libexec/openssh/sftp-server"].find((p) => existsSync(p));
  const conf = join(work, "sshd.conf");
  const log = join(work, "sshd.log");
  writeFileSync(conf, [
    `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${MOCK}/keys/host_prod`, "PidFile none", `AuthorizedKeysFile ${MOCK}/keys/authorized_keys`,
    "PubkeyAuthentication yes", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM no", "StrictModes no", `AllowUsers ${me}`,
    ...(sftp ? [`Subsystem sftp ${sftp}`] : []), "SetEnv MOCK_HOST=private", "LogLevel VERBOSE", "MaxStartups 200:30:400", "",
  ].join("\n"));
  const child = spawn("/usr/bin/sshd", ["-D", "-e", "-f", conf, "-E", log], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) { if (await probe(port)) break; await new Promise((resolve) => setTimeout(resolve, 100)); }
  const [type, blob] = readFileSync(join(MOCK, "keys", "host_prod.pub"), "utf8").trim().split(/\s+/);
  return {
    port,
    hostKeyLine: `[127.0.0.1]:${port} ${type} ${blob}`,
    accepted: () => { try { return (readFileSync(log, "utf8").match(/Accepted publickey/g) ?? []).length; } catch { return 0; } },
    close: () => { child.kill("SIGTERM"); },
  };
}
