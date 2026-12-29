// @vitest-environment jsdom
// #4815 — an open issue with open sub-issues has one row of actions, one of them primary.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { Task } from "../api/index.js";
import { useDashboardStore } from "../store/index.js";
import { makeProject, makeTask } from "../test/fixtures.js";
import { jsonResponse } from "../test/jsonResponse.js";
import { IssueDetailView, IssuesSection } from "./IssuesView.js";

const url = (n: number) => `https://github.com/a/b/issues/${n}`;
const ITEM = {
  number: 7,
  title: "Big feature",
  htmlUrl: url(7),
  author: "x",
  labels: [],
  assignees: [],
  commentCount: 0,
  milestone: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
  taskStatus: null,
  subIssuesSummary: { total: 3, completed: 1 },
};
const DETAIL = {
  ...ITEM,
  state: "open",
  bodyHtml: "<p>body</p>",
  subIssues: [],
  parent: null,
  comments: [],
};
const child = (over: Partial<Task> = {}) =>
  makeTask({
    id: 8,
    issueNumber: 8,
    htmlUrl: url(8),
    status: "backlog",
    parentIssueNumber: 7,
    parentIssueRepo: "a/b",
    ...over,
  });

/** The action row's buttons in DOM order; a primary one is marked with `*`. */
async function actions({
  tasks = [child()],
  enabled = true,
  detail = DETAIL as object,
}: { tasks?: Task[]; enabled?: boolean; detail?: object } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(jsonResponse(200, detail))),
  );
  useDashboardStore.setState({
    projects: [makeProject()],
    tasks,
    sessions: [],
    taskMasterEnabled: enabled,
  });
  const { container } = render(
    <IssueDetailView
      projectId={1}
      number={7}
      onBack={() => {}}
      taskMaster={{ enabled, label: "mullion-task" }}
    />,
  );
  await screen.findByText("body");
  return Array.from(container.querySelector(".gh-detail-actions")!.querySelectorAll("button")).map(
    (b) => `${b.textContent}${b.classList.contains("sb-btn--primary") ? "*" : ""}`,
  );
}

describe("an epic's actions in the issue view", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("makes Build as one feature primary, beside Do next, without Queue", async () => {
    expect(await actions()).toEqual(["Build as one feature*", "Do next", "Start session"]);
    expect(document.querySelector(".epic-donext-btn")).toBeNull();
  });

  const build = (status: Task["status"]) =>
    makeTask({ id: 70, issueNumber: 7, htmlUrl: url(7), status, featureMode: true });

  it("keeps Open task primary while a build runs", async () => {
    const held = child({ featureBuildOf: 7 });
    expect(await actions({ tasks: [build("in_progress"), held] })).toEqual([
      "Open task*",
      "Start session",
    ]);
  });

  it("adds Stop feature build when it can be used", async () => {
    const held = child({ featureBuildOf: 7 });
    expect(await actions({ tasks: [build("failed"), held] })).toEqual([
      "Stop feature build",
      "Open task*",
      "Start session",
    ]);
  });

  it("keeps Start session primary when a build cannot start", async () => {
    expect(await actions({ tasks: [child({ status: "in_progress" })] })).toEqual([
      "Do next",
      "Start session*",
    ]);
  });

  it("keeps Start session primary with Task Master off", async () => {
    expect(await actions({ enabled: false, tasks: [] })).toEqual(["Start session*"]);
  });

  it("leaves an issue without sub-issues as before", async () => {
    const detail = { ...DETAIL, subIssuesSummary: null };
    expect(await actions({ tasks: [], detail })).toEqual([
      "Start session*",
      "Queue for Task Master",
    ]);
  });

  it("offers no build on a closed epic with a backlog task left", async () => {
    await actions({ detail: { ...DETAIL, state: "closed" } });
    expect(screen.queryByRole("button", { name: "Build as one feature" })).toBeNull();
  });

  it("offers no Queue icon on the epic's row in the list", async () => {
    const list = {
      issues: [ITEM, { ...ITEM, number: 9, title: "Plain", subIssuesSummary: null }],
      page: 1,
      hasMore: false,
      labels: [],
      taskMasterEnabled: true,
      taskLabel: "mullion-task",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(200, list))),
    );
    useDashboardStore.setState({ tasks: [], sessions: [] });
    render(
      <IssuesSection projectId={1} openIssues={2} issuesHidden={false} onOpenIssue={() => {}} />,
    );
    await screen.findByText("Plain");
    expect(screen.getAllByRole("button", { name: "Queue for Task Master" })).toHaveLength(1);
  });
});
