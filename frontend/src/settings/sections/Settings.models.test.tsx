// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ModelsSection } from "./ModelsSection.js";
import { useDashboardStore } from "../../store/index.js";
import { __flushPendingSettingsPatchForTests } from "../../store/slices/ui.js";
import { DEFAULT_SETTINGS } from "../../api/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { dropdownOptions, dropdownValue, pickDropdownOption } from "../../test/dropdown.js";

// Ergonomics coverage for ModelsSection — NOT the regression test for the
// route↔client shape mismatch that crashed this pane. That's
// test/routes/opencode-models.test.ts, which pins the actual wire contract;
// a mocked-catalog component test like this one would pass identically
// whether the real route wraps the array or not.
const MODELS = ["anthropic/claude-sonnet-4-5", "openrouter/minimax-m3"];
const AGY_MODELS = ["gemini-3.1-pro-high", "claude-sonnet-4-6"];
const CODEX_MODELS = ["gpt-6-astra", "gpt-5.6-sol"];
// Issue #1784 — mcode's catalog is `provider/model` ids.
const MCODE_MODELS = ["minimax/MiniMax-M3.1-Flash", "minimax/MiniMax-M3"];

// Every model CLI detected, so the grid stays fully open. A test that cares
// about the "Show N more" collapse overrides `/api/agents`.
const DETECTED_AGENTS = ["claude", "codex", "opencode", "agy", "mcode", "grok"].map((id) => ({
  id: `agent:${id}`,
  title: id,
  command: id,
  kind: "agent" as const,
  available: true,
  path: `/usr/bin/${id}`,
  emits: [] as string[],
}));

