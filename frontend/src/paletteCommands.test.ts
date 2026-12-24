import { describe, it, expect, vi } from "vitest";
import {
  buildPaletteCommands,
  searchPaletteCommands,
  type PaletteCommandContext,
} from "./paletteCommands.js";
import type { DockUnavailableReason } from "./lib/dockAvailability.js";
import { makeSession } from "./test/fixtures.js";

function ctx(over: Partial<PaletteCommandContext> = {}) {
  const open = {
    github: vi.fn(),
    agentRules: vi.fn(),
    fileEditor: vi.fn(),
    externalFile: vi.fn(),
    projectBriefing: vi.fn(),
    projectSetup: vi.fn(),
    dockConfig: vi.fn(),
    skills: vi.fn(),
    browser: vi.fn(),
    browserUrl: vi.fn(),
    settingsSection: vi.fn(),
    blankBrowser: vi.fn(),
    newWorkspace: vi.fn(),
    goToPr: vi.fn(),
    openSessionOnBranch: vi.fn(),
    queueIssue: vi.fn(),
    prune: vi.fn(),
  };
  const context: PaletteCommandContext = {
    projectId: 5,
    projectName: "mullion",
    favoriteUrls: [],
    open,
    // The Dock can be shown unless the test says otherwise.
    dockUnavailable: null,
    ...over,
  };
  return { context, open };
}

const titles = (
  placement: "top" | "project" | "search",
  c: ReturnType<typeof buildPaletteCommands>,
) => c.filter((x) => x.placement === placement).map((x) => x.title);

