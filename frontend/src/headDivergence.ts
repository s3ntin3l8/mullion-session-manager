// Browser-side parser for `tasks.headDivergence` (written by
// src/services/task-unpushed-hold.ts when review dispatch parks a task on
// `head-diverged`).
import type { HeadDivergenceInfo, LocalOnlyCommit } from "../../src/shared/types.js";
export type { HeadDivergenceInfo, LocalOnlyCommit } from "../../src/shared/types.js";

export function parseHeadDivergence(raw: string | null | undefined): HeadDivergenceInfo | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<HeadDivergenceInfo>;
    if (
      !v ||
      typeof v.prHeadSha !== "string" ||
      typeof v.localTip !== "string" ||
      typeof v.dirty !== "boolean" ||
      typeof v.detachedOrBusy !== "boolean" ||
      !Array.isArray(v.localOnlyCommits) ||
      typeof v.matchedCount !== "number" ||
      typeof v.unknown !== "boolean" ||
      typeof v.canAdopt !== "boolean"
    ) {
      return null;
    }
    const localOnlyCommits = v.localOnlyCommits.filter(
      (c): c is LocalOnlyCommit =>
        !!c && typeof c.sha === "string" && typeof c.subject === "string",
    );
    const base = v.baseCommits;
    return {
      prHeadSha: v.prHeadSha,
      localTip: v.localTip,
      dirty: v.dirty,
      detachedOrBusy: v.detachedOrBusy,
      localOnlyCommits,
      ...(base &&
      typeof base.branch === "string" &&
      typeof base.count === "number" &&
      base.count > 0
        ? { baseCommits: { branch: base.branch, count: base.count } }
        : {}),
      matchedCount: v.matchedCount,
      unknown: v.unknown,
      canAdopt: v.canAdopt,
    };
  } catch {
    return null;
  }
}

export function formatLocalOnlyCommit(c: LocalOnlyCommit): string {
  const short = c.sha.slice(0, 7);
  return c.subject ? `${short} ${c.subject}` : short;
}

export function formatBaseCommits({ branch, count }: { branch: string; count: number }): string {
  return `${count} commit${count === 1 ? "" : "s"} from ${branch}`;
}
