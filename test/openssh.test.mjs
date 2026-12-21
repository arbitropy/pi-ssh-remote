// The OpenSSH transport (src/ssh/openssh.ts) against the mock sshds (test/harness/mock-env.sh up) and a password-only
// test server: logins shared through ControlMaster, exec/abort/timeout, SFTP over the ssh pipe, port forwarding, and every
// way a login can fail. Each test uses its own control directory, so no master outlives it.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOpenSsh, SshLoginError } from "../src/ssh/openssh.ts";
import { checkOpenSsh, ensureControlDir } from "../src/ssh/binary.ts";
import { parseSshCommand, poolKey } from "../src/ssh/config.ts";
import { describeLoginError, idleText } from "../src/ssh/login-errors.ts";
import { createPool } from "../src/pool.ts";
import { abortedError, execRemote, execRemoteLimited, isReconnectable, sftpCall, withSftp, writeRemoteFileAtomic } from "../src/exec.ts";
import { startPasswordSshd } from "./harness/password-sshd.mjs";
import { exitMasters, MOCK, probe, SSH_CONFIG, startPrivateSshd } from "./ssh-helpers.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const up = (await probe(2231)) && (await probe(2232)) && (await probe(2233));
const t = (name, options, fn) => {
  if (typeof options === "function") { fn = options; options = {}; }
  // Every test starts on the mock config; those that need another one switch with useConfig().
  return test(name, { skip: up ? options.skip ?? false : "mock sshds are not up (test/harness/mock-env.sh up)" }, (context) => { process.env.SSH_REMOTE_SSH_CONFIG = SSH_CONFIG; return fn(context); });
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (check, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await sleep(100); } return false; };

const temps = [];
const transports = [];
const servers = [];
const tmp = (prefix) => { const dir = mkdtempSync(join(tmpdir(), prefix)); temps.push(dir); return dir; };
after(async () => {
  for (const transport of transports) { await transport.logoutAll().catch(() => {}); transport.dispose(); }
  for (const dir of temps) { exitMasters(dir); rmSync(dir, { recursive: true, force: true }); }
  for (const server of servers) await server.close();
});

// parseSshCommand reads SSH_REMOTE_SSH_CONFIG at call time; every test names its config explicitly.
const useConfig = (file) => { process.env.SSH_REMOTE_SSH_CONFIG = file; };
useConfig(SSH_CONFIG);
const newTransport = (options = {}) => {
  const transport = createOpenSsh({ controlDir: tmp("ctl-"), loginIdle: "90s", sshConfigFile: process.env.SSH_REMOTE_SSH_CONFIG, ...options });
  transports.push(transport);
  return transport;
};
const scratch = join(MOCK, "hosts", "bench", "app", `tmp-openssh-${process.pid}`);
if (up) { mkdirSync(scratch, { recursive: true }); after(() => rmSync(scratch, { recursive: true, force: true })); }

/** A stand-in for the desktop dialog: logs `kind`, answers from a file ("decline" = exit 1; for host keys anything else = yes). */
function dialog() {
  const dir = tmp("dialog-");
  const answer = join(dir, "answer");
  const log = join(dir, "log");
  const program = join(dir, "dialog.sh");
  writeFileSync(program, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${log}'\nprintf '%s\\n' "$2" >> '${log}.prompts'\na=$(cat '${answer}')\n[ "$a" = decline ] && exit 1\n[ "$1" = hostkey ] && echo yes || printf '%s\\n' "$a"\n`, { mode: 0o755 });
  const set = (value) => writeFileSync(answer, value);
  set("decline");
  return { program, set, calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []), prompts: () => (existsSync(`${log}.prompts`) ? readFileSync(`${log}.prompts`, "utf8") : "") };
}
const withDialog = async (d, fn) => {
  const previous = process.env.SSH_REMOTE_DIALOG;
  process.env.SSH_REMOTE_DIALOG = d.program;
  try { return await fn(); } finally { if (previous === undefined) delete process.env.SSH_REMOTE_DIALOG; else process.env.SSH_REMOTE_DIALOG = previous; }
};

/** A config with one alias per case, each with its own known_hosts file. */
function aliasConfig(blocks) {
  const dir = tmp("cfg-");
  const file = join(dir, "config");
  writeFileSync(file, blocks.map(({ alias, port = 2231, key = "client", knownHosts = [], extra = "" }) => {
    const hosts = join(dir, `${alias}.known_hosts`);
    writeFileSync(hosts, knownHosts.length ? `${knownHosts.join("\n")}\n` : "");
    return `Host ${alias}\n  HostName 127.0.0.1\n  Port ${port}\n  User ${process.env.USER ?? execFileSync("id", ["-un"]).toString().trim()}\n  IdentityFile ${key.startsWith("/") ? key : `${MOCK}/keys/${key}`}\n  IdentitiesOnly yes\n  IdentityAgent none\n  UserKnownHostsFile ${hosts}\n  GlobalKnownHostsFile /dev/null\n${extra}\n`;
  }).join(""));
  return { file, hostsFile: (alias) => join(dir, `${alias}.known_hosts`) };
}
const hostLine = (name, port) => { const [type, blob] = readFileSync(join(MOCK, "keys", `host_${name}.pub`), "utf8").trim().split(/\s+/); return `[127.0.0.1]:${port} ${type} ${blob}`; };
const sshdLog = (name) => readFileSync(join(MOCK, "log", `${name}.log`), "utf8");
const accepted = (name) => (sshdLog(name).match(/Accepted publickey/g) ?? []).length; // shared sshds: only for the CLI test, which no other test file touches (bench)
const failure = async (promise) => { try { await promise; } catch (error) { return error; } assert.fail("expected the login to fail"); };

// ---- login, exec, exit codes, stderr, timeout, abort -------------------------------------------------------------------

