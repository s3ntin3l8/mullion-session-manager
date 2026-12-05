// @vitest-environment jsdom
// The pure derivations over panels, sessions and child sessions (ids,
// deep links, tiling predicates, auto-open planning, escape handling).
// Split out of panelUtils.test.ts (#3699).
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  staleProjectPanelIds,
  filePanelId,
  hasTiledPanels,
  isTiledGroup,
  isTiledPanel,
  tiledColumnCount,
  maximizeIfTiled,
  focusPanelForTier,
  attentionTransitionPanelIds,
  newChildSessionIds,
  childPanelPosition,
  childWantsAutoOpen,
  freshHintedChildIds,
  planAutoOpenChildren,
  shouldAutoOpenChildPanels,
  extractSessionIds,
  findSessionWorkspaces,
  buildSessionWorkspaceIndex,
  canLaunchTerminal,
  resolveActiveProjectId,
  parseDeepLinkSessionId,
  parseDeepLinkTaskId,
  handleGlobalEscape,
  shouldShowCodexHookTrustBanner,
  sessionIdFromPanelId,
  workspaceProjectIdsFromPanels,
  openTerminalSessionIds,
} from "./panelUtils.js";
import { DEFAULT_SETTINGS } from "./api/index.js";
import { makeWorkspace } from "./test/fixtures.js";
import {
  mockPanel,
  mockGroup,
  mockDockviewApi,
  EXISTING_SESSION,
  SESSION_NO_PROJECT,
} from "./test/panelUtilsFixtures.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

// Phase 6 (6.5/#218) — extractSessionIds now also matches SessionTimeline's
// widened `sessionIds` array param, alongside every other panel type's
// plain `sessionId` field, so a timeline panel still counts toward
// findSessionWorkspace's cross-workspace lookup.
describe("extractSessionIds", () => {
  it("collects a plain sessionId field (terminal/browserPane panels)", () => {
    expect(extractSessionIds({ views: [{ params: { sessionId: 7 } }] })).toEqual(new Set([7]));
  });

  it("collects every entry of a sessionIds array field (timeline panels)", () => {
    expect(extractSessionIds({ views: [{ params: { sessionIds: [3, 4] } }] })).toEqual(
      new Set([3, 4]),
    );
  });

  it("merges both shapes across a mixed layout", () => {
    expect(
      extractSessionIds({
        views: [{ params: { sessionId: 1 } }, { params: { sessionIds: [2, 3] } }],
      }),
    ).toEqual(new Set([1, 2, 3]));
  });

  it("returns an empty set for a null layout", () => {
    expect(extractSessionIds(null)).toEqual(new Set());
  });
});

// Issue #1877 — this is the Dock's grouping rule (App.tsx hands the result
// to <Dock workspaceProjectIds> and to the sidebar). A second copy of the
// loop would let the two trees disagree about which projects are in the
// workspace.
describe("workspaceProjectIdsFromPanels", () => {
  const sessions = [
    { id: 10, projectId: 1 },
    { id: 11, projectId: 2 },
    { id: 12, projectId: 1 },
  ];

  it("lists each project once, in the order its first panel was seen", () => {
    expect(
      workspaceProjectIdsFromPanels(
        [
          { params: { sessionId: 11 } },
          { params: { sessionId: 10 } },
          { params: { sessionId: 12 } },
        ],
        sessions,
      ),
    ).toEqual([2, 1]);
  });

  it("counts a panel that is not tiled — a floating peek still puts its project in the workspace", () => {
    // The function does not read location at all. App passes every panel,
    // including floats; the phone switcher's tiled-only list is a different
    // question, and this rule must not grow that filter.
    expect(workspaceProjectIdsFromPanels([{ params: { sessionId: 10 } }], sessions)).toEqual([1]);
  });

  it("skips panels with no session and sessions the dashboard does not know", () => {
    expect(
      workspaceProjectIdsFromPanels(
        [
          { params: {} },
          {},
          { params: { sessionId: "nope" } },
          { params: { sessionId: 99 } },
          { params: { sessionId: 11 } },
        ],
        sessions,
      ),
    ).toEqual([2]);
  });
});

