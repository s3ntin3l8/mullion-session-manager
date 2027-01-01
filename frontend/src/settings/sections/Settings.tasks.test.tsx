// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Settings } from "../../Settings.js";
import { useDashboardStore } from "../../store/index.js";
import { __flushPendingSettingsPatchForTests } from "../../store/slices/ui.js";
import { DEFAULT_SETTINGS } from "../../api/index.js";
import { makeAppSettings, makeTaskMaster } from "../../test/fixtures.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { dropdownValue, pickDropdownOption } from "../../test/dropdown.js";

// Task Master Settings UI follow-up — mirrors Settings.sessions.test.tsx's
// fake-in-memory-backend pattern: a fake server over global fetch, not a
// mocked store, so the real updateSettings()/PATCH wiring is exercised.

describe("Settings -> Task Master", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/settings" && method === "PATCH") {
        return Promise.resolve(jsonResponse(200, DEFAULT_SETTINGS));
      }
      return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    useDashboardStore.setState({
      settings: DEFAULT_SETTINGS,
      settingsLoaded: true,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function rowOf(label: string) {
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);
    return (await screen.findByText(label)).closest(".settings-row") as HTMLElement;
  }

  async function typeInto(label: string, typed: string, stored: number) {
    const user = userEvent.setup();
    const row =
      screen.queryByText(label)?.closest<HTMLElement>(".settings-row") ?? (await rowOf(label));
    const input = row.querySelector("input[type=number]") as HTMLInputElement;
    expect(input).toHaveValue(stored);
    const before = useDashboardStore.getState().settings;
    await user.clear(input);
    await user.type(input, typed);
    // A cleared field reads 0, which can mean "no limit": saved on leaving only.
    expect(useDashboardStore.getState().settings).toBe(before);
    await user.tab();
    return input;
  }

  function expectPatched(taskMaster: Record<string, unknown>) {
    expect(useDashboardStore.getState().settings.taskMaster).toMatchObject(taskMaster);
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ taskMaster }) }),
    );
  }

  it("renders every field at its stored value, with no server defaults and no reset", async () => {
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const enableRow = await screen.findByText("Enable Task Master");
    const enableToggle = enableRow.closest(".settings-row")?.querySelector("button");
    expect(enableToggle).toHaveAttribute("aria-pressed", "false");

    const maxRow = screen.getByText("Max concurrent claims").closest(".settings-row");
    expect(maxRow).toHaveTextContent("set its Max task workers in Settings → Hosts");
    const reviewRow = screen.getByText("Max tasks in review").closest(".settings-row");
    expect(reviewRow).toHaveTextContent("Fix rounds and retries are never held.");

    expect(screen.queryByText(/server default/i)).toBeNull();
    expect(screen.queryByText("Server settings")).toBeNull();
  });

  it("toggles Enable Task Master and PATCHes the effective on/off state, not a boolean", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const row = await screen.findByText("Enable Task Master");
    const toggle = row.closest(".settings-row")?.querySelector("button") as HTMLElement;
    await user.click(toggle);

    expect(useDashboardStore.getState().settings.taskMaster.enabled).toBe("on");
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { enabled: "on" } }),
      }),
    );
  });

  it("disables Pause auto-claim while Task Master resolves to off, with an explanatory hint", async () => {
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const row = await screen.findByText("Pause auto-claim");
    const toggle = row.closest(".settings-row")?.querySelector("button");
    expect(toggle).toBeDisabled();
    expect(screen.getByText(/no effect while Task Master is off/i)).toBeInTheDocument();
  });

  it.each([
    ["Lean launch", "leanLaunch", true],
    ["Pause auto-claim", "autoClaimPaused", false],
    ["Review while CI runs", "reviewDuringCi", true],
    ["Auto-approve worker follow-ups", "autoApproveFollowUps", false],
    ["Sign task commits", "signCommits", false],
  ] as const)("'%s' writes %s, from %s", async (label, key, stored) => {
    useDashboardStore.setState({
      settings: makeAppSettings({ taskMaster: makeTaskMaster({ enabled: "on" }) }),
    });
    const toggle = (await rowOf(label)).querySelector("button") as HTMLElement;
    expect(toggle).not.toBeDisabled();
    expect(toggle).toHaveAttribute("aria-pressed", String(stored));
    await userEvent.click(toggle);
    expectPatched({ [key]: !stored });
  });

  it.each([
    ["Max concurrent claims", "maxConcurrent", 2, 5],
    ["Per-task budget", "budgetMinutes", 120, 0],
    ["Feature build budget", "featureBudgetHours", 24, 8],
    ["Rate-limit grace period", "rateLimitGraceMinutes", 5, 0],
    ["Progress-comment throttle", "progressCommentMinutes", 15, 30],
  ] as const)("'%s' writes %s", async (label, key, stored, typed) => {
    const input = await typeInto(label, String(typed), stored);
    expect(input).toHaveValue(typed);
    expectPatched({ [key]: typed });
  });

  it.each([
    ["Automatic fix-up rounds", "maxAutoReturnRounds", 10, 0, "rounds", "unlimited"],
    ["Max tasks in review", "maxInReview", 0, 7, "no limit", "tasks"],
  ] as const)("'%s' writes %s and says what the value means", async (...args) => {
    const [label, key, stored, typed, before, after] = args;
    const row = await rowOf(label);
    expect(row).toHaveTextContent(before);
    await typeInto(label, String(typed), stored);
    expect(row).toHaveTextContent(after);
    expectPatched({ [key]: typed });
  });

  it("writes the three claim-pacing and the three nit sweep settings (#4159)", async () => {
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);
    await screen.findByText("Slow claiming: host load");
    const user = userEvent.setup();
    for (const [label, typed] of [
      ["Slow claiming: host load", "1.5"],
      ["Slow claiming: provider quota", "90"],
      ["Slow claiming: rate-limited tasks", "3"],
      ["Nit sweep: batch size", "25"],
      ["Nit sweep: longest wait", "3"],
    ]) {
      const row = screen.getByText(label).closest(".settings-row") as HTMLElement;
      const input = row.querySelector("input[type=number]") as HTMLInputElement;
      await user.clear(input);
      await user.type(input, typed);
      await user.tab();
    }
    const auto = screen.getByText("Nit sweep: approve automatically").closest(".settings-row");
    await user.click(auto!.querySelector("button") as HTMLElement);

    const tm = useDashboardStore.getState().settings.taskMaster;
    expect(tm.pacing).toEqual({
      maxLoadPerCore: 1.5,
      quotaSlowdownPercent: 90,
      rateLimitParkThreshold: 3,
    });
    expect(tm.nitSweep).toEqual({ minItems: 25, maxAgeDays: 3, autoApprove: true });
    __flushPendingSettingsPatchForTests();
  });

  it("commits the trusted logins list as a trimmed array on blur", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const input = await screen.findByLabelText("Trusted GitHub logins");
    await user.type(input, " octocat ,, my-bot ");
    await user.tab();

    expect(useDashboardStore.getState().settings.taskMaster.trustedLogins).toEqual([
      "octocat",
      "my-bot",
    ]);
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { trustedLogins: ["octocat", "my-bot"] } }),
      }),
    );
  });

  it("sends the overlap ignore list on blur, one pattern per line", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);
    useDashboardStore.setState({
      settings: makeAppSettings({ taskMaster: makeTaskMaster({ enabled: "on" }) }),
    });

    const input = await screen.findByLabelText("Files that may overlap");
    await user.clear(input);
    await user.type(input, " docs/** {Enter}{Enter}a.txt");
    await user.tab();
    __flushPendingSettingsPatchForTests();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { fileOverlapIgnore: ["docs/**", "a.txt"] } }),
      }),
    );
  });

  it("disables the overlap ignore list while the overlap switch is off", async () => {
    useDashboardStore.setState({
      settings: makeAppSettings({
        taskMaster: makeTaskMaster({ enabled: "on", avoidFileOverlap: false }),
      }),
    });
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    expect(await screen.findByLabelText("Files that may overlap")).toBeDisabled();
  });

  it("disables the overlap ignore list while Task Master is off", async () => {
    useDashboardStore.setState({
      settings: makeAppSettings({
        taskMaster: makeTaskMaster({ enabled: "off", avoidFileOverlap: true }),
      }),
    });
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    expect(await screen.findByLabelText("Files that may overlap")).toBeDisabled();
  });

  it("surfaces Task Master's own install-wide agent defaults as the lowest resolution tier", async () => {
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);
    expect(await screen.findByText(/then the defaults above/i)).toBeInTheDocument();
  });

  it("adds, reorders and removes providers, with the switch off for a list of one", async () => {
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);
    const providers = () => useDashboardStore.getState().settings.taskMaster.providers;
    const fallback = await screen.findByRole("button", {
      name: "Use the next provider when one is out",
    });
    expect(fallback).toBeDisabled();
    expect(screen.getByText("Add a second provider to turn this on.")).toBeInTheDocument();

    const add = screen.getByText("Providers").closest(".settings-row");
    pickDropdownOption(add!.querySelector<HTMLElement>(".ui-dropdown-field")!, "codex");
    expect(providers()).toEqual(["claude", "codex"]);
    await userEvent.click(fallback);
    expect(useDashboardStore.getState().settings.taskMaster.providerFallback).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "Move Codex up" }));
    expect(providers()).toEqual(["codex", "claude"]);
    await userEvent.click(screen.getByRole("button", { name: "Move Codex down" }));
    expect(providers()).toEqual(["claude", "codex"]);
    await userEvent.click(screen.getByRole("button", { name: "Remove Claude Code" }));
    expect(providers()).toEqual(["codex"]);
    expect(useDashboardStore.getState().settings.taskMaster.providerFallback).toBe(false);
  });

  it("commits a provider dragged by its handle, and says which is on no host", async () => {
    useDashboardStore.setState((state) => ({
      settings: {
        ...state.settings,
        taskMaster: { ...state.settings.taskMaster, providers: ["claude", "codex"] },
      },
      hosts: [
        {
          id: "local",
          clis: [{ id: "agent:codex", command: "codex", kind: "agent", available: false }],
        },
      ] as never,
    }));
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);
    const second = (await screen.findByText("Codex", { selector: ".provider-name" })).closest(
      "li",
    )!;
    expect(second).toHaveTextContent("On no host");
    // Unreported is not "nowhere".
    expect(second.previousElementSibling).not.toHaveTextContent("On no host");

    const box = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 100 }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const row = this.dataset.dragId;
      return row === undefined ? box(0, 40) : box(Number(row) * 20, Number(row) * 20 + 20);
    });
    const grip = second.querySelector(".provider-grip")!;
    const pointer = { pointerId: 1, isPrimary: true, button: 0, clientX: 10 };
    fireEvent.pointerDown(grip, { ...pointer, clientY: 30 });
    fireEvent.pointerMove(grip, { ...pointer, clientY: 2 });
    fireEvent.pointerUp(grip, { ...pointer, clientY: 2 });
    expect(useDashboardStore.getState().settings.taskMaster.providers).toEqual(["codex", "claude"]);
  });

  it("lets the Default review agent dropdown override the install-wide default", async () => {
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const reviewRow = await screen.findByText("Default review agent");
    const reviewSelect = reviewRow
      .closest(".settings-row")
      ?.querySelector<HTMLElement>(".ui-dropdown-field") as HTMLElement;
    expect(dropdownValue(reviewSelect)).toBe("none");
    pickDropdownOption(reviewSelect, "agy");
    expect(useDashboardStore.getState().settings.taskMaster.defaultReviewAgent).toBe("agy");
  });
});
