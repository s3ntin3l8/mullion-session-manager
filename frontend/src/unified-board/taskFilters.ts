import type { Host, Task } from "../api/index.js";
import { hostDisplayName } from "../lib/hostBadge.js";
import { commandToBinary } from "../cliLogos.js";
import { needsYouReason, taskBucket } from "../github/taskMasterSummary.js";
import { isAwaitingMerge } from "./awaitingMerge.js";
import { canStartNow } from "../tasksBoard.js";
import { taskRepoSlug } from "../taskStatusModel.js";
import { parseConventionalTitle } from "./conventionalTitle.js";
import type { TaskWaitKind } from "../../../src/shared/types.js";

// The Task Master board's filter model (epic #2847, #2840). One object, three
// views of it: the filter bar, the optional facets panel and the phone sheet all
// read and write the same `TaskFilters`, so they can never disagree.
//
// Reorder safety (#610): everything here is a render-time filter over the
// store's full `tasks` list. UnifiedBoard still routes every drop through
// `absoluteDropIndex` (tasksBoard.ts), which translates an index in the
// filtered column back to the full one before `computeTaskReorder` runs. A new
// filter dimension therefore needs no reorder handling of its own, as long as
// it only ever narrows `visibleTasks` and never rewrites `tasks`.

export type QuickView =
  "all" | "needs-me" | "startable" | "running" | "blocked" | "not-blocked" | "awaiting-merge";

export const QUICK_VIEWS: ReadonlyArray<{ id: QuickView; label: string }> = [
  { id: "all", label: "All" },
  { id: "needs-me", label: "Needs me" },
  { id: "startable", label: "Can start now" },
  { id: "running", label: "Running" },
  { id: "blocked", label: "Blocked" },
  { id: "not-blocked", label: "Not blocked" },
  { id: "awaiting-merge", label: "Awaiting merge" },
];

export function isQuickView(value: unknown): value is QuickView {
  return QUICK_VIEWS.some((v) => v.id === value);
}

/** "No epic" in the epic filter. Never a valid `repo#number` key (those always
 * contain a "#" after a repo slug), so it can share the key list with real epics. */
export const NO_EPIC = "__none__";

/** "Not placed yet" in the host filter: a task with no worker session. Never a valid
 * host id (those are "local" or a UUID), so it shares the id list with real hosts. */
export const NO_HOST = "__unplaced__";

/** The "Waiting for" filter's kinds, in the order it lists them. */
export const WAIT_KINDS: ReadonlyArray<{ id: TaskWaitKind; label: string }> = [
  { id: "blocker", label: "Blocker" },
  { id: "blocker-check", label: "Blocker check" },
  { id: "slot", label: "Free slot" },
  { id: "limit", label: "Usage limit" },
  { id: "other", label: "Other" },
];

export function isWaitKind(value: unknown): value is TaskWaitKind {
  return WAIT_KINDS.some((k) => k.id === value);
}

export function waitKindLabel(kind: TaskWaitKind): string {
  return WAIT_KINDS.find((k) => k.id === kind)?.label ?? kind;
}

/** "None" in the type and area filters: a title without one. */
export const NO_VALUE = "__none__";

export function typeKeyOf(task: Pick<Task, "title">): string {
  return parseConventionalTitle(task.title)?.type ?? NO_VALUE;
}

export function areaKeyOf(task: Pick<Task, "title">): string {
  return parseConventionalTitle(task.title)?.scope ?? NO_VALUE;
}

/** The facets panel: always shown, never shown, or shown on a wide window / many projects. */
export type FacetsSetting = "off" | "on" | "auto";

export function isFacetsSetting(value: unknown): value is FacetsSetting {
  return value === "off" || value === "on" || value === "auto";
}

/** Auto opens the panel from this viewport width... */
export const FACETS_AUTO_MIN_WIDTH = 1440;
/** ...or once there are more projects than this. */
export const FACETS_AUTO_MIN_PROJECTS = 8;

export function facetsOpen(setting: FacetsSetting, viewportWidth: number, projectCount: number) {
  if (setting === "on") return true;
  if (setting === "off") return false;
  return viewportWidth >= FACETS_AUTO_MIN_WIDTH || projectCount > FACETS_AUTO_MIN_PROJECTS;
}