describe("buildPaletteCommands", () => {
  it("offers each saved task view as a row that opens the board with it", () => {
    const { context } = ctx({ taskViews: [{ id: "v1", name: "Docs" }] });
    const taskView = vi.fn();
    const commands = buildPaletteCommands({
      ...context,
      open: { ...context.open, tasks: vi.fn(), taskView },
    });
    const row = commands.find((c) => c.title === "Tasks: Docs");
    expect(row?.placement).toBe("search");
    row?.run();
    expect(taskView).toHaveBeenCalledWith("v1");
  });

  it("lists each placement in title order, with setup entries under the Project drill-in", () => {
    const commands = buildPaletteCommands(ctx().context);

    expect(titles("top", commands)).toEqual(["New workspace", "Browser", "Project: mullion"]);
    expect(titles("project", commands)).toEqual([
      "Agent Rules",
      "Dock",
      "Edit project files",
      "Mullion Briefing",
      "Open file by path",
      "Scaffold Mullion",
      "Skills",
    ]);
    expect(commands.filter((c) => c.drillIn).map((c) => c.id)).toEqual(["project"]);
  });

  it("offers New session… as a top command wired to its opener", () => {
    const { context } = ctx();
    const newSession = vi.fn();
    const commands = buildPaletteCommands({
      ...context,
      open: { ...context.open, newSession },
    });
    const command = commands.find((c) => c.id === "new-session")!;

    expect(command.placement).toBe("top");
    expect(command.title).toBe("New session…");
    expect(command.subtitle).toBe("Choose an agent, shell or script");
    command.run();
    expect(newSession).toHaveBeenCalledTimes(1);
  });

  // The order is declared (Create, then Go to), not the title order.
  it("lists the default rows in the declared order", () => {
    const { context } = ctx();
    const commands = buildPaletteCommands({
      ...context,
      open: { ...context.open, newSession: vi.fn() },
    });

    expect(commands.filter((c) => c.placement === "top").map((c) => c.id)).toEqual([
      "new-session",
      "new-workspace",
      "browser",
      "project",
    ]);
  });

  // No tier input exists any more, so the list cannot differ by tier.
  it("lists exactly the default rows, with every opener wired", () => {
    {
      const { context } = ctx();
      const commands = buildPaletteCommands({
        ...context,
        open: {
          ...context.open,
          newSession: vi.fn(),
          tasks: vi.fn(),
          settings: vi.fn(),
          devices: vi.fn(),
          hosts: vi.fn(),
          toggleRightSidebar: vi.fn(),
        },
      });
      expect(commands.filter((c) => c.placement === "top").map((c) => c.title)).toEqual([
        "New session…",
        "New workspace",
        "Task board",
        "Browser",
        "Project: mullion",
        "Settings",
      ]);
    }
  });

  it("Browser opens the agent's browser for the active session, else the preview targets", () => {
    const { context, open } = ctx();
    const session = makeSession({ id: 1 });
    const agentBrowser = vi.fn();
    const withAgent = {
      ...context,
      activeSession: session,
      open: { ...context.open, agentBrowser },
    };
    buildPaletteCommands(withAgent)
      .find((c) => c.id === "browser")!
      .run();
    expect(agentBrowser).toHaveBeenCalledWith(session);
    expect(open.browser).not.toHaveBeenCalled();

    // Server browser feature off: the project's preview targets.
    buildPaletteCommands({ ...withAgent, browserFeature: false })
      .find((c) => c.id === "browser")!
      .run();
    expect(open.browser).toHaveBeenCalledWith(5);
    expect(agentBrowser).toHaveBeenCalledTimes(1);
    // No active session: same.
    buildPaletteCommands(context)
      .find((c) => c.id === "browser")!
      .run();
    expect(open.browser).toHaveBeenCalledTimes(2);
  });

  it("keeps GitHub and the specific browser rows findable by typing, not listed", () => {
    const { context } = ctx();
    const commands = buildPaletteCommands({
      ...context,
      favoriteUrls: [{ id: 1, url: "http://localhost:3000", label: "Docs" }],
      activeSession: makeSession({ id: 1 }),
      open: { ...context.open, agentBrowser: vi.fn() },
    });
    const byId = Object.fromEntries(commands.map((c) => [c.id, c]));
    for (const id of ["github", "preview", "url-1", "blank-browser", "agent-browser"])
      expect(byId[id].placement).toBe("search");
    expect(searchPaletteCommands(commands, "github").map((c) => c.id)).toContain("github");
    const found = searchPaletteCommands(commands, "browser").map((c) => c.id);
    expect(found).toEqual(
      expect.arrayContaining(["preview", "blank-browser", "agent-browser", "browser"]),
    );
  });

  it("omits New session… when no opener is given", () => {
    const commands = buildPaletteCommands(ctx().context);

    expect(commands.some((c) => c.id === "new-session")).toBe(false);
  });

  it("wires each command to its opener with the project id", () => {
    const { context, open } = ctx();
    const byId = Object.fromEntries(buildPaletteCommands(context).map((c) => [c.id, c]));

    byId["github"].run();
    byId["agent-rules"].run();
    byId["project-briefing"].run();
    byId["project-setup"].run();
    byId["dock-config"].run();
    byId["skills"].run();
    byId["file-editor"].run();
    byId["external-file"].run();
    byId["preview"].run();
    byId["settings-github"].run();
    byId["blank-browser"].run();

    for (const key of [
      "github",
      "agentRules",
      "projectBriefing",
      "projectSetup",
      "dockConfig",
      "skills",
      "fileEditor",
      "externalFile",
      "browser",
    ] as const) {
      expect(open[key]).toHaveBeenCalledWith(5);
    }
    expect(open.settingsSection).toHaveBeenCalledWith("github");
    expect(open.blankBrowser).toHaveBeenCalledWith();
  });

  it("adds a top-level row per favorited URL that opens it", () => {
    const { context, open } = ctx({
      favoriteUrls: [{ id: 1, url: "http://localhost:3000", label: "App" }],
    });
    const url = buildPaletteCommands(context).find((c) => c.id === "url-1")!;

    expect(url.title).toBe("Open browser: App");
    expect(url.subtitle).toBe("http://localhost:3000");
    url.run();
    expect(open.browserUrl).toHaveBeenCalledWith(5, "http://localhost:3000", "App");
  });

  it("falls back to 'this project' when the name is unknown", () => {
    const commands = buildPaletteCommands(ctx({ projectName: null }).context);
    expect(commands.find((c) => c.id === "project")!.title).toBe("Project: this project");
  });

  it("offers only the project-independent entries when there is no project", () => {
    const commands = buildPaletteCommands(ctx({ projectId: null, projectName: null }).context);
    expect(commands.map((c) => c.id)).toEqual([
      "new-workspace",
      "settings-github",
      "blank-browser",
      "settings-review-relay",
      "settings-runway",
    ]);
  });

  it("offers Toggle right sidebar only when an opener is provided", () => {
    const { context } = ctx();
    expect(buildPaletteCommands(context).some((c) => c.id === "toggle-right-sidebar")).toBe(false);

    const toggle = vi.fn();
    const withToggle = buildPaletteCommands({
      ...context,
      open: { ...context.open, toggleRightSidebar: toggle },
    });
    const command = withToggle.find((c) => c.id === "toggle-right-sidebar")!;
    expect(command.placement).toBe("search");
    command.run();
    expect(toggle).toHaveBeenCalledTimes(1);
    // Project-independent: still offered with no project.
    const noProject = buildPaletteCommands({
      ...context,
      projectId: null,
      open: { ...context.open, toggleRightSidebar: toggle },
    });
    expect(noProject.map((c) => c.id)).toContain("toggle-right-sidebar");
  });

  it("flags only the commands whose openers take focus (#1884)", () => {
    // CommandPalette derives its suppress-restore set from `movesFocus`.
    // These openers move focus; other commands let the trap restore it.
    const ids = buildPaletteCommands(ctx().context)
      .filter((c) => c.movesFocus)
      .map((c) => c.id);
    expect(ids).toEqual([
      "browser",
      "settings-github",
      "blank-browser",
      "preview",
      "external-file",
      "settings-review-relay",
      "settings-runway",
    ]);
    const { context } = ctx();
    const wired = buildPaletteCommands({
      ...context,
      open: { ...context.open, settings: vi.fn(), devices: vi.fn(), hosts: vi.fn() },
    });
    for (const id of ["settings", "devices", "hosts"]) {
      expect(wired.find((command) => command.id === id)?.movesFocus).toBe(true);
    }
  });

  it("offers the active session's Agent Browser only when wired and a session is active (#3215)", () => {
    const { context } = ctx();
    const agentBrowser = vi.fn();
    const session = makeSession({ id: 9, projectId: 5, name: "hotfix", nameLocked: true });
    expect(
      buildPaletteCommands({ ...context, activeSession: session }).some(
        (c) => c.id === "agent-browser",
      ),
    ).toBe(false);
    expect(
      buildPaletteCommands({ ...context, open: { ...context.open, agentBrowser } }).some(
        (c) => c.id === "agent-browser",
      ),
    ).toBe(false);

    const command = buildPaletteCommands({
      ...context,
      activeSession: session,
      open: { ...context.open, agentBrowser },
    }).find((c) => c.id === "agent-browser")!;
    expect(command.title).toBe("Open browser: agent's browser · hotfix");
    command.run();
    expect(agentBrowser).toHaveBeenCalledWith(session);
  });

  it("names the session in the Agent Browser and timeline rows by its pane title", () => {
    const { context } = ctx();
    const session = makeSession({ id: 9, projectId: 5, name: "hotfix", lastTitle: "vim" });
    const byId = Object.fromEntries(
      buildPaletteCommands({
        ...context,
        activeSession: session,
        open: { ...context.open, agentBrowser: vi.fn(), timeline: vi.fn() },
      }).map((c) => [c.id, c]),
    );
    expect(byId["agent-browser"].title).toBe("Open browser: agent's browser · vim");
    expect(byId["session-timeline"].subtitle).toBe("vim");
  });

  it("labels every embedded-browser entry as a preview (#3215)", () => {
    const commands = buildPaletteCommands(
      ctx({ favoriteUrls: [{ id: 1, url: "http://localhost:3000", label: "App" }] }).context,
    );
    const byId = Object.fromEntries(commands.map((c) => [c.id, c.title]));
    expect(byId["preview"]).toBe("Open browser: preview…");
    expect(byId["blank-browser"]).toBe("Open browser: blank preview");
    expect(byId["url-1"]).toBe("Open browser: App");
  });

  it("the drill-in row's run is a harmless no-op (the palette handles it)", () => {
    const drill = buildPaletteCommands(ctx().context).find((c) => c.drillIn)!;
    expect(() => drill.run()).not.toThrow();
  });

  it("offers Devices, Hosts, Settings, the task board, and the active session's timeline only when wired", () => {
    const { context, open } = ctx();
    const bare = buildPaletteCommands(context);
    for (const id of ["task-board", "devices", "hosts", "settings", "session-timeline"]) {
      expect(bare.some((c) => c.id === id)).toBe(false);
    }
    const create = bare.find((c) => c.id === "new-workspace")!;
    expect(create.prompt).toBe("workspace-name");
    expect(create.placement).toBe("top");
    create.run();
    expect(open.newWorkspace).toHaveBeenCalledTimes(1);

    const tasks = vi.fn();
    const devices = vi.fn();
    const hosts = vi.fn();
    const settings = vi.fn();
    const timeline = vi.fn();
    const session = makeSession({ id: 9, projectId: 5, name: "hotfix" });
    const wired = buildPaletteCommands({
      ...context,
      activeSession: session,
      open: { ...context.open, tasks, devices, hosts, settings, timeline },
    });
    const byId = Object.fromEntries(wired.map((c) => [c.id, c]));

    byId["task-board"].run();
    byId["devices"].run();
    byId["hosts"].run();
    byId["settings"].run();
    byId["session-timeline"].run();

    expect(tasks).toHaveBeenCalledTimes(1);
    expect(devices).toHaveBeenCalledTimes(1);
    expect(hosts).toHaveBeenCalledTimes(1);
    expect(settings).toHaveBeenCalledTimes(1);
    expect(timeline).toHaveBeenCalledWith(session);
    expect(byId["devices"].subtitle).toBe("Settings → Devices");
    expect(byId["hosts"].subtitle).toBe("Settings → Hosts");
    expect(byId["settings"].title).toBe("Settings");
    expect(byId["session-timeline"].subtitle).toBe("hotfix");

    const noSession = buildPaletteCommands({
      ...context,
      open: { ...context.open, timeline },
    });
    expect(noSession.some((c) => c.id === "session-timeline")).toBe(false);

    expect(titles("top", wired)).toEqual([
      "New workspace",
      "Task board",
      "Browser",
      "Project: mullion",
      "Settings",
    ]);
  });
});

