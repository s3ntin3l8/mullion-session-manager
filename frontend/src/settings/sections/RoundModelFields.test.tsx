// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useDashboardStore } from "../../store/index.js";
import { __discardPendingSettingsPatchForTests } from "../../store/slices/ui.js";
import { DEFAULT_SETTINGS } from "../../api/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { dropdownValue, pickDropdownOption } from "../../test/dropdown.js";
import { filterSettingsSections, SECTIONS } from "../settingsSections.js";
import { ModelsSection } from "./ModelsSection.js";
import { TaskMasterSection } from "./TaskMasterSection.js";

describe("Task Master round models", () => {
  beforeEach(() => {
    __discardPendingSettingsPatchForTests();
    // No CLI detected, so only agents with something configured are listed.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(200, []))),
    );
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        taskMaster: {
          ...DEFAULT_SETTINGS.taskMaster,
          defaultAgent: "claude",
          roundModels: { ci: { claude: "sonnet", codex: "gpt-6-sol" }, rebase: { codex: "x-1" } },
        },
      },
      settingsLoaded: true,
    });
  });
  afterEach(() => {
    __discardPendingSettingsPatchForTests();
    cleanup();
    vi.unstubAllGlobals();
  });

  const roundModels = () => useDashboardStore.getState().settings.taskMaster.roundModels;
  const field = (name: string) => screen.getByRole("combobox", { name, hidden: true });

  it("lists an agent with only a round model and shows its stored values collapsed", async () => {
    render(<ModelsSection />);

    const codex = await screen.findByTestId("models-rounds-codex");
    await screen.findByRole("button", { name: /Show 3 more/ });
    expect(codex.hasAttribute("open")).toBe(false);
    expect(within(codex).getByText("Task Master rounds · 2 set")).toBeTruthy();
    expect(dropdownValue(field("Codex CI fix round model"))).toBe("gpt-6-sol");
    expect(dropdownValue(field("Codex Suggestions round model"))).toBe("");
  });

  it("changes one agent's round and keeps the other entries; clearing removes it", async () => {
    const user = userEvent.setup();
    render(<ModelsSection />);
    const claude = screen.getByTestId("models-rounds-claude");
    await user.click(claude.querySelector("summary")!);

    pickDropdownOption(field("Claude Code Suggestions round model"), "opus");
    expect(roundModels()).toEqual({
      suggestions: { claude: "opus" },
      ci: { claude: "sonnet", codex: "gpt-6-sol" },
      rebase: { codex: "x-1" },
    });

    pickDropdownOption(field("Claude Code Suggestions round model"), "");
    pickDropdownOption(field("Claude Code CI fix round model"), "");
    expect(roundModels()).toEqual({ ci: { codex: "gpt-6-sol" }, rebase: { codex: "x-1" } });
    expect(within(claude).getByText("Task Master rounds · all same as implementer")).toBeTruthy();
  });

  it("leaves a link and no round rows on the Task Master page", async () => {
    const onOpenModels = vi.fn();
    render(<TaskMasterSection onOpenModels={onOpenModels} />);

    expect(screen.queryByRole("combobox", { name: /round model/i })).toBeNull();
    expect(screen.queryByText("Models per round")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Settings → Models" }));
    expect(onOpenModels).toHaveBeenCalledOnce();
  });

  it.each(["round", "CI fix", "rebase", "suggestions"])("search finds %s on Models", (query) => {
    expect(filterSettingsSections(SECTIONS, query).map((s) => s.id)).toContain("models");
  });
});
