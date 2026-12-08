/**
 * Which remote projects a Claude Code conversation has used, read from its transcript (JSONL). A restarted MCP server
 * (Paseo, `claude --resume`, /mcp reconnect) uses this to reconnect them. Pure: no file access here.
 */

import { cwdOfLine, reconnectedPrefix } from "./text.ts";

export interface UsedProject { cwd?: string }

const TOOL_NAME = /^mcp__.*ssh__(remote|bash|read|edit|write|grep|glob)$/;
const PROJECT_TOOLS = new Set(["bash", "read", "edit", "write", "grep", "glob"]);
const NAME_ACTIONS = new Set(["connect", "chdir", "forward"]);
const DROP_ACTIONS = new Set(["disconnect", "forget", "remove"]);

interface Link { uuid: string; parent: string | null; body?: Record<string, any> }

const str = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;

/** Entries of the active branch, oldest first: from the newest main-thread entry back through parentUuid (logicalParentUuid across a compaction). */
function activeBranch(jsonl: string): Link[] {
  const byUuid = new Map<string, Link>();
  let last: Link | undefined;
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let entry: Record<string, any>;
    try { entry = JSON.parse(line); } catch { continue; }
    const uuid = str(entry?.uuid);
    if (!uuid) continue;
    // Only tool calls and results matter, so other entries keep just their links.
    const link: Link = { uuid, parent: str(entry.parentUuid) ?? str(entry.logicalParentUuid) ?? null, ...(line.includes('"tool_use"') || line.includes('"tool_result"') ? { body: entry } : {}) };
    byUuid.set(uuid, link);
    if (entry.isSidechain !== true) last = link;
  }
  const chain: Link[] = [];
  const seen = new Set<string>();
  for (let cur = last; cur && !seen.has(cur.uuid); cur = cur.parent ? byUuid.get(cur.parent) : undefined) {
    seen.add(cur.uuid);
    chain.push(cur);
  }
  return chain.reverse();
}

const resultText = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (c?.type === "text" && typeof c.text === "string" ? c.text : "")).join("\n") : "";

/**
 * The projects the conversation used and has not disconnected, with the working directory their last connect, reconnect or chdir
 * result states. `savedSshCommandOf` maps a saved project to its ssh command (as the connect result prints it); unsaved names are skipped.
 */
export function usedProjects(jsonl: string, savedSshCommandOf: (name: string) => string | undefined): Map<string, UsedProject> {
  const used = new Map<string, UsedProject>();
  const calls = new Map<string, { tool: string; input: Record<string, any> }>();
  const sshCommands = new Map<string, string | undefined>();
  const sshCommandOf = (name: string): string | undefined => {
    if (!sshCommands.has(name)) sshCommands.set(name, savedSshCommandOf(name));
    return sshCommands.get(name);
  };

  const use = (name: string | undefined, text: string, leadingOnly: boolean, failed: boolean): void => {
    const ssh = name && name !== "local" ? sshCommandOf(name) : undefined;
    if (!name || ssh === undefined) return;
    let cwd: string | undefined;
    let reconnected = false;
    for (const line of text.split("\n")) {
      if (leadingOnly && !line.startsWith("[remote] ")) break; // notes and the reconnect header lead the result
      if (line.startsWith(reconnectedPrefix(name))) reconnected = true;
      cwd = cwdOfLine(line, name, ssh) ?? cwd;
    }
    // An error result counts only when it carries the reconnect header: the connect happened, the command then failed (exit code 1, no match).
    if (failed && !reconnected) return;
    used.set(name, { cwd: cwd ?? used.get(name)?.cwd });
  };

  for (const { body } of activeBranch(jsonl)) {
    const content = body?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === "tool_use" && typeof block.id === "string") {
        const tool = TOOL_NAME.exec(String(block.name))?.[1];
        if (tool && block.input && typeof block.input === "object") calls.set(block.id, { tool, input: block.input });
      } else if (block?.type === "tool_result") {
        const call = calls.get(block.tool_use_id);
        if (!call) continue;
        const failed = block.is_error === true;
        const text = resultText(block.content);
        const { tool, input } = call;
        if (tool === "remote") {
          const name = str(input.name);
          const action = str(input.action) ?? "";
          if (failed) continue;
          if (name && DROP_ACTIONS.has(action)) used.delete(name);
          else if (name && NAME_ACTIONS.has(action)) use(name, text, false, false);
          else if (action === "copy") {
            for (const spec of [input.from, input.to]) {
              const endpoint = typeof spec === "string" ? spec.slice(0, Math.max(0, spec.indexOf(":"))).trim() : "";
              if (endpoint) use(endpoint, text, true, false);
            }
          }
        } else if (PROJECT_TOOLS.has(tool)) use(str(input.project), text, true, failed);
      }
    }
  }
  return used;
}