describe("searchPaletteCommands", () => {
  const commands = buildPaletteCommands(ctx().context);
  const ids = (q: string) => searchPaletteCommands(commands, q).map((c) => c.id);

  it("returns nothing for a blank or whitespace query", () => {
    expect(ids("")).toEqual([]);
    expect(ids("   ")).toEqual([]);
  });

  it("matches title, keyword, and the 'Project <title>' breadcrumb, case-insensitively", () => {
    expect(ids("SKILLS")).toEqual(["skills"]);
    expect(ids("monitors")).toEqual(["dock-config"]);
    expect(ids("project skills")).toEqual(["skills"]);
  });

  it("never returns the drill-in row", () => {
    expect(ids("mullion")).not.toContain("project");
  });

  it("does not match on subtitles", () => {
    // "CLAUDE.md" appears only in Agent Rules' subtitle.
    expect(ids("claude")).toEqual([]);
  });
});

// Issue #1881 — the Dock is hidden on touch-only and phone-tier devices, but
// the palette still offered its Dock command with no word about it: a tablet
// user ran a command that configures a panel they cannot see, and got no
// explanation.
describe("the Dock command's availability (issue #1881)", () => {
  const dock = (dockUnavailable: DockUnavailableReason | null) =>
    buildPaletteCommands(ctx({ dockUnavailable }).context).find((c) => c.id === "dock-config")!;

  it("carries no availability where the Dock can be shown", () => {
    expect(dock(null).availability).toBeUndefined();
    expect(dock(null).subtitle).toBe("Edit this project's dock monitors");
  });

  it("says why the Dock is unavailable where it cannot be shown", () => {
    expect(dock("coarse-pointer").availability).toEqual({
      label: "Not shown here",
      reason: "the Dock is hidden while touch is the primary pointer",
    });
    expect(dock("phone-tier").availability).toEqual({
      label: "Not shown here",
      reason: "the Dock is hidden on the phone layout",
    });
  });

  it("keeps the reason out of the subtitle, which is ellipsized", () => {
    // The row's subtitle is `nowrap` + `text-overflow: ellipsis`: a reason
    // in there is cut off mid-word on a phone-width palette. The reason
    // rides in the row's own availability slot instead.
    expect(dock("coarse-pointer").subtitle).toBe("Edit this project's dock monitors");
  });

  it("keeps the command, and its keywords, on both sides", () => {
    // The command edits the project's `.crs/dock.json`, which applies
    // wherever the Dock IS shown — so it is not withdrawn, only explained.
    expect(dock("coarse-pointer").id).toBe("dock-config");
    expect(dock("coarse-pointer").keywords).toContain("dock");
  });
});