t("login shares one authentication: exec, exit code, stderr, latency", async () => {
  const sshd = await startPrivateSshd(tmp("psshd-"));
  after(() => sshd.close());
  const cfg = aliasConfig([{ alias: "h-private", port: sshd.port, knownHosts: [sshd.hostKeyLine] }]);
  useConfig(cfg.file);
  const transport = newTransport();
  const parsed = parseSshCommand("ssh h-private");
  const client = await transport.login(parsed);
  assert.equal(sshd.accepted(), 1);
  assert.equal((await execRemote(client, "echo hello; echo oops >&2")).toString().trim(), "hello");
  await assert.rejects(execRemote(client, "echo bad-news >&2; exit 7"), /bad-news/);
  assert.equal((await execRemote(client, "exit 7", true)).length, 0);
  assert.equal(sshd.accepted(), 1, "commands ride on the shared login");
  const times = [];
  for (let i = 0; i < 5; i++) { const started = process.hrtime.bigint(); await execRemote(client, "true"); times.push(Number(process.hrtime.bigint() - started) / 1e6); }
  console.log(`# exec through the shared login: ${times.map((x) => x.toFixed(0)).join(", ")} ms`);
  assert.ok(Math.min(...times) < 1000);
  const second = await transport.login(parsed);
  assert.equal(sshd.accepted(), 1, "a second login joins the master");
  assert.equal((await execRemote(second, "echo again")).toString().trim(), "again");
  client.end();
  assert.equal((await execRemote(second, "echo still-up")).toString().trim(), "still-up", "ending one client leaves the shared login");
});

t("a remote command that runs past its timeout is reported as timed out", async () => {
  const client = await newTransport().login(parseSshCommand("ssh mock-prod"));
  await assert.rejects(execRemote(client, "sleep 20", false, 1), /timed out after 1 seconds/);
});

t("abort sends TERM to the remote process", async () => {
  const transport = newTransport();
  const client = await transport.login(parseSshCommand("ssh mock-prod"));
  const marker = `sleep 30.${process.pid % 1000}`;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 700);
  const started = Date.now();
  await assert.rejects(execRemoteLimited(client, marker, 60, 100, 10_000, controller.signal), /aborted/);
  assert.ok(Date.now() - started < 4000, "the aborted call settles promptly");
  const pattern = `[s]leep ${marker.slice(6)}`;
  assert.ok(await waitFor(async () => (await execRemote(client, `pgrep -f '${pattern}' || true`)).toString().trim() === ""), "the remote sleep is gone");
});

// ---- SFTP over the ssh pipe ----------------------------------------------------------------------------------------

t("sftp over the shim: read, write, stat, rename, readdir and atomic writes", async () => {
  const client = await newTransport().login(parseSshCommand("ssh mock-bench"));
  const dir = join(scratch, "sftp");
  mkdirSync(dir, { recursive: true });
  await withSftp(client, async (sftp) => {
    const file = join(dir, "a.txt");
    await sftpCall((done) => sftp.writeFile(file, "one\ntwo\n", done));
    assert.equal(readFileSync(file, "utf8"), "one\ntwo\n", "the write reached the host");
    assert.equal((await sftpCall((done) => sftp.readFile(file, done))).toString(), "one\ntwo\n");
    const stat = await sftpCall((done) => sftp.stat(file, done));
    assert.equal(stat.size, 8);
    assert.equal((stat.mode & 0o170000), 0o100000);
    await sftpCall((done) => sftp.rename(file, join(dir, "b.txt"), done));
    const names = (await sftpCall((done) => sftp.readdir(dir, done))).map((entry) => entry.filename).sort();
    assert.deepEqual(names, ["b.txt"]);
    await assert.rejects(sftpCall((done) => sftp.stat(join(dir, "missing"), done)), (error) => error.code === 2);
    const big = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 13 + 5) % 251));
    await writeRemoteFileAtomic(client, sftp, join(dir, "big.bin"), big);
    assert.ok(readFileSync(join(dir, "big.bin")).equals(big));
    await writeRemoteFileAtomic(client, sftp, join(dir, "big.bin"), "replaced");
    assert.equal(readFileSync(join(dir, "big.bin"), "utf8"), "replaced");
    assert.deepEqual((await sftpCall((done) => sftp.readdir(dir, done))).map((entry) => entry.filename).sort(), ["b.txt", "big.bin"], "no temp file is left behind");
  });
});

t("ssh2 is pinned to the exact version whose SFTP internals the shim uses", () => {
  const pinned = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies.ssh2;
  assert.match(pinned, /^\d+\.\d+\.\d+$/, "no range: the shim reaches into ssh2/lib/protocol/SFTP.js");
  assert.equal(createRequire(import.meta.url)("ssh2/package.json").version, pinned);
  assert.equal(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies["ssh-config"], undefined);
});

// ---- port forwarding -------------------------------------------------------------------------------------------------

t("forwardOut goes through the shared login (-W): another sshd's banner comes back", async () => {
  const client = await newTransport().login(parseSshCommand("ssh mock-prod"));
  const stream = await new Promise((resolve, reject) => client.forwardOut("127.0.0.1", 0, "127.0.0.1", 2232, (error, s) => (error ? reject(error) : resolve(s))));
  const banner = await new Promise((resolve) => { let text = ""; stream.on("data", (chunk) => { text += chunk; if (text.includes("\n")) resolve(text); }); });
  assert.match(banner, /^SSH-2\.0-OpenSSH/);
  stream.close();
});

// ---- two sessions, one login -----------------------------------------------------------------------------------------

