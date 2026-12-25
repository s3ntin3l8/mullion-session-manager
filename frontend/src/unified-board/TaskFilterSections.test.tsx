// @vitest-environment jsdom
// #4289 — the filter sections shared by the Filter menu (TaskFilterBar, desktop and
// phone sheet) and the facets panel, over one real `useTaskFilters` state.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Task } from "../api/index.js";
import { boardStoreStubs } from "../test/boardStoreStubs.js";
import { makeHost, makeProject, makeTask } from "../test/fixtures.js";
import { STORAGE_KEYS } from "../lib/persistedState.js";
import { TaskFacetsPanel } from "./TaskFacetsPanel.js";
import { TaskFilterBar } from "./TaskFilterBar.js";
import { useTaskFilters } from "./useTaskFilters.js";

vi.mock("../store/index.js", () => {
  const state = () => ({ ...boardStoreStubs, sessions: [], settings: {}, theme: "dark" });
  return {
    useDashboardStore: Object.assign(
      (selector?: (s: unknown) => unknown) => (selector ? selector(state()) : state()),
      { getState: state },
    ),
  };
});

const projects = [makeProject({ id: 1 })];
const hosts = [makeHost({ id: "h-mac", name: "mac-mini" })];
const sessions = [{ id: 10, resolvedHostId: "h-mac" }];

/** `n` areas "a01"…, the first the most used, so the 8-row cut is predictable. */
function areaTasks(n: number): Task[] {
  let id = 0;
  return Array.from({ length: n }, (_, i) => {
    const area = `a${String(i + 1).padStart(2, "0")}`;
    return Array.from({ length: n - i }, () => makeTask({ id: ++id, title: `feat(${area}): t` }));
  }).flat();
}

const mixed = () => [
  makeTask({
    id: 1,
    title: "feat(api): a",
    agent: "claude",
    sessionId: 10,
    waitKind: "slot",
    parentIssueNumber: 1,
    parentIssueRepo: "acme/widgets",
    parentIssueTitle: "Zeta",
  }),
  ...[2, 3].map((id) =>
    makeTask({
      id,
      title: "fix(web): b",
      agent: "codex",
      parentIssueNumber: 2,
      parentIssueRepo: "acme/widgets",
      parentIssueTitle: "Alpha",
    }),
  ),
  makeTask({ id: 4, title: "docs(cli): c" }),
];

function Harness({
  tasks,
  phone = false,
  facets = false,
}: {
  tasks: Task[];
  phone?: boolean;
  facets?: boolean;
}) {
  const api = useTaskFilters(tasks, projects, null, sessions, hosts);
  return (
    <>
      <TaskFilterBar
        api={api}
        projects={projects}
        phone={phone}
        facetsShown={facets}
        creating={false}
        onToggleCreate={() => {}}
        onOpenStats={() => {}}
        createTask={async () => {}}
        onCreated={() => {}}
        clearDoneTasks={async () => ({ deleted: [], failed: [], branches: [], remaining: 0 })}
      />
      {facets && <TaskFacetsPanel api={api} projects={projects} />}
    </>
  );
}

beforeEach(() => localStorage.clear());

const menu = () => screen.getByRole("group", { name: "Filter" });
const panel = () => screen.getByRole("complementary", { name: "Task facets" });
const header = (scope: HTMLElement, name: string) =>
  within(scope).getByRole("button", { name: new RegExp(`^${name}\\b`) });
const headers = (scope: HTMLElement) =>
  [...scope.querySelectorAll(".task-filter-section-name")].map((el) => el.textContent);
/** The open section's checkbox rows, by label text. */
const rows = (scope: HTMLElement, section: string) =>
  [
    ...within(scope).getByRole("group", { name: section }).querySelectorAll(".task-pop-item-label"),
  ].map((el) => el.textContent);
const box = (scope: HTMLElement, value: string) =>
  within(scope).getByRole("checkbox", { name: new RegExp(`^${value} \\d`) });

async function openFilterMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /^Filter/ }));
}

const ALL = ["Waiting for", "Type", "Area", "Epic", "Agent", "Host"];