function sidebarCtx(over: Partial<PaletteCommandContext> = {}) {
  const r = ctx(over);
  r.context.open.toggleRightSidebar = vi.fn();
  return r;
}

describe("git / GitHub deep-link commands", () => {
  it("finds Prune merged branches through search and runs it for the project", () => {
    const { context, open } = sidebarCtx();
    const commands = buildPaletteCommands(context);
    const prune = commands.find((c) => c.id === "prune-merged")!;
    expect(prune.placement).toBe("search");
    prune.run();
    expect(open.prune).toHaveBeenCalledWith(5);
  });

  it("finds Go to PR rows by number or title, but never lists them on an empty query", () => {
    const { context, open } = sidebarCtx({
      prs: [
        { number: 42, title: "Fix the thing" },
        { number: 7, title: "Other" },
      ],
    });
    const commands = buildPaletteCommands(context);
    expect(titles("top", commands).some((t) => t.startsWith("Go to PR"))).toBe(false);

    const hits = searchPaletteCommands(commands, "pr 42");
    expect(hits.map((c) => c.id)).toEqual(["go-to-pr-42"]);
    hits[0].run();
    expect(open.goToPr).toHaveBeenCalledWith(5, 42);
    expect(searchPaletteCommands(commands, "other").map((c) => c.id)).toEqual(["go-to-pr-7"]);
  });

  it("finds Open session on branch rows by branch name", () => {
    const { context, open } = sidebarCtx({ branches: ["main", "feat/login"] });
    const hits = searchPaletteCommands(buildPaletteCommands(context), "login");
    expect(hits.map((c) => c.title)).toEqual(["Open session on branch feat/login"]);
    hits[0].run();
    expect(open.openSessionOnBranch).toHaveBeenCalledWith(5, "feat/login");
  });

  it("builds a Queue issue row from a typed number", () => {
    const { context, open } = sidebarCtx();
    const commands = buildPaletteCommands(context);
    const hits = searchPaletteCommands(commands, "queue #12");
    expect(hits.map((c) => c.title)).toEqual(["Queue issue #12 for Task Master"]);
    hits[0].run();
    expect(open.queueIssue).toHaveBeenCalledWith(5, 12);
    // The template itself is never a result, and a bare "queue" matches nothing.
    expect(searchPaletteCommands(commands, "queue")).toEqual([]);
  });

  it("omits the sidebar deep links where there is no right sidebar (phone)", () => {
    const { context } = sidebarCtx({ prs: [{ number: 1, title: "x" }] });
    context.open.toggleRightSidebar = undefined;
    const ids = buildPaletteCommands(context).map((c) => c.id);
    expect(ids).not.toContain("prune-merged");
    expect(ids).not.toContain("go-to-pr-1");
  });
});