// Issue #1877 — the marker on a sidebar row. Only a terminal pane
// (`session-<id>`) counts: that is the panel onOpenSession focuses.
// timeline- and browserPane- are different panels.
describe("openTerminalSessionIds", () => {
  it("collects terminal pane ids and ignores other session-scoped panels", () => {
    expect(
      openTerminalSessionIds([
        { id: "session-4" },
        { id: "timeline-4" },
        { id: "browserPane-9" },
        { id: "session-4" },
        { id: "github-1" },
        { id: "session-7" },
      ]),
    ).toEqual([4, 7]);
  });
});

// Issue #1883 — a session can be tiled into MORE THAN ONE workspace's saved
// layout, so the old single-match lookup could not answer "which workspace
// is this session in?" at all: it returned whichever workspace came first in
// the array (the server's own row order), which is a coin flip the user
// could neither predict nor influence. This returns EVERY claimant, so the
// caller can state which one it means.
describe("findSessionWorkspaces", () => {
  const claiming = (id: number, sessionId: number) =>
    makeWorkspace({ id, layout: { sessionId } as Record<string, unknown> });

  // The claimants' order is not part of the contract, so every assertion
  // compares sorted ids. See the order note below.
  const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);

  it("returns every workspace whose saved layout claims the session", () => {
    const workspaces = [
      makeWorkspace({ id: 1, layout: null }),
      claiming(2, 7),
      makeWorkspace({ id: 3, layout: { sessionId: 9 } as Record<string, unknown> }),
      claiming(4, 7),
    ];
    expect(sorted(findSessionWorkspaces(7, workspaces))).toEqual([2, 4]);
  });

  it("returns an empty array when no workspace claims the session", () => {
    const workspaces = [makeWorkspace({ id: 1, layout: null }), claiming(2, 9)];
    expect(findSessionWorkspaces(7, workspaces)).toEqual([]);
  });

  // The ORDER of the claimants is deliberately not asserted. Order is exactly
  // what this issue calls arbitrary — the whole point is that no caller may
  // depend on it — so a test that pinned an order would make a future
  // `ORDER BY` on the server look like a regression. Membership is the
  // contract; the order is not.
  it("returns every claimant regardless of the workspaces' order", () => {
    const workspaces = [claiming(9, 7), claiming(3, 7), claiming(5, 7)];
    expect(sorted(findSessionWorkspaces(7, workspaces))).toEqual([3, 5, 9]);
  });

  it("matches a timeline panel's sessionIds array too, not just a plain sessionId", () => {
    const workspaces = [
      makeWorkspace({
        id: 4,
        layout: { views: [{ params: { sessionIds: [7, 8] } }] } as Record<string, unknown>,
      }),
    ];
    expect(findSessionWorkspaces(7, workspaces)).toEqual([4]);
  });
});

// Issue #1882 — the picker asks "which workspaces claim this session" for
// every session it lists. The index answers it for all of them in one pass
// over the layouts, which is what the picker uses; this wrapper is the
// single-session form.
describe("buildSessionWorkspaceIndex", () => {
  const claiming = (id: number, sessionId: number) =>
    makeWorkspace({ id, layout: { sessionId } as Record<string, unknown> });

  it("maps each session to every workspace whose layout holds it", () => {
    const index = buildSessionWorkspaceIndex([claiming(1, 7), claiming(2, 7), claiming(3, 8)]);
    expect([...(index.get(7) ?? [])].sort((a, b) => a - b)).toEqual([1, 2]);
    expect(index.get(8)).toEqual([3]);
  });

  it("has no entry for a session no workspace holds", () => {
    const index = buildSessionWorkspaceIndex([claiming(1, 7)]);
    expect(index.get(99)).toBeUndefined();
  });

  it("agrees with the single-session wrapper", () => {
    const workspaces = [claiming(1, 7), claiming(2, 7)];
    const index = buildSessionWorkspaceIndex(workspaces);
    expect(index.get(7)).toEqual(findSessionWorkspaces(7, workspaces));
  });
});