export interface TaskFilters {
  projectIds: number[];
  view: QuickView;
  /** `repo#number` keys of parent issues, plus NO_EPIC. Empty = every epic. */
  epicKeys: string[];
  /** Agent labels (see `agentLabel`). Empty = every agent. */
  agents: string[];
  /** Host ids of the worker session (`resolvedHostId`), plus NO_HOST. Empty = every host. */
  hosts: string[];
  /** `waitKind` values. Empty = waiting or not. */
  waitKinds: TaskWaitKind[];
  /** Conventional Commits types and scopes of the title, plus NO_VALUE. Empty = every one. */
  types: string[];
  areas: string[];
  /** Only tasks that are an open blocker of another task, most dependents first. */
  unblocking: boolean;
  text: string;
  showArchived: boolean;
}

export const NO_FILTERS: TaskFilters = {
  projectIds: [],
  view: "all",
  epicKeys: [],
  agents: [],
  hosts: [],
  waitKinds: [],
  types: [],
  areas: [],
  unblocking: false,
  text: "",
  showArchived: false,
};

export function epicKeyOf(task: Task): string | null {
  return task.parentIssueNumber !== null && task.parentIssueRepo !== null
    ? `${task.parentIssueRepo}#${task.parentIssueNumber}`
    : null;
}

/** What the card shows as the agent, else "auto" (no agent chosen yet). */
export function agentLabel(task: Task): string {
  if (task.agentCommand) return commandToBinary(task.agentCommand);
  return task.agent ?? "auto";
}

/** The worker session's slice the host lookup needs. */
type HostSession = { id: number; resolvedHostId: string };

/** The task's host id: its worker session's resolved host, else NO_HOST. The one
 * session→host lookup the facet, its options and its tokens share. */
export function taskHostId(
  task: Pick<Task, "sessionId">,
  sessions: readonly HostSession[] | ReadonlyMap<number, HostSession>,
): string {
  if (task.sessionId === null) return NO_HOST;
  const s = Array.isArray(sessions)
    ? sessions.find((x) => x.id === task.sessionId)
    : (sessions as ReadonlyMap<number, HostSession>).get(task.sessionId);
  return s?.resolvedHostId || NO_HOST;
}

export function matchesQuickView(task: Task, view: QuickView): boolean {
  switch (view) {
    case "all":
      return true;
    case "needs-me":
      return needsYouReason(task) !== null;
    case "startable":
      return canStartNow(task);
    case "running":
      return taskBucket(task) === "running";
    case "blocked":
      return task.blockedState === "blocked";
    case "not-blocked":
      return task.blockedState !== "blocked";
    case "awaiting-merge":
      return isAwaitingMerge(task);
  }
}

/** Every whitespace-separated word must match, in any order: the title contains it
 * (case ignored), or it is a number, with or without a leading "#", equal to the task's
 * issue or PR number. Empty text matches everything. */
