import serverShared from "../../../src/services/hook-adapters/shared.ts?raw";
import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../diffUtils.js";
import { makeProject, makeSession } from "../test/fixtures.js";
import { checkoutKey, sessionsInCheckout } from "./checkoutSharing.js";
import {
  MAX_COMMENT_MESSAGE_BYTES,
  commentRangeLabel,
  formatCommentsMessage,
  isCommentableLine,
  lineIsCommented,
  messageBytes,
  quoteLine,
  type DiffComment,
} from "./diffComments.js";

const patch = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -10,3 +10,3 @@",
  " keep",
  "-old line",
  "+new line",
  "\\ No newline at end of file",
].join("\n");
const lines = parseUnifiedDiff(patch);

describe("quoting diff lines", () => {
  it("only numbered content lines can take a comment", () => {
    expect(lines.map(isCommentableLine)).toEqual([
      false,
      false,
      false,
      false,
      true,
      true,
      true,
      false,
    ]);
  });

  it("strips the diff marker and uses the old number for a removed line", () => {
    expect(quoteLine(lines[4])).toEqual({ type: "context", num: 10, text: "keep" });
    expect(quoteLine(lines[5])).toEqual({ type: "del", num: 11, text: "old line" });
    expect(quoteLine(lines[6])).toEqual({ type: "add", num: 11, text: "new line" });
    expect(quoteLine(lines[3])).toBeNull();
  });

  it("marks a line commented by type and number, not by position", () => {
    const comment: DiffComment = {
      id: "1",
      path: "a.ts",
      lines: [quoteLine(lines[5])!],
      text: "x",
    };
    expect(lineIsCommented(lines[5], [comment], "a.ts")).toBe(true);
    // Same number, other side of the diff.
    expect(lineIsCommented(lines[6], [comment], "a.ts")).toBe(false);
    expect(lineIsCommented(lines[5], [comment], "b.ts")).toBe(false);
    expect(lineIsCommented(lines[3], [comment], "a.ts")).toBe(false);
  });
});

describe("the message", () => {
  const q = (i: number) => quoteLine(lines[i])!;

  it("labels single lines, ranges and removed-only ranges", () => {
    expect(commentRangeLabel([q(4)])).toBe("10");
    expect(commentRangeLabel([q(4), q(6)])).toBe("10-11");
    expect(commentRangeLabel([q(5)])).toBe("11 (removed)");
    // Mixed: new numbers; the removed line is marked where it is quoted.
    expect(commentRangeLabel([q(4), q(5), q(6)])).toBe("10-11");
  });

  it("quotes each comment's lines, marks removed ones and ends with the comment", () => {
    const message = formatCommentsMessage([
      { id: "1", path: "src/a.ts", lines: [q(4), q(5), q(6)], text: "  why?  " },
      { id: "2", path: "src/b.ts", lines: [q(5)], text: "drop it" },
    ]);
    expect(message).toBe(
      [
        "Review comments on your changes (2 comments):",
        "src/a.ts:10-11\n> keep\n> [removed @11] old line\n> new line\n\nwhy?",
        "src/b.ts:11 (removed)\n> [removed @11] old line\n\ndrop it",
      ].join("\n\n"),
    );
    expect(formatCommentsMessage([{ id: "1", path: "a", lines: [q(4)], text: "t" }])).toContain(
      "(1 comment)",
    );
  });

  it("counts bytes, not characters", () => {
    expect(messageBytes("é")).toBe(2);
    expect(MAX_COMMENT_MESSAGE_BYTES).toBe(32768);
  });
});

describe("sharing a checkout", () => {
  const project = makeProject({ id: 1, cwd: "/repo", hostId: "local" });
  const inRoot = makeSession({ id: 1, cwd: "/repo/src", canQueuePrompts: true });
  const worktree = makeSession({ id: 2, cwd: "/repo/.mullion-worktrees/x", canQueuePrompts: true });
  const worktree2 = makeSession({
    id: 3,
    cwd: "/repo/.mullion-worktrees/x",
    canQueuePrompts: true,
  });
  const remote = makeSession({ id: 4, cwd: "/repo", resolvedHostId: "mac", canQueuePrompts: true });

  it("keys one project, host and root", () => {
    const root = checkoutKey(null, project);
    expect(checkoutKey(inRoot, project)).toBe(root);
    expect(checkoutKey(worktree, project)).toBe(checkoutKey(worktree2, project));
    expect(checkoutKey(worktree, project)).not.toBe(root);
    // The same path on another host is another checkout.
    expect(checkoutKey(remote, project)).not.toBe(root);
  });

  it("lists only live agent sessions in that checkout", () => {
    const all = [
      inRoot,
      worktree,
      worktree2,
      remote,
      makeSession({ id: 5, cwd: "/repo", canQueuePrompts: true, status: "exited" }),
      makeSession({ id: 6, cwd: "/repo", canQueuePrompts: false }),
      makeSession({ id: 7, cwd: "/repo", canQueuePrompts: true, kind: "dock" }),
      makeSession({ id: 8, cwd: "/repo", canQueuePrompts: true, projectId: 2 }),
    ];
    const ids = (key: string) => sessionsInCheckout(key, all, project).map((s) => s.id);
    expect(ids(checkoutKey(null, project))).toEqual([1]);
    expect(ids(checkoutKey(worktree, project))).toEqual([2, 3]);
    expect(ids(checkoutKey(remote, project))).toEqual([4]);
  });
});

describe("MAX_COMMENT_MESSAGE_BYTES", () => {
  it("matches the server's MAX_PROMPT_BYTES", () => {
    const src = serverShared;
    const m = /export const MAX_PROMPT_BYTES = (\d+) \* (\d+);/.exec(src);
    expect(m).not.toBeNull();
    expect(Number(m![1]) * Number(m![2])).toBe(MAX_COMMENT_MESSAGE_BYTES);
  });
});
