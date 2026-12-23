// @vitest-environment jsdom
// CreateProjectModal's Default Agent / Default Review Agent dropdowns and
// the cross-project consent controls. Split out of CreateProjectModal.test.tsx
// (#3699), whose api mock and setup this file carries.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CreateProjectModal } from "./CreateProjectModal.js";
import { api } from "./api/index.js";
import type { Launcher } from "./api/index.js";
import { makeProject } from "./test/fixtures.js";
import { useDashboardStore } from "./store/index.js";
import type * as ApiModule from "./api/index.js";
import {
  dropdownLabel,
  dropdownOptions,
  dropdownValue,
  pickDropdownOption,
} from "./test/dropdown.js";

vi.mock("./api/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      listProjectActions: vi.fn(),
      recheckReleasePlease: vi.fn(),
      getPlacementPreview: vi.fn(),
      previewPlacement: vi.fn(),
      getHostSuggestions: vi.fn(),
      listProjects: vi.fn(),
      getProject: vi.fn(),
      attachHostCheckout: vi.fn(),
    },
  };
});

function makeLauncher(overrides: Partial<Launcher>): Launcher {
  return { id: "agent:claude", title: "claude", command: "claude", kind: "agent", ...overrides };
}

// Both dropdowns share the same detected-launcher options, so a page-wide
// role/label query is ambiguous — scope to the specific field's own field
// via its field-label span, same .closest()+querySelector precedent
// Settings.sessions.test.tsx already uses for disambiguating repeated rows.
function fieldSelect(labelText: string): HTMLElement {
  return screen
    .getByText(labelText, { selector: ".create-modal-field-label" })
    .closest(".create-modal-field")!
    .querySelector<HTMLElement>(".ui-dropdown-field")!;
}

beforeEach(() => {
  vi.mocked(api.listProjectActions).mockReset();
  vi.mocked(api.getPlacementPreview).mockReset();
  vi.mocked(api.previewPlacement).mockReset();
  vi.mocked(api.getHostSuggestions).mockReset();
  vi.mocked(api.listProjects).mockReset();
  vi.mocked(api.getProject).mockReset();
  // Default answers, so a test that renders the modal without caring about
  // one of these fetches still has a promise to await (the hook calls
  // .then() on whatever the fetcher returns).
  vi.mocked(api.listProjectActions).mockResolvedValue([]);
  vi.mocked(api.getHostSuggestions).mockResolvedValue({ hosts: [] });
  vi.mocked(api.listProjects).mockResolvedValue([]);
  const preview = {
    placement: "auto" as const,
    hostId: "local",
    reason: "the only eligible host",
    considered: [],
    excluded: [],
    fellBack: false,
  };
  vi.mocked(api.getPlacementPreview).mockResolvedValue(preview);
  vi.mocked(api.previewPlacement).mockResolvedValue(preview);
});

