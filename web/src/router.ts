import { useEffect, useState } from "react";

export type Route =
  | { name: "home" }
  | { name: "agent"; id: string; thread?: string; msg?: string }
  | { name: "changes"; id: string }
  | { name: "tasks"; task?: string }
  | { name: "group"; id: string }
  | { name: "group-settings"; id: string }
  | { name: "new-group" }
  | { name: "routines" }
  | { name: "activity" }
  | { name: "usage"; range?: "24h" | "7d" | "30d" }
  | { name: "new-task"; role?: string }
  | { name: "room"; id: string; msg?: string }
  | { name: "documents" }
  | { name: "routine"; id: string }
  | { name: "routine-run"; routineId: string; runId: string }
  | { name: "new-routine"; agent?: string }
  | { name: "new-agent" }
  | { name: "crews" }
  | { name: "screen" }
  | { name: "terminal" }
  | { name: "system" }
  | { name: "devices" }
  | { name: "settings" }
  | { name: "skills" }
  | { name: "skill"; skill: string }
  | { name: "new-skill" }
  | { name: "draft"; id: string }
  | { name: "integrations" }
  | { name: "teams" }
  | { name: "repos"; repo?: string }
  | { name: "setup"; id?: string };

export function parse(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "agents" && parts[1] === "new") return { name: "new-agent" };
  if (parts[0] === "agents" && parts[1] && parts[2] === "changes") return { name: "changes", id: parts[1] };
  // A message in a conversation: #/agents/<id>/m/<msg> or #/agents/<id>/threads/<thread>/m/<msg>.
  if (parts[0] === "agents" && parts[1] && parts[2] === "m" && parts[3]) return { name: "agent", id: parts[1], msg: parts[3] };
  if (parts[0] === "agents" && parts[1]) return { name: "agent", id: parts[1], thread: parts[2] === "threads" ? parts[3] : undefined, msg: parts[2] === "threads" && parts[4] === "m" ? parts[5] : undefined };
  if (parts[0] === "groups" && parts[1] === "new") return { name: "new-group" };
  if (parts[0] === "groups" && parts[1] && parts[2] === "settings") return { name: "group-settings", id: parts[1] };
  if (parts[0] === "groups" && parts[1]) return { name: "group", id: parts[1] };
  if (parts[0] === "routines" && parts[1] === "new") return { name: "new-routine", agent: parts[2] };
  if (parts[0] === "routines" && parts[1] && parts[2] === "runs" && parts[3]) return { name: "routine-run", routineId: parts[1], runId: parts[3] };
  if (parts[0] === "routines" && parts[1]) return { name: "routine", id: parts[1] };
  if (parts[0] === "routines") return { name: "routines" };
  if (parts[0] === "tasks") return { name: "tasks", task: parts[1] };
  if (parts[0] === "skills" && parts[1] === "new") return { name: "new-skill" };
  if (parts[0] === "skills" && parts[1] === "drafts" && parts[2]) return { name: "draft", id: parts[2] };
  if (parts[0] === "skills" && parts[1]) return { name: "skill", skill: parts[1] };
  if (parts[0] === "skills") return { name: "skills" };
  if (parts[0] === "activity") return { name: "activity" };
  if (parts[0] === "usage") return { name: "usage", range: parts[1] === "24h" || parts[1] === "7d" || parts[1] === "30d" ? parts[1] : undefined };
  if (parts[0] === "crews") return { name: "crews" };
  if (parts[0] === "integrations" && parts[1] === "teams") return { name: "teams" };
  if (parts[0] === "integrations") return { name: "integrations" };
  if (parts[0] === "repos") return { name: "repos", repo: parts[1] };
  // The helper's workspace (#/setup from before it was the helper still works).
  if (parts[0] === "helper" || parts[0] === "setup") return { name: "setup", id: parts[1] };
  if (parts[0] === "new") return { name: "new-task", role: parts[1] };
  if (parts[0] === "work" && parts[1]) return { name: "room", id: parts[1], msg: parts[2] === "m" ? parts[3] : undefined };
  if (parts[0] === "documents") return { name: "documents" };
  if (parts[0] === "screen" || parts[0] === "terminal" || parts[0] === "system" || parts[0] === "devices" || parts[0] === "settings") return { name: parts[0] };
  return { name: "home" };
}

export function href(r: Route): string {
  switch (r.name) {
    case "home": return "#/";
    case "agent": return `#/agents/${r.id}${r.thread ? `/threads/${r.thread}` : ""}${r.msg ? `/m/${r.msg}` : ""}`;
    case "changes": return `#/agents/${r.id}/changes`;
    case "group": return `#/groups/${r.id}`;
    case "group-settings": return `#/groups/${r.id}/settings`;
    case "new-group": return "#/groups/new";
    case "routine": return `#/routines/${r.id}`;
    case "routine-run": return `#/routines/${r.routineId}/runs/${r.runId}`;
    case "new-task": return r.role ? `#/new/${r.role}` : "#/new";
    case "room": return `#/work/${r.id}`;
    case "new-routine": return r.agent ? `#/routines/new/${r.agent}` : "#/routines/new";
    case "tasks": return r.task ? `#/tasks/${r.task}` : "#/tasks";
    case "new-agent": return "#/agents/new";
    case "skill": return `#/skills/${r.skill}`;
    case "new-skill": return "#/skills/new";
    case "draft": return `#/skills/drafts/${r.id}`;
    case "setup": return r.id ? `#/helper/${r.id}` : "#/helper";
    case "teams": return "#/integrations/teams";
    case "usage": return r.range ? `#/usage/${r.range}` : "#/usage";
    case "repos": return r.repo ? `#/repos/${r.repo}` : "#/repos";
    default: return `#/${r.name}`;
  }
}

export const go = (r: Route) => {
  location.hash = href(r);
};

export function useRoute() {
  const [route, setRoute] = useState(() => parse(location.hash));
  useEffect(() => {
    const on = () => setRoute(parse(location.hash));
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return route;
}
