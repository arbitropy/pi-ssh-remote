// Agent use with IdentitiesOnly / -i. Run: node --test test/agent.test.mjs  (Node 22.18+/24 strips types)
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ssh2 from "ssh2";
import { identityFilteredAgent } from "../src/ssh/auth.ts";
import { parseSshCommand } from "../src/ssh/config.ts";

const have = (cmd) => { try { execFileSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }); return true; } catch { return false; } };
const listIdentities = (agent) => new Promise((resolve, reject) => agent.getIdentities((error, keys) => error ? reject(error) : resolve(keys)));
const blobOf = (pubFile) => ssh2.utils.parseKey(execFileSync("cat", [pubFile])).getPublicSSH();

test("config: the agent is kept with IdentitiesOnly and -i, restricted to the identity files", () => {
  const home = mkdtempSync(join(tmpdir(), "agent-cfg-"));
  const saved = { HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK };
  try {
    mkdirSync(join(home, ".ssh"));
    writeFileSync(join(home, ".ssh", "config"), [
      "Host thealias", "  HostName example.invalid", "  User me", "  IdentitiesOnly yes", "  IdentityFile ~/.ssh/work_key", "",
      "Host plain", "  HostName plain.invalid", "  User me", "",
      "Host noagent", "  HostName noagent.invalid", "  User me", "  IdentitiesOnly yes", "  IdentityFile ~/.ssh/work_key", "  IdentityAgent none", "",
    ].join("\n"));
    process.env.HOME = home;
    process.env.SSH_AUTH_SOCK = "/tmp/fake-agent.sock";
    const only = parseSshCommand("ssh thealias");
    assert.equal(only.agent, "/tmp/fake-agent.sock");
    assert.deepEqual(only.agentIdentities, [join(home, ".ssh", "work_key")]);
    const plain = parseSshCommand("ssh plain");
    assert.equal(plain.agent, "/tmp/fake-agent.sock");
    assert.equal("agentIdentities" in plain, false);
    const explicit = parseSshCommand(`ssh -i ${join(home, ".ssh", "other")} plain`);
    assert.equal(explicit.agent, "/tmp/fake-agent.sock");
    assert.deepEqual(explicit.agentIdentities, [join(home, ".ssh", "other")]);
    const none = parseSshCommand("ssh noagent");
    assert.equal(none.agent, undefined);
    assert.equal("agentIdentities" in none, false);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
});

const available = have("ssh-agent") && have("ssh-add") && have("ssh-keygen");
const dir = mkdtempSync(join(tmpdir(), "agent-flt-"));
const sock = join(dir, "agent.sock");
let agentPid;

before(() => {
  if (!available) return;
  const keygen = (name, passphrase) => execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", passphrase, "-C", name, "-f", join(dir, name)]);
  keygen("keyA", ""); keygen("keyB", ""); keygen("enc", "pw");
  const out = execFileSync("ssh-agent", ["-a", sock]).toString();
  agentPid = Number(out.match(/SSH_AGENT_PID=(\d+)/)?.[1]);
  const env = { ...process.env, SSH_AUTH_SOCK: sock };
  execFileSync("ssh-add", [join(dir, "keyA"), join(dir, "keyB")], { env, stdio: "ignore" });
});

after(() => {
  if (agentPid) try { process.kill(agentPid); } catch {}
  rmSync(dir, { recursive: true, force: true });
});

test("filter: only agent keys matching the identity files are offered", async (t) => {
  if (!available) return t.skip("ssh-agent/ssh-add/ssh-keygen not on PATH");
  assert.ok(agentPid, "ssh-agent pid was not parsed");
  const keyA = join(dir, "keyA");
  const keys = await listIdentities(identityFilteredAgent(sock, [keyA]));
  assert.equal(keys.length, 1);
  assert.ok(keys[0].getPublicSSH().equals(blobOf(`${keyA}.pub`)));

  // The unencrypted private key alone (no .pub) also yields the public key.
  const bare = join(dir, "keyB-bare");
  writeFileSync(bare, execFileSync("cat", [join(dir, "keyB")]), { mode: 0o600 });
  const bareKeys = await listIdentities(identityFilteredAgent(sock, [bare]));
  assert.equal(bareKeys.length, 1);
  assert.ok(bareKeys[0].getPublicSSH().equals(blobOf(`${join(dir, "keyB")}.pub`)));

  // An encrypted key whose .pub exists but which is not loaded in the agent matches nothing.
  assert.deepEqual(await listIdentities(identityFilteredAgent(sock, [join(dir, "enc")])), []);

  // Encrypted private key without a .pub: no public key can be derived.
  const encOnly = join(dir, "enc-only");
  writeFileSync(encOnly, execFileSync("cat", [join(dir, "enc")]), { mode: 0o600 });
  assert.equal(identityFilteredAgent(sock, [encOnly]), undefined);
  assert.equal(identityFilteredAgent(sock, [join(dir, "missing")]), undefined);
});