export function matchesText(task: Task, text: string): boolean {
  const title = task.title.toLowerCase();
  return text
    .toLowerCase()
    .split(/\s+/)
    .every((word) => {
      // An empty word (blank text, surrounding space) is contained in any title.
      if (title.includes(word)) return true;
      const digits = word.replace(/^#/, "");
      if (!/^\d+$/.test(digits)) return false;
      const n = Number(digits);
      return task.issueNumber === n || task.prNumber === n;
    });
}

/** Escape in a non-empty search box clears it and does nothing else; in an empty box the
 * event is left alone, so a surrounding sheet or sidebar still closes on it. */
export function clearSearchOnEscape(
  e: { key: string; preventDefault: () => void; stopPropagation: () => void },
  text: string,
  clear: () => void,
) {
  if (e.key !== "Escape" || text === "") return;
  e.preventDefault();
  e.stopPropagation();
  clear();
}

/**
 * For each unfinished task, how many other unfinished, unarchived tasks have it as a
 * direct open blocker (matched by repository and issue number, across projects). Only
 * tasks with at least one have an entry. A cancelled task counts as finished. Pass the whole list, never a filtered one.
 */
export function unblockCounts(tasks: readonly Task[]): Map<number, number> {
  const dependents = new Map<string, Set<number>>();
  for (const t of tasks) {
    if (
      t.status === "done" ||
      t.status === "cancelled" ||
      t.archivedAt !== null ||
      t.blockedState !== "blocked"
    )
      continue;
    for (const b of t.blockers) {
      const key = `${b.owner}/${b.repo}#${b.number}`;
      const set = dependents.get(key) ?? new Set<number>();
      dependents.set(key, set.add(t.id));
    }
  }
  const counts = new Map<number, number>();
  for (const t of tasks) {
    const slug = taskRepoSlug(t);
    if (t.status === "done" || t.status === "cancelled") continue;
    if (slug === null || t.issueNumber === null) continue;
    const set = dependents.get(`${slug}#${t.issueNumber}`);
    const n = set ? set.size - (set.has(t.id) ? 1 : 0) : 0;
    if (n > 0) counts.set(t.id, n);
  }
  return counts;
}

/** Every filter except the quick view: the set the quick-view counts are taken over. */
export function scopeTasks(
  tasks: Task[],
  f: TaskFilters,
  sessions: readonly HostSession[] = [],
  /** `unblockCounts(tasks)`, when the caller already has it. */
  unblocks?: ReadonlyMap<number, number>,
): Task[] {
  const dependents = f.unblocking ? (unblocks ?? unblockCounts(tasks)) : null;
  const waits = f.waitKinds.length > 0 ? new Set(f.waitKinds) : null;
  const types = f.types.length > 0 ? new Set(f.types) : null;
  const areas = f.areas.length > 0 ? new Set(f.areas) : null;
  const sessionsById = f.hosts.length > 0 ? new Map(sessions.map((s) => [s.id, s])) : null;
  const hostSet = f.hosts.length > 0 ? new Set(f.hosts) : null;
  const epics = f.epicKeys.length > 0 ? new Set(f.epicKeys) : null;
  const agents = f.agents.length > 0 ? new Set(f.agents) : null;
  const projects = f.projectIds.length > 0 ? new Set(f.projectIds) : null;
  return tasks.filter((t) => {
    if (!f.showArchived && t.archivedAt !== null) return false;
    if (projects && !projects.has(t.projectId)) return false;
    if (epics && !epics.has(epicKeyOf(t) ?? NO_EPIC)) return false;
    if (agents && !agents.has(agentLabel(t))) return false;
    if (hostSet && sessionsById && !hostSet.has(taskHostId(t, sessionsById))) return false;
    if (waits && !(t.waitKind && waits.has(t.waitKind))) return false;
    if (types && !types.has(typeKeyOf(t))) return false;
    if (areas && !areas.has(areaKeyOf(t))) return false;
    if (dependents && !dependents.has(t.id)) return false;
    return matchesText(t, f.text);
  });
}

export function quickViewCounts(scoped: Task[]): Record<QuickView, number> {
  const counts: Record<QuickView, number> = {
    all: scoped.length,
    "needs-me": 0,
    startable: 0,
    running: 0,
    blocked: 0,
    "not-blocked": 0,
    "awaiting-merge": 0,
  };
  for (const t of scoped) {
    for (const v of QUICK_VIEWS) {
      if (v.id !== "all" && matchesQuickView(t, v.id)) counts[v.id] += 1;
    }
  }
  return counts;
}

export interface EpicOption {
  key: string;
  /** "#N title", or "#N" until the title loads. */
  label: string;
  count: number;
  /** Sub-issue progress of the EPIC itself (closed / total); until the backend
   * has fetched it, the done share of the child tasks (done / tasks). */
  done: number;
  total: number;
  /** The epic issue is closed on GitHub AND none of its tasks is still open:
   * nothing left to filter down to, so the Filter menu hides it. */
  closed: boolean;
}

/** One option per parent issue present on the board, sorted by label. */
export function epicOptions(tasks: Task[]): EpicOption[] {
  const byKey = new Map<string, { children: Task[]; label: string; titled: boolean }>();
  for (const t of tasks) {
    const key = epicKeyOf(t);
    if (key === null) continue;
    const label = t.parentIssueTitle
      ? `#${t.parentIssueNumber} ${t.parentIssueTitle}`
      : `#${t.parentIssueNumber}`;
    const entry = byKey.get(key);
    if (!entry) {
      byKey.set(key, { children: [t], label, titled: !!t.parentIssueTitle });
      continue;
    }
    entry.children.push(t);
    // The parent title lands after the row itself is ingested: upgrade an
    // option that has only the "#N" placeholder.
    if (!entry.titled && t.parentIssueTitle) {
      entry.label = label;
      entry.titled = true;
    }
  }
  const out: EpicOption[] = [];
  for (const [key, { children, label }] of byKey) {
    // The epic's own counts live on every child (denormalised); any one will do.
    const fetched = children.find((t) => (t.parentSubIssueTotal ?? 0) > 0);
    const done = fetched
      ? (fetched.parentSubIssueCompleted ?? 0)
      : children.filter((t) => t.status === "done").length;
    const total = fetched ? (fetched.parentSubIssueTotal ?? 0) : children.length;
    out.push({
      key,
      label,
      count: children.length,
      done,
      total,
      closed: children.every(
        (t) =>
          t.parentIssueState === "closed" &&
          (t.status === "done" || t.status === "failed" || t.status === "cancelled"),
      ),
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

export function noEpicCount(tasks: Task[]): number {
  return tasks.filter((t) => epicKeyOf(t) === null).length;
}

export function agentOptions(tasks: Task[]): Array<{ value: string; count: number }> {
  const counts = new Map<string, number>();
  for (const t of tasks) counts.set(agentLabel(t), (counts.get(agentLabel(t)) ?? 0) + 1);
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => a.value.localeCompare(b.value));
}

export function waitKindCounts(tasks: Task[]): Record<TaskWaitKind, number> {
  const counts: Record<TaskWaitKind, number> = {
    blocker: 0,
    "blocker-check": 0,
    slot: 0,
    limit: 0,
    other: 0,
  };
  for (const t of tasks) if (t.waitKind) counts[t.waitKind] += 1;
  return counts;
}

export interface TitleOption {
  value: string;
  label: string;
  count: number;
}

/** The types or areas present in the tasks, most used first, then "None". */
export function titleOptions(tasks: Task[], keyOf: (task: Task) => string): TitleOption[] {
  const counts = new Map<string, number>();
  for (const t of tasks) counts.set(keyOf(t), (counts.get(keyOf(t)) ?? 0) + 1);
  return [...counts.entries()]
    .map(([value, count]) => ({ value, label: titleValueLabel(value), count }))
    .sort(
      (a, b) =>
        Number(a.value === NO_VALUE) - Number(b.value === NO_VALUE) ||
        b.count - a.count ||
        a.value.localeCompare(b.value),
    );
}

export function titleValueLabel(value: string): string {
  return value === NO_VALUE ? "None" : value;
}

export interface HostOption {
  value: string;
  label: string;
  count: number;
}

/** One option per host that has a task on it, plus "Not placed yet"; sorted by label,
 * the unplaced bucket last. A selected host with no tasks keeps no option (callers
 * show it from the filter itself). */
export function hostOptions(
  tasks: Task[],
  sessions: readonly HostSession[],
  hosts: readonly Host[],
): HostOption[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const counts = new Map<string, number>();
  for (const t of tasks) {
    const id = taskHostId(t, byId);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const out = [...counts.entries()].map(([value, count]) => ({
    value,
    label: value === NO_HOST ? "Not placed yet" : hostDisplayName(value, hosts),
    count,
  }));
  return out.sort((a, b) =>
    a.value === NO_HOST ? 1 : b.value === NO_HOST ? -1 : a.label.localeCompare(b.label),
  );
}

/** How many filter dimensions are active, for the phone Filter button's badge. */
export function activeFilterCount(f: TaskFilters, hideDone: boolean): number {
  return (
    (f.projectIds.length > 0 ? 1 : 0) +
    (f.view !== "all" ? 1 : 0) +
    (f.epicKeys.length > 0 ? 1 : 0) +
    (f.agents.length > 0 ? 1 : 0) +
    (f.hosts.length > 0 ? 1 : 0) +
    (f.waitKinds.length > 0 ? 1 : 0) +
    (f.types.length > 0 ? 1 : 0) +
    (f.areas.length > 0 ? 1 : 0) +
    (f.unblocking ? 1 : 0) +
    (f.text.trim() !== "" ? 1 : 0) +
    (f.showArchived ? 1 : 0) +
    (hideDone ? 1 : 0)
  );
}

/** The picker's "follow" row, or undefined when there is no project to follow (before one
 * loads). On phone there is no visible sidebar, so the row follows the active project (the
 * one the phone's focused session belongs to, #2864) and is worded that way. While there is
 * nothing to follow the option is inert whatever its saved setting, and picking any project
 * switches it off. */
export function followOption(
  api: {
    followSidebar: boolean;
    followedProjectId: number | null;
    setFollowSidebar: (next: boolean) => void;
  },
  projects: Array<{ id: number; name: string }>,
  phone = false,
) {
  if (api.followedProjectId === null) return undefined;
  return {
    label: phone ? "Follow the active project" : "Follow the sidebar's project",
    checked: api.followSidebar,
    projectName: projects.find((p) => p.id === api.followedProjectId)?.name ?? null,
    onChange: api.setFollowSidebar,
  };
}
