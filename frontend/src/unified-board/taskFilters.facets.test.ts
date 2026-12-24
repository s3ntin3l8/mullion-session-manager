// #4288 — each filter's options are narrowed by the other filters.
import { describe, it, expect } from "vitest";
import type { Host, Task } from "../api/index.js";
import { makeTask } from "../test/fixtures.js";
import { NO_EPIC, NO_FILTERS, NO_HOST, facetTasks, scopeTasks } from "./taskFilters.js";
import type { TaskFacets, TaskFilters } from "./taskFilters.js";

const epic = (n: number) => ({
  parentIssueNumber: n,
  parentIssueRepo: "acme/widgets",
  parentIssueTitle: `Epic ${n}`,
  parentIssueState: "open",
});

const sessions = [
  { id: 1, resolvedHostId: "local" },
  { id: 2, resolvedHostId: "remote-1" },
];
const hosts = [{ id: "remote-1", name: "builder" }] as Host[];

const tasks: Task[] = [
  makeTask({
    id: 1,
    projectId: 1,
    status: "ready",
    title: "feat(api): alpha",
    agent: "claude",
    sessionId: 1,
    waitKind: "slot",
    ...epic(10),
  }),
  makeTask({
    id: 2,
    projectId: 1,
    status: "backlog",
    title: "fix(api): beta",
    agent: "codex",
    blockedState: "blocked",
    blockers: [{ owner: "acme", repo: "widgets", number: 5, title: "x", htmlUrl: null }],
  }),
  makeTask({
    id: 3,
    projectId: 2,
    status: "ready",
    title: "feat(web): alpha",
    agent: "codex",
    sessionId: 2,
    waitKind: "limit",
    issueNumber: 5,
    htmlUrl: "https://github.com/acme/widgets/issues/5",
    ...epic(20),
  }),
  makeTask({ id: 4, projectId: 2, status: "ready", title: "no type", agent: "claude" }),
  makeTask({
    id: 5,
    projectId: 3,
    status: "done",
    title: "chore(old): archived",
    agent: "agy",
    archivedAt: "2026-01-01T00:00:00Z",
    ...epic(30),
  }),
];

const run = (f: Partial<TaskFilters> = {}) =>
  facetTasks(tasks, { ...NO_FILTERS, ...f }, { sessions, hosts });

/** Every filter's options as value → number. */
function listed(r: TaskFacets) {
  const map = <T>(options: T[], key: (o: T) => string, count: (o: T) => number) =>
    Object.fromEntries(options.map((o) => [key(o), count(o)]));
  return {
    epics: map(
      r.epicOpts,
      (o) => o.key,
      (o) => o.count,
    ),
    agents: map(
      r.agentOpts,
      (o) => o.value,
      (o) => o.count,
    ),
    hosts: map(
      r.hostOpts,
      (o) => o.value,
      (o) => o.count,
    ),
    waits: map(
      r.waitOpts,
      (o) => o.id,
      (o) => o.count,
    ),
    types: map(
      r.typeOpts,
      (o) => o.value,
      (o) => o.count,
    ),
    areas: map(
      r.areaOpts,
      (o) => o.value,
      (o) => o.count,
    ),
  };
}

describe("facetTasks", () => {
  it("narrows every filter to the chosen project", () => {
    const r = run({ projectIds: [1] });
    expect(listed(r)).toEqual({
      epics: { "acme/widgets#10": 1 },
      agents: { claude: 1, codex: 1 },
      hosts: { local: 1, [NO_HOST]: 1 },
      waits: { slot: 1 },
      types: { feat: 1, fix: 1 },
      areas: { api: 2 },
    });
    expect(r.noEpic).toBe(1);
  });

  it("combines two filters", () => {
    const r = run({ projectIds: [2], agents: ["codex"] });
    expect(listed(r).areas).toEqual({ web: 1 });
    // Each filter still ignores itself but follows the other.
    expect(listed(r).agents).toEqual({ claude: 1, codex: 1 });
    expect(Object.fromEntries(r.projectCounts)).toEqual({ 1: 1, 2: 1 });
  });

  it("does not narrow a filter by its own selection", () => {
    expect(listed(run({ areas: ["api"] })).areas).toEqual({ api: 2, web: 1, __none__: 1 });
  });

  it("follows the quick view and the search text, project counts included", () => {
    const blocked = run({ view: "blocked" });
    expect(listed(blocked).areas).toEqual({ api: 1 });
    expect(Object.fromEntries(blocked.projectCounts)).toEqual({ 1: 1 });
    // The quick view's own counts are taken without it.
    expect(blocked.scoped).toHaveLength(4);
    expect(listed(run({ text: "alpha" })).areas).toEqual({ api: 1, web: 1 });
  });

  it("keeps selected values with 0", () => {
    const r = run({
      projectIds: [1],
      epicKeys: ["acme/widgets#20"],
      agents: ["agy"],
      hosts: ["gone"],
      waitKinds: ["limit"],
      types: ["chore"],
      areas: ["web"],
    });
    const l = listed(r);
    expect(l.epics["acme/widgets#20"]).toBe(0);
    expect(l.agents.agy).toBe(0);
    expect(l.hosts.gone).toBe(0);
    expect(l.waits.limit).toBe(0);
    expect(l.types.chore).toBe(0);
    expect(l.areas.web).toBe(0);
    expect(r.epicOpts[0].label).toBe("#20 Epic 20");
    expect(r.hostOpts.find((o) => o.value === "gone")?.label).toBe("gone (unknown)");
  });

  it("leaves archived tasks out until they are shown", () => {
    expect(listed(run()).areas).not.toHaveProperty("old");
    expect(listed(run()).epics).not.toHaveProperty("acme/widgets#30");
    expect(run().projectCounts.has(3)).toBe(false);
    expect(listed(run({ showArchived: true })).areas.old).toBe(1);
  });

  it.each<Partial<TaskFilters>>([
    {},
    { projectIds: [2] },
    { view: "blocked" },
    { text: "alpha", agents: ["codex"] },
    { unblocking: true },
    { showArchived: true, waitKinds: ["slot"] },
  ])("each option's number is what selecting it alone shows (%o)", (base) => {
    const f = { ...NO_FILTERS, ...base };
    const r = facetTasks(tasks, f, { sessions, hosts });
    const shown = (patch: Partial<TaskFilters>) =>
      facetTasks(tasks, { ...f, ...patch }, { sessions, hosts }).visible.length;

    for (const [id, n] of r.projectCounts) expect(shown({ projectIds: [id] })).toBe(n);
    for (const o of r.epicOpts) expect(shown({ epicKeys: [o.key] })).toBe(o.count);
    expect(shown({ epicKeys: [NO_EPIC] })).toBe(r.noEpic);
    for (const o of r.agentOpts) expect(shown({ agents: [o.value] })).toBe(o.count);
    for (const o of r.hostOpts) expect(shown({ hosts: [o.value] })).toBe(o.count);
    for (const o of r.waitOpts) expect(shown({ waitKinds: [o.id] })).toBe(o.count);
    for (const o of r.typeOpts) expect(shown({ types: [o.value] })).toBe(o.count);
    for (const o of r.areaOpts) expect(shown({ areas: [o.value] })).toBe(o.count);
  });

  it("agrees with scopeTasks", () => {
    const f: TaskFilters = { ...NO_FILTERS, agents: ["codex"], text: "a" };
    expect(run(f).scoped).toEqual(scopeTasks(tasks, f, sessions));
  });
});
