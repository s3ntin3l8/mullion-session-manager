// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ModelsSection } from "./ModelsSection.js";
import { TaskMasterSection } from "./TaskMasterSection.js";
import { filterSettingsSections, SECTIONS } from "../settingsSections.js";
import { useDashboardStore } from "../../store/index.js";
import { __flushPendingSettingsPatchForTests } from "../../store/slices/ui.js";
import { DEFAULT_SETTINGS } from "../../api/index.js";
import { jsonResponse, modelList } from "../../test/jsonResponse.js";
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

const CATALOGS: Record<string, string[]> = {
  opencode: MODELS,
  agy: AGY_MODELS,
  codex: CODEX_MODELS,
  mcode: MCODE_MODELS,
  grok: ["grok-4.6"],
};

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
      const catalog = method === "GET" && CATALOGS[url.replace("/api/models/", "")];
      if (catalog) return Promise.resolve(jsonResponse(200, modelList(catalog)));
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

  const cell = (name: string) => screen.getByRole("combobox", { name: `${name} model` });
  const custom = (name: string) =>
    screen.getByRole("textbox", { name: new RegExp(`${name} model \\(custom`) });
  const stored = () => useDashboardStore.getState().settings.models;
  const show = (tiers: Record<string, object>, over: object = {}) => {
    useDashboardStore.setState({
      settings: { ...DEFAULT_SETTINGS, ...over, models: { ...DEFAULT_SETTINGS.models, tiers } },
    });
    return render(<ModelsSection />);
  };

  it("shows a cell per CLI and tier, an empty one naming the tier it uses", () => {
    show({ claude: { high: "opus" } });

    expect(dropdownValue(cell("Claude Code High"))).toBe("opus");
    const emptyLabel = (name: string) => dropdownOptions(cell(name))[0].label;
    expect(emptyLabel("Claude Code Max")).toBe("Same as High");
    expect(emptyLabel("Claude Code Low")).toBe("Same as Medium");
    expect(emptyLabel("Claude Code Medium")).toBe("Claude Code default");
    expect(emptyLabel("Codex High")).toBe("Same as Medium");
  });

  // The whole tier map is sent, so an emptied cell is one that is left out.
  it("saves a cell and clears it, keeping the other cells", () => {
    show({ claude: { high: "opus" }, codex: { medium: "gpt-5.6-sol" } });

    pickDropdownOption(cell("Claude Code Medium"), "opusplan");
    expectPatch({
      models: {
        tiers: {
          claude: { high: "opus", medium: "opusplan" },
          codex: { medium: "gpt-5.6-sol" },
        },
      },
    });
    pickDropdownOption(cell("Codex Medium"), "");
    expect(stored().tiers).toEqual({ claude: { high: "opus", medium: "opusplan" }, codex: {} });
  });

  it("offers the full small model id in Claude Code's Low cell only", () => {
    show({});
    const values = (name: string) => dropdownOptions(cell(name)).map((o) => o.value);
    expect(values("Claude Code Low")).toEqual(expect.arrayContaining(["claude-haiku-5-5"]));
    expect(values("Claude Code Medium")).not.toContain("claude-haiku-5-5");
  });

  it.each([
    ["Codex", "gpt-5.6-sol"],
    ["Antigravity", "gemini-3.1-pro-high"],
    ["MiniMax Code", "minimax/MiniMax-M3"],
    ["Grok Build", "grok-4.6"],
    ["opencode", "openrouter/minimax-m3"],
  ])("offers %s's own models and saves the choice", async (cli, model) => {
    show({});
    const select = cell(`${cli} Low`);
    await waitFor(() => expect(dropdownOptions(select).map((o) => o.value)).toContain(model));
    pickDropdownOption(select, model);
    expect(Object.values(stored().tiers)).toEqual([{ low: model }]);
  });

  it("sets a step's tier, and offers As task and Off only where they apply", () => {
    show({});
    const radios = (step: string) =>
      within(screen.getByRole("radiogroup", { name: step })).getAllByRole("radio");
    const labels = (step: string) => radios(step).map((radio) => radio.textContent);
    const tiers = ["Max", "High", "Medium", "Low"];
    expect(labels("Tasks")).toEqual(tiers);
    expect(labels("Repair rounds")).toEqual(["As task", ...tiers]);
    expect(labels("Handing work to subagents")).toEqual(["Off", ...tiers]);

    fireEvent.click(radios("Reviews")[1]);
    expectPatch({ models: { steps: { review: "high" } } });
    // The narrow pane's dropdown writes the same setting.
    pickDropdownOption(screen.getByRole("combobox", { name: "Repair rounds" }), "low");
    expect(stored().steps).toMatchObject({ review: "high", repair: "low" });
  });

  it("saves a custom model ID on blur or Enter, not while typing", async () => {
    const user = userEvent.setup();
    show({});

    pickDropdownOption(cell("Claude Code Medium"), "__custom__");
    // `[[` is user-event's escape for a literal `[`.
    await user.type(custom("Claude Code Medium"), "claude-opus-4-5[[1m]");
    await settle();
    expect(patchBodies()).toEqual([]);
    await user.tab();
    expect(stored().tiers.claude).toEqual({ medium: "claude-opus-4-5[1m]" });

    pickDropdownOption(cell("Codex Medium"), "__custom__");
    await user.type(custom("Codex Medium"), "gpt-7{Enter}");
    expect(stored().tiers.codex).toEqual({ medium: "gpt-7" });
  });

  it("rejects an invalid custom model ID with an inline error and no PATCH", async () => {
    const user = userEvent.setup();
    show({});

    pickDropdownOption(cell("Claude Code Medium"), "__custom__");
    await user.type(custom("Claude Code Medium"), "bad model;rm");
    await user.tab();

    expect(await screen.findByRole("alert")).toHaveTextContent(/letters, digits/i);
    await settle();
    expect(patchBodies()).toEqual([]);
    expect(stored().tiers).toEqual({});
  });

  it("opens in custom mode for a value the list doesn't know, and follows it", async () => {
    const user = userEvent.setup();
    show({ claude: { medium: "claude-opus-4-5" } });
    expect(dropdownValue(cell("Claude Code Medium"))).toBe("__custom__");
    const input = custom("Claude Code Medium");
    expect(input).toHaveValue("claude-opus-4-5");

    act(() => {
      useDashboardStore.setState({
        settings: {
          ...DEFAULT_SETTINGS,
          models: { ...DEFAULT_SETTINGS.models, tiers: { claude: { medium: "my-model-2" } } },
        },
      });
    });
    await waitFor(() => expect(input).toHaveValue("my-model-2"));

    await user.clear(input);
    await user.tab();
    expect(stored().tiers.claude).toEqual({});
  });

  it("opening Custom… and leaving the field doesn't reset a stored model", async () => {
    const user = userEvent.setup();
    show({ claude: { medium: "opus" } });

    pickDropdownOption(cell("Claude Code Medium"), "__custom__");
    expect(custom("Claude Code Medium")).toHaveValue("opus");
    await user.click(custom("Claude Code Medium"));
    await user.tab();

    await settle();
    expect(patchBodies()).toEqual([]);
    expect(stored().tiers.claude).toEqual({ medium: "opus" });
  });

  it("lists Codex models from the live catalog, falling back to a snapshot when it's empty", async () => {
    const first = show({});
    await waitFor(() =>
      expect(dropdownOptions(cell("Codex Medium")).map((o) => o.value)).toEqual([
        "",
        ...CODEX_MODELS,
        "__custom__",
      ]),
    );
    first.unmount();

    routeFetch({ "/api/models/codex": () => jsonResponse(200, modelList([])) });
    show({});
    await waitFor(() =>
      expect(dropdownOptions(cell("Codex Medium")).map((o) => o.label)).toContain("gpt-6-astra"),
    );
  });

  it('labels grok\'s default entry "Auto"', async () => {
    routeFetch({ "/api/models/grok": () => jsonResponse(200, modelList(["default"])) });
    show({});
    await waitFor(() =>
      expect(dropdownOptions(cell("Grok Build Medium")).map((o) => o.label)).toContain("Auto"),
    );
  });

  it("marks a model that not every host offers", async () => {
    const both = {
      hosts: [
        { id: "local", name: "This machine" },
        { id: "mac", name: "MacBook" },
      ],
      models: [
        { id: "gpt-6-astra", hosts: ["mac"] },
        { id: "gpt-5.6-sol", hosts: ["local", "mac"] },
      ],
    };
    routeFetch({ "/api/models/codex": () => jsonResponse(200, both) });
    show({ codex: { high: "gpt-6-astra" } });

    expect(await screen.findByText("Only on MacBook")).toBeInTheDocument();
    // In the list where it is not chosen; under the field where it is.
    const labels = (name: string) => dropdownOptions(cell(name)).map((o) => o.label);
    expect(labels("Codex Medium")).toContain("gpt-6-astra · Only on MacBook");
    expect(labels("Codex Medium")).toContain("gpt-5.6-sol");
    expect(labels("Codex High")).toContain("gpt-6-astra");
  });

  // The backend's listOpenCodeModels() swallows every exec failure (including
  // "opencode not installed") into a 200 `[]`, so that is the empty case.
  it.each([
    ["opencode", 500, { message: "boom" }, /couldn't load the model list/i],
    [
      "opencode",
      200,
      modelList([]),
      /No models found.*opencode is installed.*provider configured/i,
    ],
    ["agy", 500, { message: "boom" }, /couldn't load the agy model list/i],
    ["agy", 200, modelList([]), /agy is installed and signed in/i],
    ["agy", 200, { models: AGY_MODELS }, /agy is installed and signed in/i],
  ])("notes what is wrong with the %s catalog (%s)", async (cli, status, payload, note) => {
    routeFetch({ [`/api/models/${cli}`]: () => jsonResponse(status, payload) });
    show({});
    expect(await screen.findByText(note)).toBeInTheDocument();
  });

  it("opens a narrow pane on the worker's CLI and notes a CLI missing on this host", async () => {
    routeFetch({
      "/api/agents": () => jsonResponse(200, DETECTED_AGENTS.slice(0, 1)),
      "/api/models/codex": () => jsonResponse(200, modelList([])),
    });
    show({}, { taskMaster: { ...DEFAULT_SETTINGS.taskMaster, providers: ["codex"] } });
    const picker = screen.getByRole("radiogroup", { name: "Agent CLI" });
    const row = (name: string) => screen.getByRole("group", { name });

    expect(within(picker).getByRole("radio", { name: "Codex" })).toBeChecked();
    expect(row("Codex")).toHaveClass("is-picked");
    expect(await within(row("Codex")).findByText("Not detected on this host.")).toBeInTheDocument();
    expect(within(row("Claude Code")).queryByText("Not detected on this host.")).toBeNull();
    // Missing here too, but some host lists models for it.
    expect(within(row("opencode")).queryByText("Not detected on this host.")).toBeNull();

    fireEvent.click(within(picker).getByRole("radio", { name: "opencode" }));
    expect(row("opencode")).toHaveClass("is-picked");
    expect(row("Codex")).not.toHaveClass("is-picked");
  });

  it("does not call a CLI missing when detection fails", async () => {
    routeFetch({ "/api/agents": () => jsonResponse(500, { message: "boom" }) });
    show({});
    await act(async () => {});
    expect(screen.queryByText("Not detected on this host.")).toBeNull();
  });

  it("is linked from the Task Master page and found by a search for a step", async () => {
    const onOpenModels = vi.fn();
    render(<TaskMasterSection onOpenModels={onOpenModels} />);
    await userEvent.click(screen.getByRole("button", { name: "Settings → Models" }));
    expect(onOpenModels).toHaveBeenCalledOnce();
    for (const query of ["round", "CI fix", "rebase", "tier", "subagent"]) {
      expect(filterSettingsSections(SECTIONS, query).map((s) => s.id)).toContain("models");
    }
  });
});
