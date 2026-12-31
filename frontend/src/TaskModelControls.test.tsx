// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import type { AppSettings, Task } from "./api/index.js";
import type * as ApiModule from "./api/index.js";

const fetchers = vi.hoisted(() => ({
  opencode: vi.fn(),
  codex: vi.fn(),
  agy: vi.fn(),
  mcode: vi.fn(),
  grok: vi.fn(),
}));
vi.mock("./api/index.js", async (orig) => {
  const actual = await orig<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      listOpenCodeModels: (...a: unknown[]) => fetchers.opencode(...a),
      listCodexModels: (...a: unknown[]) => fetchers.codex(...a),
      listAgyModels: (...a: unknown[]) => fetchers.agy(...a),
      listMcodeModels: (...a: unknown[]) => fetchers.mcode(...a),
      listGrokModels: (...a: unknown[]) => fetchers.grok(...a),
    },
  };
});

import { TaskModelControls } from "./TaskModelControls.js";
import { taskModelLabel } from "./models/defaultTaskModel.js";
import { DEFAULT_MODEL_SETTINGS } from "../../src/shared/model-tiers.js";
import {
  allDropdowns,
  dropdownOptions,
  dropdownValue,
  findDropdownsWithOption,
  pickDropdownOption,
} from "./test/dropdown.js";

const settings = {
  models: {
    ...DEFAULT_MODEL_SETTINGS,
    tiers: {
      claude: { high: "fable", medium: "opus", low: "claude-haiku-5-5" },
      codex: { medium: "gpt-5" },
      opencode: { medium: "openrouter/foo" },
    },
  },
} as unknown as AppSettings;

function task(over: Partial<Task> = {}): Task {
  return { id: 1, body: null, modelOverride: null, ...over } as Task;
}

function renderControls(
  props: Partial<React.ComponentProps<typeof TaskModelControls>> & { t?: Partial<Task> },
) {
  const onUpdate = vi.fn().mockResolvedValue(undefined);
  render(
    <TaskModelControls
      task={task(props.t)}
      workerAgent="claude"
      reviewerAgent={null}
      settings={settings}
      onUpdate={onUpdate}
      {...props}
    />,
  );
  return onUpdate;
}

beforeEach(() => {
  fetchers.opencode.mockResolvedValue(["openrouter/foo", "openrouter/bar", "anthropic/claude-x"]);
  fetchers.codex.mockResolvedValue(["gpt-5", "gpt-5-mini"]);
  fetchers.agy.mockResolvedValue(["gemini-3"]);
  fetchers.mcode.mockResolvedValue(["minimax/m3"]);
  fetchers.grok.mockResolvedValue(["grok-4.6"]);
});
afterEach(cleanup);

