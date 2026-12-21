// A tiny SSH server for tests that need password authentication (the mock sshds only accept keys): ssh2's `Server` on
// 127.0.0.1, an ephemeral host key, any user, only the password below. `exec` runs the command with `sh -c` on this machine,
// which is enough for a login (`true`) and a command or two; with `home`, commands run with HOME set to that directory
// (so `cd ~` resolves inside a temp dir). Never run it on a reachable interface.
//
//   import { startPasswordSshd } from "./password-sshd.mjs";
//   const server = await startPasswordSshd();   // { port, hostKeyLine, password, logins, close() }
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ssh2 = require("ssh2");

export async function startPasswordSshd({ password = "pw-test", home } = {}) {
  const { private: privateKey, public: publicKey } = ssh2.utils.generateKeyPairSync("ed25519");
  const state = { logins: 0, failures: 0 };
  const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.password === password) { state.logins++; return ctx.accept(); }
      if (ctx.method === "password") state.failures++;
      ctx.reject(["password"]);
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _reject, info) => {
          const channel = acceptExec();
          const child = spawn("sh", ["-c", info.command], { stdio: ["pipe", "pipe", "pipe"], env: home ? { ...process.env, HOME: home } : process.env });
          channel.pipe(child.stdin).on("error", () => {});
          child.stdout.pipe(channel, { end: false });
          child.stderr.pipe(channel.stderr, { end: false });
          child.on("close", (code) => { channel.exit(code ?? 1); channel.end(); });
          channel.on("close", () => child.kill());
        });
      });
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  const [type, blob] = String(publicKey).trim().split(/\s+/);
  return {
    port,
    password,
    /** The line for known_hosts. */
    hostKeyLine: `[127.0.0.1]:${port} ${type} ${blob}`,
    get logins() { return state.logins; },
    get failures() { return state.failures; },
    close: () => new Promise((resolve) => { server.close(() => resolve()); }),
  };
}
