// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Settings } from "../../Settings.js";
import type { SettingsSectionLink } from "../settingsSections.js";
import { CLI_BLOCKED_POLL_MS } from "../useCliJobs.js";
import { filterSettingsSections, SECTIONS } from "../settingsSections.js";
import { DEFAULT_SETTINGS } from "../../api/index.js";
import type { Agent, Host } from "../../api/index.js";
import { resetPhoneBackStackForTests } from "../../hooks/usePhoneBackStack.js";
import { dropdownOptions, dropdownValue, pickDropdownOption } from "../../test/dropdown.js";
import { jsonResponse, modelList } from "../../test/jsonResponse.js";
import { useDashboardStore } from "../../store/index.js";
import { __flushPendingSettingsPatchForTests } from "../../store/slices/ui.js";

const cli = (bin: string, over: Partial<Agent> = {}): Agent => ({
  id: `agent:${bin}`,
  title: bin,
  command: bin,
  kind: "agent",
  available: true,
  path: `/usr/bin/${bin}`,
  emits: [],
  ...over,
});
const missing = (bin: string) => cli(bin, { available: false, path: null });
const host = (id: string, clis: Agent[] | null, over: Partial<Host> = {}) =>
  ({
    id,
    name: id,
    isLocal: id === "local",
    health: "online",
    clis,
    agentsCheckedAt: clis ? new Date(Date.now() - 120_000).toISOString() : null,
    latestCliVersions: { claude: "2.0.0" },
    ...over,
  }) as Host;

const CATALOGS: Record<string, string[]> = {
  opencode: ["anthropic/claude-sonnet-4-5", "openrouter/minimax-m3"],
  agy: ["gemini-3.1-pro-high", "claude-sonnet-4-6"],
  codex: ["gpt-6-astra", "gpt-5.6-sol"],
  mcode: ["minimax/MiniMax-M3.1-Flash", "minimax/MiniMax-M3"],
  grok: ["grok-4.6", "default"],
};

let hosts: Host[];
/** Each host's `GET …/agents/jobs`. */
let jobs: Record<string, object>;
let refused: Record<string, string>;
let posts: string[];
let patches: string[];
let models: Record<string, () => Response>;

/** The viewport's width, as the layout reads it; a change tells its listeners. */
let width: number;
const listeners = new Set<() => void>();
const resize = (to: number) =>
  act(() => {
    width = to;
    listeners.forEach((listener) => listener());
  });

beforeEach(() => {
  width = 1440;
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      const [, min] = /min-width: ([\d.]+)px/.exec(query) ?? [];
      const [, max] = /max-width: ([\d.]+)px/.exec(query) ?? [];
      return !!(min || max) && width >= Number(min ?? 0) && width <= Number(max ?? Infinity);
    },
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
  useDashboardStore.setState({
    settingsLoaded: true,
    settings: DEFAULT_SETTINGS,
    hosts: [],
    hostsLoaded: false,
  });
  refused = {};
  posts = [];
  patches = [];
  models = {};
  jobs = {};
  hosts = [host("local", [cli("claude", { version: "2.0.0" }), missing("pi")])];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" || init?.method === "PUT") posts.push(url);
      const of = /^\/api\/hosts\/([^/]+)\/agents\/jobs$/.exec(url)?.[1];
      if (of) return jsonResponse(200, jobs[of] ?? {});
      if (url.endsWith("/sign-in")) return jsonResponse(200, { sessionId: 7 });
      if (url === "/api/sessions") return jsonResponse(200, []);
      if (init?.method === "PATCH") patches.push(init.body as string);
      const why = refused[/^\/api\/hosts\/([^/]+)\/agents\/refresh$/.exec(url)?.[1] ?? ""];
      if (why) return jsonResponse(503, { message: why });
      if (url === "/api/hosts") return jsonResponse(200, hosts);
      if (url === "/api/agents/skip-permissions-flags") {
        return jsonResponse(200, { claude: "--dangerously-skip-permissions" });
      }
      const bin = url.replace("/api/models/", "");
      if (models[bin]) return models[bin]();
      if (CATALOGS[bin]) return jsonResponse(200, modelList(CATALOGS[bin]));
      return jsonResponse(200, init?.method === "PATCH" ? DEFAULT_SETTINGS : {});
    }),
  );
});