describe("parseDeepLinkTaskId (#2149)", () => {
  it("parses a valid positive integer", () => {
    expect(parseDeepLinkTaskId("?task=42")).toBe(42);
  });

  it("rejects absent, non-decimal and zero values, and ignores ?session=", () => {
    expect(parseDeepLinkTaskId("")).toBeNull();
    expect(parseDeepLinkTaskId("?task=0x2A")).toBeNull();
    expect(parseDeepLinkTaskId("?task=0")).toBeNull();
    expect(parseDeepLinkTaskId("?session=5")).toBeNull();
  });
});

describe("parseDeepLinkSessionId (issue #95 prerequisite)", () => {
  it("parses a valid positive integer", () => {
    expect(parseDeepLinkSessionId("?session=42")).toBe(42);
  });

  it("returns null when the param is absent", () => {
    expect(parseDeepLinkSessionId("")).toBeNull();
    expect(parseDeepLinkSessionId("?other=1")).toBeNull();
  });

  it("returns null for a non-numeric value", () => {
    expect(parseDeepLinkSessionId("?session=abc")).toBeNull();
  });

  it("returns null for an empty value", () => {
    expect(parseDeepLinkSessionId("?session=")).toBeNull();
  });

  it("returns null for zero or a negative id", () => {
    expect(parseDeepLinkSessionId("?session=0")).toBeNull();
    expect(parseDeepLinkSessionId("?session=-1")).toBeNull();
  });

  it("returns null for a non-integer value", () => {
    expect(parseDeepLinkSessionId("?session=3.5")).toBeNull();
  });

  it("reads the param out of a query string with other params present", () => {
    expect(parseDeepLinkSessionId("?foo=bar&session=9&baz=1")).toBe(9);
  });

  it("rejects non-decimal numeric grammars Number() would otherwise accept", () => {
    expect(parseDeepLinkSessionId("?session=0x2A")).toBeNull();
    expect(parseDeepLinkSessionId("?session=0o52")).toBeNull();
    expect(parseDeepLinkSessionId("?session=0b101010")).toBeNull();
    expect(parseDeepLinkSessionId("?session=1e2")).toBeNull();
  });

  it("rejects a digit string too long to round-trip through Number() exactly", () => {
    // 2^53 + 1 stringified — passes the decimal-only regex but Number()
    // would silently round it, so isSafeInteger must reject it.
    expect(parseDeepLinkSessionId("?session=90071992547409921")).toBeNull();
    // Comfortably within Number.MAX_SAFE_INTEGER still parses normally.
    expect(parseDeepLinkSessionId("?session=9007199254740991")).toBe(9007199254740991);
  });
});

describe("isTiledPanel", () => {
  it("is true for a tiled panel", () => {
    expect(isTiledPanel(mockPanel("session-1", "grid")!)).toBe(true);
  });

  it("is false for a floating panel", () => {
    expect(isTiledPanel(mockPanel("session-1", "floating")!)).toBe(false);
  });
});

describe("tablet pane-cap notice (issue #1555)", () => {
  const grid = (id: string, groupId: string) => mockPanel(id, "grid", { group: { id: groupId } })!;
  const floating = (id: string) => mockPanel(id, "floating", { group: { id: "float" } })!;

  it("counts tiled groups, not panels or floats", () => {
    expect(
      tiledColumnCount([grid("a", "g1"), grid("b", "g1"), grid("c", "g2"), floating("d")]),
    ).toBe(2);
  });
});

describe("hasTiledPanels", () => {
  it("is false for an empty workspace", () => {
    const api = mockDockviewApi();
    expect(hasTiledPanels(api)).toBe(false);
  });

  it("is false when the only panel is floating", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {}, floating: true });
    expect(hasTiledPanels(api)).toBe(false);
  });

  it("is true once a tiled panel exists", () => {
    const api = mockDockviewApi();
    api.addPanel({ id: "session-1", component: "terminal", params: {} });
    expect(hasTiledPanels(api)).toBe(true);
  });
});

