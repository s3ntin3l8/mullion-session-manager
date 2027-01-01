// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expectNoNestedInteractive } from "./test/a11y.js";
import { ProjectSection } from "./Sidebar.js";
import { LOCAL_HOST_ID } from "./api/index.js";
import type { GitStatus, Project } from "./api/index.js";

// ProjectSection reads the store two ways: a selector (`gitStatuses[project.id]`)
// and — since the P1 perf fix moved its five actions off a whole-store
// subscription — `useDashboardStore.getState()` calls at each action's own
// call site. The mock must serve both, unlike SessionRow.test.tsx's
// selector-only mock. Actions are stable `vi.fn()`s defined once (not
// recreated per state() call) so a test can assert on them the same way it
// would against the real store's own stable action identities.
let gitStatuses: Record<number, GitStatus | null>;
const deleteProject = vi.fn();
const deleteSession = vi.fn();
const updateProject = vi.fn();
const subscribeToGitHubProject = vi.fn();
const unsubscribeFromGitHubProject = vi.fn();
// What the Edit project dialog reads when a test opens it.
const projects: Project[] = [];
const sessions: never[] = [];
function storeState() {
  return {
    hosts: [],
    gitStatuses,
    projects,
    settings: null,
    sessions,
    deleteProject,
    deleteSession,
    updateProject,
    subscribeToGitHubProject,
    unsubscribeFromGitHubProject,
  };
}
vi.mock("./store/index.js", () => {
  const useDashboardStore = (selector?: (s: unknown) => unknown) => {
    const state = storeState();
    return selector ? selector(state) : state;
  };
  useDashboardStore.getState = storeState;
  return { useDashboardStore };
});

const PROJECT: Project = {
  id: 1,
  name: "demo",
  cwd: "/home/x/demo",
  hostId: LOCAL_HOST_ID,
  placement: "pinned",
  hostCwds: {},
  devServerUrl: null,
  detectedDevServerPort: null,
  currentBranch: null,
  autoFetch: null,
  ruleFiles: [],
  defaultAgent: null,
  defaultReviewAgent: null,
  mergeOnApprove: null,
  pushTaskBranchOnFailure: false,
  autoApprove: null,
  allowCrossProjectSpawn: null,
  maxAutoReturnRounds: null,
  autoClaim: null,
  maxConcurrentTasks: null,
  conventionalCommitTitles: null,
  autoTagRelease: null,
  injectAgentGuide: null,
  injectProjectBriefing: null,
  injectWorkflowConventions: null,
  suppressConventionsInjectionAfterScaffold: null,
  conventionsHash: null,
  conventionsDrifted: false,
  createdAt: "2026-01-01T00:00:00.000Z",
};

function statusWith(overrides: Partial<GitStatus>): GitStatus {
  return {
    branch: "main",
    hash: "abc1234",
    ahead: 0,
    behind: 0,
    files: [],
    isClean: true,
    hasConflicts: false,
    ...overrides,
  };
}

function renderSection(status: GitStatus | null) {
  gitStatuses = { [PROJECT.id]: status };
  return render(
    <ProjectSection
      project={PROJECT}
      sessions={[]}
      hosts={[]}
      onOpenSession={vi.fn()}
      onOpenSessionAsFloat={vi.fn()}
      onSessionEnded={vi.fn()}
      onOpenLauncher={vi.fn()}
      onOpenProjectSetup={vi.fn()}
    />,
  );
}