describe("filter sections", () => {
  it("offers the same sections in the menu, the facets panel and the phone sheet", async () => {
    const user = userEvent.setup();
    const view = render(<Harness tasks={mixed()} facets />);
    expect(headers(panel())).toEqual(ALL);
    expect(within(panel()).getByRole("checkbox", { name: "Unblocks others" })).toBeInTheDocument();
    await openFilterMenu(user);
    expect(headers(menu())).toEqual(ALL);
    view.unmount();

    render(<Harness tasks={mixed()} phone />);
    await openFilterMenu(user);
    expect(headers(screen.getByRole("dialog", { name: "Task filters" }))).toEqual(ALL);
  });

  it("leaves out a section without options", async () => {
    const user = userEvent.setup();
    render(<Harness tasks={[makeTask({ id: 1, title: "plain" })]} />);
    await openFilterMenu(user);
    expect(headers(menu())).toEqual(["Type", "Area", "Epic", "Agent", "Host"]);
  });

  it("starts closed, and the menu shows one section at a time", async () => {
    const user = userEvent.setup();
    render(<Harness tasks={mixed()} />);
    await openFilterMenu(user);
    for (const name of ALL) {
      expect(header(menu(), name)).toHaveAttribute("aria-expanded", "false");
    }
    await user.click(header(menu(), "Area"));
    expect(header(menu(), "Area")).toHaveAttribute("aria-expanded", "true");
    await user.click(header(menu(), "Agent"));
    expect(header(menu(), "Area")).toHaveAttribute("aria-expanded", "false");
    expect(header(menu(), "Agent")).toHaveAttribute("aria-expanded", "true");
    await user.click(header(menu(), "Agent"));
    expect(header(menu(), "Agent")).toHaveAttribute("aria-expanded", "false");

    // Reopening the menu starts closed again.
    await user.click(header(menu(), "Area"));
    await user.keyboard("{Escape}");
    await openFilterMenu(user);
    expect(header(menu(), "Area")).toHaveAttribute("aria-expanded", "false");
  });

  it("lets the facets panel open several sections and remembers them", async () => {
    const user = userEvent.setup();
    const view = render(<Harness tasks={mixed()} facets />);
    await user.click(header(panel(), "Area"));
    await user.click(header(panel(), "Agent"));
    expect(header(panel(), "Area")).toHaveAttribute("aria-expanded", "true");
    expect(header(panel(), "Agent")).toHaveAttribute("aria-expanded", "true");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.taskFacetSections)!)).toEqual([
      "area",
      "agent",
    ]);
    view.unmount();
    render(<Harness tasks={mixed()} facets />);
    expect(header(panel(), "Area")).toHaveAttribute("aria-expanded", "true");
    expect(header(panel(), "Host")).toHaveAttribute("aria-expanded", "false");
    await openFilterMenu(user);
    expect(header(menu(), "Area")).toHaveAttribute("aria-expanded", "false");
  });

  it("shows one change in the facets panel, the open menu and the tokens", async () => {
    const user = userEvent.setup();
    render(<Harness tasks={mixed()} facets />);
    await user.click(header(panel(), "Area"));
    await openFilterMenu(user);
    await user.click(header(menu(), "Area"));
    await user.click(box(menu(), "api"));
    expect(box(panel(), "api")).toBeChecked();
    expect(screen.getByText("Area: api")).toBeInTheDocument();
  });

  it("names one or two selected values in the header, and counts more", async () => {
    const user = userEvent.setup();
    render(<Harness tasks={mixed()} />);
    await openFilterMenu(user);
    await user.click(header(menu(), "Area"));
    const summary = () =>
      header(menu(), "Area").querySelector(".task-filter-section-summary")?.textContent;
    expect(summary()).toBeUndefined();
    await user.click(box(menu(), "web"));
    expect(summary()).toBe("web");
    await user.click(box(menu(), "api"));
    expect(summary()).toBe("web, api");
    await user.click(box(menu(), "cli"));
    expect(summary()).toBe("3 selected");
  });

  it("clears only its own filter, and keeps focus inside the menu", async () => {
    const user = userEvent.setup();
    render(<Harness tasks={mixed()} />);
    await openFilterMenu(user);
    await user.click(header(menu(), "Agent"));
    await user.click(box(menu(), "codex"));
    await user.click(header(menu(), "Area"));
    expect(within(menu()).queryByRole("button", { name: /^Clear/ })).toBeNull();
    await user.click(box(menu(), "web"));
    await user.click(within(menu()).getByRole("button", { name: "Clear Area filter" }));
    expect(box(menu(), "web")).not.toBeChecked();
    expect(screen.queryByText("Area: web")).toBeNull();
    expect(screen.getByText("Agent: codex")).toBeInTheDocument();
    expect(header(menu(), "Area")).toHaveFocus();
  });

  it.each([
    ["Waiting for", "Free slot", "crs.taskWaitFilter"],
    ["Epic", "#1 Zeta", "crs.taskEpicFilter"],
    ["Host", "mac-mini", "crs.taskHostFilter"],
    ["Agent", "claude", "crs.taskAgentFilter"],
  ])("%s has its own Clear", async (section, value, key) => {
    const user = userEvent.setup();
    render(<Harness tasks={mixed()} />);
    await openFilterMenu(user);
    await user.click(header(menu(), section));
    await user.click(box(menu(), value));
    await user.click(within(menu()).getByRole("button", { name: `Clear ${section} filter` }));
    expect(box(menu(), value)).not.toBeChecked();
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([]);
  });

  it("lists epics by task count", async () => {
    const user = userEvent.setup();
    render(<Harness tasks={mixed()} />);
    await openFilterMenu(user);
    await user.click(header(menu(), "Epic"));
    expect(rows(menu(), "Epic")).toEqual(["#2 Alpha", "#1 Zeta", "No epic"]);
  });

  it("offers types as toggle buttons with their counts", async () => {
    const user = userEvent.setup();
    render(<Harness tasks={mixed()} />);
    await openFilterMenu(user);
    await user.click(header(menu(), "Type"));
    const fix = within(menu()).getByRole("button", { name: "fix 2" });
    expect(fix).toHaveAttribute("aria-pressed", "false");
    fix.focus();
    await user.keyboard(" ");
    expect(fix).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Type: fix")).toBeInTheDocument();
    await user.click(within(menu()).getByRole("button", { name: "Clear Type filter" }));
    expect(fix).toHaveAttribute("aria-pressed", "false");
  });
});