describe("isTiledGroup", () => {
  it("is true for a tiled group", () => {
    expect(isTiledGroup(mockGroup("group-1", "grid"))).toBe(true);
  });

  it("is false for a floating group", () => {
    expect(isTiledGroup(mockGroup("group-1", "floating"))).toBe(false);
  });

  // Bug fix (independent review) — this is the exact scenario that broke
  // the old `group.panels`-based implementation: `DockviewComponent.
  // _doAddPanel` fires `onDidAddGroup` immediately after group creation, but
  // strictly before any panel is attached to it, so `group.panels` is
  // reliably `[]` at that moment for every new group. Reading the group's
  // own `api.location.type` (verified against dockview-core's
  // `DockviewGroupPanelApiImpl` — the group is the source of truth, a
  // panel's own `location` just proxies it back) gives the correct answer
  // even with zero panels attached yet. mockGroup deliberately carries no
  // `panels` field at all (see its own comment), so this test only passes
  // against the group-location-based implementation.
  it("is correct even before any panel has been attached to the group", () => {
    const freshlyCreatedTiledGroup = mockGroup("group-1", "grid");
    const freshlyCreatedFloatingGroup = mockGroup("group-2", "floating");

    expect(isTiledGroup(freshlyCreatedTiledGroup)).toBe(true);
    expect(isTiledGroup(freshlyCreatedFloatingGroup)).toBe(false);
  });
});

describe("maximizeIfTiled", () => {
  it("maximizes a tiled panel", () => {
    const api = mockDockviewApi();
    const panel = mockPanel("session-1", "grid");

    maximizeIfTiled(api, panel);

    expect(api.maximizeGroup).toHaveBeenCalledWith(panel);
  });

  it("does not maximize, and does not throw, for a floating panel", () => {
    const api = mockDockviewApi();
    const panel = mockPanel("session-1", "floating");

    expect(() => maximizeIfTiled(api, panel)).not.toThrow();

    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });

  it("no-ops on an undefined panel", () => {
    const api = mockDockviewApi();

    expect(() => maximizeIfTiled(api, undefined)).not.toThrow();

    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });
});

describe("focusPanelForTier", () => {
  it("activates and maximizes a tiled panel on phone", () => {
    const api = mockDockviewApi();
    const panel = mockPanel("session-1", "grid")!;

    focusPanelForTier(api, panel, "phone");

    expect(panel.api.setActive).toHaveBeenCalled();
    expect(api.maximizeGroup).toHaveBeenCalledWith(panel);
  });

  it("only activates on tablet and desktop — never maximizes", () => {
    for (const tier of ["tablet", "desktop"] as const) {
      const api = mockDockviewApi();
      const panel = mockPanel("session-1", "grid")!;

      focusPanelForTier(api, panel, tier);

      expect(panel.api.setActive).toHaveBeenCalled();
      expect(api.maximizeGroup).not.toHaveBeenCalled();
    }
  });

  it("does not maximize (or throw for) a floating panel on phone", () => {
    const api = mockDockviewApi();
    const panel = mockPanel("session-1", "floating")!;

    expect(() => focusPanelForTier(api, panel, "phone")).not.toThrow();

    expect(panel.api.setActive).toHaveBeenCalled();
    expect(api.maximizeGroup).not.toHaveBeenCalled();
  });
});

describe("attentionTransitionPanelIds (#98 item 4 — auto-focus on attention)", () => {
  // App.tsx's effect gates the whole feature on this before even calling
  // attentionTransitionPanelIds — asserting the actual default here (rather
  // than assuming) is the "off by default" half of this feature's test
  // coverage; the transition-detection tests below are the "properly
  // gated" half.
  it("defaults to off", () => {
    expect(DEFAULT_SETTINGS.notifications.autoFocusOnAttention).toBe(false);
  });

  it("returns a panel id for a session newly in attention", () => {
    const sessions = [{ id: 1, attention: true }];
    expect(attentionTransitionPanelIds(sessions, new Set())).toEqual(["session-1"]);
  });

  it("excludes a session already attention on the previous tick — fires once per transition, not every tick", () => {
    const sessions = [{ id: 1, attention: true }];
    expect(attentionTransitionPanelIds(sessions, new Set([1]))).toEqual([]);
  });

  it("excludes sessions that aren't currently in attention", () => {
    const sessions = [
      { id: 1, attention: false },
      { id: 2, attention: false },
    ];
    expect(attentionTransitionPanelIds(sessions, new Set())).toEqual([]);
  });

  it("handles a mix — new transition, already-seen, and never-attention — independently", () => {
    const sessions = [
      { id: 1, attention: true }, // new transition
      { id: 2, attention: true }, // already seen last tick
      { id: 3, attention: false }, // never attention
    ];
    expect(attentionTransitionPanelIds(sessions, new Set([2]))).toEqual(["session-1"]);
  });
});

