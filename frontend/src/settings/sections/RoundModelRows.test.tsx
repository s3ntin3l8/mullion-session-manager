// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useDashboardStore } from "../../store/index.js";
import { __discardPendingSettingsPatchForTests } from "../../store/slices/ui.js";
import { DEFAULT_SETTINGS } from "../../api/index.js";
import { RoundModelRows } from "./RoundModelRows.js";

describe("RoundModelRows", () => {
  beforeEach(() => {
    __discardPendingSettingsPatchForTests();
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        taskMaster: {
          ...DEFAULT_SETTINGS.taskMaster,
          roundModels: { ci: { claude: "sonnet" } },
        },
      },
      settingsLoaded: true,
    });
  });
  afterEach(() => {
    __discardPendingSettingsPatchForTests();
    cleanup();
    vi.restoreAllMocks();
  });

  const roundModels = () => useDashboardStore.getState().settings.taskMaster.roundModels;

  it("sets a round's model for the chosen agent and removes it on Default", async () => {
    const user = userEvent.setup();
    render(<RoundModelRows />);

    await user.click(screen.getByRole("combobox", { name: /Suggestions round model/ }));
    await user.click(screen.getByRole("option", { name: "sonnet" }));
    expect(roundModels().suggestions).toEqual({ claude: "sonnet" });
    expect(roundModels().ci).toEqual({ claude: "sonnet" });

    await user.click(screen.getByRole("combobox", { name: /CI fix round model/ }));
    await user.click(screen.getByRole("option", { name: "Default" }));
    expect(roundModels().ci).toBeUndefined();
  });
});
