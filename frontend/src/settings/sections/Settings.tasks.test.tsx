// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Settings } from "../../Settings.js";
import { useDashboardStore } from "../../store/index.js";
import { __flushPendingSettingsPatchForTests } from "../../store/slices/ui.js";
import { DEFAULT_SETTINGS, type ServerInfo } from "../../api/index.js";
import { makeAppSettings, makeTaskMaster, makeTaskMasterEnv } from "../../test/fixtures.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { dropdownValue, pickDropdownOption } from "../../test/dropdown.js";

// Task Master Settings UI follow-up — mirrors Settings.sessions.test.tsx's
// fake-in-memory-backend pattern: a fake server over global fetch, not a
// mocked store, so the real updateSettings()/PATCH wiring is exercised.
// The section always shows/writes EFFECTIVE values, never the -1/"inherit"
// sentinels stored settings.taskMaster actually carries — every assertion
// here checks the resolved (env-default-or-override) value.

const TEST_ENV = makeTaskMasterEnv();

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
      taskMasterEnv: TEST_ENV,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders every field at its environment default when settings carry only inherit sentinels", async () => {
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const enableRow = await screen.findByText("Enable Task Master");
    const enableToggle = enableRow.closest(".settings-row")?.querySelector("button");
    expect(enableToggle).toHaveAttribute("aria-pressed", "false");

    const maxRow = screen.getByText("Max concurrent claims");
    const maxInput = maxRow.closest(".settings-row")?.querySelector("input[type=number]");
    expect(maxInput).toHaveValue(2);
    expect(maxRow.closest(".settings-row")).toHaveTextContent(
      "set its Max task workers in Settings → Hosts",
    );

    const budgetRow = screen.getByText("Per-task budget");
    const budgetInput = budgetRow.closest(".settings-row")?.querySelector("input[type=number]");
    expect(budgetInput).toHaveValue(120);

    const throttleRow = screen.getByText("Progress-comment throttle");
    const throttleInput = throttleRow.closest(".settings-row")?.querySelector("input[type=number]");
    expect(throttleInput).toHaveValue(15);

    expect(screen.getByText("mullion-task")).toBeInTheDocument();
    expect(screen.getByText("60s")).toBeInTheDocument();
  });

  it("edits the Feature build budget and PATCHes the hours once committed", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const row = await screen.findByText("Feature build budget");
    const input = row.closest(".settings-row")?.querySelector("input[type=number]");
    expect(input).toHaveValue(24);
    await user.clear(input as HTMLInputElement);
    await user.type(input as HTMLInputElement, "8");
    await user.tab();

    expect(useDashboardStore.getState().settings.taskMaster.featureBudgetHours).toBe(8);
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

  it("enables Pause auto-claim once Task Master is resolved on, and PATCHes it", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        taskMaster: { ...DEFAULT_SETTINGS.taskMaster, enabled: "on" },
      },
    });
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const row = await screen.findByText("Pause auto-claim");
    const toggle = row.closest(".settings-row")?.querySelector("button") as HTMLElement;
    expect(toggle).not.toBeDisabled();

    await user.click(toggle);

    expect(useDashboardStore.getState().settings.taskMaster.autoClaimPaused).toBe(true);
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { autoClaimPaused: true } }),
      }),
    );
  });

  it("shows Lean launch on by default and PATCHes it off", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const row = await screen.findByText("Lean launch");
    const toggle = row.closest(".settings-row")?.querySelector("button") as HTMLElement;
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    await user.click(toggle);
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({ body: JSON.stringify({ taskMaster: { leanLaunch: false } }) }),
    );
  });

  it("edits Max concurrent claims and PATCHes the concrete override, not the sentinel, once the field is committed", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const row = await screen.findByText("Max concurrent claims");
    const input = row.closest(".settings-row")?.querySelector("input[type=number]");
    expect(input).not.toBeNull();

    await user.clear(input as HTMLInputElement);
    await user.type(input as HTMLInputElement, "5");
    await user.tab();

    expect(useDashboardStore.getState().settings.taskMaster.maxConcurrent).toBe(5);
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { maxConcurrent: 5 } }),
      }),
    );
  });

  it("turns Review while CI runs off from its default of on, and PATCHes it", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        taskMaster: { ...DEFAULT_SETTINGS.taskMaster, enabled: "on" },
      },
    });
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const label = await screen.findByText("Review while CI runs");
    const row = label.closest(".settings-row") as HTMLElement;
    await user.click(row.querySelector("button") as HTMLElement);

    expect(useDashboardStore.getState().settings.taskMaster.reviewDuringCi).toBe(false);
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { reviewDuringCi: false } }),
      }),
    );
  });

  it("turns Auto-approve worker follow-ups on from its default of off", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        taskMaster: { ...DEFAULT_SETTINGS.taskMaster, enabled: "on" },
      },
    });
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const label = await screen.findByText("Auto-approve worker follow-ups");
    const row = label.closest(".settings-row") as HTMLElement;
    await user.click(row.querySelector("button") as HTMLElement);

    expect(useDashboardStore.getState().settings.taskMaster.autoApproveFollowUps).toBe(true);
    __flushPendingSettingsPatchForTests();
  });

  it("turns Sign task commits on from its default of off (#4378)", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        taskMaster: { ...DEFAULT_SETTINGS.taskMaster, enabled: "on" },
      },
    });
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const label = await screen.findByText("Sign task commits");
    const row = label.closest(".settings-row") as HTMLElement;
    await user.click(row.querySelector("button") as HTMLElement);

    expect(useDashboardStore.getState().settings.taskMaster.signCommits).toBe(true);
    __flushPendingSettingsPatchForTests();
  });

  it("edits the three claim-pacing settings, clamped on commit (#4159)", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);
    await screen.findByText("Slow claiming: host load");

    for (const [label, typed] of [
      ["Slow claiming: host load", "1.5"],
      ["Slow claiming: provider quota", "200"],
      ["Slow claiming: rate-limited tasks", "3"],
    ]) {
      const row = screen.getByText(label).closest(".settings-row") as HTMLElement;
      const input = row.querySelector("input[type=number]") as HTMLInputElement;
      await user.clear(input);
      await user.type(input, typed);
      await user.tab();
    }

    expect(useDashboardStore.getState().settings.taskMaster.pacing).toEqual({
      maxLoadPerCore: 1.5,
      quotaSlowdownPercent: 100,
      rateLimitParkThreshold: 3,
    });
  });

  it("leaves a half-typed load limit alone and commits nothing for an empty one", async () => {
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);
    const row = (await screen.findByText("Slow claiming: host load")).closest(".settings-row");
    const input = row!.querySelector("input[type=number]") as HTMLInputElement;

    // What a browser reports while the text is "1.".
    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    fireEvent.blur(input);

    expect(input.value).toBe("1");
    expect(useDashboardStore.getState().settings.taskMaster.pacing.maxLoadPerCore).toBe(1);
  });

  it("edits the rate-limit grace period and shows its server default", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const label = await screen.findByText("Rate-limit grace period");
    const row = label.closest(".settings-row") as HTMLElement;
    expect(row).toHaveTextContent("Server default: 5 min.");
    const input = row.querySelector("input[type=number]") as HTMLInputElement;
    expect(input).toHaveValue(5);

    await user.clear(input);
    await user.type(input, "0");
    await user.tab();

    expect(useDashboardStore.getState().settings.taskMaster.rateLimitGraceMinutes).toBe(0);
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { rateLimitGraceMinutes: 0 } }),
      }),
    );
  });

  it("clamps Max concurrent claims to its upper bound while typing, so the displayed value never exceeds what's effective", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const row = await screen.findByText("Max concurrent claims");
    const input = row
      .closest(".settings-row")
      ?.querySelector("input[type=number]") as HTMLInputElement;

    await user.clear(input);
    await user.type(input, "25");
    await user.tab();

    // Clamped to 20 (the field's own max), not left at 25 to silently
    // resolve to the -1 sentinel -> env default server-side (independent
    // review, PR #480).
    expect(useDashboardStore.getState().settings.taskMaster.maxConcurrent).toBe(20);
    // Flush the debounced PATCH before this test ends — otherwise its
    // pending patch leaks into (and corrupts the asserted body of) the
    // next test's own PATCH via the store's shared debounce/merge state.
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({ method: "PATCH" }),
    );
  });

  it("clamps a cleared Max concurrent claims field up to 1 on commit, not down to 0 (Hermes review, PR #480, second pass)", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const row = await screen.findByText("Max concurrent claims");
    const input = row
      .closest(".settings-row")
      ?.querySelector("input[type=number]") as HTMLInputElement;

    await user.clear(input);
    await user.tab();

    // 0 has no meaning for this field, and a raw 0 would repair to the -1
    // "inherit" sentinel server-side rather than a fixed default — clamp
    // it up to the field's own min on commit instead.
    expect(useDashboardStore.getState().settings.taskMaster.maxConcurrent).toBe(1);
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { maxConcurrent: 1 } }),
      }),
    );
  });

  it("edits Per-task budget down to 0 (unlimited) and PATCHes 0, not the -1 sentinel, once the field is committed", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const row = await screen.findByText("Per-task budget");
    const input = row.closest(".settings-row")?.querySelector("input[type=number]");

    await user.clear(input as HTMLInputElement);
    await user.type(input as HTMLInputElement, "0");
    await user.tab();

    expect(useDashboardStore.getState().settings.taskMaster.budgetMinutes).toBe(0);
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { budgetMinutes: 0 } }),
      }),
    );
  });

  it("shows the install-wide round cap at its default of 10, and edits it down to 0 (unlimited)", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const label = await screen.findByText("Automatic fix-up rounds");
    const row = label.closest(".settings-row") as HTMLElement;
    const input = row.querySelector("input[type=number]") as HTMLInputElement;
    expect(input).toHaveValue(10);
    expect(row).toHaveTextContent("rounds");

    await user.clear(input);
    await user.type(input, "0");
    await user.tab();

    expect(useDashboardStore.getState().settings.taskMaster.maxAutoReturnRounds).toBe(0);
    expect(row).toHaveTextContent("unlimited");
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { maxAutoReturnRounds: 0 } }),
      }),
    );
  });

  it("shows Max tasks in review as no limit by default, and PATCHes a clamped limit", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const label = await screen.findByText("Max tasks in review");
    const row = label.closest(".settings-row") as HTMLElement;
    const input = row.querySelector("input[type=number]") as HTMLInputElement;
    expect(input).toHaveValue(0);
    expect(row).toHaveTextContent("no limit");
    expect(row).toHaveTextContent("Fix rounds and retries are never held.");

    await user.clear(input);
    await user.type(input, "250");
    await user.tab();

    expect(useDashboardStore.getState().settings.taskMaster.maxInReview).toBe(100);
    expect(row).not.toHaveTextContent("no limit");
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { maxInReview: 100 } }),
      }),
    );
  });

  it("does not persist a cleared budget field's transient 0 until the field is committed (blur/Enter)", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const row = await screen.findByText("Per-task budget");
    const input = row
      .closest(".settings-row")
      ?.querySelector("input[type=number]") as HTMLInputElement;

    // Clearing the field fires onChange(0) into local draft state — the
    // displayed value dips to 0, but nothing is committed to the store or
    // patched to the server while the field is still focused. This is the
    // fix for the Hermes review, PR #480 clear-then-pause race.
    await user.clear(input);
    expect(input).toHaveValue(0);
    // Stored setting is still the untouched inherit sentinel, not a
    // persisted 0 — only the on-screen draft dipped to 0.
    expect(useDashboardStore.getState().settings.taskMaster.budgetMinutes).toBe(
      DEFAULT_SETTINGS.taskMaster.budgetMinutes,
    );
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({ method: "PATCH" }),
    );

    await user.type(input, "45");
    await user.tab();

    expect(useDashboardStore.getState().settings.taskMaster.budgetMinutes).toBe(45);
    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ taskMaster: { budgetMinutes: 45 } }),
      }),
    );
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

  it("Reset writes every sentinel back in one patch, from an install with every field overridden", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      settings: makeAppSettings({
        taskMaster: makeTaskMaster({
          autoClaimPaused: true,
          enabled: "on",
          maxConcurrent: 5,
          budgetMinutes: 30,
          workerStartTimeoutMinutes: 10,
          progressCommentMinutes: 5,
          rateLimitGraceMinutes: 5,
          rateLimitMaxParkHours: 24,
          skipPermissions: "on",
          trustedLogins: [],
          reviewCiWaitMinutes: 30,
          maxAutoReturnRounds: 10,
          providers: ["codex"],
          defaultReviewAgent: "agy",
        }),
      }),
    });
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const resetRow = await screen.findByText("Reset to server defaults");
    const resetButton = resetRow.closest(".settings-row")?.querySelector("button") as HTMLElement;
    await user.click(resetButton);

    const tm = useDashboardStore.getState().settings.taskMaster;
    expect(tm.enabled).toBe("inherit");
    expect(tm.maxConcurrent).toBe(-1);
    expect(tm.budgetMinutes).toBe(-1);
    expect(tm.progressCommentMinutes).toBe(-1);
    expect(tm.rateLimitGraceMinutes).toBe(-1);
    expect(tm.skipPermissions).toBe("inherit");
    // autoClaimPaused and reviewCiWaitMinutes have no sentinel/inherit
    // concept (settings.ts's own doc comment) — Reset must not silently
    // clear either.
    expect(tm.autoClaimPaused).toBe(true);
    expect(tm.reviewCiWaitMinutes).toBe(30);

    __flushPendingSettingsPatchForTests();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          taskMaster: {
            enabled: "inherit",
            maxConcurrent: -1,
            budgetMinutes: -1,
            progressCommentMinutes: -1,
            rateLimitGraceMinutes: -1,
            rateLimitMaxParkHours: -1,
            skipPermissions: "inherit",
          },
        }),
      }),
    );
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

  it("falls back to a sane default before taskMasterEnv has ever loaded", async () => {
    useDashboardStore.setState({ taskMasterEnv: null });
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const maxRow = await screen.findByText("Max concurrent claims");
    const maxInput = maxRow.closest(".settings-row")?.querySelector("input[type=number]");
    // Same fallback table store.ts uses before the first server-info fetch
    // resolves — see FALLBACK_TASK_MASTER_ENV.
    expect(maxInput).toHaveValue(2);
  });

  it("falls back to 24 h for Longest rate-limit park when a legacy server-info omits rateLimitMaxParkHours", async () => {
    const legacyEnv = { ...makeTaskMasterEnv() } as Partial<ServerInfo["taskMasterEnv"]>;
    delete legacyEnv.rateLimitMaxParkHours;
    useDashboardStore.setState({
      taskMasterEnv: legacyEnv as ServerInfo["taskMasterEnv"],
    });
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const label = await screen.findByText("Longest rate-limit park");
    const row = label.closest(".settings-row") as HTMLElement;
    expect(row).toHaveTextContent("Server default: 24 h.");
    const input = row.querySelector("input[type=number]") as HTMLInputElement;
    expect(input).toHaveValue(24);
  });

  it("writes the three nit sweep settings", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="tasks" />);

    const rowOf = async (label: string) =>
      (await screen.findByText(label)).closest(".settings-row") as HTMLElement;
    const type = async (label: string, value: string) => {
      const input = (await rowOf(label)).querySelector("input[type=number]") as HTMLInputElement;
      await user.clear(input);
      await user.type(input, value);
      await user.tab();
    };

    await type("Nit sweep: batch size", "25");
    await type("Nit sweep: longest wait", "3");
    await user.click(
      (await rowOf("Nit sweep: approve automatically")).querySelector("button") as HTMLElement,
    );

    expect(useDashboardStore.getState().settings.taskMaster.nitSweep).toEqual({
      minItems: 25,
      maxAgeDays: 3,
      autoApprove: true,
    });
    __flushPendingSettingsPatchForTests();
  });
});