// Phase 5 (Track B, issue #194 5.4).
describe("newChildSessionIds", () => {
  it("defaults to off", () => {
    expect(DEFAULT_SETTINGS.sessions.autoOpenChildPanels).toBe(false);
  });

  it("returns a newly-appeared live child", () => {
    const sessions = [{ id: 2, parentSessionId: 1, status: "active" as const }];
    expect(newChildSessionIds(sessions, new Set())).toEqual([2]);
  });

  it("excludes a child already seen on the previous tick", () => {
    const sessions = [{ id: 2, parentSessionId: 1, status: "active" as const }];
    expect(newChildSessionIds(sessions, new Set([2]))).toEqual([]);
  });

  it("excludes a session with no parent — not a child at all", () => {
    const sessions = [{ id: 1, parentSessionId: null, status: "active" as const }];
    expect(newChildSessionIds(sessions, new Set())).toEqual([]);
  });

  it("excludes a child that is no longer active (exited/killed before this tick)", () => {
    const sessions = [{ id: 2, parentSessionId: 1, status: "killed" as const }];
    expect(newChildSessionIds(sessions, new Set())).toEqual([]);
  });

  it("handles a mix — new child, already-seen child, non-child, and inactive child — independently", () => {
    const sessions = [
      { id: 2, parentSessionId: 1, status: "active" as const }, // new
      { id: 3, parentSessionId: 1, status: "active" as const }, // already seen
      { id: 4, parentSessionId: null, status: "active" as const }, // not a child
      { id: 5, parentSessionId: 1, status: "exited" as const }, // inactive
    ];
    expect(newChildSessionIds(sessions, new Set([3]))).toEqual([2]);
  });
});

describe("childWantsAutoOpen (issue #1624)", () => {
  const now = Date.parse("2026-01-01T00:01:00Z");
  const fresh = "2026-01-01T00:00:30Z";
  const stale = "2026-01-01T00:00:00Z";

  it("opens every child when the setting is on", () => {
    expect(childWantsAutoOpen({ openHint: null, createdAt: stale }, true, now)).toBe(true);
  });

  it("opens only a fresh hinted child when the setting is off", () => {
    expect(childWantsAutoOpen({ openHint: "below", createdAt: fresh }, false, now)).toBe(true);
    expect(childWantsAutoOpen({ openHint: "right", createdAt: fresh }, false, now)).toBe(true);
    expect(childWantsAutoOpen({ openHint: null, createdAt: fresh }, false, now)).toBe(false);
  });

  it("drops a hint older than the freshness window", () => {
    expect(childWantsAutoOpen({ openHint: "right", createdAt: stale }, false, now)).toBe(false);
  });
});

describe("childPanelPosition", () => {
  it("positions the child next to its parent's open panel", () => {
    const api = mockDockviewApi();
    const parentPanel = api.addPanel({
      id: "session-1",
      component: "terminal",
      params: { sessionId: 1 },
    });
    expect(childPanelPosition(api, 1)).toEqual({ referencePanel: parentPanel, direction: "right" });
    expect(childPanelPosition(api, 1, "below")).toEqual({
      referencePanel: parentPanel,
      direction: "below",
    });
  });

  it("returns undefined when the parent's panel isn't open", () => {
    const api = mockDockviewApi();
    expect(childPanelPosition(api, 1)).toBeUndefined();
  });
});

