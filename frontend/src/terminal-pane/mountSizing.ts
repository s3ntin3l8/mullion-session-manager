// Who sets the terminal's size, and the font that shows it. The size follows
// the screen in use: a pane sends its size only while the current one is its
// own, or when the user takes it (`claim`). Otherwise, and below the server's
// floor, the grid is not this pane's to choose and the font is fitted to it.

import type { FitAddon } from "@xterm/addon-fit";
import type { WebglAddon } from "@xterm/addon-webgl";
import type { Terminal } from "@xterm/xterm";
import type { GeometryMessage, ResizeMessage } from "../../../src/shared/ws-protocol.js";
import type { AppSettings } from "../api/types.js";
import { computeFitFontSize } from "../lib/terminalFontFit.js";
import { clampTerminalGridSize } from "../lib/terminalGridSize.js";
import { repaintAllTerminals } from "../terminalRepaintRegistry.js";
import type { GridSize, MountBag } from "./mountBag.js";

export interface MountSizingDeps {
  term: Terminal;
  fitAddon: FitAddon;
  applyClampedFit: () => void;
  isUsableGridProposal: (proposed: GridSize | undefined) => proposed is GridSize;
  prefsRef: { readonly current: AppSettings["terminal"] };
  webglAddonRef: { readonly current: WebglAddon | null };
  setPaneTooSmall: (tooSmall: boolean) => void;
}

/** Whether `font` still has to arrive: until then the cells are a fallback's. */
export function isFontPending(font: string) {
  try {
    return !document.fonts.check(font);
  } catch {
    return true; // unparsable: document.fonts.load() rejects and says so
  }
}

const same = (a: GridSize, b: GridSize | null) => a.cols === b?.cols && a.rows === b.rows;

export function attachMountSizing(bag: MountBag, deps: MountSizingDeps) {
  const { term, fitAddon, applyClampedFit, isUsableGridProposal } = deps;

  const floored = ({ cols, rows }: GridSize): GridSize => ({
    cols: Math.max(cols, bag.floor?.cols ?? 0),
    rows: Math.max(rows, bag.floor?.rows ?? 0),
  });

  // Always measured from the configured font, so the result never depends on
  // an earlier shrink. An unmeasurable (hidden, collapsed) pane is left alone.
  const fitFont = (target: GridSize | null) => {
    if (!target || !isUsableGridProposal(fitAddon.proposeDimensions())) return;
    const configured = deps.prefsRef.current.fontSize;
    const before = term.options.fontSize;
    if (before !== configured) term.options.fontSize = configured;
    const proposed = fitAddon.proposeDimensions();
    if (isUsableGridProposal(proposed)) {
      const { fontSize } = computeFitFontSize(
        configured,
        proposed.cols,
        proposed.rows,
        target.cols,
        target.rows,
      );
      if (fontSize !== configured) term.options.fontSize = fontSize;
    }
    if (term.options.fontSize !== before) {
      // The WebGL glyph atlas is shared by every terminal (#107).
      deps.webglAddonRef.current?.clearTextureAtlas();
      repaintAllTerminals();
    }
  };

  const sendSize = () => {
    if (bag.ws?.readyState !== WebSocket.OPEN) return;
    const message: ResizeMessage = { type: "resize", cols: term.cols, rows: term.rows };
    bag.ws.send(JSON.stringify(message));
    bag.owns = true;
    bag.sent.push(floored(message));
  };

  const fitAndSend = () => {
    applyClampedFit();
    if (term.cols === bag.lastCols && term.rows === bag.lastRows) return false;
    bag.lastCols = term.cols;
    bag.lastRows = term.rows;
    if (bag.owns) sendSize();
    return true;
  };

  const refit = () => {
    const held = bag.owns ? null : bag.serverGrid;
    fitFont(held ?? bag.floor);
    const proposed = fitAddon.proposeDimensions();
    // undefined: not even one character cell fits.
    const tooSmall =
      bag.floor !== null &&
      (proposed === undefined || proposed.cols < bag.floor.cols || proposed.rows < bag.floor.rows);
    deps.setPaneTooSmall(tooSmall);
    // Fitting a grid that is not ours would only shrink it back and fight.
    if (!held && !tooSmall) fitAndSend();
  };

  // The user is working in this pane: it takes the size over, and sends its own
  // if that differs. `owns` then keeps later key presses from sending again.
  const claim = () => {
    if (bag.owns || !bag.serverGrid) return;
    fitFont(bag.floor);
    const proposed = fitAddon.proposeDimensions();
    if (!isUsableGridProposal(proposed)) return;
    bag.owns = true;
    // Already this pane's size: nothing to send, but its next resize counts (a
    // phone's keyboard opening right after the tap).
    if (same(floored(clampTerminalGridSize(proposed.cols, proposed.rows)), bag.serverGrid)) return;
    // Below the floor the fit can land on the old cols/rows: send regardless.
    if (!fitAndSend()) sendSize();
  };

  const onGeometry = (geo: GeometryMessage) => {
    // Clamped: a differently-versioned remote host may name a runaway size.
    const grid = clampTerminalGridSize(geo.cols, geo.rows);
    const asked = bag.sent[0];
    if (typeof geo.minCols === "number" && typeof geo.minRows === "number") {
      bag.floor = { cols: geo.minCols, rows: geo.minRows };
    } else if (asked && (grid.cols > asked.cols || grid.rows > asked.rows)) {
      // An older agent names no floor and answers only our own sizes, so a
      // larger answer is its floor. Unlearned, the pane would resend forever.
      // 1, not 0, for an unknown side: the font fit rejects a zero target.
      bag.floor = {
        cols: grid.cols > asked.cols ? grid.cols : (bag.floor?.cols ?? 1),
        rows: grid.rows > asked.rows ? grid.rows : (bag.floor?.rows ?? 1),
      };
      bag.sent = bag.sent.map(floored);
    }
    const echo = bag.sent.findIndex((size) => same(size, grid));
    if (echo >= 0) {
      bag.sent.splice(0, echo + 1);
      bag.owns = true;
      // A newer size of ours is still on its way: this one is already stale.
      if (bag.sent.length > 0) return;
    } else if (!same(grid, bag.serverGrid)) {
      // Another screen's size (or the one found on attaching).
      bag.owns = false;
      bag.sent = [];
    }
    // Alone on attaching (or an agent too old to say): send this pane's own
    // size while the grid still holds it.
    const alone = bag.serverGrid === null && geo.others !== true;
    bag.serverGrid = grid;
    if (alone) sendSize();
    if (grid.cols !== term.cols || grid.rows !== term.rows) {
      term.resize(grid.cols, grid.rows);
      bag.lastCols = grid.cols;
      bag.lastRows = grid.rows;
    }
    refit();
  };

  // xterm measures a cell on open(), and again only on a resize or a change of
  // font. A web font that loads after that has to be asked for, or the pane
  // keeps the fallback's cells and sends a grid computed from them.
  // `arrived` is false for a font that was there all along: measuring again
  // rebuilds the renderer, which a theme or settings change need not pay.
  const onFontLoaded = (arrived: boolean) => {
    if (arrived) {
      const { fontFamily } = term.options;
      // Same font under another name: any change of the option measures again.
      term.options.fontFamily = `${fontFamily}, monospace`;
      term.options.fontFamily = fontFamily;
    }
    refit();
  };

  return { refit, claim, onGeometry, onFontLoaded };
}