afterEach(() => {
  listeners.clear();
  vi.unstubAllGlobals();
});

const closed = vi.fn();
const ui = (section: SettingsSectionLink = "agents") => (
  <Settings onClose={closed} initialSection={section} phone={width < 700} backStack />
);
const list = () => screen.getByRole("navigation", { name: "Agents" });
const item = (name: string) => within(list()).getByRole("button", { name: new RegExp(`^${name}`) });
const show = async (name = "Claude Code") => {
  const view = render(ui());
  await waitFor(() => expect(useDashboardStore.getState().hostsLoaded).toBe(true));
  await act(async () => {});
  fireEvent.click(item(name));
  return view;
};
const line = (id: string) => screen.getByTestId(`agent-host-${id}`);

describe("Settings -> Agents: list and hosts", () => {
  it("lists every agent, Shell with launch settings only, then the global launchers and usage limits", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await show();
    expect(
      within(list())
        .getAllByRole("button")
        .map((b) => b.querySelector("span")!.firstChild!.textContent),
    ).toEqual([
      "Claude Code",
      "Codex",
      "opencode",
      "Antigravity",
      "MiniMax Code",
      "Grok Build",
      "Pi",
      "Shell",
      "Global launchers",
      "Usage limits",
    ]);
    expect(item("Claude Code")).toHaveTextContent("Up to date");
    expect(line("local")).toHaveTextContent(
      /This machine.*2\.0\.0.*Up to date.*\/usr\/bin\/claude/,
    );
    expect(line("local")).toHaveTextContent("checked 2m ago");

    fireEvent.click(item("Pi"));
    expect(line("local")).toHaveTextContent("Not installed");
    expect(screen.queryByRole("region", { name: "Models" })).toBeNull();
    fireEvent.click(item("Shell"));
    expect(screen.queryByRole("region", { name: "Hosts" })).toBeNull();
    const start = screen.getByRole("region", { name: "Starting sessions" });
    pickDropdownOption(screen.getByRole("combobox", { name: "Default shell" }), "bash");
    expect(within(start).getByRole("combobox", { name: "Default shell" })).toBeInTheDocument();
    expect(item("Shell")).toHaveTextContent("bash");

    fireEvent.click(item("Global launchers"));
    const page = screen.getByRole("region", { name: "Global launchers" });
    expect(page).toHaveTextContent("Custom commands available in every project.");
    fireEvent.click(within(page).getByRole("button", { name: "Copy path" }));
    expect(writeText).toHaveBeenCalledWith("~/.config/crs/actions.json");
    await within(page).findByRole("button", { name: "Copied" });
  });

  it("keeps the program path in the host's menu on a phone", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    width = 390;
    await show();
    expect(line("local")).not.toHaveTextContent("/usr/bin/claude");
    expect(line("local")).toHaveTextContent("checked 2m ago");
    fireEvent.click(within(line("local")).getByRole("button", { name: /^More for/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Copy path.*\/usr\/bin\/claude/ }));
    expect(writeText).toHaveBeenCalledWith("/usr/bin/claude");
    await waitFor(() => expect(line("local")).toHaveTextContent("path copied"));
  });

  it("saves the launch settings and the defaults", async () => {
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Skip permission prompts" }));
    fireEvent.click(screen.getByRole("button", { name: "Show in the launcher" }));
    pickDropdownOption(screen.getByRole("combobox", { name: "Default agent" }), "codex");
    expect(useDashboardStore.getState().settings.launchers).toMatchObject({
      skipPermissionsAgents: ["claude"],
      hiddenAgents: ["claude"],
      defaultAgent: "codex",
    });
  });

  it("checks every reachable host, and a failing one keeps its result and says why", async () => {
    hosts = [
      ...hosts,
      host("flaky", [cli("claude", { version: "2.0.0" })]),
      host("asleep", [cli("claude", { version: "2.0.0" })], { health: "offline" }),
      host("waiting", null, { approvalPending: true }),
    ];
    refused = { flaky: "host is unreachable" };
    await show();
    expect(line("asleep")).toHaveTextContent("Offline. Last check: Up to date");
    expect(line("waiting")).toHaveTextContent(/Not checked yet.*Approve this host/);
    expect(item("Claude Code")).toHaveTextContent("Not checked on 1 host");
    expect(within(line("waiting")).getByRole("button", { name: /^Check / })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Check all hosts" }));
    await waitFor(() =>
      expect(line("flaky")).toHaveTextContent("Check failed: host is unreachable"),
    );
    expect(line("flaky")).toHaveTextContent("Up to date");
    await screen.findByRole("button", { name: "Check all hosts" });
    expect([...posts].sort()).toEqual([
      "/api/agents/latest/refresh",
      "/api/hosts/flaky/agents/refresh",
      "/api/hosts/local/agents/refresh",
    ]);

    // The row's own Check reaches an offline host too.
    posts = [];
    fireEvent.click(within(line("asleep")).getByRole("button", { name: /^Check / }));
    await waitFor(() => expect(posts).toEqual(["/api/hosts/asleep/agents/refresh"]));
  });

  it("asks the primary for its list when it has none yet", async () => {
    hosts = [host("local", null)];
    await show();
    await waitFor(() => expect(posts).toEqual(["/api/hosts/local/agents/refresh"]));
    expect(item("Claude Code")).toHaveTextContent("Not checked yet");
  });
});