// Issue #447 — the auto-open effect's gate (App.tsx), extracted as a pure
// function so each of its five independent conditions is unit-tested
// without a live DockviewApi. Every case below flips exactly one input from
// the all-true baseline.
describe("shouldAutoOpenChildPanels", () => {
  const allTrue = {
    workspaceRestored: true,
    hasDockviewApi: true,
    autoOpenChildPanels: true,
    sessionsLoaded: true,
    restoring: false,
  };

  it("proceeds when every gate is satisfied", () => {
    expect(shouldAutoOpenChildPanels(allTrue)).toBe(true);
  });

  it("blocks when the workspace hasn't finished restoring", () => {
    expect(shouldAutoOpenChildPanels({ ...allTrue, workspaceRestored: false })).toBe(false);
  });

  it("blocks when there is no live DockviewApi yet", () => {
    expect(shouldAutoOpenChildPanels({ ...allTrue, hasDockviewApi: false })).toBe(false);
  });

  it("blocks when the setting is off (default)", () => {
    expect(shouldAutoOpenChildPanels({ ...allTrue, autoOpenChildPanels: false })).toBe(false);
  });

  it("blocks when sessions haven't loaded yet — avoids treating every pre-existing child as new", () => {
    expect(shouldAutoOpenChildPanels({ ...allTrue, sessionsLoaded: false })).toBe(false);
  });

  it("blocks during the same-tick workspace-switch restore window (issue #447)", () => {
    expect(shouldAutoOpenChildPanels({ ...allTrue, restoring: true })).toBe(false);
  });
});

describe("canLaunchTerminal (issue #730 — no terminal launch from Task view)", () => {
  it("refuses when in the Kanban/Task view", () => {
    expect(canLaunchTerminal("kanban")).toBe(false);
  });

  it("allows from the workspace (list) view", () => {
    expect(canLaunchTerminal("list")).toBe(true);
  });

  it("refuses any unknown view mode (allow-list fails closed)", () => {
    expect(canLaunchTerminal("something-else")).toBe(false);
  });
});

describe("resolveActiveProjectId (issue #433's Source Control section)", () => {
  const sessions = [EXISTING_SESSION, SESSION_NO_PROJECT];

  it("returns null for a null activePanelId", () => {
    expect(resolveActiveProjectId(null, sessions)).toBeNull();
  });

  it("returns null for an unrecognized panel id shape", () => {
    expect(resolveActiveProjectId("settings", sessions)).toBeNull();
  });

  it.each(["git", "github", "agent-rules", "dock-config"])(
    "resolves a %s-<projectId> panel id directly to that project",
    (prefix) => {
      expect(resolveActiveProjectId(`${prefix}-42`, sessions)).toBe(42);
    },
  );

  it.each(["session", "timeline", "browserPane"])(
    "resolves a %s-<sessionId> panel id via the session's projectId",
    (prefix) => {
      expect(resolveActiveProjectId(`${prefix}-${EXISTING_SESSION.id}`, sessions)).toBe(
        EXISTING_SESSION.projectId,
      );
    },
  );

  it("returns null when the session-scoped panel's session isn't found", () => {
    expect(resolveActiveProjectId("session-999999", sessions)).toBeNull();
  });
});

// U9 — App.tsx's global window-level Escape handler calls this directly
// (see its own doc comment for why it lives here rather than as an
// App.test.tsx mount test). A split no longer opens the palette (#3054): it
// opens the launcher, which closes through its own dialog or sheet.
describe("handleGlobalEscape (U9)", () => {
  it("clears the palette, closes settings and asks Project settings to close", () => {
    const clearPalette = vi.fn();
    const closeSettings = vi.fn();
    const closeProjectSettings = vi.fn();

    handleGlobalEscape({ clearPalette, closeSettings, closeProjectSettings, overlayOpen: false });

    expect(clearPalette).toHaveBeenCalledTimes(1);
    expect(closeSettings).toHaveBeenCalledTimes(1);
    expect(closeProjectSettings).toHaveBeenCalledTimes(1);
  });

  // #3406 — one Escape, one close: the palette or Settings above Project
  // settings takes this Escape, and the project dialog stays.
  it("leaves Project settings open while the palette or Settings sits above it", () => {
    const closeProjectSettings = vi.fn();

    handleGlobalEscape({
      clearPalette: vi.fn(),
      closeSettings: vi.fn(),
      closeProjectSettings,
      overlayOpen: true,
    });

    expect(closeProjectSettings).not.toHaveBeenCalled();
  });
});

