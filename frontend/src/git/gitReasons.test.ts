import { describe, it, expect } from "vitest";
import type { GitBranchOpReason, GitPullReason } from "../api/types.js";
import { branchOpReasonMessage, pullReasonMessage, reasonMessage } from "./gitReasons.js";

// The pull refusals have their own renderer — pullReasonMessage, the Git
// panel's — and their own copy, because the sidebar's one-line slot needs
// different words. This file is THAT copy's guard: the sidebar's copy has its
// own table in Sidebar.test.tsx.
//
// The table is a Record over GitPullReason, so it is EXHAUSTIVE by type: a
// new member of the union with no row here is a COMPILE error, not a silent
// fall-through to the default branch — which would tell the user the pull
// FAILED for a reason that is not a failure (issue #1896's "busy").
describe("pullReasonMessage copy", () => {
  const unionCases: Record<GitPullReason, RegExp> = {
    "not-a-repo": /Not a git repository/i,
    "unborn-head": /no commits/i,
    "detached-head": /detached HEAD/i,
    "no-upstream": /No upstream tracking branch/i,
    "dirty-tree": /uncommitted changes/i,
    "not-fast-forward": /diverged from upstream/i,
    "already-up-to-date": /Already up to date/i,
    "pull-failed": /The pull operation failed/i,
    busy: /already running/i,
    "stale-lock": /leftover git lock/i,
    interrupted: /cut off before it finished/,
  };

  for (const [reason, matches] of Object.entries(unionCases)) {
    it(`explains ${reason}`, () => {
      expect(pullReasonMessage(reason as GitPullReason, undefined)).toMatch(matches);
    });
  }

  it("includes the detail in a pull-failed message", () => {
    expect(pullReasonMessage("pull-failed", "conflict on README.md")).toMatch(
      /conflict on README\.md/i,
    );
  });

  it("says something sensible for a reason it has never heard of", () => {
    // A NEWER backend can send a reason this build does not know. That must
    // not throw, and must not claim the pull succeeded.
    const unknown = "a-reason-from-the-future" as GitPullReason;
    expect(pullReasonMessage(unknown, undefined)).toMatch(/failed/i);
  });

  it("says the pull failed when there is no reason at all", () => {
    // Not /failed/i: both "Action failed." and "Pull failed — try again."
    // match that, so it could not tell them apart. The copy says PULL.
    expect(pullReasonMessage(undefined, undefined)).toMatch(/^Pull failed/i);
  });

  // The shared renderer's default branch is the forward-compatibility path
  // for the branch and worktree refusals too: a reason this build has never
  // heard of must not throw, and must not claim the action succeeded.
  it("says something sensible for a refusal reason it has never heard of", () => {
    expect(reasonMessage("a-reason-from-the-future", undefined)).toMatch(/failed/i);
  });

  // The one reason the pull and the branch/worktree refusals share is
  // rendered by reasonMessage — one copy of that copy, on purpose.
  it("says a worktree with an unreadable status was left in place", () => {
    expect(reasonMessage("status-failed", undefined)).toMatch(/left in place/);
  });

  it("shares the not-a-repo copy with the branch and worktree refusals", () => {
    expect(pullReasonMessage("not-a-repo", undefined)).toBe(reasonMessage("not-a-repo", undefined));
  });
});

// Issue #1672 — the checkout / create / rebase refusals. A Record over the
// union, so a new reason with no row is a compile error, as above.
describe("branchOpReasonMessage copy", () => {
  const unionCases: Record<GitBranchOpReason, RegExp> = {
    "not-a-repo": /Not a git repository/i,
    "invalid-name": /Invalid branch name/i,
    "no-such-branch": /no longer exists/i,
    "no-such-ref": /No such branch or ref/i,
    "already-exists": /already exists/i,
    "already-current": /Already on this branch/i,
    "checked-out": /another worktree/i,
    "unborn-head": /no commits/i,
    "detached-head": /detached HEAD/i,
    "dirty-tree": /uncommitted changes/i,
    "operation-in-progress": /stopped mid-way/i,
    "no-base": /Nothing to rebase onto/i,
    "already-up-to-date": /Already up to date/i,
    conflicts: /conflicts — rebase aborted/i,
    failed: /operation failed/i,
    "no-upstream": /No upstream tracking branch/i,
    "not-fast-forward": /cannot fast-forward/i,
    "sessions-active": /stop it first/i,
    busy: /already running/i,
  };

  for (const [reason, matches] of Object.entries(unionCases)) {
    it(`explains ${reason}`, () => {
      expect(branchOpReasonMessage(reason as GitBranchOpReason)).toMatch(matches);
    });
  }

  // Issue #3068 — a gone upstream says which one.
  it("names a gone upstream", () => {
    expect(branchOpReasonMessage("no-upstream", "The upstream origin/x no longer exists")).toBe(
      "The upstream origin/x no longer exists — nothing to pull from.",
    );
  });

  it("names the conflicting files, capped, and the rebase target", () => {
    const files = ["a", "b", "c", "d", "e", "f", "g"];
    expect(branchOpReasonMessage("conflicts", "origin/main", files)).toBe(
      "Rebase onto origin/main conflicts in a, b, c, d, e and 2 more — rebase aborted.",
    );
  });

  it("tells the user to regenerate a conflicted generated file", () => {
    expect(branchOpReasonMessage("conflicts", "origin/main", ["q.sql.go"], ["q.sql.go"])).toBe(
      "Rebase onto origin/main conflicts in q.sql.go — rebase aborted. Generated, do not hand-merge: q.sql.go — resolve the source and regenerate.",
    );
  });

  it("carries git's own detail for a failure, and survives an unknown reason", () => {
    expect(branchOpReasonMessage("failed", "fatal: boom")).toBe("Failed: fatal: boom");
    expect(branchOpReasonMessage(undefined)).toMatch(/failed/i);
    expect(branchOpReasonMessage("from-the-future" as GitBranchOpReason, "x")).toBe("Failed: x");
  });
});