t("two processes share one master: the second login authenticates nothing and asks nothing", async () => {
  const dir = tmp("ctl-");
  const sshd = await startPrivateSshd(tmp("psshd-"));
  after(() => sshd.close());
  const cfg = aliasConfig([{ alias: "h-two", port: sshd.port, knownHosts: [sshd.hostKeyLine] }]);
  useConfig(cfg.file);
  const parsed = parseSshCommand("ssh h-two");
  const first = createOpenSsh({ controlDir: dir, loginIdle: "90s" });
  transports.push(first);
  await first.login(parsed);
  assert.equal(sshd.accepted(), 1);
  const script = `
    import { createOpenSsh } from ${JSON.stringify(join(root, "src/ssh/openssh.ts"))};
    import { parseSshCommand } from ${JSON.stringify(join(root, "src/ssh/config.ts"))};
    import { execRemote } from ${JSON.stringify(join(root, "src/exec.ts"))};
    const transport = createOpenSsh({ controlDir: ${JSON.stringify(dir)}, loginIdle: "90s", route: { kind: "none" } });
    const parsed = parseSshCommand("ssh h-two");
    const client = await transport.login(parsed);
    console.log(JSON.stringify({ out: (await execRemote(client, "echo $MOCK_HOST")).toString().trim(), check: await transport.isLoggedIn(parsed) }));
    transport.dispose();`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, SSH_REMOTE_SSH_CONFIG: cfg.file } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { out: "private", check: true });
  assert.equal(sshd.accepted(), 1, "the other process did not authenticate");
});

// ---- host keys -------------------------------------------------------------------------------------------------------