// Hermes review, PR #477 — Default Agent / Default Review Agent dropdowns
// (Phase 6 Task Master, 6.5/#218). Both dropdowns share the same detected
// launchers, so every query below is scoped to one via the fieldSelect
// helper rather than an ambiguous page-wide role query.
describe("CreateProjectModal — Default Agent / Default Review Agent dropdowns", () => {
  it("lists detected agent launchers as options", async () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([
      makeLauncher({ id: "agent:claude", title: "claude" }),
      makeLauncher({ id: "agent:codex", title: "codex" }),
    ]);

    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        onClose={vi.fn()}
        onCreate={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const select = fieldSelect("Default agent");
    await waitFor(() => expect(dropdownOptions(select).map((o) => o.label)).toContain("claude"));
    expect(dropdownOptions(select).map((o) => o.label)).toContain("codex");
  });

  it("keeps a saved defaultAgent selected even when it's not among the detected launchers", async () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([
      makeLauncher({ id: "agent:codex", title: "codex" }),
    ]);

    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        initialDefaultAgent="claude"
        onClose={vi.fn()}
        onCreate={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const select = fieldSelect("Default agent");
    await waitFor(() => expect(dropdownOptions(select).map((o) => o.label)).toContain("codex"));

    // The saved value gets its own synthetic option rather than the
    // native <select> silently falling back to displaying "Use global default"
    // while state still holds "claude" underneath.
    expect(dropdownOptions(select).map((o) => o.label)).toContain("claude (not detected)");
    expect(dropdownValue(select)).toBe("claude");
    expect(dropdownLabel(select)).toBe("claude (not detected)");
  });

  it("shows a retry hint when the launchers fetch fails, and retries on click", async () => {
    vi.mocked(api.listProjectActions).mockRejectedValueOnce(new Error("network down"));

    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        onClose={vi.fn()}
        onCreate={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await waitFor(() =>
      expect(screen.getByText(/Couldn't load this project's detected agents/)).toBeInTheDocument(),
    );

    vi.mocked(api.listProjectActions).mockResolvedValue([
      makeLauncher({ id: "agent:claude", title: "claude" }),
    ]);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() =>
      expect(
        screen.queryByText(/Couldn't load this project's detected agents/),
      ).not.toBeInTheDocument(),
    );
    const select = fieldSelect("Default agent");
    expect(dropdownOptions(select).map((o) => o.label)).toContain("claude");
  });

  it("does not fetch launchers in create mode (no projectId yet)", () => {
    render(
      <CreateProjectModal
        mode="create"
        onClose={vi.fn()}
        onCreate={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(api.listProjectActions).not.toHaveBeenCalled();
  });

  it("passes defaultAgent/defaultReviewAgent through to onCreate on save", async () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([
      makeLauncher({ id: "agent:claude", title: "claude" }),
    ]);
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    const select = fieldSelect("Default agent");
    await waitFor(() => expect(dropdownOptions(select).map((o) => o.label)).toContain("claude"));
    pickDropdownOption(select, "claude");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(onCreate).toHaveBeenCalledWith({
      name: "mullion",
      cwd: "/home/x/mullion",
      hostId: undefined,
      defaultAgent: "claude",
      defaultReviewAgent: null,
      mergeOnApprove: false,
      autoApprove: false,
      pushTaskBranchOnFailure: false,
      allowCrossProjectSpawn: false,
      maxAutoReturnRounds: null,
      autoClaim: null,
      maxConcurrentTasks: null,
      conventionalCommitTitles: false,
      autoTagRelease: false,
      // Issue #1726 / roadmap 8.12 — the placement mode travels with
      // the payload in both modes (pinned is the default).
      placement: "pinned",
    });
  });

  it("passes conventionalCommitTitles through to onCreate on save, toggled on", async () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([]);
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    await user.click(
      screen.getByRole("checkbox", {
        name: /Let the worker write the PR title/,
      }),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(onCreate).toHaveBeenCalledWith({
      name: "mullion",
      cwd: "/home/x/mullion",
      hostId: undefined,
      defaultAgent: null,
      defaultReviewAgent: null,
      mergeOnApprove: false,
      autoApprove: false,
      pushTaskBranchOnFailure: false,
      allowCrossProjectSpawn: false,
      maxAutoReturnRounds: null,
      autoClaim: null,
      maxConcurrentTasks: null,
      conventionalCommitTitles: true,
      autoTagRelease: false,
      // Issue #1726 / roadmap 8.12 — the placement mode travels with
      // the payload in both modes (pinned is the default).
      placement: "pinned",
    });
  });

  it("passes autoTagRelease through to onCreate on save, toggled on", async () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([]);
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    await user.click(
      screen.getByRole("checkbox", {
        name: /Trigger release-please automatically after a task's PR merges/,
      }),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(onCreate).toHaveBeenCalledWith({
      name: "mullion",
      cwd: "/home/x/mullion",
      hostId: undefined,
      defaultAgent: null,
      defaultReviewAgent: null,
      mergeOnApprove: false,
      autoApprove: false,
      pushTaskBranchOnFailure: false,
      allowCrossProjectSpawn: false,
      maxAutoReturnRounds: null,
      autoClaim: null,
      maxConcurrentTasks: null,
      conventionalCommitTitles: false,
      autoTagRelease: true,
      // Issue #1726 / roadmap 8.12 — the placement mode travels with
      // the payload in both modes (pinned is the default).
      placement: "pinned",
    });
  });

  it("passes the Task Master toggles through to onCreate on save", async () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([]);
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    await user.click(
      screen.getByRole("checkbox", { name: /Merge a task's PR automatically once it's approved/ }),
    );
    await user.click(
      screen.getByRole("checkbox", { name: /Approve a task automatically on a clean review/ }),
    );
    await user.click(screen.getByRole("checkbox", { name: "Save work in progress to origin" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(onCreate).toHaveBeenCalledWith({
      name: "mullion",
      cwd: "/home/x/mullion",
      hostId: undefined,
      defaultAgent: null,
      defaultReviewAgent: null,
      mergeOnApprove: true,
      autoApprove: true,
      pushTaskBranchOnFailure: true,
      allowCrossProjectSpawn: false,
      maxAutoReturnRounds: null,
      autoClaim: null,
      maxConcurrentTasks: null,
      conventionalCommitTitles: false,
      autoTagRelease: false,
      // Issue #1726 / roadmap 8.12 — the placement mode travels with
      // the payload in both modes (pinned is the default).
      placement: "pinned",
    });
  });

  it("passes a typed maxAutoReturnRounds through to onCreate as a number", async () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([]);
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    await user.type(screen.getByPlaceholderText("install default"), "5");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ maxAutoReturnRounds: 5 }));
  });

  it("sends 0 for the Unlimited checkbox, and pre-checks it for a project already at 0", async () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([]);
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        initialMaxAutoReturnRounds={0}
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    const unlimited = screen.getByRole("checkbox", { name: "Unlimited" });
    expect(unlimited).toBeChecked();
    expect(screen.getByPlaceholderText("install default")).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ maxAutoReturnRounds: 0 }));

    // Unchecking falls back to inherit (blank), not to a stale number.
    await user.click(unlimited);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxAutoReturnRounds: null }),
    );
  });

  it("typing 0 in the rounds field flips the Unlimited checkbox instead of leaving a 0 behind", async () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([]);
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    await user.type(screen.getByPlaceholderText("install default"), "0");

    expect(screen.getByRole("checkbox", { name: "Unlimited" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ maxAutoReturnRounds: 0 }));
  });

  // Issue #2110 — the coordinator checkbox: edit mode only, off by default.
  it("passes allowCrossProjectSpawn through to onCreate, toggled on (#2110)", async () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([]);
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        onClose={vi.fn()}
        onCreate={onCreate}
      />,
    );

    const box = screen.getByRole("checkbox", { name: /This project coordinates/ });
    expect(box).not.toBeChecked();
    await user.click(box);
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ allowCrossProjectSpawn: true }),
    );
  });

  it("pre-fills the coordinator checkbox from the project, and hides it when creating (#2110)", () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([]);
    const { unmount } = render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        initialAllowCrossProjectSpawn={true}
        onClose={vi.fn()}
        onCreate={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.getByRole("checkbox", { name: /This project coordinates/ })).toBeChecked();
    unmount();

    render(
      <CreateProjectModal
        mode="create"
        onClose={vi.fn()}
        onCreate={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.queryByRole("checkbox", { name: /This project coordinates/ })).toBeNull();
  });

  // Issues #2123 / #2124 — which projects a coordinator reaches, and whether this
  // project takes children from other projects' coordinators.
  describe("cross-project consent controls", () => {
    const others = [makeProject({ id: 2, name: "runway" }), makeProject({ id: 3, name: "harbor" })];

    function renderEdit(props: Partial<React.ComponentProps<typeof CreateProjectModal>> = {}) {
      vi.mocked(api.listProjectActions).mockResolvedValue([]);
      useDashboardStore.setState({
        projects: [makeProject({ id: 1, name: "mullion" }), ...others],
      });
      const onCreate = vi.fn().mockResolvedValue(undefined);
      render(
        <CreateProjectModal
          mode="edit"
          initialName="mullion"
          initialPath="/home/x/mullion"
          projectId={1}
          onClose={vi.fn()}
          onCreate={onCreate}
          {...props}
        />,
      );
      return onCreate;
    }

    it("shows the target picker only for a coordinator, and sends the picked projects", async () => {
      const user = userEvent.setup();
      const onCreate = renderEdit();
      expect(
        screen.queryByRole("button", { name: "Projects this coordinator may reach" }),
      ).toBeNull();

      await user.click(screen.getByRole("checkbox", { name: /This project coordinates/ }));
      const picker = screen.getByRole("button", { name: "Projects this coordinator may reach" });
      expect(picker).toHaveTextContent("Every project");
      await user.click(picker);
      // The project being edited is not offered as its own target.
      expect(screen.queryByRole("checkbox", { name: "mullion" })).toBeNull();
      await user.click(screen.getByRole("checkbox", { name: "runway" }));
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ allowCrossProjectSpawn: true, crossProjectTargets: [2] }),
      );
    });

    it("does not send a target list while the coordinator toggle is off", async () => {
      const user = userEvent.setup();
      const onCreate = renderEdit({ initialCrossProjectTargets: [2] });
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      expect(onCreate.mock.calls[0]![0].crossProjectTargets).toBeUndefined();
    });

    it("sends the consent mode, and the list only for 'listed'", async () => {
      const user = userEvent.setup();
      const onCreate = renderEdit();
      const select = screen.getByRole("combobox", { name: "Accepts children from other projects" });
      expect(select).toHaveValue("any");

      pickDropdownOption(select, "none");
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      expect(onCreate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          acceptsChildrenFrom: "none",
          acceptsChildrenFromList: undefined,
        }),
      );

      pickDropdownOption(select, "listed");
      await user.click(
        screen.getByRole("button", { name: "Projects whose coordinators may start children here" }),
      );
      await user.click(screen.getByRole("checkbox", { name: "harbor" }));
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      expect(onCreate).toHaveBeenLastCalledWith(
        expect.objectContaining({ acceptsChildrenFrom: "listed", acceptsChildrenFromList: [3] }),
      );
    });

    it("refuses to save 'listed' with nobody on the list", async () => {
      const user = userEvent.setup();
      const onCreate = renderEdit({ initialAcceptsChildrenFrom: "listed" });
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      expect(onCreate).not.toHaveBeenCalled();
      expect(
        screen.getByText(/Pick at least one project to accept children from/),
      ).toBeInTheDocument();
    });

    it("sends the messaging consent only when changed, and guards an empty 'listed' (#2270)", async () => {
      const user = userEvent.setup();
      const onCreate = renderEdit();
      const select = screen.getByRole("combobox", { name: "Accepts messages from other projects" });
      expect(select).toHaveValue("none");
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      expect(onCreate.mock.calls[0]![0].acceptsMessagesFrom).toBeUndefined();

      pickDropdownOption(select, "listed");
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      expect(onCreate).toHaveBeenCalledTimes(1);
      expect(
        screen.getByText(/Pick at least one project to accept messages from/),
      ).toBeInTheDocument();

      await user.click(
        screen.getByRole("button", {
          name: "Projects whose coordinators may message a running session here",
        }),
      );
      await user.click(screen.getByRole("checkbox", { name: "runway" }));
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      expect(onCreate).toHaveBeenLastCalledWith(
        expect.objectContaining({ acceptsMessagesFrom: "listed", acceptsMessagesFromList: [2] }),
      );
    });

    it("pre-fills the saved consent and has no consent control when creating", () => {
      renderEdit({ initialAcceptsChildrenFrom: "none" });
      expect(
        screen.getByRole("combobox", { name: "Accepts children from other projects" }),
      ).toHaveValue("none");
    });
  });

  it("pre-fills Task Master toggles from the project's current values", () => {
    vi.mocked(api.listProjectActions).mockResolvedValue([]);
    render(
      <CreateProjectModal
        mode="edit"
        initialName="mullion"
        initialPath="/home/x/mullion"
        projectId={1}
        initialMergeOnApprove={true}
        initialAutoApprove={true}
        initialPushTaskBranchOnFailure={true}
        onClose={vi.fn()}
        onCreate={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(
      screen.getByRole("checkbox", { name: /Merge a task's PR automatically once it's approved/ }),
    ).toBeChecked();
    expect(
      screen.getByRole("checkbox", { name: /Approve a task automatically on a clean review/ }),
    ).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Save work in progress to origin" })).toBeChecked();
  });
});
