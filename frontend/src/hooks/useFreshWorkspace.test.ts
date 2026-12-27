// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useFreshWorkspace } from "./useFreshWorkspace.js";

const fetches = new Map<number, () => void>();
const fetchWorkspaceForRestore = vi.fn(
  (id: number) => new Promise<void>((resolve) => fetches.set(id, resolve)),
);

vi.mock("../store/index.js", () => ({
  useDashboardStore: { getState: () => ({ fetchWorkspaceForRestore }) },
}));

const resolveFetch = (id: number) => act(async () => fetches.get(id)!());

function render(initial: number | null) {
  return renderHook(({ id }) => useFreshWorkspace(id), { initialProps: { id: initial } });
}

beforeEach(() => {
  fetches.clear();
  fetchWorkspaceForRestore.mockClear();
});

describe("useFreshWorkspace", () => {
  it("shows the first workspace without a fetch", () => {
    const { result, rerender } = render(null);
    rerender({ id: 1 });
    expect(result.current).toBe(1);
    expect(fetchWorkspaceForRestore).not.toHaveBeenCalled();
  });

  it("follows a switch only once the workspace has been fetched", async () => {
    const { result, rerender } = render(1);
    rerender({ id: 2 });
    expect(result.current).toBe(1);
    await resolveFetch(2);
    expect(result.current).toBe(2);
  });

  it("ignores a fetch that resolves after a switch to a third workspace", async () => {
    const { result, rerender } = render(1);
    rerender({ id: 2 });
    rerender({ id: 3 });
    await resolveFetch(2);
    expect(result.current).toBe(1);
    await resolveFetch(3);
    expect(result.current).toBe(3);
  });
});