t("an unknown host with no way to ask fails as unknown-host / no-desktop and writes nothing", async () => {
  const cfg = aliasConfig([{ alias: "h-none" }]);
  useConfig(cfg.file);
  const error = await failure(newTransport().login(parseSshCommand("ssh h-none"), { kind: "none" }));
  assert.ok(error instanceof SshLoginError);
  assert.equal(error.reason, "unknown-host");
  assert.equal(error.promptOutcome, "no-desktop");
  assert.equal(readFileSync(cfg.hostsFile("h-none"), "utf8"), "");
  const text = describeLoginError(error, { project: "prod", loginCommand: "ssh-remote login prod" });
  assert.match(text, /^prod's host key is not in your known_hosts and there is no desktop here to ask you\. Run `ssh-remote login prod` in a terminal \(it shows the key to accept\), then try again\. Tell the user; do not work around this with ssh\/scp in Bash or by editing ssh-remote or ~\/\.ssh files\.$/);
});

t("a scripted dialog answers the host-key question: declined, then yes writes known_hosts", async () => {
  const cfg = aliasConfig([{ alias: "h-dialog" }]);
  useConfig(cfg.file);
  const d = dialog();
  const transport = newTransport();
  await withDialog(d, async () => {
    const declined = await failure(transport.login(parseSshCommand("ssh h-dialog"), { kind: "desktop" }));
    assert.equal(declined.reason, "unknown-host");
    assert.equal(declined.promptOutcome, "declined");
    assert.match(describeLoginError(declined, { project: "prod", loginCommand: "x" }), /^The host key for prod was not accepted \(the dialog was declined, closed or timed out\)\./);
    assert.equal(readFileSync(cfg.hostsFile("h-dialog"), "utf8"), "");
    d.set("yes");
    const client = await transport.login(parseSshCommand("ssh h-dialog"), { kind: "desktop" });
    assert.equal((await execRemote(client, "echo $MOCK_HOST")).toString().trim(), "prod");
  });
  assert.equal(readFileSync(cfg.hostsFile("h-dialog"), "utf8").trim(), hostLine("prod", 2231));
  assert.deepEqual(d.calls(), ["hostkey", "hostkey"]);
  assert.match(d.prompts(), /ED25519 key fingerprint is:? SHA256:/);
});

t("a host trusted in the legacy JSON store is accepted without a dialog", async () => {
  const cfg = aliasConfig([{ alias: "h-legacy", port: 2232 }]);
  useConfig(cfg.file);
  const blob = Buffer.from(hostLine("staging", 2232).split(" ")[2], "base64");
  const legacy = join(tmp("legacy-"), "known.json");
  writeFileSync(legacy, JSON.stringify({ "127.0.0.1:2232": createHash("sha256").update(blob).digest("hex") }));
  const d = dialog();
  const client = await withDialog(d, () => newTransport({ legacyKnownHostsFile: legacy }).login(parseSshCommand("ssh h-legacy"), { kind: "desktop" }));
  assert.equal((await execRemote(client, "echo $MOCK_HOST")).toString().trim(), "staging");
  assert.deepEqual(d.calls(), [], "no dialog");
  assert.equal(readFileSync(cfg.hostsFile("h-legacy"), "utf8").trim(), hostLine("staging", 2232));
  // a legacy entry for a different key does not trust this one
  const other = aliasConfig([{ alias: "h-legacy2", port: 2232 }]);
  useConfig(other.file);
  writeFileSync(legacy, JSON.stringify({ "127.0.0.1:2232": createHash("sha256").update("not the key").digest("hex") }));
  const wrong = await failure(newTransport({ legacyKnownHostsFile: legacy }).login(parseSshCommand("ssh h-legacy2"), { kind: "none" }));
  assert.equal(wrong.reason, "unknown-host");
});

t("a changed host key is host-key-changed, with no override offered", async () => {
  const cfg = aliasConfig([{ alias: "h-changed", knownHosts: [hostLine("staging", 2231)] }]); // staging's key for prod's port
  useConfig(cfg.file);
  const d = dialog();
  d.set("yes");
  const error = await withDialog(d, () => failure(newTransport().login(parseSshCommand("ssh h-changed"), { kind: "desktop" })));
  assert.equal(error.reason, "host-key-changed");
  assert.deepEqual(d.calls(), [], "nobody is asked to accept a changed key");
  const text = describeLoginError(error, { project: "prod", loginCommand: "ssh-remote login prod" });
  assert.match(text, /^The host key of prod has CHANGED from the one in known_hosts: possibly a reinstalled server or an impersonation\. Nothing was sent\. Check it and fix known_hosts yourself \(ssh-keygen -R \[127\.0\.0\.1\]:2231\)\. Tell the user;/);
  assert.doesNotMatch(text, /ssh-remote login/);
});

t("a host UI (pi) answers over the private socket: confirm for the host key, secret for the passphrase", async () => {
  const cfg = aliasConfig([{ alias: "h-ui" }, { alias: "h-ui-enc", key: "client_enc", knownHosts: [hostLine("prod", 2231)] }]);
  useConfig(cfg.file);
  const calls = [];
  const ui = { confirm: async (title, message) => { calls.push(["confirm", title, message]); return true; }, secret: async (label, placeholder) => { calls.push(["secret", label, placeholder]); return "testpass"; } };
  const transport = newTransport();
  const client = await transport.login(parseSshCommand("ssh h-ui"), { kind: "ui", ui });
  assert.equal((await execRemote(client, "echo ok")).toString().trim(), "ok");
  assert.equal(calls[0][0], "confirm");
  assert.equal(calls[0][1], "Trust SSH host");
  assert.match(calls[0][2], /\(yes\/no\/\[fingerprint\]\)\?/);
  calls.length = 0;
  const enc = newTransport();
  const encClient = await enc.login(parseSshCommand("ssh h-ui-enc"), { kind: "ui", ui });
  assert.equal((await execRemote(encClient, "echo ok")).toString().trim(), "ok");
  assert.deepEqual(calls.map((c) => [c[0], c[2]]), [["secret", "private key passphrase"]]);
  assert.match(calls[0][1], /^Enter passphrase for key '[^']*client_enc'$/, "no trailing colon or space: UIs add their own punctuation");
  // declining the host key (no answer) is reported like any other declined prompt
  const none = aliasConfig([{ alias: "h-ui-no" }]);
  useConfig(none.file);
  const refused = await failure(newTransport().login(parseSshCommand("ssh h-ui-no"), { kind: "ui", ui: { confirm: async () => false, secret: async () => null } }));
  assert.equal(refused.reason, "unknown-host");
  assert.equal(refused.promptOutcome, "declined");
});

// ---- passphrase, password, keys, network --------------------------------------------------------------------------------

t("an encrypted key: no dialog is a passphrase failure naming the key, a dialog answer unlocks it", async () => {
  useConfig(SSH_CONFIG);
  const parsed = parseSshCommand("ssh mock-prod-enc");
  const error = await failure(newTransport().login(parsed, { kind: "none" }));
  assert.equal(error.reason, "passphrase");
  assert.equal(error.promptOutcome, "no-desktop");
  assert.equal(error.keyPath, join(MOCK, "keys", "client_enc"));
  assert.match(describeLoginError(error, { project: "enc", loginCommand: "ssh-remote login enc" }), new RegExp(`^ssh needs the passphrase for ${error.keyPath} and there is no desktop here to ask you\\. Run \`ssh-add ${error.keyPath}\` \\(or \`ssh-remote login enc\`\\) in a terminal, then try again\\. Tell the user;`));
  const d = dialog();
  d.set("testpass");
  const client = await withDialog(d, () => newTransport().login(parsed, { kind: "desktop" }));
  assert.equal((await execRemote(client, "echo $MOCK_HOST")).toString().trim(), "prod");
  assert.deepEqual(d.calls(), ["passphrase"]);
  d.set("wrong");
  const wrong = await withDialog(d, () => failure(newTransport().login(parsed, { kind: "desktop" })));
  assert.equal(wrong.reason, "passphrase");
  assert.equal(wrong.promptOutcome, "answered");
});

t("a missing dialog program is reported as such", async () => {
  useConfig(SSH_CONFIG);
  const env = process.env;
  const saved = { DISPLAY: env.DISPLAY, WAYLAND_DISPLAY: env.WAYLAND_DISPLAY, PATH: env.PATH, SSH_REMOTE_DIALOG: env.SSH_REMOTE_DIALOG, SSH_ASKPASS: env.SSH_ASKPASS };
  try {
    delete env.SSH_REMOTE_DIALOG; delete env.SSH_ASKPASS;
    // no display: no-desktop even on the desktop route
    delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
    if (process.platform !== "darwin") {
      const noDisplay = await failure(newTransport().login(parseSshCommand("ssh mock-prod-enc"), { kind: "desktop" }));
      assert.equal(noDisplay.promptOutcome, "no-desktop");
      env.DISPLAY = ":99";
      const bin = tmp("nopath-"); // ssh and sh only: no kdialog, zenity or askpass on PATH
      for (const name of ["ssh", "sh"]) symlinkSync(execFileSync("sh", ["-c", `command -v ${name}`]).toString().trim(), join(bin, name));
      env.PATH = bin;
      const noProgram = await failure(newTransport().login(parseSshCommand("ssh mock-prod-enc"), { kind: "desktop" }));
      if (!existsSync("/usr/lib/ssh/ssh-askpass") && !existsSync("/usr/libexec/openssh/ssh-askpass")) {
        assert.equal(noProgram.promptOutcome, "no-dialog-program");
        assert.match(describeLoginError(noProgram, { project: "enc", loginCommand: "x" }), /no dialog program \(kdialog, zenity or ssh-askpass\) is installed to ask you/);
      }
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete env[name]; else env[name] = value; }
  }
});

t("password login: no dialog fails as password, a dialog answer logs in, and the next login reuses the master", async () => {
  const server = await startPasswordSshd();
  servers.push(server);
  const cfg = aliasConfig([{ alias: "h-pw", port: server.port, knownHosts: [server.hostKeyLine], extra: "  PreferredAuthentications password\n  PubkeyAuthentication no\n  NumberOfPasswordPrompts 1\n" }]);
  useConfig(cfg.file);
  const parsed = parseSshCommand("ssh h-pw");
  const transport = newTransport();
  const error = await failure(transport.login(parsed, { kind: "none" }));
  assert.equal(error.reason, "password");
  assert.equal(error.promptOutcome, "no-desktop");
  assert.match(describeLoginError(error, { project: "pw", loginCommand: "ssh-remote login pw", idle: "4h" }), /^pw needs a password and there is no desktop here to ask you\. Run `ssh-remote login pw` in a terminal; the login is then shared by all sessions until it has been idle for 4 hours\. Installing a key \(ssh-copy-id\) avoids this\. Tell the user;/);
  assert.equal(server.logins, 0);
  const d = dialog();
  d.set(server.password);
  const client = await withDialog(d, () => transport.login(parsed, { kind: "desktop" }));
  assert.equal((await execRemote(client, "echo pw-ok")).toString().trim(), "pw-ok");
  assert.equal(server.logins, 1);
  assert.deepEqual(d.calls(), ["password"]);
  assert.match(d.prompts(), /'s password:/);
  // another session (a second transport on the same control directory) needs no prompt and no new authentication
  const second = createOpenSsh({ controlDir: transport.controlDir(), loginIdle: "90s", sshConfigFile: cfg.file, route: { kind: "none" } });
  transports.push(second);
  const again = await second.login(parsed);
  assert.equal((await execRemote(again, "echo pw-again")).toString().trim(), "pw-again");
  assert.equal(server.logins, 1);
  assert.deepEqual(d.calls(), ["password"]);
  // a wrong password is a password failure that was answered
  const wrongTransport = newTransport();
  d.set("not-the-password");
  const wrong = await withDialog(d, () => failure(wrongTransport.login(parsed, { kind: "desktop" })));
  assert.equal(wrong.reason, "password");
  assert.equal(wrong.promptOutcome, "answered");
  assert.match(describeLoginError(wrong, { project: "pw", loginCommand: "x" }), /^pw did not accept the password\./);
});

t("a dialog that is never answered times out", async () => {
  const cfg = aliasConfig([{ alias: "h-slow" }]);
  useConfig(cfg.file);
  const dir = tmp("slow-");
  const program = join(dir, "slow.sh");
  writeFileSync(program, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  const previous = process.env.SSH_REMOTE_DIALOG;
  process.env.SSH_REMOTE_DIALOG = program;
  try {
    const started = Date.now();
    const error = await failure(newTransport({ promptTimeoutMs: 700 }).login(parseSshCommand("ssh h-slow"), { kind: "desktop" }));
    assert.equal(error.promptOutcome, "timeout");
    assert.ok(Date.now() - started < 8000);
    assert.match(describeLoginError(error, { project: "p", loginCommand: "x" }), /was not accepted/);
  } finally { if (previous === undefined) delete process.env.SSH_REMOTE_DIALOG; else process.env.SSH_REMOTE_DIALOG = previous; }
});

t("a key the server does not know is keys-rejected", async () => {
  const dir = tmp("badkey-");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "key")]);
  const cfg = aliasConfig([{ alias: "h-badkey", key: join(dir, "key"), knownHosts: [hostLine("prod", 2231)] }]);
  useConfig(cfg.file);
  const error = await failure(newTransport().login(parseSshCommand("ssh h-badkey"), { kind: "none" }));
  assert.equal(error.reason, "keys-rejected", error.message);
  error.command = "ssh -p 2231 me@127.0.0.1"; // set by the pool from the saved project
  assert.match(describeLoginError(error, { project: "prod", loginCommand: "x" }), /^prod rejected every key ssh offered\. Install a key on the server \(ssh-copy-id -p 2231 me@127\.0\.0\.1\) or set the right IdentityFile in ~\/\.ssh\/config\. Tell the user;/);
});