describe("ProjectSection ahead/behind badge (issue #433 scope A)", () => {
  it("renders no badge when ahead/behind are both 0", () => {
    const { container } = renderSection(statusWith({}));
    expect(container.querySelector(".project-git-sync")).toBeNull();
  });

  it("renders no badge when there is no git status at all", () => {
    const { container } = renderSection(null);
    expect(container.querySelector(".project-git-sync")).toBeNull();
  });

  it("renders only the ahead count when behind is 0", () => {
    const { container } = renderSection(statusWith({ ahead: 3, isClean: true }));
    const badge = container.querySelector(".project-git-sync");
    expect(badge?.textContent).toBe("↑3");
    expect(container.querySelector(".project-git-behind")).toBeNull();
  });

  it("renders only the behind count when ahead is 0", () => {
    const { container } = renderSection(statusWith({ behind: 5, isClean: true }));
    const badge = container.querySelector(".project-git-sync");
    expect(badge?.textContent).toBe("↓5");
    expect(container.querySelector(".project-git-ahead")).toBeNull();
  });

  it("renders both counts when ahead and behind are nonzero", () => {
    const { container } = renderSection(statusWith({ ahead: 2, behind: 5 }));
    expect(container.querySelector(".project-git-sync")?.textContent).toBe("↑2↓5");
  });

  it("does not add the stale class exactly at the threshold", () => {
    const { container } = renderSection(statusWith({ behind: 10 }));
    expect(container.querySelector(".project-git-sync.stale")).toBeNull();
  });

  it("adds the stale class above the threshold", () => {
    const { container } = renderSection(statusWith({ behind: 11 }));
    expect(container.querySelector(".project-git-sync.stale")).toBeTruthy();
  });

  it("shows a detached HEAD's distance from the default branch", () => {
    const { container } = renderSection(statusWith({ branch: "70488f4", detached: { behind: 9 } }));
    const badge = container.querySelector(".project-git-sync");
    expect(badge?.textContent).toBe("↓9");
    expect(badge?.getAttribute("title")).toBe(
      "70488f4 (detached HEAD): 9 behind the default branch (as of last fetch)",
    );
  });

  it("renders no badge for a detached HEAD with nothing to compare against", () => {
    const { container } = renderSection(statusWith({ detached: { behind: null } }));
    expect(container.querySelector(".project-git-sync")).toBeNull();
  });

  it("includes the 'as of last fetch' caveat in the title", () => {
    const { container } = renderSection(statusWith({ behind: 3 }));
    const badge = container.querySelector(".project-git-sync");
    expect(badge?.getAttribute("title")).toBe("main: 3 behind origin (as of last fetch)");
  });
});