describe("shouldShowCodexHookTrustBanner (issue #1189)", () => {
  const baseInput = {
    codexSessionActive: true,
    codexHookTrust: "pending" as const,
    dismissedCodexHookTrustVersion: null,
    currentVersion: "1.2.3",
  };

  it("shows the banner when all three clauses hold", () => {
    expect(shouldShowCodexHookTrustBanner(baseInput)).toBe(true);
  });

  it("suppresses the banner when no codex session is active", () => {
    expect(shouldShowCodexHookTrustBanner({ ...baseInput, codexSessionActive: false })).toBe(false);
  });

  it("suppresses the banner once trust is granted", () => {
    expect(shouldShowCodexHookTrustBanner({ ...baseInput, codexHookTrust: "trusted" })).toBe(false);
  });

  it("suppresses the banner when codex hooks aren't installed at all", () => {
    expect(shouldShowCodexHookTrustBanner({ ...baseInput, codexHookTrust: "not-installed" })).toBe(
      false,
    );
  });

  it("suppresses the banner when codexHookTrust hasn't loaded yet (null)", () => {
    expect(shouldShowCodexHookTrustBanner({ ...baseInput, codexHookTrust: null })).toBe(false);
  });

  it("suppresses the banner when already dismissed for the current version", () => {
    expect(
      shouldShowCodexHookTrustBanner({
        ...baseInput,
        dismissedCodexHookTrustVersion: "1.2.3",
      }),
    ).toBe(false);
  });

  it("re-shows the banner when the dismissal was for an older version", () => {
    expect(
      shouldShowCodexHookTrustBanner({
        ...baseInput,
        dismissedCodexHookTrustVersion: "1.2.2",
      }),
    ).toBe(true);
  });

  it("pins current behavior: suppressed while currentVersion is still null, since null !== null is false", () => {
    expect(
      shouldShowCodexHookTrustBanner({
        ...baseInput,
        dismissedCodexHookTrustVersion: null,
        currentVersion: null,
      }),
    ).toBe(false);
  });
});

describe("freshHintedChildIds", () => {
  const now = Date.parse("2026-01-01T00:01:00Z");
  const row = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    openHint: "right" as const,
    status: "active" as const,
    createdAt: "2026-01-01T00:00:30Z",
    ...over,
  });
  it("keeps only active, hinted, recent rows", () => {
    const ids = freshHintedChildIds(
      [
        row(1),
        row(2, { openHint: null }),
        row(3, { status: "exited" }),
        row(4, { createdAt: "2026-01-01T00:00:00Z" }),
      ],
      now,
    );
    expect([...ids]).toEqual([1]);
  });
});

describe("planAutoOpenChildren (issue #1624)", () => {
  const now = Date.parse("2026-01-01T00:01:00Z");
  const fresh = "2026-01-01T00:00:50Z";
  const stale = "2026-01-01T00:00:00Z";
  type S = Parameters<typeof planAutoOpenChildren>[0]["sessions"][number];
  const row = (id: number, over: Partial<S> = {}) =>
    ({
      id,
      parentSessionId: 1,
      status: "active",
      // Issue #1727 — the session's host: the raw column (null = inherits
      // its project's) and the resolved one the host badge shows.
      hostId: null,
      resolvedHostId: "local",
      // Issue #1852 — the placement decision's own words; null when
      // nothing was decided here (a test session's default).
      placementReason: null,
      openHint: "right",
      createdAt: fresh,
      projectId: 1,
      ...over,
    }) as S;
  const pos = { referencePanel: {}, direction: "right" } as never;
  const plan = (over: Partial<Parameters<typeof planAutoOpenChildren>[0]> = {}) =>
    planAutoOpenChildren({
      sessions: [row(1, { parentSessionId: null, openHint: null }), row(2)],
      previouslySeen: new Set([1]),
      seeded: true,
      autoOpenChildPanels: false,
      now,
      hasPanel: () => false,
      positionFor: () => pos,
      ...over,
    });

  it("opens a fresh hinted child and marks it seen at once", () => {
    const r = plan();
    expect(r.toOpen.map((o) => o.child.id)).toEqual([2]);
    expect([...r.nextSeen].sort()).toEqual([1, 2]);
  });

  it("the seeding tick opens nothing but keeps a fresh hinted child unseen", () => {
    const r = plan({ seeded: false, previouslySeen: new Set() });
    expect(r.toOpen).toEqual([]);
    expect([...r.nextSeen]).toEqual([1]);
  });

  it("an old hinted row is seeded as seen (no replay on reload)", () => {
    const r = plan({
      seeded: false,
      previouslySeen: new Set(),
      sessions: [row(2, { createdAt: stale })],
    });
    expect([...r.nextSeen]).toEqual([2]);
  });

  it("keeps the child unseen when the parent's panel isn't open (retry)", () => {
    const r = plan({ positionFor: () => undefined });
    expect(r.toOpen).toEqual([]);
    expect([...r.nextSeen]).toEqual([1]);
  });

  it("skips a child whose panel already exists, and marks it seen", () => {
    const r = plan({ hasPanel: () => true });
    expect(r.toOpen).toEqual([]);
    expect([...r.nextSeen].sort()).toEqual([1, 2]);
  });

  it("keeps an opened hinted child seen while it is still fresh, so closing it sticks", () => {
    // Tick after the open: the child is still inside the freshness window.
    const afterOpen = plan({ previouslySeen: new Set([1, 2]) });
    expect(afterOpen.toOpen).toEqual([]);
    expect([...afterOpen.nextSeen].sort()).toEqual([1, 2]);
    // The user closed its panel: the next tick must not open it again.
    const afterClose = plan({ previouslySeen: afterOpen.nextSeen, hasPanel: () => false });
    expect(afterClose.toOpen).toEqual([]);
  });

  it("never opens an unhinted child with the setting off, nor a stale hint", () => {
    expect(plan({ sessions: [row(2, { openHint: null })] }).toOpen).toEqual([]);
    expect(plan({ sessions: [row(2, { createdAt: stale })] }).toOpen).toEqual([]);
  });

  it("with the setting on opens an unhinted child; a parentless row is ignored", () => {
    const r = plan({
      autoOpenChildPanels: true,
      sessions: [row(2, { openHint: null }), row(3, { parentSessionId: null })],
    });
    expect(r.toOpen.map((o) => o.child.id)).toEqual([2]);
  });

  it("treats a server clock ahead of the client as just spawned", () => {
    expect(freshHintedChildIds([row(2, { createdAt: "2026-01-01T00:05:00Z" })], now).has(2)).toBe(
      true,
    );
  });
});