describe("Settings -> Models", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  const routeFetch = (overrides: Record<string, () => Response | Promise<Response>> = {}) =>
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && overrides[url]) return Promise.resolve(overrides[url]());
      if (url === "/api/opencode/models" && method === "GET") {
        return Promise.resolve(jsonResponse(200, MODELS));
      }
      if (url === "/api/agy/models" && method === "GET") {
        return Promise.resolve(jsonResponse(200, AGY_MODELS));
      }
      if (url === "/api/codex/models" && method === "GET") {
        return Promise.resolve(jsonResponse(200, CODEX_MODELS));
      }
      if (url === "/api/mcode/models" && method === "GET") {
        return Promise.resolve(jsonResponse(200, MCODE_MODELS));
      }
      if (url === "/api/grok/models" && method === "GET") {
        return Promise.resolve(jsonResponse(200, ["grok-4.6"]));
      }
      if (url === "/api/agents" && method === "GET") {
        return Promise.resolve(jsonResponse(200, DETECTED_AGENTS));
      }
      if (url === "/api/settings" && method === "PATCH") {
        return Promise.resolve(jsonResponse(200, DEFAULT_SETTINGS));
      }
      return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
    });

  const patchBodies = () =>
    fetchMock.mock.calls
      .filter(([url, init]) => url === "/api/settings" && init?.method === "PATCH")
      .map(([, init]) => init.body as string);

  // Flushed rather than waited for: the settings PATCH is debounced
  // (SETTINGS_PATCH_DEBOUNCE_MS), and racing that against a wait is what
  // made this flake under full-suite load. Flushing settles it, and
  // api.patchSettings reaches fetch() synchronously — so the call has
  // already been made by the time the flush returns, and there is no wait
  // left to time out.
  const expectPatch = (body: unknown) => {
    __flushPendingSettingsPatchForTests();
    expect(patchBodies()).toContain(JSON.stringify(body));
  };

  const settle = () => new Promise((r) => setTimeout(r, 700));

  beforeEach(() => {
    fetchMock = vi.fn();
    routeFetch();
    vi.stubGlobal("fetch", fetchMock);
    useDashboardStore.setState({ settings: DEFAULT_SETTINGS, settingsLoaded: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("populates the opencode selects from the catalog", async () => {
    render(<ModelsSection />);

    for (const name of [
      "opencode implementer model",
      "opencode reviewer model",
      "opencode small model",
    ]) {
      const select = screen.getByRole("combobox", { name });
      await waitFor(() =>
        expect(dropdownOptions(select).map((o) => o.label)).toEqual([
          "opencode default",
          ...MODELS,
        ]),
      );
    }
  });

  it("offers opusplan for Claude Code and PATCHes it", async () => {
    render(<ModelsSection />);

    const select = screen.getByRole("combobox", { name: "Claude Code implementer model" });
    const options = dropdownOptions(select).map((o) => o.value);
    expect(options).toEqual(expect.arrayContaining(["opusplan", "opusplan[1m]", "__custom__"]));
    pickDropdownOption(select, "opusplan");

    expect(useDashboardStore.getState().settings.claudeCode.defaultModel).toBe("opusplan");
    await expectPatch({ claudeCode: { defaultModel: "opusplan" } });
  });

  it("saves a Claude Code delegate model and clears it back to no delegation", async () => {
    render(<ModelsSection />);

    const select = screen.getByRole("combobox", { name: "Claude Code delegate model" });
    expect(dropdownValue(select)).toBe("");
    pickDropdownOption(select, "sonnet");
    expect(useDashboardStore.getState().settings.claudeCode.delegateModel).toBe("sonnet");
    await expectPatch({ claudeCode: { delegateModel: "sonnet" } });

    pickDropdownOption(select, "");
    expect(useDashboardStore.getState().settings.claudeCode.delegateModel).toBeNull();
  });

  it("saves a delegate model for every CLI", async () => {
    render(<ModelsSection />);

    pickDropdownOption(
      await screen.findByRole("combobox", { name: "Codex delegate model" }),
      "gpt-5.6-sol",
    );
    expect(useDashboardStore.getState().settings.codex.delegateModel).toBe("gpt-5.6-sol");

    const opencodeSelect = screen.getByRole("combobox", { name: "opencode delegate model" });
    await waitFor(() => expect(dropdownOptions(opencodeSelect).length).toBeGreaterThan(1));
    pickDropdownOption(opencodeSelect, "openrouter/minimax-m3");
    expect(useDashboardStore.getState().settings.opencode.delegateModel).toBe(
      "openrouter/minimax-m3",
    );

    pickDropdownOption(
      await screen.findByRole("combobox", {
        name: /agy delegate model|Antigravity delegate model/i,
      }),
      "claude-sonnet-4-6",
    );
    expect(useDashboardStore.getState().settings.agy.delegateModel).toBe("claude-sonnet-4-6");

    pickDropdownOption(
      await screen.findByRole("combobox", {
        name: /mcode delegate model|MiniMax Code delegate model/i,
      }),
      "minimax/MiniMax-M3",
    );
    expect(useDashboardStore.getState().settings.mcode.delegateModel).toBe("minimax/MiniMax-M3");
  });

  it("saves a Claude Code small model (a full id)", async () => {
    render(<ModelsSection />);

    pickDropdownOption(
      screen.getByRole("combobox", { name: "Claude Code small model" }),
      "claude-haiku-5-5",
    );

    expect(useDashboardStore.getState().settings.claudeCode.smallModel).toBe("claude-haiku-5-5");
    await expectPatch({ claudeCode: { smallModel: "claude-haiku-5-5" } });
  });

  // Issue #2032 — the small model becomes ANTHROPIC_DEFAULT_HAIKU_MODEL, the
  // variable the `haiku` alias resolves TO, so an alias there breaks every
  // haiku-backed feature (e.g. /goal). The picker must not offer aliases.
  it("does not offer model aliases as a small model", () => {
    render(<ModelsSection />);
    const select = screen.getByRole("combobox", { name: "Claude Code small model" });
    const values = dropdownOptions(select).map((o) => o.value);
    for (const alias of ["haiku", "sonnet", "opus", "fable", "opusplan"]) {
      expect(values).not.toContain(alias);
    }
    expect(values).toContain("claude-haiku-5-5");
  });

  it("warns when an alias is already stored as the small model", () => {
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        claudeCode: {
          defaultModel: null,
          reviewerModel: null,
          delegateModel: null,
          smallModel: "haiku",
        },
      },
      settingsLoaded: true,
    });
    render(<ModelsSection />);
    expect(screen.getByText(/is a model alias, not a full model id/)).toBeTruthy();
  });

  it("shows no alias warning for a full id or an unset small model", () => {
    render(<ModelsSection />);
    expect(screen.queryByText(/is a model alias/)).toBeNull();
  });

  it("PATCHes null when a CLI is set back to its default", async () => {
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        codex: { defaultModel: "gpt-5.6-sol", reviewerModel: null, delegateModel: null },
      },
      settingsLoaded: true,
    });
    render(<ModelsSection />);

    const select = screen.getByRole("combobox", { name: "Codex implementer model" });
    expect(dropdownValue(select)).toBe("gpt-5.6-sol");
    pickDropdownOption(select, "");

    await expectPatch({ codex: { defaultModel: null } });
  });

  it("saves a custom model ID on blur", async () => {
    const user = userEvent.setup();
    render(<ModelsSection />);

    pickDropdownOption(
      screen.getByRole("combobox", { name: "Claude Code implementer model" }),
      "__custom__",
    );
    const input = screen.getByRole("textbox", { name: /Claude Code implementer model \(custom/ });
    // `[[` is user-event's escape for a literal `[`.
    await user.type(input, "claude-opus-4-5[[1m]");
    // Nothing is saved while typing.
    await settle();
    expect(patchBodies()).toEqual([]);
    await user.tab();

    await expectPatch({ claudeCode: { defaultModel: "claude-opus-4-5[1m]" } });
  });

  it("saves a custom model ID on Enter", async () => {
    const user = userEvent.setup();
    render(<ModelsSection />);

    pickDropdownOption(
      screen.getByRole("combobox", { name: "Codex implementer model" }),
      "__custom__",
    );
    await user.type(
      screen.getByRole("textbox", { name: /Codex implementer model \(custom/ }),
      "gpt-7{Enter}",
    );

    await expectPatch({ codex: { defaultModel: "gpt-7" } });
  });

  it("rejects an invalid custom model ID with an inline error and no PATCH", async () => {
    const user = userEvent.setup();
    render(<ModelsSection />);

    pickDropdownOption(
      screen.getByRole("combobox", { name: "Claude Code implementer model" }),
      "__custom__",
    );
    await user.type(
      screen.getByRole("textbox", { name: /Claude Code implementer model \(custom/ }),
      "bad model;rm",
    );
    await user.tab();

    expect(await screen.findByRole("alert")).toHaveTextContent(/letters, digits/i);
    await settle();
    expect(patchBodies()).toEqual([]);
    expect(useDashboardStore.getState().settings.claudeCode.defaultModel).toBeNull();
  });

  it("clears the setting when the custom field is emptied", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        claudeCode: {
          defaultModel: "claude-opus-4-5",
          reviewerModel: null,
          delegateModel: null,
          smallModel: null,
        },
      },
      settingsLoaded: true,
    });
    render(<ModelsSection />);

    const input = screen.getByRole("textbox", { name: /Claude Code implementer model \(custom/ });
    await user.clear(input);
    await user.tab();

    await expectPatch({ claudeCode: { defaultModel: null } });
  });

  it("opens in custom mode for a stored value the list doesn't know", () => {
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        claudeCode: {
          defaultModel: "claude-opus-4-5",
          reviewerModel: null,
          delegateModel: null,
          smallModel: null,
        },
      },
      settingsLoaded: true,
    });
    render(<ModelsSection />);

    expect(
      dropdownValue(screen.getByRole("combobox", { name: "Claude Code implementer model" })),
    ).toBe("__custom__");
    expect(
      screen.getByRole("textbox", { name: /Claude Code implementer model \(custom/ }),
    ).toHaveValue("claude-opus-4-5");
  });

  it("populates the agy select from /api/agy/models and PATCHes the choice", async () => {
    render(<ModelsSection />);

    const select = screen.getByRole("combobox", { name: "Antigravity implementer model" });
    await waitFor(() =>
      expect(dropdownOptions(select).map((o) => o.label)).toContain("gemini-3.1-pro-high"),
    );
    pickDropdownOption(select, "gemini-3.1-pro-high");

    await expectPatch({ agy: { defaultModel: "gemini-3.1-pro-high" } });
  });

  // Issue #1784 — the MiniMax Code group reads mcode's own catalog.
  it("populates the MiniMax Code select from /api/mcode/models and PATCHes the choice", async () => {
    render(<ModelsSection />);

    const select = screen.getByRole("combobox", { name: "MiniMax Code implementer model" });
    await waitFor(() =>
      expect(dropdownOptions(select).map((o) => o.label)).toContain("minimax/MiniMax-M3.1-Flash"),
    );
    pickDropdownOption(select, "minimax/MiniMax-M3.1-Flash");

    await expectPatch({ mcode: { defaultModel: "minimax/MiniMax-M3.1-Flash" } });
  });

  it("offers grok's own models for Grok Build and PATCHes the choice", async () => {
    render(<ModelsSection />);
    const select = screen.getByRole("combobox", { name: "Grok Build reviewer model" });
    await waitFor(() => expect(dropdownOptions(select).map((o) => o.label)).toContain("grok-4.6"));
    pickDropdownOption(select, "grok-4.6");
    await expectPatch({ grok: { reviewerModel: "grok-4.6" } });
  });

  it("selecting an opencode model PATCHes settings.opencode with the chosen key only", async () => {
    render(<ModelsSection />);

    const select = screen.getByRole("combobox", { name: "opencode implementer model" });
    await waitFor(() =>
      expect(dropdownOptions(select).map((o) => o.label)).toContain("anthropic/claude-sonnet-4-5"),
    );
    pickDropdownOption(select, "anthropic/claude-sonnet-4-5");

    expect(useDashboardStore.getState().settings.opencode?.implementerModel).toBe(
      "anthropic/claude-sonnet-4-5",
    );
    await expectPatch({ opencode: { implementerModel: "anthropic/claude-sonnet-4-5" } });
  });

  it("shows a hint when the opencode catalog fails to load, without blanking agy", async () => {
    routeFetch({ "/api/opencode/models": () => jsonResponse(500, { message: "boom" }) });
    render(<ModelsSection />);

    expect(await screen.findByText(/couldn't load the model list/i)).toBeInTheDocument();
    const agySelect = screen.getByRole("combobox", { name: "Antigravity implementer model" });
    await waitFor(() =>
      expect(dropdownOptions(agySelect).map((o) => o.label)).toContain("gemini-3.1-pro-high"),
    );
  });

  // The backend's listOpenCodeModels() swallows every exec failure (including
  // "opencode not installed") into a 200 `[]`, so THIS branch — not the
  // HTTP-error one above — is what a user without opencode actually sees.
  it("shows a hint when the opencode catalog is empty (e.g. opencode not installed)", async () => {
    routeFetch({ "/api/opencode/models": () => jsonResponse(200, []) });
    render(<ModelsSection />);

    expect(
      await screen.findByText(/No models found.*opencode is installed.*provider configured/i),
    ).toBeInTheDocument();
  });

  it("shows hints when the agy catalog fails or is empty", async () => {
    routeFetch({ "/api/agy/models": () => jsonResponse(500, { message: "boom" }) });
    const first = render(<ModelsSection />);
    expect(await screen.findByText(/couldn't load the agy model list/i)).toBeInTheDocument();
    first.unmount();

    routeFetch({ "/api/agy/models": () => jsonResponse(200, []) });
    render(<ModelsSection />);
    expect(await screen.findByText(/agy is installed and signed in/i)).toBeInTheDocument();
  });

  it("tolerates a malformed (non-array) catalog response", async () => {
    routeFetch({ "/api/agy/models": () => jsonResponse(200, { models: AGY_MODELS }) });
    render(<ModelsSection />);

    expect(await screen.findByText(/agy is installed and signed in/i)).toBeInTheDocument();
  });

  it("opening Custom… and leaving the field doesn't reset a stored default", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        claudeCode: {
          defaultModel: "opus",
          reviewerModel: null,
          delegateModel: null,
          smallModel: null,
        },
      },
      settingsLoaded: true,
    });
    render(<ModelsSection />);

    pickDropdownOption(
      screen.getByRole("combobox", { name: "Claude Code implementer model" }),
      "__custom__",
    );
    const input = screen.getByRole("textbox", { name: /Claude Code implementer model \(custom/ });
    expect(input).toHaveValue("opus");
    await user.click(input);
    await user.tab();

    await settle();
    expect(patchBodies()).toEqual([]);
    expect(useDashboardStore.getState().settings.claudeCode.defaultModel).toBe("opus");
  });

  it("re-syncs the custom field when the stored value changes underneath it", async () => {
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        claudeCode: {
          defaultModel: "claude-opus-4-5",
          reviewerModel: null,
          delegateModel: null,
          smallModel: null,
        },
      },
      settingsLoaded: true,
    });
    render(<ModelsSection />);
    const input = screen.getByRole("textbox", { name: /Claude Code implementer model \(custom/ });
    expect(input).toHaveValue("claude-opus-4-5");

    act(() => {
      useDashboardStore.setState({
        settings: {
          ...DEFAULT_SETTINGS,
          claudeCode: {
            defaultModel: "claude-sonnet-4-6",
            reviewerModel: null,
            delegateModel: null,
            smallModel: null,
          },
        },
      });
    });

    await waitFor(() => expect(input).toHaveValue("claude-sonnet-4-6"));
  });

  it("lists Codex models from the live catalog, falling back to a snapshot when it's empty", async () => {
    const first = render(<ModelsSection />);
    const select = screen.getByRole("combobox", { name: "Codex implementer model" });
    await waitFor(() =>
      expect(dropdownOptions(select).map((o) => o.value)).toEqual([
        "",
        ...CODEX_MODELS,
        "__custom__",
      ]),
    );
    first.unmount();

    routeFetch({ "/api/codex/models": () => jsonResponse(200, []) });
    render(<ModelsSection />);
    const fallback = screen.getByRole("combobox", { name: "Codex implementer model" });
    await waitFor(() =>
      expect(dropdownOptions(fallback).map((o) => o.label)).toContain("gpt-6-astra"),
    );
    expect(dropdownOptions(fallback).map((o) => o.label)).not.toContain("gpt-5.5");
  });

  // The reviewer is the last line of defence on a Task Master task: a
  // separate session with its own context, judging the diff against the
  // issue's acceptance criteria. When it resolves to the implementer's
  // model it is still a separate context, but not a second opinion in the
  // sense that matters — same weights, same blind spots. The dropdown can
  // only show which model is selected, so the warning has to be stated.
  describe("reviewer/implementer model collapse", () => {
    // The note compares the models the two roles ACTUALLY run — the
    // worker's and the reviewer's — and those come from two independent
    // agent settings, so they can be different CLIs. It is shown only
    // under the REVIEW agent's CLI, because under any other CLI the
    // reviewer-model setting is inert.
    //
    // Only fires when both models are explicitly configured: with nothing
    // configured there is no deliberate choice being silently inherited, so
    // warning would be noise about nothing.
    const warning = /Your reviewer runs on the same model as your worker/i;

    const withAgents = (
      workerAgent: string,
      reviewAgent: string,
      extra: Record<string, unknown> = {},
    ) => ({
      ...DEFAULT_SETTINGS,
      taskMaster: {
        ...DEFAULT_SETTINGS.taskMaster,
        defaultAgent: workerAgent,
        defaultReviewAgent: reviewAgent,
      },
      ...extra,
    });

    it("warns when the worker and the reviewer land on the same model", () => {
      useDashboardStore.setState({
        settings: withAgents("claude", "claude", {
          claudeCode: {
            defaultModel: "opusplan",
            reviewerModel: null,
            delegateModel: null,
            smallModel: null,
          },
        }) as typeof DEFAULT_SETTINGS,
        settingsLoaded: true,
      });
      render(<ModelsSection />);
      expect(screen.getByText(warning)).toBeInTheDocument();
    });

    it("names both per-task directives in the note", () => {
      // A task's `Reviewer-Model:` line outranks the install-wide tier, so
      // an unqualified "no second opinion" would be false for exactly the
      // users who pinned one — and reads as their directive being ignored,
      // which is the opposite of what the backend does. The clause was
      // dropped once already; this pins it.
      //
      // `Model:` is named alongside it because it applies to BOTH roles:
      // the panel cannot see task bodies, so a task's `Model:` can create a
      // collapse the panel never sees, and can also make the model named
      // here the wrong one.
      useDashboardStore.setState({
        settings: withAgents("claude", "claude", {
          claudeCode: {
            defaultModel: "opusplan",
            reviewerModel: null,
            delegateModel: null,
            smallModel: null,
          },
        }) as typeof DEFAULT_SETTINGS,
        settingsLoaded: true,
      });
      render(<ModelsSection />);
      // Assert on the note's OWN text, not on fragments of it. The previous
      // pair of assertions — /A task's own/i and /applies to both roles/i —
      // pinned that a per-task clause EXISTS, but neither one is about
      // `Model:`: the note's final clause still says "applies to both roles"
      // after `Model:` is dropped from the first one, so the whole point of
      // this commit's copy was unpinned.
      //
      // The lookbehind is load-bearing, and it is the whole reason this
      // assertion can be trusted. WITHOUT it the regex matches inside
      // `"Reviewer-Model:"` — that token ENDS with the substring `Model:` —
      // so renaming the first clause's `Model:` to `Reviewer-Model:` leaves
      // the note reading "Reviewer-Model: / Reviewer-Model:", which still
      // contains the run "Model: / Reviewer-Model:" and still matches. The
      // `(?<![-\w])` says the `Model:` must not be the tail of a
      // hyphenated token.
      //
      // Verified by mutation, both ways:
      //   - rename ONLY the first clause's `Model:` → `Reviewer-Model:`
      //     (leaving the "/ Reviewer-Model:" that follows it) → red;
      //   - rename BOTH occurrences → `Reviewer-Model:` → red.
      const note = screen.getByText(/no second opinion/i).closest("p");
      expect(note?.textContent ?? "").toMatch(/(?<![-\w])Model:\s*\/\s*Reviewer-Model:/);
      // The note's TRAILING clause is a second, separate claim: that
      // `Model:` — not just `Reviewer-Model:` — applies to BOTH roles.
      // Deleting that clause wholesale used to leave this file green, so the
      // claim is pinned here too, with the same lookbehind:
      // "Reviewer-Model: applies to both roles" must not satisfy it.
      //
      // What is pinned is the "applies to both roles" claim, not the whole
      // clause: the consequence half ("so it can also make them the same")
      // is prose the assertion does not reach, and deleting just that half
      // still leaves this test green. Read the assertion as covering the
      // claim it names, not the sentence around it.
      expect(note?.textContent ?? "").toMatch(/(?<![-\w])Model:\s*applies to both roles/);
    });

    it("does NOT warn when the review agent is a different CLI with a different model", () => {
      // The case that matters most: a reviewer on a different CLI is the
      // cheapest way to get a genuinely different model. Codee's own two
      // roles are identical (gpt-5 vs gpt-5), but the worker runs claude
      // on opusplan — so there IS a second opinion and no warning.
      useDashboardStore.setState({
        settings: withAgents("claude", "codex", {
          claudeCode: {
            defaultModel: "opusplan",
            reviewerModel: null,
            delegateModel: null,
            smallModel: null,
          },
          codex: { defaultModel: "gpt-5", reviewerModel: null, delegateModel: null },
        }) as typeof DEFAULT_SETTINGS,
        settingsLoaded: true,
      });
      render(<ModelsSection />);
      expect(screen.queryByText(warning)).not.toBeInTheDocument();
    });

    it("shows the note only under the review agent's CLI", () => {
      useDashboardStore.setState({
        settings: withAgents("claude", "claude", {
          claudeCode: {
            defaultModel: "opusplan",
            reviewerModel: null,
            delegateModel: null,
            smallModel: null,
          },
        }) as typeof DEFAULT_SETTINGS,
        settingsLoaded: true,
      });
      render(<ModelsSection />);
      // Exactly one note, and it is in Claude Code's block — the reviewer
      // model row of every other CLI is inert for this install.
      expect(screen.getAllByText(warning)).toHaveLength(1);
      const claudeRow = screen.getByTestId("models-row-claude");
      expect(within(claudeRow).getByText(warning)).toBeInTheDocument();
    });

    it("does not warn when the reviewer names a different model", () => {
      useDashboardStore.setState({
        settings: withAgents("claude", "claude", {
          claudeCode: { defaultModel: "opusplan", reviewerModel: "haiku", smallModel: null },
        }) as typeof DEFAULT_SETTINGS,
        settingsLoaded: true,
      });
      render(<ModelsSection />);
      expect(screen.queryByText(warning)).not.toBeInTheDocument();
    });

    it("does not warn when neither role has a model configured", () => {
      useDashboardStore.setState({
        settings: withAgents("claude", "claude", {
          claudeCode: {
            defaultModel: null,
            reviewerModel: null,
            delegateModel: null,
            smallModel: null,
          },
        }) as typeof DEFAULT_SETTINGS,
        settingsLoaded: true,
      });
      render(<ModelsSection />);
      expect(screen.queryByText(warning)).not.toBeInTheDocument();
    });

    it("warns for opencode when both roles name the same model", () => {
      // opencode is the one family with divergent fallback semantics — its
      // roles never cross-fall-back — so it is the case most worth pinning
      // at the component level too.
      useDashboardStore.setState({
        settings: withAgents("opencode", "opencode", {
          opencode: {
            implementerModel: "opencode-go/minimax-m3.1-flash-free",
            reviewerModel: "opencode-go/minimax-m3.1-flash-free",
            defaultSmallModel: null,
          },
        }) as typeof DEFAULT_SETTINGS,
        settingsLoaded: true,
      });
      render(<ModelsSection />);
      expect(screen.getByText(warning)).toBeInTheDocument();
    });

    it("does not warn for opencode when the reviewer model is unset", () => {
      // opencode's roles never cross-fall-back: an unset reviewer model
      // means "no override" (opencode's own default), so it is not the
      // implementer's model and there is no install-wide collapse to report.
      useDashboardStore.setState({
        settings: withAgents("opencode", "opencode", {
          opencode: {
            implementerModel: "opencode-go/minimax-m3.1-flash-free",
            reviewerModel: null,
            defaultSmallModel: null,
          },
        }) as typeof DEFAULT_SETTINGS,
        settingsLoaded: true,
      });
      render(<ModelsSection />);
      expect(screen.queryByText(warning)).not.toBeInTheDocument();
    });

    it("does not warn when there is no review agent", () => {
      useDashboardStore.setState({
        settings: withAgents("claude", "none", {
          claudeCode: {
            defaultModel: "opusplan",
            reviewerModel: null,
            delegateModel: null,
            smallModel: null,
          },
        }) as typeof DEFAULT_SETTINGS,
        settingsLoaded: true,
      });
      render(<ModelsSection />);
      expect(screen.queryByText(warning)).not.toBeInTheDocument();
    });

    it("keeps the live region mounted, so the warning's arrival is announced", () => {
      // A polite live region only reliably announces a MUTATION to a region
      // that already existed: one inserted together with its content is
      // missed by most screen readers. And the note appears exactly when
      // the reviewer dropdown changes — the case this is for.
      //
      // So the region must exist BEFORE the warning does, and be the SAME
      // node afterwards. A region mounted with its content, or re-created
      // on the change, fails the identity assertion below.
      useDashboardStore.setState({
        settings: withAgents("claude", "claude", {
          claudeCode: { defaultModel: "opusplan", reviewerModel: "haiku", smallModel: null },
        }) as typeof DEFAULT_SETTINGS,
        settingsLoaded: true,
      });
      render(<ModelsSection />);

      const claudeRow = screen.getByTestId("models-row-claude");
      const region = within(claudeRow).getByRole("status");
      // Mounted, and empty — the reviewer is on haiku and the worker on
      // opusplan, so there is nothing to say yet.
      expect(region.textContent ?? "").toBe("");

      // Collapse the reviewer onto the worker's model: the note appears.
      act(() => {
        useDashboardStore.setState({
          settings: withAgents("claude", "claude", {
            claudeCode: {
              defaultModel: "opusplan",
              reviewerModel: null,
              delegateModel: null,
              smallModel: null,
            },
          }) as typeof DEFAULT_SETTINGS,
          settingsLoaded: true,
        });
      });

      // The SAME node, still mounted, now carrying the text. A region
      // re-created on the change would have a different identity.
      expect(within(claudeRow).getByRole("status")).toBe(region);
      expect(region.textContent ?? "").toMatch(/no second opinion/i);
    });
  });

  describe("CLI rows that are not on this host", () => {
    const agents = (available: Record<string, boolean>) =>
      ["claude", "codex", "opencode", "agy", "mcode", "grok"].map((id) => ({
        id: `agent:${id}`,
        title: id,
        command: id,
        kind: "agent" as const,
        available: available[id] ?? false,
        path: null,
        emits: [] as string[],
      }));

    it("collapses CLIs that are not detected, not selected, and have no saved model", async () => {
      const user = userEvent.setup();
      routeFetch({
        "/api/agents": () =>
          jsonResponse(
            200,
            agents({ claude: true, codex: false, opencode: false, agy: false, mcode: false }),
          ),
      });
      render(<ModelsSection />);

      expect(await screen.findByRole("button", { name: "Show 5 more CLIs" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      expect(screen.queryByRole("combobox", { name: "Codex implementer model" })).toBeNull();
      expect(screen.getByRole("combobox", { name: "Claude Code implementer model" })).toBeTruthy();
      expect(
        within(screen.getByTestId("models-row-claude")).queryByText("not detected"),
      ).toBeNull();

      await user.click(screen.getByRole("button", { name: "Show 5 more CLIs" }));
      expect(screen.getByRole("combobox", { name: "Codex implementer model" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Hide 5 CLIs" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      expect(within(screen.getByTestId("models-row-codex")).getByText("not detected")).toBeTruthy();
    });

    it("keeps a CLI with a saved model visible, and marks it not detected", async () => {
      routeFetch({
        "/api/agents": () => jsonResponse(200, agents({ claude: true })),
      });
      useDashboardStore.setState({
        settings: {
          ...DEFAULT_SETTINGS,
          codex: { defaultModel: "gpt-5.6-sol", reviewerModel: null, delegateModel: null },
        },
        settingsLoaded: true,
      });
      render(<ModelsSection />);

      expect(await screen.findByRole("button", { name: "Show 4 more CLIs" })).toBeInTheDocument();
      const row = screen.getByTestId("models-row-codex");
      expect(
        dropdownValue(within(row).getByRole("combobox", { name: "Codex implementer model" })),
      ).toBe("gpt-5.6-sol");
      expect(within(row).getByText("not detected")).toBeInTheDocument();
    });

    it("keeps the review agent visible even when that CLI was not detected", async () => {
      routeFetch({
        "/api/agents": () => jsonResponse(200, agents({ claude: true })),
      });
      useDashboardStore.setState({
        settings: {
          ...DEFAULT_SETTINGS,
          taskMaster: {
            ...DEFAULT_SETTINGS.taskMaster,
            defaultAgent: "claude",
            defaultReviewAgent: "opencode",
          },
        },
        settingsLoaded: true,
      });
      render(<ModelsSection />);

      expect(await screen.findByRole("button", { name: "Show 4 more CLIs" })).toBeInTheDocument();
      expect(
        screen.getByRole("combobox", { name: "opencode implementer model" }),
      ).toBeInTheDocument();
      expect(screen.queryByRole("combobox", { name: "Codex implementer model" })).toBeNull();
    });

    it("shows every CLI when none would otherwise remain", async () => {
      routeFetch({ "/api/agents": () => jsonResponse(200, agents({})) });
      useDashboardStore.setState({
        settings: {
          ...DEFAULT_SETTINGS,
          taskMaster: {
            ...DEFAULT_SETTINGS.taskMaster,
            defaultAgent: "nope",
            defaultReviewAgent: "none",
          },
        },
        settingsLoaded: true,
      });
      render(<ModelsSection />);

      expect(await screen.findAllByText("not detected")).toHaveLength(6);
      expect(screen.queryByRole("button", { name: /more CLIs|Hide \d/ })).toBeNull();
      expect(
        screen.getByRole("combobox", { name: "MiniMax Code implementer model" }),
      ).toBeInTheDocument();
    });

    it("shows every CLI, with no not-detected mark, when detection fails", async () => {
      let settle: (response: Response) => void = () => {};
      const pending = new Promise<Response>((resolve) => {
        settle = resolve;
      });
      routeFetch({ "/api/agents": () => pending });
      render(<ModelsSection />);

      expect(screen.getByRole("combobox", { name: "Codex implementer model" })).toBeInTheDocument();
      await act(async () => {
        settle(jsonResponse(500, { message: "boom" }));
      });
      expect(screen.queryByText("not detected")).toBeNull();
      expect(screen.getByRole("combobox", { name: "Codex implementer model" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /more CLIs|Hide \d/ })).toBeNull();
    });
  });

  it("keeps the card explanations on the row, and the column sentences in the header only", () => {
    render(<ModelsSection />);

    expect(screen.getAllByText("New sessions and workers.")).toHaveLength(1);
    expect(
      screen.getAllByText("Review sessions. Empty follows the implementer, except opencode."),
    ).toHaveLength(1);
    expect(screen.getAllByText("Background work. Only Claude Code and opencode.")).toHaveLength(1);

    const claude = within(screen.getByTestId("models-row-claude"));
    expect(claude.getByText("Empty follows the implementer.")).toBeInTheDocument();
    expect(claude.getByText("Background work.")).toBeInTheDocument();
    expect(claude.queryByText("New sessions and workers.")).toBeNull();

    const opencode = within(screen.getByTestId("models-row-opencode"));
    expect(opencode.getByText("Empty stays on opencode's own default.")).toBeInTheDocument();
    expect(opencode.queryByText(/except opencode/)).toBeNull();
  });
});
