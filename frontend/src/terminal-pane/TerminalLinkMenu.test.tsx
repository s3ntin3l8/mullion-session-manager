// @vitest-environment jsdom
// The choice a click on a link that may be cut off asks (#1183): the click
// goes through mountLinks.ts's `activateLink`, as the pane's link provider
// calls it, and the menu it asks for is rendered here.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { attachMountLinks } from "./mountLinks.js";
import { TerminalLinkMenu, type LinkChoice } from "./TerminalLinkMenu.js";
import { TerminalLinkTooltip, type LinkTooltipState } from "./TerminalLinkTooltip.js";

const short = "https://github.com/octo/some-repo/pull/";
const long = `${short}711`;

let links: ReturnType<typeof attachMountLinks>;

function Harness() {
  const [container] = useState(() => document.createElement("div"));
  const [tooltip, setTooltip] = useState<LinkTooltipState | null>(null);
  const [choice, setChoice] = useState<LinkChoice | null>(null);
  useEffect(() => {
    links = attachMountLinks({
      container,
      isCoarsePointer: false,
      setLinkTooltip: setTooltip,
      setLinkChoice: setChoice,
    });
  }, [container]);
  return (
    <>
      <TerminalLinkTooltip tooltip={tooltip} />
      {choice && <TerminalLinkMenu choice={choice} onClose={() => setChoice(null)} />}
    </>
  );
}

const event = { clientX: 40, clientY: 20 } as MouseEvent;
const click = (longerText?: string) => act(() => links.activateLink(event, short, longerText));

function setup() {
  render(<Harness />);
  return vi.spyOn(window, "open").mockImplementation(() => null);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("TerminalLinkMenu", () => {
  it("opens nothing until one of both addresses is chosen", () => {
    const openSpy = setup();

    act(() => links.hoverLink(event, short, 1, true));
    expect(screen.getByText(/may continue on the next row/)).toBeInTheDocument();

    click(long);
    expect(openSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(/may continue on the next row/)).not.toBeInTheDocument();
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual([short, long]);
    expect(screen.getByRole("menuitem", { name: short })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: long })).toHaveFocus();
    fireEvent.click(screen.getByRole("menuitem", { name: long }));
    expect(openSpy).toHaveBeenCalledExactlyOnceWith(long, "_blank", "noopener,noreferrer");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("closes on Escape and on an outside press without opening", () => {
    const openSpy = setup();

    click(long);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    click(long);
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("opens a link that is not doubtful at once", () => {
    const openSpy = setup();

    click();
    expect(openSpy).toHaveBeenCalledWith(short, "_blank", "noopener,noreferrer");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