t("a closed port is a network failure", async () => {
  const port = await new Promise((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const cfg = aliasConfig([{ alias: "h-closed", port, knownHosts: [] }]);
  useConfig(cfg.file);
  const error = await failure(newTransport().login(parseSshCommand("ssh h-closed"), { kind: "none" }));
  assert.equal(error.reason, "network");
  assert.match(describeLoginError(error, { project: "gone", loginCommand: "ssh-remote login gone" }), /^Could not reach gone: .*(?:refused|Connection).*\. Check that the host is on and reachable\.$/s);
  const unresolvable = aliasConfig([{ alias: "h-nxdomain" }]);
  writeFileSync(unresolvable.file, readFileSync(unresolvable.file, "utf8").replace("HostName 127.0.0.1", "HostName no-such-host.invalid"));
  useConfig(unresolvable.file);
  assert.equal((await failure(newTransport().login(parseSshCommand("ssh h-nxdomain"), { kind: "none" }))).reason, "network");
});

// ---- the shared login ending ---------------------------------------------------------------------------------------------

t("logout ends the shared login; an old client fails as a lost connection and the pool logs in again", async () => {
  useConfig(SSH_CONFIG);
  const transport = newTransport();
  const closed = [];
  const pool = createPool({ transport, onClose: (conn) => closed.push(conn.key) });
  const parsed = parseSshCommand("ssh mock-bench");
  const conn = await pool.acquire(parsed, { kind: "none" });
  assert.equal(conn.key, poolKey(parsed));
  assert.equal((await execRemote(conn.client, "echo up")).toString().trim(), "up");
  assert.equal(await transport.logout(parsed), true);
  assert.equal(await transport.isLoggedIn(parsed), false);
  const error = await execRemote(conn.client, "echo down").then(() => assert.fail("must fail"), (e) => e);
  assert.match(error.message, /^SSH connection lost: the shared login for .* has ended$/);
  assert.ok(isReconnectable(error));
  assert.deepEqual(closed, [conn.key], "the pool is told the client closed");
  const next = await pool.reconnect(parsed, conn.client);
  assert.notEqual(next.client, conn.client);
  assert.equal((await execRemote(next.client, "echo back")).toString().trim(), "back");
  assert.equal(await transport.logoutAll(), 1);
});

t("a master killed under a running command is reported as a lost connection", async () => {
  useConfig(SSH_CONFIG);
  const transport = newTransport();
  const parsed = parseSshCommand("ssh mock-bench");
  const client = await transport.login(parsed);
  const running = execRemote(client, "sleep 20", false, 30).then(() => undefined, (e) => e); // settles while logout is still returning
  await sleep(500);
  await transport.logout(parsed);
  const error = await running;
  assert.ok(error, "the command must fail");
  assert.ok(isReconnectable(error), error.message);
});

// ---- resolution, directories, versions ------------------------------------------------------------------------------------

t("parseSshCommand uses OpenSSH's own resolution (Match, Include) and keeps its flag validation", () => {
  const dir = tmp("cfg-");
  writeFileSync(join(dir, "extra.conf"), "Host included\n  HostName included.example\n  Port 2200\n");
  writeFileSync(join(dir, "config"), `Include ${join(dir, "extra.conf")}\nMatch originalhost matched\n  HostName matched.example\n  User matcher\nHost jumped\n  HostName jumped.example\n  ProxyJump bastion.example\n`);
  useConfig(join(dir, "config"));
  const included = parseSshCommand("ssh included");
  assert.deepEqual([included.host, included.port], ["included.example", 2200]);
  const matched = parseSshCommand("ssh matched");
  assert.deepEqual([matched.host, matched.username], ["matched.example", "matcher"]);
  const jumped = parseSshCommand("ssh jumped");
  assert.equal(jumped.proxyJump, "bastion.example");
  const cli = parseSshCommand("ssh -p 2222 -l radxa pb-00004");
  assert.deepEqual(cli.args, ["-p", "2222", "-l", "radxa", "pb-00004"]);
  assert.equal(cli.label, "radxa@pb-00004:2222");
  assert.equal(parseSshCommand("ssh radxa@pb-00004 -p 2222").label, "radxa@pb-00004:2222");
  assert.equal(poolKey(parseSshCommand("ssh radxa@pb-00004 -p 2222")), poolKey(cli), "the same host and user share a login");
  assert.notEqual(poolKey(parseSshCommand("ssh other@pb-00004 -p 2222")), poolKey(cli));
  assert.throws(() => parseSshCommand("ssh -X host"), /^Error: Unsupported SSH option -X; only -p, -l, -i, -J, and -o ProxyJump=\.\.\. are supported$/);
  assert.throws(() => parseSshCommand("ssh -o StrictHostKeyChecking=no host"), /Only -o ProxyJump=\.\.\. is supported/);
  assert.throws(() => parseSshCommand("scp host"), /Command must start with ssh/);
  assert.throws(() => parseSshCommand("ssh -p 70000 host"), /Invalid SSH host, username or port/);
  assert.throws(() => parseSshCommand("ssh -i rel/key host"), /absolute path or ~\//);
  useConfig(SSH_CONFIG);
});

t("the control directory is created private and a loose one is refused", () => {
  const base = tmp("ctlbase-");
  const dir = ensureControlDir(join(base, "ssh-remote"));
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  chmodSync(dir, 0o755);
  assert.throws(() => ensureControlDir(dir), /accessible by other users/);
  chmodSync(dir, 0o700);
  assert.equal(ensureControlDir(dir), dir);
  assert.throws(() => createOpenSsh({ loginIdle: "soon" }), /Invalid login idle time/);
  // the plugin settings arrive as environment variables: empty or an unsubstituted placeholder means the default
  const withIdle = (value) => { const saved = process.env.SSH_REMOTE_LOGIN_IDLE; process.env.SSH_REMOTE_LOGIN_IDLE = value; try { return createOpenSsh({ controlDir: tmp("ctl-") }).loginIdle; } finally { if (saved === undefined) delete process.env.SSH_REMOTE_LOGIN_IDLE; else process.env.SSH_REMOTE_LOGIN_IDLE = saved; } };
  assert.equal(withIdle(""), "4h");
  assert.equal(withIdle("${user_config.login_idle}"), "4h");
  assert.equal(withIdle("30m"), "30m");
  assert.throws(() => withIdle("soon"), /Invalid login idle time/);
  assert.equal(idleText("90s"), "90 seconds");
  assert.equal(idleText("4h"), "4 hours");
});

t("OpenSSH older than 8.4 is refused", () => {
  assert.match(checkOpenSsh(), /^OpenSSH_/);
  const bin = tmp("fakessh-");
  writeFileSync(join(bin, "ssh"), "#!/bin/sh\necho 'OpenSSH_7.4p1, OpenSSL 1.0.2k-fips' >&2\n", { mode: 0o755 });
  const script = `import { checkOpenSsh } from ${JSON.stringify(join(root, "src/ssh/binary.ts"))}; try { checkOpenSsh(); } catch (e) { console.log(e.message); }`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(run.stdout.trim(), "ssh-remote needs OpenSSH 8.4 or newer (found OpenSSH_7.4p1, OpenSSL 1.0.2k-fips)");
});

// ---- the askpass helper ----------------------------------------------------------------------------------------------------

t("the askpass helper classifies prompts, logs outcomes without answers, and speaks the private socket protocol", async () => {
  const helper = join(root, "src", "ssh", "askpass-helper.mjs");
  const dir = tmp("askpass-");
  const log = join(dir, "log");
  const run = (prompt, env) => spawnSync(process.execPath, [helper, prompt], { encoding: "utf8", env: { PATH: process.env.PATH, SSH_REMOTE_PROMPT_LOG: log, ...env } });
  const none = run("user@host's password: ", { SSH_REMOTE_PROMPT: "none" });
  assert.equal(none.status, 1);
  assert.equal(none.stdout, "");
  const fingerprint = "SHA256:abcDEF123";
  const hostPrompt = `The authenticity of host 'h' can't be established.\nED25519 key fingerprint is ${fingerprint}.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? `;
  const legacy = run(hostPrompt, { SSH_REMOTE_PROMPT: "none", SSH_REMOTE_TRUSTED_FINGERPRINT: fingerprint });
  assert.equal(legacy.stdout, "yes\n");
  assert.equal(run(hostPrompt, { SSH_REMOTE_PROMPT: "none", SSH_REMOTE_TRUSTED_FINGERPRINT: "SHA256:other" }).status, 1);
  const socket = join(dir, "s.sock");
  const seen = [];
  const server = createServer((c) => { let buf = ""; c.on("data", (d) => { buf += d; if (buf.includes("\n")) { seen.push(JSON.parse(buf)); c.end(`${JSON.stringify({ answer: "s3cret" })}\n`); } }); }).listen(socket);
  await new Promise((resolve) => server.once("listening", resolve));
  const asked = await new Promise((resolve) => {
    execFile(process.execPath, [helper, "Enter passphrase for key '/k': "], { env: { PATH: process.env.PATH, SSH_REMOTE_PROMPT_LOG: log, SSH_REMOTE_PROMPT: `ipc:${socket}` } }, (error, stdout) => resolve({ stdout, status: error ? error.code : 0 }));
  });
  server.close();
  assert.equal(asked.stdout, "s3cret\n");
  assert.deepEqual(seen, [{ kind: "passphrase", prompt: "Enter passphrase for key '/k': " }]);
  const records = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(records.map((r) => [r.kind, r.outcome]), [["password", "no-desktop"], ["hostkey", "legacy-trusted"], ["hostkey", "no-desktop"], ["passphrase", "answered"]]);
  assert.doesNotMatch(readFileSync(log, "utf8"), /s3cret/);
});

// ---- the ssh-remote CLI: add, login, logout ---------------------------------------------------------------------------------

const CLI = join(root, "claude-code", "bin", "ssh-remote");
const built = existsSync(join(root, "claude-code", "dist", "cli.mjs"));
/** A CLI environment: own state and runtime directories, the mock ssh config, short logins, and no desktop unless asked. */
function cliEnv(extra = {}) {
  const state = tmp("cli-state-");
  const xdg = tmp("cli-xdg-");
  return { state, xdg, env: { PATH: process.env.PATH, HOME: join(MOCK, "home"), XDG_RUNTIME_DIR: xdg, SSH_REMOTE_STATE_DIR: state, SSH_REMOTE_SSH_CONFIG: SSH_CONFIG, SSH_REMOTE_LOGIN_IDLE: "90s", ...extra } };
}
const cli = (env, args) => spawnSync(CLI, args, { encoding: "utf8", env, input: "", timeout: 60_000 });
const catalogOf = (state) => { const file = join(state, "ssh-remote-config.json"); return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).projects : {}; };
/** Runs the CLI with a pseudo-terminal as stdin, stdout and stderr; returns { status, output }. */
function inTerminal(env, args) {
  const code = "import os,pty,sys,json\nargv=json.loads(sys.argv[1]); env=json.loads(sys.argv[2])\npid,fd=pty.fork()\nif pid==0:\n    os.execvpe(argv[0],argv,env)\nout=b''\nwhile True:\n    try: d=os.read(fd,4096)\n    except OSError: break\n    if not d: break\n    out+=d\n_,st=os.waitpid(pid,0)\nprint(json.dumps({'status':os.waitstatus_to_exitcode(st),'output':out.decode('utf8','replace')}))";
  const run = spawnSync("python3", ["-I", "-c", code, JSON.stringify([CLI, ...args]), JSON.stringify(env)], { encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

t("ssh-remote add without a terminal: checks the login and the directory and says what it found", { skip: built ? false : "not built" }, async () => {
  const { env, state, xdg } = cliEnv();
  const ok = cli(env, ["add", "bench", "mock-bench", "~"]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "Saved remote project bench (ssh mock-bench, ~). The login and the directory work; ask Claude to connect it (remote connect bench).\n");
  assert.equal(catalogOf(state).bench.cwd, "~");
  const missing = cli(env, ["add", "gone", "mock-bench", "/nonexistent-dir/nothing-like-it"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, new RegExp(`^ssh-remote: Directory /nonexistent-dir/nothing-like-it does not exist on gone \\(its home is ${userInfo().homedir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)\\. Not saved; ask the user which directory to use\\.`));
  assert.equal("gone" in catalogOf(state), false);
  const port = await new Promise((resolve) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
  const down = cli(env, ["add", "down", `ssh -p ${port} 127.0.0.1`, "~"]);
  assert.equal(down.status, 0);
  assert.match(down.stdout, /^Saved down, but could not reach it now: ssh: connect to host 127\.0\.0\.1 port \d+: Connection refused\. Check that the host is on and reachable\.\n$/);
  assert.ok("down" in catalogOf(state));
  // an unknown host with nothing to ask on: saved, with what the user has to do
  const cfg = aliasConfig([{ alias: "h-cli-new" }]);
  const unknown = cli({ ...env, SSH_REMOTE_SSH_CONFIG: cfg.file }, ["add", "fresh", "h-cli-new", "~"]);
  assert.equal(unknown.status, 0);
  assert.match(unknown.stdout, /^Saved fresh\. Connecting needs the user: fresh's host key is not in your known_hosts and there is no desktop here to ask you\. Run `ssh-remote login fresh` in a terminal/);
  assert.equal(readFileSync(cfg.hostsFile("h-cli-new"), "utf8"), "");
  // with a desktop dialog the same add asks, and OpenSSH records the key
  const d = dialog();
  d.set("yes");
  const desktop = cli({ ...env, SSH_REMOTE_SSH_CONFIG: cfg.file, DISPLAY: ":99", SSH_REMOTE_DIALOG: d.program }, ["add", "fresh2", "h-cli-new", "~"]);
  assert.match(desktop.stdout, /^Saved remote project fresh2 /, desktop.stderr);
  assert.equal(readFileSync(cfg.hostsFile("h-cli-new"), "utf8").trim(), hostLine("prod", 2231));
  // SSH_REMOTE_DESKTOP_PROMPTS=false switches the dialog off
  const off = aliasConfig([{ alias: "h-cli-off" }]);
  const refused = cli({ ...env, XDG_RUNTIME_DIR: tmp("cli-xdg-"), SSH_REMOTE_SSH_CONFIG: off.file, DISPLAY: ":99", SSH_REMOTE_DIALOG: d.program, SSH_REMOTE_DESKTOP_PROMPTS: "false" }, ["add", "off", "h-cli-off", "~"]);
  assert.match(refused.stdout, /no desktop here to ask you/);
  exitMasters(xdg);
});

t("ssh-remote edit checks a changed ssh or directory like the plugin's edit", { skip: built ? false : "not built" }, async () => {
  const { env, state, xdg } = cliEnv();
  const saved = () => catalogOf(state).bench;
  writeFileSync(join(state, "ssh-remote-config.json"), JSON.stringify({ version: 2, projects: { bench: { ssh: "ssh mock-bench", cwd: scratch } } }));
  // a missing directory on a reachable host reverts the edit: it is never written
  const missing = cli(env, ["edit", "bench", "cwd=/nonexistent-dir/x"]);
  assert.equal(missing.status, 1);
  assert.equal(missing.stderr, `ssh-remote: Directory /nonexistent-dir/x does not exist on bench (its home is ${userInfo().homedir}). Not saved; ask the user which directory to use.\n`);
  assert.equal(saved().cwd, scratch);
  // an edit that changes neither ssh nor directory needs no login
  const note = cli(env, ["edit", "bench", "note=a", "box"]);
  assert.equal(note.stdout, `Updated remote project bench (ssh mock-bench, ${scratch}; a box).\n`);
  assert.equal(cli(env, ["edit", "bench", "cwd=~"]).stdout, "Updated remote project bench (ssh mock-bench, ~; a box).\n");
  assert.equal(saved().cwd, "~");
  // a host that cannot be reached keeps the edit and says so
  const port = await new Promise((resolve) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
  const down = cli(env, ["edit", "bench", `ssh=ssh -p ${port} 127.0.0.1`]);
  assert.equal(down.status, 0);
  assert.equal(down.stdout, `Updated remote project bench (ssh -p ${port} 127.0.0.1, ~; a box). Could not reach it now: ssh: connect to host 127.0.0.1 port ${port}: Connection refused. Check that the host is on and reachable.\n`);
  assert.equal(saved().ssh, `ssh -p ${port} 127.0.0.1`);
  // a login that needs the user keeps the edit too
  const cfg = aliasConfig([{ alias: "h-cli-edit" }]);
  const login = cli({ ...env, SSH_REMOTE_SSH_CONFIG: cfg.file }, ["edit", "bench", "ssh=h-cli-edit"]);
  assert.equal(login.status, 0);
  assert.match(login.stdout, /^Updated remote project bench \(ssh h-cli-edit, ~; a box\)\. Connecting needs the user: bench's host key is not in your known_hosts and there is no desktop here to ask you\./);
  assert.equal(saved().ssh, "ssh h-cli-edit");
  exitMasters(xdg);
});

t("ssh-remote login and logout: needs a terminal, shares the login, ends one or all", { skip: built ? false : "not built" }, async () => {
  const { env, state, xdg } = cliEnv();
  writeFileSync(join(state, "ssh-remote-config.json"), JSON.stringify({ version: 2, projects: { bench: { ssh: "ssh mock-bench", cwd: "~" }, staging: { ssh: "ssh mock-staging", cwd: "~" } } }));
  const noTerminal = cli(env, ["login", "bench"]);
  assert.equal(noTerminal.status, 1);
  assert.match(noTerminal.stderr, /^ssh-remote: ssh-remote login asks its questions in the terminal: run it yourself in a terminal/);
  const first = inTerminal(env, ["login", "bench"]);
  assert.equal(first.status, 0, first.output);
  assert.match(first.output, /Logged in to bench \(.*@127\.0\.0\.1:2233\)\. Claude Code and pi sessions share this login until it has been idle for 90 seconds\./);
  assert.match(inTerminal(env, ["login", "bench"]).output, /Already logged in to bench\./);
  const parsedBench = parseSshCommand("ssh mock-bench");
  const watcher = createOpenSsh({ controlDir: join(xdg, "ssh-remote"), sshConfigFile: SSH_CONFIG });
  transports.push(watcher);
  assert.equal(await watcher.isLoggedIn(parsedBench), true, "the CLI's login is a shared one");
  // add in a terminal uses ssh's own prompts and finds the login up
  assert.match(inTerminal(env, ["add", "bench2", "mock-bench", "~"]).output, /Saved remote project bench2 /);
  assert.match(cli(env, ["logout", "bench"]).stdout, /^Ended the shared login for bench \(.*\)\.\n$/);
  assert.equal(await watcher.isLoggedIn(parsedBench), false);
  assert.match(cli(env, ["logout", "bench"]).stdout, /^There was no shared login for bench\.\n$/);
  inTerminal(env, ["login", "bench"]);
  inTerminal(env, ["login", "staging"]);
  assert.equal(cli(env, ["logout"]).stdout, "Ended 2 shared logins.\n");
  assert.equal(cli(env, ["logout"]).stdout, "Ended 0 shared logins.\n");
  exitMasters(xdg);
});