describe("long filter sections", () => {
  const first8 = ["a01", "a02", "a03", "a04", "a05", "a06", "a07", "a08"];

  it("shows 8 rows, then all, then fewer; a short list has neither button nor search", async () => {
    const user = userEvent.setup();
    render(<Harness tasks={areaTasks(10)} />);
    await openFilterMenu(user);
    await user.click(header(menu(), "Area"));
    expect(rows(menu(), "Area")).toEqual(first8);
    await user.click(within(menu()).getByRole("button", { name: "Show all 10" }));
    expect(rows(menu(), "Area")).toEqual([...first8, "a09", "a10"]);
    await user.click(within(menu()).getByRole("button", { name: "Show fewer" }));
    expect(rows(menu(), "Area")).toEqual(first8);

    await user.click(header(menu(), "Type"));
    expect(within(menu()).queryByRole("searchbox", { name: "Search types" })).toBeNull();
    expect(within(menu()).queryByRole("button", { name: /^Show/ })).toBeNull();
  });

  it("puts selected values first on opening, and keeps the order while open", async () => {
    localStorage.setItem(STORAGE_KEYS.taskAreaFilter, JSON.stringify(["a10"]));
    const user = userEvent.setup();
    render(<Harness tasks={areaTasks(10)} />);
    await openFilterMenu(user);
    await user.click(header(menu(), "Area"));
    const opened = ["a10", ...first8.slice(0, 7)];
    expect(rows(menu(), "Area")).toEqual(opened);
    await user.click(box(menu(), "a05"));
    expect(rows(menu(), "Area")).toEqual(opened);
    // Unticking the pinned one neither moves nor drops it.
    await user.click(box(menu(), "a10"));
    expect(rows(menu(), "Area")).toEqual(opened);
    await user.click(header(menu(), "Area"));
    await user.click(header(menu(), "Area"));
    expect(rows(menu(), "Area")).toEqual(["a05", "a01", "a02", "a03", "a04", "a06", "a07", "a08"]);
  });

  it("always shows every selected value, even more than 8", async () => {
    const picked = areaTasks(12)
      .map((t) => t.title.slice(5, 8))
      .filter((v, i, all) => all.indexOf(v) === i)
      .slice(2);
    localStorage.setItem(STORAGE_KEYS.taskAreaFilter, JSON.stringify(picked));
    const user = userEvent.setup();
    render(<Harness tasks={areaTasks(12)} />);
    await openFilterMenu(user);
    expect(header(menu(), "Area")).toHaveTextContent("10 selected");
    await user.click(header(menu(), "Area"));
    expect(rows(menu(), "Area")).toEqual(picked);
    expect(within(menu()).getByRole("button", { name: "Show all 12" })).toBeInTheDocument();
  });

  it("drops the least used row for a value ticked outside the top 8", async () => {
    const user = userEvent.setup();
    render(<Harness tasks={areaTasks(10)} />);
    await openFilterMenu(user);
    await user.click(header(menu(), "Area"));
    await user.click(within(menu()).getByRole("button", { name: "Show all 10" }));
    await user.click(box(menu(), "a10"));
    await user.click(within(menu()).getByRole("button", { name: "Show fewer" }));
    expect(rows(menu(), "Area")).toEqual([...first8.slice(0, 7), "a10"]);
  });

  it("cuts and searches a long Type section like the others", async () => {
    const user = userEvent.setup();
    const types = "feat fix chore docs refactor perf test build ci style".split(" ");
    const tasks = Array.from({ length: 10 }, (_, i) =>
      Array.from({ length: 10 - i }, (_, j) =>
        makeTask({ id: i * 10 + j + 1, title: `${types[i]}: x` }),
      ),
    ).flat();
    render(<Harness tasks={tasks} />);
    await openFilterMenu(user);
    await user.click(header(menu(), "Type"));
    const toggles = () => menu().querySelectorAll(".task-type-toggle");
    expect(toggles()).toHaveLength(8);
    await user.click(within(menu()).getByRole("button", { name: "Show all 10" }));
    expect(toggles()).toHaveLength(10);
    const search = within(menu()).getByRole("searchbox", { name: "Search types" });
    await user.type(search, "sty");
    expect(toggles()).toHaveLength(1);
    await user.type(search, "zz");
    expect(within(menu()).getByText("No type matches.")).toBeInTheDocument();
  });

  it("searches all options; Escape clears the text and keeps the menu open", async () => {
    const user = userEvent.setup();
    render(<Harness tasks={areaTasks(10)} />);
    await openFilterMenu(user);
    await user.click(header(menu(), "Area"));
    const search = within(menu()).getByRole("searchbox", { name: "Search areas" });
    await user.type(search, "A1");
    expect(rows(menu(), "Area")).toEqual(["a10"]);
    expect(within(menu()).queryByRole("button", { name: /^Show/ })).toBeNull();
    await user.clear(search);
    await user.type(search, "zzz");
    expect(within(menu()).getByText("No area matches.")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(search).toHaveValue("");
    expect(menu()).toBeInTheDocument();
    expect(rows(menu(), "Area")).toEqual(first8);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "Filter" })).toBeNull();
  });

  it("can be worked with the keyboard alone", async () => {
    const user = userEvent.setup();
    render(<Harness tasks={areaTasks(9)} />);
    await openFilterMenu(user);
    const area = header(menu(), "Area");
    while (document.activeElement !== area) await user.tab();
    await user.keyboard("{Enter}");
    await user.tab();
    expect(within(menu()).getByRole("searchbox", { name: "Search areas" })).toHaveFocus();
    await user.tab();
    await user.keyboard(" ");
    expect(box(menu(), "a01")).toBeChecked();
    const showAll = within(menu()).getByRole("button", { name: "Show all 9" });
    while (document.activeElement !== showAll) await user.tab();
    await user.keyboard("{Enter}");
    expect(rows(menu(), "Area")).toHaveLength(9);
  });
});