describe("sessionIdFromPanelId", () => {
  it("extracts the session id from the panel kinds that belong to a session", () => {
    expect(sessionIdFromPanelId("session-12")).toBe(12);
    expect(sessionIdFromPanelId("timeline-7")).toBe(7);
    expect(sessionIdFromPanelId("browserPane-3")).toBe(3);
  });

  it("extracts it from a file panel opened from a session-rooted tree, so its row stays active", () => {
    expect(sessionIdFromPanelId(filePanelId(4, "src/a.ts", 9))).toBe(9);
    // the project's own file panel belongs to no session, and neither can a file name fake it
    expect(sessionIdFromPanelId(filePanelId(4, "src/a.ts"))).toBeNull();
    expect(sessionIdFromPanelId(filePanelId(4, "@9-x"))).toBeNull();
    expect(sessionIdFromPanelId(filePanelId(4, "s9-x"))).toBeNull();
  });

  it("returns null for ids that don't carry a session id", () => {
    expect(sessionIdFromPanelId("device-1")).toBeNull();
    expect(sessionIdFromPanelId("taskDetail-4")).toBeNull();
    expect(sessionIdFromPanelId("project-abc")).toBeNull();
    expect(sessionIdFromPanelId("session-")).toBeNull();
    expect(sessionIdFromPanelId("session-abc")).toBeNull();
    expect(sessionIdFromPanelId("session-12-extra")).toBeNull();
  });

  it("returns null for an absent panel id", () => {
    expect(sessionIdFromPanelId(null)).toBeNull();
    expect(sessionIdFromPanelId(undefined)).toBeNull();
    expect(sessionIdFromPanelId("")).toBeNull();
  });
});

describe("staleProjectPanelIds", () => {
  it("returns per-project panels whose project is gone and keeps the rest", () => {
    const ids = [
      "session-3",
      "project-hub-1",
      "project-hub-2",
      "file-editor-2",
      "skills-2",
      "device-2",
      "project-hub-x",
    ];
    expect(staleProjectPanelIds(ids, [1])).toEqual(["project-hub-2", "file-editor-2", "skills-2"]);
    expect(staleProjectPanelIds(ids, [1, 2])).toEqual([]);
  });
});