describe("command placement", () => {
  it("keeps only the default rows listed, and the rest search-only", () => {
    {
      const { context } = ctx();
      const commands = buildPaletteCommands({
        ...context,
        activeSession: makeSession({ id: 1 }),
        open: {
          ...context.open,
          settings: vi.fn(),
          devices: vi.fn(),
          hosts: vi.fn(),
          toggleRightSidebar: vi.fn(),
          timeline: vi.fn(),
        },
      });
      const byId = Object.fromEntries(commands.map((command) => [command.id, command]));
      expect(byId.settings.placement).toBe("top");
      for (const id of [
        "devices",
        "hosts",
        "toggle-right-sidebar",
        "prune-merged",
        "session-timeline",
        "blank-browser",
      ])
        expect(byId[id].placement).toBe("search");
      expect(byId.git).toBeUndefined();
    }
  });
  it.each([null, "phone-tier", "coarse-pointer"] as const)(
    "keeps Preview search-only whatever the Dock availability %s",
    (dockUnavailable) => {
      const commands = buildPaletteCommands(ctx({ dockUnavailable }).context);
      expect(commands.find((command) => command.id === "preview")?.placement).toBe("search");
    },
  );
});

describe("buildPaletteCommands — workspace pin (#3537)", () => {
  it("offers Pin to this workspace under the project drill-in and runs the toggle", () => {
    const { context } = ctx({ workspacePinned: false });
    const toggleWorkspacePin = vi.fn();
    const commands = buildPaletteCommands({
      ...context,
      open: { ...context.open, toggleWorkspacePin },
    });
    const pin = commands.find((c) => c.id === "workspace-pin")!;
    expect(pin.title).toBe("Pin to this workspace");
    expect(pin.placement).toBe("project");
    pin.run();
    expect(toggleWorkspacePin).toHaveBeenCalledWith(5);
  });

  it("reads Unpin when the project is already pinned", () => {
    const { context } = ctx({ workspacePinned: true });
    const commands = buildPaletteCommands({
      ...context,
      open: { ...context.open, toggleWorkspacePin: vi.fn() },
    });
    expect(commands.find((c) => c.id === "workspace-pin")?.title).toBe("Unpin from this workspace");
  });

  it("leaves the command out without a scoped workspace or an opener", () => {
    const unscoped = ctx({ workspacePinned: null }).context;
    expect(
      buildPaletteCommands({
        ...unscoped,
        open: { ...unscoped.open, toggleWorkspacePin: vi.fn() },
      }).some((c) => c.id === "workspace-pin"),
    ).toBe(false);
    expect(
      buildPaletteCommands(ctx({ workspacePinned: false }).context).some(
        (c) => c.id === "workspace-pin",
      ),
    ).toBe(false);
  });
});