describe("Settings -> Agents: host buttons", () => {
  const job = (action: string, state: string, reason: string | null = null) => ({
    claude: { job: { action, state, reason }, blocked: null },
  });
  const row = (id: string, name: RegExp) => within(line(id)).getByRole("button", { name });
  beforeEach(() => {
    const old = cli("claude", { version: "1.0.0" });
    hosts = [
      host("local", [old]),
      host("box", [old]),
      host("bare", [missing("claude")]),
      host("out", [cli("claude", { version: "2.0.0", signIn: "signed-out" })]),
      host("asleep", [old], { health: "offline" }),
    ];
  });

  it("puts Sign in first on a host that also needs an update, with Update in its menu", async () => {
    hosts = [host("both", [cli("claude", { version: "1.0.0", signIn: "signed-out" })])];
    jobs = { both: job("update", "failed", "npm is not here") };
    await show();
    expect(line("both")).toHaveTextContent("Not signed in · Update available (2.0.0)");
    await waitFor(() => expect(item("Claude Code")).toHaveTextContent("Update failed"));
    expect(line("both")).toHaveTextContent("Update failed: npm is not here");
    row("both", /^Sign in Claude Code/);
    fireEvent.click(row("both", /^More for/));
    // The job that starts now runs until it is read as ended, with no reload.
    jobs = { both: job("update", "running") };
    fireEvent.click(screen.getByRole("menuitem", { name: "Update" }));
    await waitFor(() => expect(posts).toEqual(["/api/hosts/both/agents/claude/update"]));
    await waitFor(() => expect(line("both")).toHaveTextContent("Updating…"));
    expect(row("both", /^Sign in Claude Code/)).toBeEnabled();
    fireEvent.click(row("both", /^More for/));
    expect(screen.getByRole("menuitem", { name: "Updating…" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    jobs = {};
    await waitFor(() => expect(item("Claude Code")).toHaveTextContent("Not signed in"), {
      timeout: 5_000,
    });
  });

  it("keeps a blocked update off in the menu and out of Update all", async () => {
    const both = cli("claude", { version: "1.0.0", signIn: "signed-out" });
    hosts = [host("local", [both]), host("box", [both])];
    jobs = { box: { claude: { job: null, blocked: "Claude Code has 1 open session" } } };
    await show();
    await waitFor(() => expect(line("box")).toHaveTextContent("has 1 open session"));
    expect(row("box", /^Sign in Claude Code/)).toBeEnabled();
    fireEvent.click(row("box", /^More for/));
    expect(screen.getByRole("menuitem", { name: /Update.*open session/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
  });

  it("offers one action per host, and Update all starts each host's own update", async () => {
    // A host that also needs signing in is still updated.
    hosts[1] = host("box", [cli("claude", { version: "1.0.0", signIn: "signed-out" })]);
    await show();
    expect(item("Claude Code")).toHaveTextContent("Not signed in on 2 hosts");
    row("bare", /^Install Claude Code/);
    row("asleep", /^Check /);
    expect(line("out")).toHaveTextContent("Installed, not signed in");

    fireEvent.click(screen.getByRole("button", { name: "Update all" }));
    await waitFor(() =>
      expect(posts).toEqual([
        "/api/hosts/local/agents/claude/update",
        "/api/hosts/box/agents/claude/update",
      ]),
    );
  });

  it("shows a running job, a failure with Try again, and why a change is blocked", async () => {
    jobs = {
      bare: job("install", "running"),
      box: job("update", "failed", "npm is not here"),
      local: {
        claude: { job: null, blocked: "Claude Code has 1 open session", keepsSessions: true },
      },
    };
    await show();
    await waitFor(() => expect(row("bare", /^Installing…/)).toBeDisabled());
    expect(line("box")).toHaveTextContent("Update failed: npm is not here");
    row("box", /^Try again/);
    expect(row("local", /^Update Claude Code/)).toBeDisabled();
    expect(line("local")).toHaveTextContent(/has 1 open session.*keep their version/);
    expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
  });

  it("reads only a blocked host again, until its session is idle", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setInterval", "clearInterval"] });
    try {
      const blocked = "Claude Code is working in 1 session on this host";
      jobs = { local: { claude: { job: null, blocked } } };
      await show();
      await waitFor(() => expect(row("local", /^Update Claude Code/)).toBeDisabled());
      const reads = () =>
        vi
          .mocked(fetch)
          .mock.calls.map(([url]) => String(url))
          .filter((url) => url.endsWith("/agents/jobs"));
      const before = reads().length;
      jobs = {};
      await act(() => vi.advanceTimersByTimeAsync(CLI_BLOCKED_POLL_MS));
      await waitFor(() => expect(row("local", /^Update Claude Code/)).toBeEnabled());
      await act(() => vi.advanceTimersByTimeAsync(3 * CLI_BLOCKED_POLL_MS));
      expect(reads().slice(before)).toEqual(["/api/hosts/local/agents/jobs"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches automatic updates on from the host's menu", async () => {
    await show();
    fireEvent.click(row("local", /^More for/));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Update automatically/ }));
    await waitFor(() => expect(posts).toEqual(["/api/hosts/local/agents/claude/auto-update"]));
  });

  it("signs in in a terminal on that host, and closes Settings for it", async () => {
    const opened = vi.fn();
    useDashboardStore.setState({ requestOpenSession: opened });
    await show();
    fireEvent.click(row("out", /^Sign in/));
    await waitFor(() => expect(opened).toHaveBeenCalledWith(7));
    expect(closed).toHaveBeenCalled();
    expect(posts).toContain("/api/hosts/out/agents/claude/sign-in");
  });
});

describe("Settings -> Agents: layout", () => {
  const typed = () => screen.getByRole("textbox", { name: /Medium model \(custom/ });
  const startTyping = () => {
    pickDropdownOption(
      screen.getByRole("combobox", { name: "Claude Code Medium model" }),
      "__custom__",
    );
    typed().focus();
    fireEvent.change(typed(), { target: { value: "half-ty" } });
  };
  const back = () => act(() => void window.dispatchEvent(new PopStateEvent("popstate")));

  beforeEach(() => {
    resetPhoneBackStackForTests();
    vi.spyOn(window.history, "pushState").mockImplementation(() => {});
    vi.spyOn(window.history, "back").mockImplementation(() => {});
  });
  afterEach(() => {
    resetPhoneBackStackForTests();
    vi.restoreAllMocks();
  });

  it("keeps the open page, its focus and unsaved input through every width", async () => {
    const view = await show();
    startTyping();
    for (const to of [820, 740, 390, 740, 390, 1200]) {
      resize(to);
      view.rerender(ui());
      expect(typed()).toHaveValue("half-ty");
      expect(typed()).toHaveFocus();
    }
    expect(patches).toEqual([]);
  });

  it("goes back from an agent to the list and then to the settings on a phone", async () => {
    width = 390;
    await show("Codex");
    const title = () => document.querySelector(".settings-modal-title")!.textContent;
    expect(title()).toBe("Codex");
    expect(screen.queryByRole("navigation", { name: "Agents" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Back to Agents/ })).toHaveFocus();

    back();
    expect(title()).toBe("Agents");
    expect(item("Codex")).toHaveFocus();
    fireEvent.click(item("Codex"));
    fireEvent.click(screen.getByRole("button", { name: /^Back to Agents/ }));
    expect(title()).toBe("Agents");
    back();
    expect(title()).toBe("Settings");
  });

  it("picks the agent from a menu on a tablet", async () => {
    width = 820;
    render(ui());
    pickDropdownOption(screen.getByRole("combobox", { name: "Agents" }), "codex");
    expect(screen.getByRole("combobox", { name: "Codex High model" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Defaults" })).toBeInTheDocument();
    await act(async () => {});
  });

  it("puts the settings list behind Back on an unfolded foldable, for this section only", async () => {
    width = 740;
    const view = await show("Codex");
    const frame = () => view.container.querySelector(".settings-modal");
    const content = () => view.container.querySelector(".settings-modal-body-showing-content");
    expect(frame()).toHaveClass("settings-nav-away");
    expect(content()).not.toBeNull();
    back();
    expect(content()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Terminal & input" }));
    expect(frame()).not.toHaveClass("settings-nav-away");
  });
});

describe("Settings -> Agents: models", () => {
  const cell = (tier: string) =>
    screen.getByRole("combobox", { name: new RegExp(`${tier} model$`) });
  const custom = (tier: string) =>
    screen.getByRole("textbox", { name: new RegExp(`${tier} model \\(`) });
  const values = (tier: string) => dropdownOptions(cell(tier)).map((o) => o.value);
  const labels = (tier: string) => dropdownOptions(cell(tier)).map((o) => o.label);
  const stored = () => useDashboardStore.getState().settings.models;
  const showModels = (name: string, tiers: Record<string, object> = {}) => {
    useDashboardStore.setState({
      settings: { ...DEFAULT_SETTINGS, models: { ...DEFAULT_SETTINGS.models, tiers } },
    });
    return show(name);
  };
  // Flushed rather than waited for: the settings PATCH is debounced.
  const expectPatch = (body: unknown) => {
    __flushPendingSettingsPatchForTests();
    expect(patches).toContain(JSON.stringify(body));
  };

  it("names the tier an empty cell uses, and saves and clears one, keeping the others", async () => {
    await showModels("Claude Code", { claude: { high: "opus" }, codex: { low: "gpt-5.6-sol" } });
    expect(dropdownValue(cell("High"))).toBe("opus");
    expect(["Max", "Medium", "Low"].map((tier) => labels(tier)[0])).toEqual([
      "As High",
      "Default",
      "As Medium",
    ]);
    // The full small model id is only for Low.
    expect(values("Low")).toContain("claude-haiku-5-5");
    expect(values("Medium")).not.toContain("claude-haiku-5-5");

    pickDropdownOption(cell("Medium"), "opusplan");
    expectPatch({
      models: {
        tiers: { claude: { high: "opus", medium: "opusplan" }, codex: { low: "gpt-5.6-sol" } },
      },
    });
    pickDropdownOption(cell("High"), "");
    expect(stored().tiers.claude).toEqual({ medium: "opusplan" });
  });

  it.each([
    ["Codex", "gpt-5.6-sol"],
    ["Antigravity", "gemini-3.1-pro-high"],
    ["MiniMax Code", "minimax/MiniMax-M3"],
    ["Grok Build", "grok-4.6"],
    ["opencode", "openrouter/minimax-m3"],
  ])("offers %s's own models and saves the choice", async (name, model) => {
    await showModels(name);
    await waitFor(() => expect(values("Low")).toContain(model));
    if (name === "Grok Build") expect(labels("Low")).toContain("Auto");
    pickDropdownOption(cell("Low"), model);
    expect(Object.values(stored().tiers)).toEqual([{ low: model }]);
  });

  it("saves a custom model ID on blur or Enter, not while typing, and refuses an invalid one", async () => {
    const user = userEvent.setup();
    await showModels("Claude Code");
    pickDropdownOption(cell("Medium"), "__custom__");
    // `[[` is user-event's escape for a literal `[`.
    await user.type(custom("Medium"), "claude-opus-4-5[[1m]");
    expect(stored().tiers).toEqual({});
    await user.tab();
    expect(stored().tiers.claude).toEqual({ medium: "claude-opus-4-5[1m]" });
    // Leaving it unedited changes nothing.
    await user.click(custom("Medium"));
    await user.tab();
    expect(stored().tiers.claude).toEqual({ medium: "claude-opus-4-5[1m]" });

    pickDropdownOption(cell("High"), "__custom__");
    await user.type(custom("High"), "bad model;rm{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(/letters, digits/i);
    expect(stored().tiers.claude).not.toHaveProperty("high");
  });

  it("opens in custom mode for a value the list doesn't know, and follows it", async () => {
    await showModels("Claude Code", { claude: { medium: "claude-opus-4-5" } });
    expect(custom("Medium")).toHaveValue("claude-opus-4-5");
    act(() => {
      const tiers = { claude: { medium: "my-model-2" } };
      useDashboardStore.setState({
        settings: { ...DEFAULT_SETTINGS, models: { ...DEFAULT_SETTINGS.models, tiers } },
      });
    });
    expect(custom("Medium")).toHaveValue("my-model-2");
  });

  it("marks a model that not every host offers", async () => {
    models.codex = () =>
      jsonResponse(200, {
        hosts: [
          { id: "local", name: "This machine" },
          { id: "mac", name: "MacBook" },
        ],
        models: [
          { id: "gpt-6-astra", hosts: ["mac"] },
          { id: "gpt-5.6-sol", hosts: ["local", "mac"] },
        ],
      });
    await showModels("Codex", { codex: { high: "gpt-6-astra" } });
    expect(await screen.findByText("Only on MacBook")).toBeInTheDocument();
    // In the list where it is not chosen; under the field where it is.
    expect(labels("Medium")).toContain("gpt-6-astra · Only on MacBook");
    expect(labels("High")).toContain("gpt-6-astra");
  });

  it("falls back to a snapshot when Codex lists nothing", async () => {
    models.codex = () => jsonResponse(200, modelList([]));
    await showModels("Codex");
    await waitFor(() => expect(values("Medium")).toContain("gpt-6-astra"));
  });

  // A missing CLI answers an empty list, so an error is a real HTTP failure.
  it.each([
    ["opencode", "opencode", 500, {}, /couldn't load the model list/i],
    ["opencode", "opencode", 200, modelList([]), /opencode is installed and has a provider/i],
    ["Antigravity", "agy", 500, {}, /couldn't load the model list.*or use Custom/i],
    ["Antigravity", "agy", 200, { models: ["x"] }, /agy is installed and signed in/i],
  ])("notes what is wrong with %s's catalog (%s, %s)", async (name, bin, status, payload, note) => {
    models[bin] = () => jsonResponse(status, payload);
    await showModels(name);
    expect(await screen.findByText(note)).toBeInTheDocument();
  });
});

describe("Settings -> Task Master: tier per step", () => {
  it("sets a step's tier, offers As task and Off only where they apply, and links to the agents", async () => {
    render(ui("tasks"));
    const radios = (step: string) =>
      within(screen.getByRole("radiogroup", { name: step })).getAllByRole("radio");
    const labels = (step: string) => radios(step).map((radio) => radio.textContent);
    const tiers = ["Max", "High", "Medium", "Low"];
    expect(labels("Tasks")).toEqual(tiers);
    expect(labels("Repair rounds")).toEqual(["As task", ...tiers]);
    expect(labels("Handing work to subagents")).toEqual(["Off", ...tiers]);

    fireEvent.click(radios("Reviews")[1]!);
    // The narrow pane's dropdown writes the same setting.
    pickDropdownOption(screen.getByRole("combobox", { name: "Repair rounds" }), "low");
    const { steps } = useDashboardStore.getState().settings.models;
    expect(steps).toMatchObject({ review: "high", repair: "low" });

    fireEvent.click(screen.getByRole("button", { name: "Settings → Agents" }));
    expect(list()).toBeInTheDocument();
    await act(async () => {});
    for (const query of ["round", "CI fix", "rebase", "tier", "subagent"]) {
      expect(filterSettingsSections(SECTIONS, query).map((s) => s.id)).toContain("tasks");
    }
  });
});
