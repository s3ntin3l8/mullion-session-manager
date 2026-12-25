// countFilesMergeWouldChange's answers for the cases a plain compare cannot
// settle (#4516), with GitHub faked at the HTTP boundary.
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  countFilesMergeWouldChange,
  type PrToCompare,
} from "../../src/services/task-pr-compare.js";

const open: PrToCompare = {
  state: "open",
  headSha: "head",
  baseRef: "main",
  mergeable: true,
  mergeCommitSha: "merge",
};

interface Repo {
  files?: Array<{ filename: string; previous_filename?: string }>;
  trees?: { base: Record<string, string>; head: Record<string, string> };
  truncated?: boolean;
  merge?: { base: string; files: number };
}

function stub(repo: Repo): void {
  const answer = (path: string): unknown => {
    if (path.endsWith("/git/ref/heads/main")) return { object: { sha: "base" } };
    if (path.includes("/compare/")) return { files: repo.files };
    if (path.includes("/git/trees/")) {
      const tree = repo.trees?.[path.endsWith("/base") ? "base" : "head"] ?? {};
      return {
        truncated: repo.truncated ?? false,
        tree: Object.entries(tree).map(([p, sha]) => ({ path: p, mode: "100644", sha })),
      };
    }
    return {
      parents: [{ sha: repo.merge?.base }, { sha: "head" }],
      files: Array.from({ length: repo.merge?.files ?? 0 }, () => ({})),
    };
  };
  vi.stubGlobal("fetch", async (input: string | URL) => {
    return new Response(JSON.stringify(answer(new URL(String(input)).pathname)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

const compare = (pr: PrToCompare = open) => countFilesMergeWouldChange("t", "o", "r", pr);

/** As many files as the REST compare will list: the listing may be cut short. */
const capped = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` }));
const same = { base: { a: "1" }, head: { a: "1" } };
const differs = { base: { a: "1" }, head: { a: "2" } };

describe("countFilesMergeWouldChange", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports nothing to change, naming the base it compared", async () => {
    stub({ files: [] });
    expect(await compare()).toEqual({ files: 0, baseSha: "base" });
    stub({ files: [{ filename: "a" }], trees: same });
    expect(await compare()).toEqual({ files: 0, baseSha: "base" });
  });

  it("settles nothing from an answer without a file list", async () => {
    stub({});
    expect(await compare()).toBeNull();
  });

  it("sees a rename whose old path is still on the base", async () => {
    stub({
      files: [{ filename: "b", previous_filename: "a" }],
      trees: { base: { a: "1", b: "1" }, head: { b: "1" } },
    });
    expect(await compare({ ...open, mergeable: false })).toEqual({ files: 1, baseSha: "base" });
  });

  it.each([
    ["more files than the listing holds", { files: capped, trees: same }],
    ["a truncated tree", { files: [{ filename: "a" }], truncated: true }],
  ])("asks the test merge for %s", async (_name, repo: Repo) => {
    stub({ ...repo, merge: { base: "base", files: 0 } });
    expect(await compare()).toEqual({ files: 0, baseSha: "base" });
    stub({ ...repo, merge: { base: "base", files: 2 } });
    expect(await compare()).toEqual({ files: 2, baseSha: "base" });
    // A test merge into an older base says nothing about this one.
    stub({ ...repo, merge: { base: "older", files: 0 } });
    expect(await compare()).toBeNull();
    stub(repo);
    expect(await compare({ ...open, mergeable: null })).toBeNull();
    expect(await compare({ ...open, state: "closed" })).toBeNull();
  });

  it("counts the differing files when there is no test merge", async () => {
    stub({ files: [{ filename: "a" }], trees: differs });
    expect(await compare({ ...open, mergeable: false })).toEqual({ files: 1, baseSha: "base" });
    expect(await compare({ ...open, state: "closed" })).toEqual({ files: 1, baseSha: "base" });
  });
});
