import type { SerializedDockview } from "dockview";

// #4806 — the saved grid is this square, not one screen's pixels, so one
// arrangement is the same blob on every screen. dockview scales a restored grid
// to its container. A blob saved in pixels by an older release restores alike.
export const GRID_TOTAL = 10_000;
// About 1% of a side: what rounding through a screen's pixels can move a size.
const TOLERANCE = GRID_TOTAL / 100;

type Node = { type: string; data: unknown; size?: number };

export function toRatios(serialized: SerializedDockview): SerializedDockview {
  const grid = serialized.grid;
  if (!grid?.width || !grid.height) return serialized;
  // The root's size runs across its split, each level below alternates.
  const [across, along] =
    grid.orientation === "HORIZONTAL" ? [grid.height, grid.width] : [grid.width, grid.height];
  const scale = (node: Node, own: number, other: number): Node => ({
    ...node,
    ...(node.size !== undefined && { size: Math.round((node.size * GRID_TOTAL) / own) }),
    ...(node.type === "branch" && {
      data: (node.data as Node[]).map((child) => scale(child, other, own)),
    }),
  });
  return {
    ...serialized,
    grid: {
      ...grid,
      root: scale(grid.root as Node, across, along) as typeof grid.root,
      width: GRID_TOTAL,
      height: GRID_TOTAL,
    },
  };
}

// Which pane or tab has focus, and what it is titled, is not the arrangement.
const IGNORED = new Set(["activeGroup", "activeView", "title"]);

function alike(a: unknown, b: unknown, key: string): boolean {
  if (key === "size") return Math.abs((a as number) - (b as number)) <= TOLERANCE;
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  const keys = (o: object) =>
    Object.entries(o)
      .filter(([k, v]) => v !== undefined && !IGNORED.has(k))
      .map(([k]) => k);
  const own = keys(a);
  return (
    own.length === keys(b).length &&
    own.every((k) => alike(a[k as keyof typeof a], b[k as keyof typeof b], k))
  );
}

export function sameArrangement(a: unknown, b: unknown): boolean {
  return alike(a, b, "");
}
