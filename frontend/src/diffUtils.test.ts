// Was piggybacked on SessionRow.test.tsx (the sole consumer of
// parseUnifiedDiff is FileChanges.tsx's SessionFileDiff, formerly SessionRow's
// own module-scope helper) — moved to its own file alongside diffUtils.ts
// as part of splitting that 1912-line test file (PR 27 phase 2, Wave 5 of
// .claude/plans/can-we-do-a-warm-cocke.md). Pure-function tests, no DOM
// needed — default (node) vitest environment, unlike the jsdom-flagged
// component test files elsewhere in this directory.
import { describe, it, expect } from "vitest";
import { parseUnifiedDiff } from "./diffUtils.js";

describe("parseUnifiedDiff", () => {
  it("classifies added lines as 'add'", () => {
    expect(parseUnifiedDiff("+added line")).toEqual([{ type: "add", text: "+added line" }]);
  });

  it("classifies '+++ ' file-header lines as 'file'", () => {
    expect(parseUnifiedDiff("+++ b/path/to/file.ts")).toEqual([
      { type: "file", text: "+++ b/path/to/file.ts" },
    ]);
  });

  it("classifies deleted lines as 'del'", () => {
    expect(parseUnifiedDiff("-removed line")).toEqual([{ type: "del", text: "-removed line" }]);
  });

  it("classifies '--- ' file-header lines as 'file'", () => {
    expect(parseUnifiedDiff("--- a/path/to/file.ts")).toEqual([
      { type: "file", text: "--- a/path/to/file.ts" },
    ]);
  });

  it("classifies hunk headers (@@) as 'hunk'", () => {
    expect(parseUnifiedDiff("@@ -1,4 +1,5 @@")).toEqual([
      { type: "hunk", text: "@@ -1,4 +1,5 @@" },
    ]);
  });

  it("classifies 'diff --git' lines as 'file'", () => {
    expect(parseUnifiedDiff("diff --git a/file.ts b/file.ts")).toEqual([
      { type: "file", text: "diff --git a/file.ts b/file.ts" },
    ]);
  });

  it("classifies unmarked context lines as 'context'", () => {
    expect(parseUnifiedDiff("  unchanged context line")).toEqual([
      { type: "context", text: "  unchanged context line" },
    ]);
  });

  it("handles a full unified diff patch", () => {
    const patch = [
      "diff --git a/src/foo.ts b/src/foo.ts",
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -1,4 +1,5 @@",
      " unchanged",
      "+added",
      "-removed",
      " more context",
    ].join("\n");
    expect(parseUnifiedDiff(patch)).toEqual([
      { type: "file", text: "diff --git a/src/foo.ts b/src/foo.ts" },
      { type: "file", text: "--- a/src/foo.ts" },
      { type: "file", text: "+++ b/src/foo.ts" },
      { type: "hunk", text: "@@ -1,4 +1,5 @@" },
      { type: "context", text: " unchanged", oldLine: 1, newLine: 1 },
      { type: "add", text: "+added", newLine: 2 },
      { type: "del", text: "-removed", oldLine: 2 },
      { type: "context", text: " more context", oldLine: 3, newLine: 3 },
    ]);
  });

  it("numbers a hunk line that looks like a file header", () => {
    const patch = [
      "@@ -1,3 +1,3 @@",
      " keep",
      "--- a comment",
      "-kept",
      "+++ b/thing",
      "+added",
      " tail",
    ].join("\n");
    expect(parseUnifiedDiff(patch)).toEqual([
      { type: "hunk", text: "@@ -1,3 +1,3 @@" },
      { type: "context", text: " keep", oldLine: 1, newLine: 1 },
      { type: "del", text: "--- a comment", oldLine: 2 },
      { type: "del", text: "-kept", oldLine: 3 },
      { type: "add", text: "+++ b/thing", newLine: 2 },
      { type: "add", text: "+added", newLine: 3 },
      { type: "context", text: " tail", oldLine: 4, newLine: 4 },
    ]);
  });

  it("returns empty array for empty input", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
  });

  it("numbers lines across multiple hunks, restarting from each header", () => {
    const patch = [
      "diff --git a/f.ts b/f.ts",
      "--- a/f.ts",
      "+++ b/f.ts",
      "@@ -1,3 +1,4 @@",
      " line1",
      "-line2",
      "+line2b",
      "+line2c",
      " line3",
      "@@ -10 +12,2 @@ fn",
      " line10",
      "+line11b",
    ].join("\n");
    expect(parseUnifiedDiff(patch)).toEqual([
      { type: "file", text: "diff --git a/f.ts b/f.ts" },
      { type: "file", text: "--- a/f.ts" },
      { type: "file", text: "+++ b/f.ts" },
      { type: "hunk", text: "@@ -1,3 +1,4 @@" },
      { type: "context", text: " line1", oldLine: 1, newLine: 1 },
      { type: "del", text: "-line2", oldLine: 2 },
      { type: "add", text: "+line2b", newLine: 2 },
      { type: "add", text: "+line2c", newLine: 3 },
      { type: "context", text: " line3", oldLine: 3, newLine: 4 },
      { type: "hunk", text: "@@ -10 +12,2 @@ fn" },
      { type: "context", text: " line10", oldLine: 10, newLine: 12 },
      { type: "add", text: "+line11b", newLine: 13 },
    ]);
  });

  it("numbers a new file from the new side only", () => {
    const patch = [
      "diff --git a/new.ts b/new.ts",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/new.ts",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+two",
    ].join("\n");
    expect(parseUnifiedDiff(patch)).toEqual([
      { type: "file", text: "diff --git a/new.ts b/new.ts" },
      { type: "context", text: "new file mode 100644" },
      { type: "context", text: "index 0000000..1111111" },
      { type: "file", text: "--- /dev/null" },
      { type: "file", text: "+++ b/new.ts" },
      { type: "hunk", text: "@@ -0,0 +1,2 @@" },
      { type: "add", text: "+one", newLine: 1 },
      { type: "add", text: "+two", newLine: 2 },
    ]);
  });

  it("numbers a deleted file from the old side only", () => {
    const patch = [
      "diff --git a/old.ts b/old.ts",
      "deleted file mode 100644",
      "--- a/old.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-one",
      "-two",
    ].join("\n");
    expect(parseUnifiedDiff(patch)).toEqual([
      { type: "file", text: "diff --git a/old.ts b/old.ts" },
      { type: "context", text: "deleted file mode 100644" },
      { type: "file", text: "--- a/old.ts" },
      { type: "file", text: "+++ /dev/null" },
      { type: "hunk", text: "@@ -1,2 +0,0 @@" },
      { type: "del", text: "-one", oldLine: 1 },
      { type: "del", text: "-two", oldLine: 2 },
    ]);
  });

  it("gives the no-newline marker and the truncation marker neither line number", () => {
    const patch = [
      "@@ -1,2 +1,2 @@",
      " kept",
      "-old",
      "\\ No newline at end of file",
      "+new",
      "\\ No newline at end of file",
      "",
      "[diff truncated: exceeds 2 MiB, showing the first part only]",
    ].join("\n");
    expect(parseUnifiedDiff(patch)).toEqual([
      { type: "hunk", text: "@@ -1,2 +1,2 @@" },
      { type: "context", text: " kept", oldLine: 1, newLine: 1 },
      { type: "del", text: "-old", oldLine: 2 },
      { type: "context", text: "\\ No newline at end of file" },
      { type: "add", text: "+new", newLine: 2 },
      { type: "context", text: "\\ No newline at end of file" },
      { type: "context", text: "" },
      { type: "context", text: "[diff truncated: exceeds 2 MiB, showing the first part only]" },
    ]);
  });
});
