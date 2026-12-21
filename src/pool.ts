/**
 * SSH connection pool. Connections are keyed by the shared-login socket of the host (aliases and identical jump chains
 * share one), so projects on the same host share one client. Logins, host-key trust and credential prompts belong to the
 * OpenSSH transport (src/ssh/openssh.ts); this module only keeps clients and re-logs in when one is replaced.
 */

import { execRemote } from "./exec.ts";
import { quote } from "./shell.ts";
import { HOME_CWD } from "./catalog.ts";
import { poolKey, type ParsedSsh } from "./ssh/config.ts";
import { SshLoginError, type ConnectUi, type LoginRoute, type OpenSsh, type RemoteClient } from "./ssh/openssh.ts";

export type { ConnectUi, LoginRoute, RemoteClient };

export interface PoolConn { key: string; parsed: ParsedSsh; client: RemoteClient }

/** Resolves a project directory to an absolute path, falling back to the home directory when it is unavailable. */
export async function resolveCwd(client: RemoteClient, cwd: string): Promise<{ cwd: string; unavailableCwd?: string }> {
  const cd = (target: string) => target === HOME_CWD ? "cd -- ~" : `cd -- ${quote(target)}`;
  try { return { cwd: (await execRemote(client, `${cd(cwd)} && pwd -P`)).toString().trim() }; }
  catch (error) {
    if (cwd === HOME_CWD) throw error;
    return { cwd: (await execRemote(client, "cd -- ~ && pwd -P")).toString().trim(), unavailableCwd: cwd };
  }
}

export function createPool(deps: {
  transport: Pick<OpenSsh, "login">;
  /** Called when a pooled client closes without the pool having closed it. */
  onClose: (conn: PoolConn) => void;
}) {
  const conns = new Map<string, PoolConn>();
  const pending = new Map<string, Promise<PoolConn>>();

  async function open(parsed: ParsedSsh, key: string, route?: LoginRoute, signal?: AbortSignal): Promise<PoolConn> {
    let client: RemoteClient;
    try { client = await deps.transport.login(parsed, route, signal); }
    catch (error) {
      if (error instanceof SshLoginError) { error.command = parsed.command; throw error; }
      throw new Error(`${(error as Error).message}\nSSH command: ${parsed.command}`);
    }
    const conn: PoolConn = { key, parsed, client };
    conns.set(key, conn);
    client.on("close", () => {
      if (conns.get(key) !== conn) return;
      conns.delete(key);
      deps.onClose(conn);
    });
    return conn;
  }

  const connecting = (parsed: ParsedSsh, key: string, route?: LoginRoute, signal?: AbortSignal): Promise<PoolConn> => {
    const inflight = pending.get(key);
    if (inflight) return inflight;
    const next = open(parsed, key, route, signal).finally(() => pending.delete(key));
    pending.set(key, next);
    return next;
  };

  return {
    get: (key: string): PoolConn | undefined => conns.get(key),
    /** Returns the live connection for the host, logging in (through `route`) when there is none. */
    acquire(parsed: ParsedSsh, route?: LoginRoute, signal?: AbortSignal): Promise<PoolConn> {
      const key = poolKey(parsed);
      return Promise.resolve(conns.get(key) ?? connecting(parsed, key, route, signal));
    },
    /** Replaces a dead connection. A connection that already differs from `stale` is returned as is. */
    reconnect(parsed: ParsedSsh, stale?: RemoteClient, route?: LoginRoute): Promise<PoolConn> {
      const key = poolKey(parsed);
      const current = conns.get(key);
      if (current && current.client !== stale) return Promise.resolve(current);
      if (current) { conns.delete(key); current.client.end(); }
      return connecting(parsed, key, route);
    },
    /** Closes a connection on purpose; `onClose` is not called. The shared login stays up for other sessions. */
    close(key: string): void {
      const conn = conns.get(key);
      conns.delete(key);
      conn?.client.end();
    },
    closeAll(): void {
      for (const key of [...conns.keys()]) this.close(key);
    },
  };
}

export type Pool = ReturnType<typeof createPool>;