describe("TaskModelControls", () => {
  it("opencode shows a provider dropdown, then a model list filtered by it", async () => {
    const onUpdate = renderControls({ workerAgent: "opencode" });
    const provider = await screen.findByLabelText("Worker model provider");
    expect(screen.queryByLabelText("Worker model")).toBeNull();
    await findDropdownsWithOption("anthropic");
    pickDropdownOption(provider, "openrouter");
    const model = await screen.findByLabelText("Worker model");
    expect(dropdownOptions(model).map((o) => o.value)).toEqual([
      "",
      "openrouter/foo",
      "openrouter/bar",
    ]);
    pickDropdownOption(model, "openrouter/bar");
    expect(onUpdate).toHaveBeenCalledWith({ model: "openrouter/bar" });
  });

  it("opencode's provider default clears the choice and is labelled with the resolved value", async () => {
    const onUpdate = renderControls({
      workerAgent: "opencode",
      t: { modelOverride: "openrouter/bar" },
    });
    const provider = await screen.findByLabelText("Worker model provider");
    expect(
      allDropdowns().flatMap((f) =>
        dropdownOptions(f).filter((o) => o.label === "Default (Medium · openrouter/foo)"),
      ),
    ).toHaveLength(2);
    expect(dropdownValue(provider)).toBe("openrouter");
    pickDropdownOption(provider, "");
    expect(onUpdate).toHaveBeenCalledWith({ model: null });
  });

  it.each([
    ["codex", "gpt-5-mini", "Default (Medium · gpt-5)"],
    ["agy", "gemini-3", "Default"],
    ["mcode", "minimax/m3", "Default"],
    ["grok", "grok-4.6", "Default"],
  ])("%s has no provider step, only a model dropdown", async (agent, model, label) => {
    const onUpdate = renderControls({ workerAgent: agent });
    const select = await screen.findByLabelText("Worker model");
    expect(screen.queryByLabelText("Worker model provider")).toBeNull();
    expect(dropdownOptions(select).some((o) => o.label === label)).toBe(true);
    await findDropdownsWithOption(model);
    pickDropdownOption(select, model);
    expect(onUpdate).toHaveBeenCalledWith({ model });
  });

  it("lists the tiers before the exact models, on every CLI", async () => {
    const onUpdate = renderControls({ workerAgent: "codex" });
    await findDropdownsWithOption("gpt-5-mini");
    const select = screen.getByLabelText("Worker model");
    expect(dropdownOptions(select).map((o) => o.label)).toEqual([
      "Default (Medium · gpt-5)",
      "Max · gpt-5",
      "High · gpt-5",
      "Medium · gpt-5",
      "Low · gpt-5",
      "gpt-5",
      "gpt-5-mini",
      "Custom…",
    ]);
    pickDropdownOption(select, "high");
    expect(onUpdate).toHaveBeenCalledWith({ model: "high" });
  });

  it("shows the reviewer model only for a CLI review agent", async () => {
    renderControls({ workerAgent: "claude", reviewerAgent: "codex" });
    expect(await screen.findByLabelText("Reviewer model")).toBeTruthy();
    cleanup();
    renderControls({ workerAgent: "claude", reviewerAgent: null });
    await screen.findByLabelText("Worker model");
    expect(screen.queryByLabelText("Reviewer model")).toBeNull();
  });

  it("renders nothing for an agent with no model concept", () => {
    renderControls({ workerAgent: "pi" });
    expect(screen.queryByLabelText("Worker model")).toBeNull();
  });

  it("surfaces a refused save", async () => {
    const onUpdate = vi.fn().mockRejectedValue(new Error("model must be provider/model"));
    render(
      <TaskModelControls
        task={task()}
        workerAgent="codex"
        reviewerAgent={null}
        settings={settings}
        onUpdate={onUpdate}
      />,
    );
    const select = await screen.findByLabelText("Worker model");
    await findDropdownsWithOption("gpt-5-mini");
    pickDropdownOption(select, "gpt-5-mini");
    expect(await screen.findByText("model must be provider/model")).toBeTruthy();
  });

  it("section limits the fields to one role", () => {
    renderControls({ workerAgent: "claude", reviewerAgent: "codex", section: "reviewer" });
    expect(screen.getByRole("combobox", { name: "Reviewer model" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Worker model" })).toBeNull();
  });

  it("the sidebar variant shortens the labels", () => {
    renderControls({
      workerAgent: "claude",
      reviewerAgent: "codex",
      section: "worker",
      variant: "sidebar",
    });
    expect(screen.getByText("Model")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Reviewer model" })).toBeNull();
  });
});

describe("taskModelLabel", () => {
  const plain = { body: null, featureMode: false };
  it("lets the Model: line count for the worker only", () => {
    const body = { body: "Model: gpt-9", featureMode: false };
    expect(taskModelLabel("codex", "worker", body, settings)).toBe("gpt-9");
    expect(taskModelLabel("codex", "reviewer", body, settings)).toBe("Medium · gpt-5");
  });
  it("names the tier of the role's step", () => {
    expect(taskModelLabel("claude-code", "worker", plain, settings)).toBe("Medium · opus");
    const feature = { body: null, featureMode: true };
    expect(taskModelLabel("claude-code", "worker", feature, settings)).toBe("High · fable");
    expect(taskModelLabel("codex", "worker", plain, null)).toBeNull();
  });
});
