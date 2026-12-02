// @vitest-environment jsdom
// #3357 — the dock monitor row is a container with one keyboard control.
// A sibling of DockMonitor.test.tsx: that file is past the line ceiling.
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DockMonitor } from "./DockMonitor.js";
import type { DockControl } from "../api/index.js";
import type { CustomSelectOption } from "../ui/CustomSelect.js";
import type { Session } from "../api/index.js";
import { expectNameHasVisibleText, expectNoNestedInteractive } from "../test/a11y.js";

const CONTROL: DockControl = { id: "dev", title: "Dev server", command: "npm run dev" };

const OPTIONS: CustomSelectOption[] = [
  { value: "/home/x/mullion", label: "main" },
  { value: "branch:feature-y", label: "feature-y" },
];

function renderMonitor(onSelect = vi.fn()) {
  return render(
    <DockMonitor
      control={CONTROL}
      running={undefined}
      selected={false}
      showSelector
      selectedValue="/home/x/mullion"
      worktreeOptions={OPTIONS}
      onWorktreeChange={vi.fn()}
      updateAvailable={false}
      dockerStatus={null}
      checkStatus={undefined}
      armed={false}
      confirmBeforeKill={false}
      onSelect={onSelect}
      onToggleStream={vi.fn()}
      pinned={false}
      canShowSecondPane={false}
      onTogglePin={vi.fn()}
      onCheckUpdate={vi.fn()}
      onServiceRestart={vi.fn()}
      onServiceStop={vi.fn()}
      onServiceStart={vi.fn()}
    />,
  );
}

describe("DockMonitor accessibility (#3357)", () => {
  it("is a container: one open button first in tab order, no nested controls", async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    const { container } = renderMonitor(onSelect);
    const row = container.querySelector(".dock-monitor") as HTMLElement;
    expect(row).not.toHaveAttribute("role");
    expect(row).not.toHaveAttribute("tabindex");
    expectNoNestedInteractive(row);

    const open = screen.getByRole("button", { name: /Dev server, main, off, pin/ });
    expect(open).toHaveClass("dock-monitor-open");
    // The header's text nodes sit flush against each other, so the row's
    // combined text is not a sequence of words. The open button carries the
    // title, which is what a voice-control user reads as the row's name.
    expectNameHasVisibleText(open, row.querySelector(".dock-monitor-name")!);

    const worktree = screen.getByRole("button", { name: "Dev server worktree: main" });
    expectNameHasVisibleText(worktree);
    const stream = screen.getByRole("button", { name: "Dev server, log streaming off" });
    expectNameHasVisibleText(stream);
    const pin = screen.getByRole("button", { name: "Dev server, pin second log pane" });
    expectNameHasVisibleText(pin);

    await user.tab();
    expect(open).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledTimes(1);

    await user.tab();
    expect(worktree).toHaveFocus();
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("names a docker row with the status, image pill and logs tag it shows", () => {
    const control: DockControl = {
      id: "docker:sanctuary:web",
      title: "web",
      command: "docker compose logs web",
      source: "docker",
      docker: {
        composeProject: "sanctuary",
        service: "web",
        containerName: "sanctuary-web",
        state: "running",
        status: "Up",
        imageRef: "ghcr.io/s3ntin3l8/sanctuary:edge",
        imageId: "sha256:current",
        buildable: false,
        pullable: true,
      },
    };
    const { container } = render(
      <DockMonitor
        control={control}
        running={{ id: 1 } as Session}
        selected={false}
        showSelector={false}
        selectedValue=""
        worktreeOptions={[]}
        onWorktreeChange={vi.fn()}
        updateAvailable={false}
        dockerStatus={{ label: "running", colorToken: "--g" }}
        checkStatus={undefined}
        armed={false}
        confirmBeforeKill={false}
        onSelect={vi.fn()}
        onToggleStream={vi.fn()}
        pinned={false}
        canShowSecondPane
        onTogglePin={vi.fn()}
        onCheckUpdate={vi.fn()}
        onServiceRestart={vi.fn()}
        onServiceStop={vi.fn()}
        onServiceStart={vi.fn()}
      />,
    );
    const row = container.querySelector(".dock-monitor") as HTMLElement;
    expectNoNestedInteractive(row);
    const open = row.querySelector(".dock-monitor-open") as HTMLElement;
    expect(open).toHaveAccessibleName("running, web, edge, logs on, pin");
    expectNameHasVisibleText(open, row.querySelector(".dock-monitor-name")!);
    expectNameHasVisibleText(screen.getByRole("button", { name: "web, log streaming logs on" }));
  });
});
