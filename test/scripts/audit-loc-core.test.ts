// scripts/lib/audit-loc-core.mjs is the line-counting core behind the
// code-health audit's evidence generator (scripts/audit-loc.mjs). This suite
// pins the counting (a comment or blank line is not code), the source-file
// walk and the area grouping. The file-size guardrail is the shared
// `filelength` tool, which has its own tests.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import {
  areaOf,
  collectSourceFiles,
  countFileLines,
  countSourceFiles,
  histogram,
  summariseByArea,
} from "../../scripts/lib/audit-loc-core.mjs";

describe("audit-loc-core: countFileLines", () => {
  it("counts code, blank and comment lines separately", () => {
    const counts = countFileLines(
      ["const a = 1;", "", "// a comment", "const b = 2;"].join("\n"),
      "x.ts",
    );
    expect(counts.code).toBe(2);
    expect(counts.blank).toBe(1);
    expect(counts.comment).toBe(1);
    expect(counts.total).toBe(4);
  });

  it("does not count a file's trailing newline as a line", () => {
    const counts = countFileLines("const a = 1;\n", "x.ts");
    expect(counts.total).toBe(1);
    expect(counts.code).toBe(1);
  });

  it("counts a file with no trailing newline the same as one with", () => {
    const withNewline = countFileLines("const a = 1;\n", "x.ts");
    const without = countFileLines("const a = 1;", "x.ts");
    expect(without.code).toBe(withNewline.code);
    expect(without.total).toBe(withNewline.total);
  });

  it("counts an empty file as zero lines", () => {
    expect(countFileLines("", "x.ts").total).toBe(0);
  });

  it("does not count a block comment's lines as code", () => {
    const counts = countFileLines(["/*", " * a block", " */", "const a = 1;"].join("\n"), "x.ts");
    expect(counts.code).toBe(1);
    expect(counts.comment).toBe(3);
  });

  it("counts code that follows a one-line block comment as code", () => {
    const counts = countFileLines("/* note */ const a = 1;", "x.ts");
    expect(counts.code).toBe(1);
    expect(counts.comment).toBe(1);
  });

  it("counts code after a multi-line block comment closes as code", () => {
    const counts = countFileLines(["/*", " */ const a = 1;"].join("\n"), "x.ts");
    expect(counts.code).toBe(1);
  });

  it("treats an indented comment as a comment, not as code", () => {
    const counts = countFileLines("    // indented comment", "x.ts");
    expect(counts.code).toBe(0);
    expect(counts.comment).toBe(1);
  });
});

describe("audit-loc-core: collectSourceFiles", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "audit-loc-collect-test-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("finds nested source files and skips non-source extensions", () => {
    fs.mkdirSync(path.join(root, "src", "deep", "deeper"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "a.ts"), "const a = 1;");
    fs.writeFileSync(path.join(root, "src", "deep", "deeper", "b.tsx"), "const b = 1;");
    fs.writeFileSync(path.join(root, "src", "style.css"), "a { color: red; }");
    const found = collectSourceFiles(root, ["src"]);
    expect(found).toEqual(["src/a.ts", "src/deep/deeper/b.tsx"]);
  });

  it("skips the worktree and build directories", () => {
    for (const dir of [".wt", ".mullion-worktrees", ".claude", "node_modules", "dist"]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(path.join(root, dir, "big.ts"), "const a = 1;");
    }
    expect(collectSourceFiles(root, ["."])).toEqual([]);
  });
});

describe("audit-loc-core: the file map", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "audit-loc-map-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("collects source files and tolerates a root that is not there", () => {
    fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "a.ts"), "const a = 1;");
    fs.writeFileSync(path.join(root, "src", "deep", "b.tsx"), "const b = 1;");
    fs.writeFileSync(path.join(root, "src", "notes.md"), "# not source");
    // "test" does not exist in this fixture — the walk skips it rather than
    // throwing, because a fixture tree need not have every root.
    expect(collectSourceFiles(root, ["src", "test"])).toEqual(["src/a.ts", "src/deep/b.tsx"]);
  });

  it("skips a directory it cannot read rather than throwing", () => {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "a.ts"), "const a = 1;");
    const locked = path.join(root, "src", "locked");
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o000);
    try {
      // The unreadable directory contributes nothing; the readable one still
      // does. (As root, the chmod is a no-op and the directory is readable —
      // the assertion holds either way.)
      expect(collectSourceFiles(root, ["src"])).toContain("src/a.ts");
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  it("counts the lines of the files it collects", () => {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "a.ts"), "const a = 1;\n// a comment\n");
    const counts = countSourceFiles(root, ["src"]);
    expect(counts).toHaveLength(1);
    expect(counts[0]).toMatchObject({ path: "src/a.ts", code: 1, comment: 1, total: 2 });
  });

  it("classifies each path into the area the audit groups it under", () => {
    expect(areaOf("src/routes/projects.ts")).toBe("backend production (src/)");
    expect(areaOf("test/routes/projects.test.ts")).toBe("backend tests (test/)");
    expect(areaOf("scripts/audit-loc.mjs")).toBe("tooling (scripts/)");
    expect(areaOf("frontend/src/App.tsx")).toBe("frontend production (frontend/src/)");
    expect(areaOf("frontend/src/App.test.tsx")).toBe("frontend tests (colocated)");
    expect(areaOf("frontend/src/App.test.ts")).toBe("frontend tests (colocated)");
    expect(areaOf("elsewhere/thing.ts")).toBe("other");
  });

  it("groups the map by area, summing files, code and total lines", () => {
    const counts = [
      { path: "src/a.ts", code: 10, total: 12, blank: 1, comment: 1 },
      { path: "src/b.ts", code: 5, total: 6, blank: 1, comment: 0 },
      { path: "test/a.test.ts", code: 20, total: 24, blank: 2, comment: 2 },
    ];
    const areas = summariseByArea(counts);
    expect(areas.find((a) => a.area === "backend production (src/)")).toEqual({
      area: "backend production (src/)",
      files: 2,
      code: 15,
      total: 18,
    });
    expect(areas.find((a) => a.area === "backend tests (test/)")).toEqual({
      area: "backend tests (test/)",
      files: 1,
      code: 20,
      total: 24,
    });
  });

  it("buckets the map into a size histogram", () => {
    const counts = [
      { path: "a.ts", code: 10, total: 10, blank: 0, comment: 0 },
      { path: "b.ts", code: 260, total: 260, blank: 0, comment: 0 },
      { path: "c.ts", code: 300, total: 300, blank: 0, comment: 0 },
    ];
    expect(histogram(counts, 250)).toEqual([
      { label: "0-249", files: 1 },
      { label: "250-499", files: 2 },
    ]);
  });
});
