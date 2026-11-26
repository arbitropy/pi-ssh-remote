/** Text shared by the MCP server and the CLI: the saved-project list and the status-line summary. */

import type { Catalog } from "../../src/catalog.ts";

export interface ProjectState { cwd: string; connected: boolean }

export const NO_PROJECTS_HINT = "No remote projects are saved. Ask the user for name, ssh command and directory, or let them run: ssh-remote add NAME SSH CWD";

/** `name | ssh | cwd | state | note` per saved project, with guard/local on the next line when set. `stateOf` is the session's view of a project. */
export function formatSavedList(projects: Catalog["projects"], stateOf: (name: string) => ProjectState | undefined, empty = NO_PROJECTS_HINT): string {
  const names = Object.keys(projects);
  if (!names.length) return empty;
  return names.map((name) => {
    const project = projects[name]!;
    const session = stateOf(name);
    const state = session ? (session.connected ? "connected" : "disconnected") : "saved";
    const line = `${name} | ${project.ssh} | ${session?.cwd ?? project.cwd} | ${state} | ${project.note ?? ""}`.replace(/ \| $/, "");
    const extra = [project.guard ? `guard: ${project.guard}` : "", project.local ? `local: ${project.local}` : ""].filter(Boolean);
    return extra.length ? `${line}\n  ${extra.join("; ")}` : line;
  }).join("\n");
}

/** `ssh: prod●(ro) staging○`: ● connected, ○ disconnected; (ro) for readonly and (confirm) for confirm guards. Empty without projects. */
export function formatStatusline(projects: { name: string; connected: boolean; guard?: string }[]): string {
  if (!projects.length) return "";
  const items = projects.map((p) => `${p.name}${p.connected ? "●" : "○"}${p.guard === "readonly" ? "(ro)" : p.guard === "confirm" ? "(confirm)" : ""}`);
  return `ssh: ${items.join(" ")}`;
}