// P10 — the project header (collapse toggle) was a bare <div onClick> with
// no keyboard support. #3106 — it is no longer a role="button" either (it
// nests "+ session" and the kebab menu, axe's nested-interactive): its one
// keyboard control is a hidden disclosure button, first in tab order. A fresh `project.id` per test (like SessionRow.
// test.tsx's own nextRow3SessionId trick) sidesteps projectCollapsedState's
// module-level persistence — this suite is the only one in this file that
// ever toggles it, but isolating by id keeps these tests order-independent
// regardless.
describe("ProjectHeader keyboard accessibility (P10, #3106)", () => {
  let nextProjectId = 20_000;
  function renderWithFreshProject() {
    gitStatuses = {};
    return render(
      <ProjectSection
        project={{ ...PROJECT, id: nextProjectId++ }}
        sessions={[]}
        hosts={[]}
        onOpenSession={vi.fn()}
        onOpenSessionAsFloat={vi.fn()}
        onSessionEnded={vi.fn()}
        onOpenLauncher={vi.fn()}
        onOpenProjectSetup={vi.fn()}
      />,
    );
  }

  const toggleOf = (container: HTMLElement) =>
    container.querySelector<HTMLElement>(".project-row-toggle")!;

  it("has one disclosure button whose aria-expanded reflects collapse state, and no nesting", () => {
    const { container } = renderWithFreshProject();
    const header = container.querySelector(".project-row-header") as HTMLElement;
    expect(header).not.toHaveAttribute("role");
    expect(header).not.toHaveAttribute("tabindex");
    expectNoNestedInteractive(header);
    const toggle = screen.getByRole("button", { name: PROJECT.name });
    expect(toggle).toBe(toggleOf(container));
    expect(toggle).toHaveAttribute("aria-controls", expect.stringMatching(/^project-row-body-/));
    // An empty project (sessions: []) starts collapsed.
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("puts the disclosure button first in tab order, before + session and the menu", async () => {
    const user = userEvent.setup();
    const { container } = renderWithFreshProject();
    await user.tab();
    expect(toggleOf(container)).toHaveFocus();
    await user.tab();
    expect(screen.getByTitle("New session in project")).toHaveFocus();
  });

  it("toggles collapse on Enter on the disclosure button", async () => {
    const user = userEvent.setup();
    const { container } = renderWithFreshProject();
    toggleOf(container).focus();
    await user.keyboard("{Enter}");
    expect(toggleOf(container)).toHaveAttribute("aria-expanded", "true");
  });

  it("toggles collapse on Space on the disclosure button", async () => {
    const user = userEvent.setup();
    const { container } = renderWithFreshProject();
    toggleOf(container).focus();
    await user.keyboard(" ");
    expect(toggleOf(container)).toHaveAttribute("aria-expanded", "true");
  });

  it("still toggles on a click anywhere on the header", async () => {
    const user = userEvent.setup();
    const { container } = renderWithFreshProject();
    await user.click(screen.getByText(PROJECT.name));
    expect(toggleOf(container)).toHaveAttribute("aria-expanded", "true");
  });

  it("does not toggle collapse when the nested '+ session' button is clicked", async () => {
    const user = userEvent.setup();
    const { container } = renderWithFreshProject();
    const header = toggleOf(container);
    expect(header).toHaveAttribute("aria-expanded", "false");

    await user.click(screen.getByTitle("New session in project"));

    expect(header).toHaveAttribute("aria-expanded", "false");
  });

  it("does not toggle collapse when Enter is pressed while the nested kebab menu has focus", async () => {
    const user = userEvent.setup();
    const { container } = renderWithFreshProject();
    const header = toggleOf(container);
    expect(header).toHaveAttribute("aria-expanded", "false");

    screen.getByTitle("More…").focus();
    await user.keyboard("{Enter}");

    expect(header).toHaveAttribute("aria-expanded", "false");
  });

  // The Edit project dialog must not sit inside the header row: pressing in
  // it puts the row in `:active`, whose press `scale` (motion.css) makes the
  // row the containing block of the dialog's fixed backdrop, and the dialog
  // vanished into the row until release. jsdom can't evaluate `:active`, so
  // the DOM placement is the invariant under test.
  it("portals the Edit project dialog out of the header row, and clicks in it don't toggle", async () => {
    const user = userEvent.setup();
    const { container } = renderWithFreshProject();
    const toggle = toggleOf(container);
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByRole("menuitem", { name: /^Edit/ }));

    const dialog = await screen.findByRole("dialog", { name: "Edit project" });
    expect(dialog.closest(".project-row-header")).toBeNull();
    expect(container.contains(dialog)).toBe(false);
    // Out of `.cmux-root` it would lose the theme's custom properties:
    // ThemedPortal re-applies them, a bare createPortal would not.
    expect(dialog.closest(".cmux-root")).not.toBeNull();

    await user.click(dialog);
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    // The portal wrapper stops keydown; Escape typed in a field must still
    // close this dialog (its exit starts; jsdom never ends the animation, so
    // it stays mounted).
    await user.click(screen.getByLabelText("Display name", { exact: false }));
    await user.keyboard("{Escape}");
    expect(dialog.closest(".create-modal-backdrop")).toHaveAttribute("data-presence", "leaving");
  });

  // The backdrop's click closes the dialog and is not stopped by it, so it
  // bubbles on through the portal to the header row: the span around the
  // dialog is what keeps it from also toggling the project's collapse.
  it("closes the Edit project dialog on a backdrop click without toggling the project", async () => {
    const user = userEvent.setup();
    const { container } = renderWithFreshProject();
    const toggle = toggleOf(container);

    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByRole("menuitem", { name: /^Edit/ }));
    const dialog = await screen.findByRole("dialog", { name: "Edit project" });
    const backdrop = dialog.closest(".create-modal-backdrop") as HTMLElement;

    await user.click(backdrop);

    expect(backdrop).toHaveAttribute("data-presence", "leaving");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });
});
