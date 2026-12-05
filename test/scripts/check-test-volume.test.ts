// scripts/check-test-volume.mjs is the guard that stops a module's test code
// from outgrowing the module it covers.
//
// The size ratchet (scripts/check-max-file-lines.mjs) is a PER-FILE rule, and
// the 2026-12 code-health audit found that this is not what it appears to
// measure: splitting the test monoliths distributed them without reducing
// them. The reconciler's suites went from 8,069 code lines in one file to
// 18,541 across 40, while the module they cover shrank from 2,909 to 2,572 —
// the ratio went from 2.77× to 7.21×. Forty files where there was one is
// SATISFIED by a per-file rule, and the code behind them grew.
//
// So this guard measures the sum: the total test code behind a module against
// that module's own production code. That makes the pairing rule the whole of
// its behaviour, and it is exactly the part that is easy to get subtly wrong:
// a pairing that matches the wrong files makes the number meaningless, and a
// criterion that compares the wrong thing either blocks every commit or
// protects nothing.
//
// So this suite drives the real script against fixture trees (precedent:
// test/scripts/check-max-file-lines.test.ts, which drives its script through
// execFile the same way) and pins each side of the boundary: which test file
// belongs to which module, what makes a family fail, what makes it pass, and
// what the reference commit absorbs.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { gitEnv } from "../../src/services/git-env.js";

const execFileAsync = promisify(execFile);

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT = path.join(REPO_ROOT, "scripts", "check-test-volume.mjs");

/** The ratio limit the fixtures use unless they say otherwise. */
/** One family in the baseline. */
type BaselineEntry = {
  dir: string;
  stem: string;
  prodCode: number;
  testCode: number;
  helperCode?: number;
  note: string;
};

const LIMIT = 4;
/** The production floor the fixtures use unless they say otherwise. */
const PROD_FLOOR = 100;

describe("check-test-volume.mjs", () => {
  let root: string;
  let baselinePath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "test-volume-test-"));
    baselinePath = path.join(root, "baseline.json");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Write a file with exactly `lines` CODE lines. */
  function writeCodeLines(relPath: string, lines: number): void {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "const value = 1;\n".repeat(lines));
  }

  /** Write a file: the given header lines, then `lines` more CODE lines. */
  function writeFile(relPath: string, header: string[], lines: number): void {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(
      full,
      header.map((line) => `${line}\n`).join("") + "const value = 1;\n".repeat(lines),
    );
  }

  /** Write the fixture's baseline. */
  function writeBaseline(
    families: Partial<BaselineEntry>[],
    limit = LIMIT,
    prodFloor = PROD_FLOOR,
  ): void {
    fs.writeFileSync(
      baselinePath,
      JSON.stringify({
        limit,
        prodFloor,
        families: families.map((family) => ({
          dir: "",
          stem: "",
          prodCode: 0,
          testCode: 0,
          note: "recorded",
          ...family,
        })),
      }),
    );
  }

  /** Run the guard against the fixture tree. */
  async function runCheck(
    extraArgs: string[] = [],
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    try {
      const { stdout, stderr } = await execFileAsync("node", [
        SCRIPT,
        root,
        "--baseline",
        baselinePath,
        ...extraArgs,
      ]);
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return {
        code: typeof e.code === "number" ? e.code : 1,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? "",
      };
    }
  }

  describe("the pairing rule: which test file belongs to which module", () => {
    it("pairs a backend test file with the module its area mirrors", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 300);
      writeBaseline([]);

      const result = await runCheck();
      // 300 test lines against 100 production lines is 3× — under the limit,
      // so the family passes, and the report names it with both numbers.
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("src/services/widget");
      expect(result.stdout).toContain("300 test /");
      expect(result.stdout).toContain("100 prod");
    });

    it("pairs a split module's children with the parent's family", async () => {
      writeCodeLines("src/services/widget.ts", 40);
      writeCodeLines("src/services/widget-core.ts", 60);
      writeCodeLines("test/services/widget-core.test.ts", 300);
      writeBaseline([]);

      const result = await runCheck();
      // The child's production code belongs to the PARENT's family, so the
      // family is 100 production lines against 300 test lines — not 60
      // against 300, which would be 5× and would fail.
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("src/services/widget");
      expect(result.stdout).toContain("100 prod");
    });

    it("pairs a test file with the module it mirrors through a sub-directory", async () => {
      writeCodeLines("src/services/device-drivers/ios.ts", 100);
      writeCodeLines("test/services/device-drivers/ios.test.ts", 300);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("src/services/device-drivers/ios");
    });

    it("pairs a frontend test file with the module beside it", async () => {
      writeCodeLines("frontend/src/Panel.tsx", 100);
      writeCodeLines("frontend/src/Panel.test.tsx", 300);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("frontend/src/Panel");
      expect(result.stdout).toContain("300 test /");
    });

    it("matches a frontend test file case-insensitively", async () => {
      writeCodeLines("frontend/src/command-palette/hostTarget.ts", 100);
      writeCodeLines("frontend/src/command-palette/HostTarget.test.tsx", 300);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("frontend/src/command-palette/hostTarget");
      expect(result.stdout).toContain("300 test /");
    });

    it("reports test files that match no module as unattributed", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 100);
      writeCodeLines("test/integration/everything.test.ts", 60);
      writeCodeLines("test/e2e/flow.test.ts", 40);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Unattributed test code");
      expect(result.stdout).toContain("100 lines in 2 files");
    });

    it("does not pair a test file with a module in another area", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/routes/widget.test.ts", 300);
      writeBaseline([]);

      const result = await runCheck();
      // The route's test covers no route module, so it is unattributed rather
      // than a family of the service — a pairing that reaches across areas
      // would invent a module that does not exist.
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Unattributed test code");
      expect(result.stdout).not.toContain("src/services/widget");
    });
  });

  describe("the criterion: what makes a family fail", () => {
    it("passes a family below the limit that is not recorded", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 300);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("OK");
    });

    it("fails a family over the limit that is not recorded", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 500);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("src/services/widget");
      expect(result.stderr).toContain("new violation");
    });

    it("fails a recorded family whose ratio rose", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 300);
      writeBaseline([{ dir: "src/services", stem: "widget", prodCode: 100, testCode: 300 }]);

      // The recorded ratio was 3×; the family is now 4.5×.
      writeCodeLines("test/services/widget.test.ts", 450);
      const result = await runCheck();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("got worse");
    });

    it("passes a recorded family whose ratio did not rise", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 500);
      writeBaseline([{ dir: "src/services", stem: "widget", prodCode: 100, testCode: 500 }]);

      const result = await runCheck();
      expect(result.code).toBe(0);
    });

    it("fails a recorded family whose ratio fell to or below the limit", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 300);
      writeBaseline([{ dir: "src/services", stem: "widget", prodCode: 100, testCode: 300 }]);

      // The family's ratio is now 2×, under the limit — so the entry no
      // longer describes a violation and the baseline only turns down.
      writeCodeLines("test/services/widget.test.ts", 200);
      const result = await runCheck();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("no longer a violation");
    });

    it("fails a recorded family whose module is gone", async () => {
      writeCodeLines("src/services/other.ts", 100);
      writeBaseline([{ dir: "src/services", stem: "widget", prodCode: 100, testCode: 300 }]);

      const result = await runCheck();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("the family is gone");
    });

    it("fails a recorded family with no note", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 300);
      writeBaseline([
        { dir: "src/services", stem: "widget", prodCode: 100, testCode: 300, note: "  " },
      ]);

      const result = await runCheck();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("no note");
    });

    it("fails a NEW test file with no new production code", async () => {
      // This is the audit's failure mode: the test code grows and the module
      // does not. It is invisible to a per-file rule, because no single file
      // grew past anything.
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 100);
      writeBaseline([]);

      writeCodeLines("test/services/widget-extra.test.ts", 350);
      const result = await runCheck();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("src/services/widget");
    });

    it("passes when production code grows with the test code", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 100);
      writeBaseline([]);

      // The module grows by 300 lines and its tests grow by 300: the ratio is
      // unchanged, and that is the point of the ratio rather than an absolute
      // ceiling.
      writeCodeLines("src/services/widget.ts", 400);
      writeCodeLines("test/services/widget.test.ts", 400);
      const result = await runCheck();
      expect(result.code).toBe(0);
    });

    it("measures a tiny module against the production floor", async () => {
      writeCodeLines("src/services/widget.ts", 20);
      writeCodeLines("test/services/widget.test.ts", 400);
      writeBaseline([]);

      // 400 test lines against a floored denominator of 100 is exactly 4×,
      // which is not OVER the limit. Against the module's own twenty lines it
      // would have been 20×.
      const result = await runCheck();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("4.00×");
    });

    it("fails a tiny module that goes over the floored limit", async () => {
      writeCodeLines("src/services/widget.ts", 20);
      writeCodeLines("test/services/widget.test.ts", 401);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("src/services/widget");
    });
  });

  describe("--update", () => {
    it("records the families that are over the limit", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 500);
      writeCodeLines("src/services/gadget.ts", 100);
      writeCodeLines("test/services/gadget.test.ts", 100);
      writeBaseline([]);

      const result = await runCheck(["--update"]);
      expect(result.code).toBe(0);

      const written = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
      expect(written.families).toHaveLength(1);
      expect(written.families[0]).toMatchObject({
        dir: "src/services",
        stem: "widget",
        prodCode: 100,
        testCode: 500,
      });
      // A new entry carries no note: `--update` can record that a family is
      // out of balance, but only a human can say why it is allowed.
      expect(written.families[0].note).toBe("");
    });

    it("keeps the note of a family that is still listed", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 500);
      writeBaseline([
        { dir: "src/services", stem: "widget", prodCode: 100, testCode: 300, note: "because" },
      ]);

      await runCheck(["--update"]);
      const written = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
      expect(written.families[0].note).toBe("because");
    });

    it("drops a family that is no longer over the limit", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 100);
      writeBaseline([
        { dir: "src/services", stem: "widget", prodCode: 100, testCode: 500, note: "because" },
      ]);

      await runCheck(["--update"]);
      const written = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
      expect(written.families).toHaveLength(0);
    });
  });

  // #3825: a shared test helper is test code, charged to the families whose
  // suites use it — split evenly between them — and never a production
  // family of its own.
  describe("test helpers", () => {
    it("charges a frontend harness to the family of the suite that imports it", async () => {
      writeCodeLines("frontend/src/Widget.tsx", 100);
      writeFile(
        "frontend/src/Widget.test.tsx",
        ['import { mount } from "./test/harness.js";'],
        299,
      );
      writeCodeLines("frontend/src/test/harness.tsx", 200);
      writeBaseline([]);

      const result = await runCheck();
      // 300 suite lines alone would be 3×; with the 200-line harness it is
      // 5×, a new violation, and the harness is no production family.
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("frontend/src/Widget — new violation: 5.00×");
      expect(result.stderr).toContain("200 of them a share of shared helpers");
      expect(result.stdout + result.stderr).not.toContain("frontend/src/test/harness");
    });

    it("charges a backend helper, and the helpers it imports, to the suite's family", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeFile("test/services/widget.test.ts", ['import { app } from "../helpers/app.js";'], 199);
      writeFile("test/helpers/app.ts", ['export * from "./db";'], 49);
      writeCodeLines("test/helpers/db.ts", 50);
      writeBaseline([]);

      const result = await runCheck();
      // 200 + 50 + 50 = 300 test lines against 100.
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("300 test /");
      expect(result.stdout).toContain("src/services/widget");
    });

    it("charges a helper once per family, however many of its suites import it", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeFile("test/services/widget.test.ts", ['import { h } from "../helpers/h.js";'], 99);
      writeFile("test/services/widget-more.test.ts", ['import { h } from "../helpers/h.js";'], 99);
      writeCodeLines("test/helpers/h.ts", 100);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("300 test /");
    });

    it("splits a helper evenly between the families that use it", async () => {
      for (const name of ["widget", "gadget"]) {
        writeCodeLines(`src/services/${name}.ts`, 100);
        writeFile(`test/services/${name}.test.ts`, ['import { h } from "../helpers/h.js";'], 299);
      }
      writeCodeLines("test/helpers/h.ts", 200);
      writeBaseline([]);

      const result = await runCheck();
      // Each family is charged half of the 200 lines: 400 / 100 is 4×, at
      // the limit. Charged in full, each would be 5× and fail.
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("400 test /    100 prod  src/services/widget");
      expect(result.stdout).toContain("400 test /    100 prod  src/services/gadget");
    });

    it("charges a fixture a suite names by path, as well as one it imports", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeFile(
        "test/services/widget.test.ts",
        [
          'const fake = path.resolve(here, "./fake-widget.mjs");',
          'const fixture = "test/fixtures/widget-types.ts";',
        ],
        98,
      );
      writeCodeLines("test/services/fake-widget.mjs", 100);
      writeCodeLines("test/fixtures/widget-types.ts", 100);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("300 test /");
      expect(result.stderr).not.toContain("imported by no test suite");
    });

    it("treats a file that imports a test framework as a helper wherever it lives", async () => {
      writeCodeLines("frontend/src/github/PrView.tsx", 100);
      writeFile(
        "frontend/src/github/PrView.test.tsx",
        ['import { PR } from "./prTestKit.js";'],
        99,
      );
      writeFile("frontend/src/github/prTestKit.ts", ['import { vi } from "vitest";'], 199);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("300 test /    100 prod  frontend/src/github/PrView");
      expect(result.stdout).not.toContain("frontend/src/github/prTestKit");
    });

    it("treats a file that imports a helper as a helper, however many hops away", async () => {
      // A harness named into the family (`PrView.kit.ts`) that reaches vitest
      // only through other files must not count as PrView's production code.
      // Each importer sorts before what it imports, so one pass is not enough.
      writeCodeLines("frontend/src/github/PrView.tsx", 100);
      writeFile(
        "frontend/src/github/PrView.test.tsx",
        ['import { k } from "./PrView.kit.js";'],
        99,
      );
      writeFile("frontend/src/github/PrView.kit.ts", ['import { a } from "./kitA.js";'], 99);
      writeFile("frontend/src/github/kitA.ts", ['import { b } from "./kitB.js";'], 99);
      writeFile("frontend/src/github/kitB.ts", ['import { vi } from "vitest";'], 99);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("400 test /    100 prod  frontend/src/github/PrView");
    });

    it("reports a helper nothing uses in one warning, and a setup file as unattributed", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeCodeLines("test/services/widget.test.ts", 100);
      writeCodeLines("test/helpers/dead.ts", 30);
      writeCodeLines("test/helpers/also-dead.ts", 20);
      writeCodeLines("test/setup.ts", 10);
      writeBaseline([]);

      const result = await runCheck();
      expect(result.code).toBe(0);
      expect(result.stderr).toContain(
        "2 test helper(s) are imported by no test suite, so their code is charged to no family: " +
          "test/helpers/also-dead.ts, test/helpers/dead.ts.",
      );
      expect(result.stderr).not.toContain("test/setup.ts");
      expect(result.stdout).toContain("60 lines in 3 files");
    });

    it("measures a recorded entry by its suites plus its helper share", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeFile("test/services/widget.test.ts", ['import { h } from "../helpers/h.js";'], 399);
      writeCodeLines("test/helpers/h.ts", 100);
      writeBaseline([
        { dir: "src/services", stem: "widget", prodCode: 100, testCode: 400, helperCode: 100 },
      ]);

      expect((await runCheck()).code).toBe(0);

      // Recorded as suites only, the same family got worse.
      writeBaseline([{ dir: "src/services", stem: "widget", prodCode: 100, testCode: 400 }]);
      const worse = await runCheck();
      expect(worse.code).not.toBe(0);
      expect(worse.stderr).toContain("got worse");
    });

    it("records the helper share apart from the suites under --update", async () => {
      writeCodeLines("src/services/widget.ts", 100);
      writeFile("test/services/widget.test.ts", ['import { h } from "../helpers/h.js";'], 399);
      writeCodeLines("test/helpers/h.ts", 100);
      writeBaseline([]);

      await runCheck(["--update"]);
      const written = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
      expect(written.families[0]).toMatchObject({ testCode: 400, helperCode: 100 });
    });
  });
});

describe("check-test-volume.mjs: the reference commit", () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "test-volume-git-"));
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function git(args: string[], cwd = repo, extraEnv: NodeJS.ProcessEnv = {}): string {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...gitEnv(), ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  function write(relPath: string, lines: number): void {
    const full = path.join(repo, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "const value = 1;\n".repeat(lines));
  }

  function commit(message: string): void {
    git(["add", "-A"]);
    // The identity goes in the ENVIRONMENT, not in `-c user.email=…`:
    // test/git-env-guard.test.ts fails if a git spawn writes user.name or
    // user.email into a repo's config, and `-c` is exactly that shape.
    git(["commit", "-q", "-m", message], repo, {
      GIT_AUTHOR_NAME: "audit",
      GIT_AUTHOR_EMAIL: "audit@example.invalid",
      GIT_COMMITTER_NAME: "audit",
      GIT_COMMITTER_EMAIL: "audit@example.invalid",
    });
  }

  async function runCheck(
    rootDir: string = repo,
    extraArgs: string[] = [],
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const baselinePath = path.join(rootDir, "baseline.json");
    fs.writeFileSync(
      baselinePath,
      JSON.stringify({
        limit: LIMIT,
        prodFloor: PROD_FLOOR,
        families: [
          {
            dir: "src/services",
            stem: "widget",
            prodCode: 100,
            testCode: 500,
            note: "recorded",
          },
        ],
      }),
    );
    try {
      const { stdout, stderr } = await execFileAsync("node", [
        SCRIPT,
        rootDir,
        "--baseline",
        baselinePath,
        ...extraArgs,
      ]);
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return {
        code: typeof e.code === "number" ? e.code : 1,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? "",
      };
    }
  }

  it("fails a family whose test code grew on this branch", async () => {
    git(["init", "-q", "-b", "main"]);
    write("src/services/widget.ts", 100);
    write("test/services/widget.test.ts", 500);
    commit("base");

    git(["checkout", "-q", "-b", "feature"]);
    write("test/services/widget.test.ts", 600);
    commit("grow the tests");

    const result = await runCheck();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("src/services/widget");
  });

  it("fails a family whose shared helper grew on this branch", async () => {
    git(["init", "-q", "-b", "main"]);
    write("src/services/widget.ts", 100);
    fs.mkdirSync(path.join(repo, "test/services"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "test/services/widget.test.ts"),
      'import { h } from "../helpers/h.js";\n' + "const value = 1;\n".repeat(399),
    );
    write("test/helpers/h.ts", 100);
    commit("base");

    git(["checkout", "-q", "-b", "feature"]);
    // Growing the harness grows the family: moving code into a helper does
    // not move it out of the family that uses it (#3825).
    write("test/helpers/h.ts", 200);
    commit("grow the helper");

    const result = await runCheck();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("src/services/widget — got worse");
  });

  it("passes a family the DEFAULT BRANCH grew, when this branch did not", async () => {
    git(["init", "-q", "-b", "main"]);
    write("src/services/widget.ts", 100);
    write("test/services/widget.test.ts", 500);
    commit("base");

    git(["checkout", "-q", "-b", "feature"]);
    write("src/services/other.ts", 10);
    commit("unrelated");

    // The default branch grows the very same test file. The reference commit
    // is the merge base, so that growth is the default branch's own and must
    // not be blamed on this branch.
    git(["checkout", "-q", "main"]);
    write("test/services/widget.test.ts", 600);
    commit("main grew the tests");
    git(["checkout", "-q", "feature"]);

    const result = await runCheck();
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("abstained");
  });

  // The audit's own failure mode, on a family that is ALREADY recorded: a new
  // suite arrives with no new production code. The new test file did not
  // exist at the reference, so it counts as ZERO test code there — which is
  // what raises the current ratio against the reference and makes it fail.
  // Count its current size at the reference instead and the family would be
  // measured against itself, and this test would go green.
  it("fails a NEW test file added to an already-listed family", async () => {
    git(["init", "-q", "-b", "main"]);
    write("src/services/widget.ts", 100);
    write("test/services/widget.test.ts", 500);
    commit("base");

    git(["checkout", "-q", "-b", "feature"]);
    write("test/services/widget-extra.test.ts", 300);
    commit("a new suite, and no new module");

    const result = await runCheck();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("src/services/widget");
    expect(result.stdout).not.toContain("abstained");
  });

  // A production file that did not exist at the reference counts as its
  // CURRENT size there, so a change that adds production code does not buy
  // itself a higher ceiling: the family is still judged against the ratio it
  // was recorded at, and the reference cannot absorb the change's own test
  // code. Count the new production file as zero at the reference instead and
  // the denominator collapses, the reference ratio inflates, and the guard
  // would pass a change it should have caught.
  it("fails when a family gains production code AND test code together", async () => {
    git(["init", "-q", "-b", "main"]);
    write("src/services/widget.ts", 100);
    // The default branch has already grown this suite past the recorded
    // ratio, so the reference term is the higher of the two references.
    write("test/services/widget.test.ts", 900);
    commit("base");

    git(["checkout", "-q", "-b", "feature"]);
    write("src/services/widget-extra.ts", 200);
    write("test/services/widget-extra.test.ts", 900);
    commit("production code and test code together");

    const result = await runCheck();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("src/services/widget");
  });

  it("passes a family this branch did not touch at all", async () => {
    git(["init", "-q", "-b", "main"]);
    write("src/services/widget.ts", 100);
    write("test/services/widget.test.ts", 500);
    commit("base");

    git(["checkout", "-q", "-b", "feature"]);
    write("src/services/other.ts", 10);
    commit("unrelated");

    const result = await runCheck();
    expect(result.code).toBe(0);
  });

  // The discriminating case: the default branch grew the test suite AND this
  // branch grew it. The reference is the FORK POINT, so this branch's own
  // growth is still growth — it fails. Were the reference the default
  // branch's tip instead, the branch's smaller growth would hide behind
  // main's larger one and the check would pass. That is the difference the
  // merge-base reference buys, and it is the one this test exists to pin.
  it("fails when this branch grew the test code, even though the default branch grew it more", async () => {
    git(["init", "-q", "-b", "main"]);
    write("src/services/widget.ts", 100);
    write("test/services/widget.test.ts", 500);
    commit("base");

    // The branch forks here and grows the suite to 600 test lines.
    git(["checkout", "-q", "-b", "feature"]);
    write("test/services/widget.test.ts", 600);
    commit("the branch grew the tests");

    // The default branch grows the SAME suite, further, to 700 test lines.
    git(["checkout", "-q", "main"]);
    write("test/services/widget.test.ts", 700);
    commit("main grew it more");
    git(["checkout", "-q", "feature"]);

    const result = await runCheck();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("src/services/widget");
  });

  // A pull request's CI checks out the MERGE ref, with a fetch scoped to it —
  // so `origin/main` and every other default-branch name do not exist there.
  // The merge commit's second parent (the base branch's tip) is, and it is
  // the right reference: the size this change should be measured against.
  //
  // The discriminating shape: the BASE side grew the suite and this branch
  // did not, so the merge commit's tree carries the base's growth and the
  // reference has to be the base's tip for the guard to pass. With the
  // HEAD^2 fallback gone there is no reference at all, the guard abstains,
  // and the family is never measured — so this test asserts that it did NOT
  // abstain, which is what tells the two paths apart.
  it("uses the merge commit's base side when no default-branch ref resolves", async () => {
    git(["init", "-q", "-b", "main"]);
    write("src/services/widget.ts", 100);
    write("test/services/widget.test.ts", 500);
    commit("base");

    // The branch forks here and leaves the suite alone.
    git(["checkout", "-q", "-b", "feature"]);
    write("src/services/other.ts", 10);
    commit("unrelated");

    // The base branch grows the suite AFTER the fork, so the merge is a real
    // merge and the merge commit's second parent is the base's tip.
    git(["checkout", "-q", "main"]);
    write("test/services/widget.test.ts", 700);
    commit("the base branch grew the suite");

    // The branch merges the base branch in — the shape CI's merge ref has:
    // first parent is the branch, second is the base.
    git(["checkout", "-q", "feature"]);
    git(["merge", "--no-ff", "-q", "-m", "merge main into the branch", "main"]);

    // No default-branch ref resolves any more — exactly CI's situation.
    git(["branch", "-D", "main"]);

    const result = await runCheck();
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("abstained");
    // The base's growth was absorbed by the reference, so the family is
    // measured at 7× against a ceiling of 7× — not against the recorded 5×.
    expect(result.stdout).toContain("src/services/widget");
  });

  // The guard cannot tell what this change did when there is no reference at
  // all, so it abstains — loudly. A guard that silently stops guarding is
  // worse than one that says so.
  it("abstains loudly when no reference commit can be resolved", async () => {
    // A branch called "trunk" is not one of the names the guard looks for, and
    // HEAD is not a merge commit — so there is nothing to measure the change
    // against.
    git(["init", "-q", "-b", "trunk"]);
    write("src/services/widget.ts", 100);
    write("test/services/widget.test.ts", 500);
    commit("base");

    const result = await runCheck();
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("abstained");
    expect(result.stderr).toContain("WARNING");
  });

  // On a pull request, "the guard could not determine what this change did"
  // is not "nothing to check" — it is "the guard stopped guarding", and that
  // must fail the build rather than pass it quietly.
  // A `--depth 1` clone has no history to merge against, so the reference
  // resolves to HEAD itself and the tree would be measured against itself —
  // nothing could fail. That is inherent to merge-base semantics, but it must
  // not be silent: the guard says so, and under --strict it fails the build.
  it("abstains loudly in a shallow checkout", async () => {
    const source = path.join(repo, "source");
    fs.mkdirSync(path.join(source, "src", "services"), { recursive: true });
    fs.mkdirSync(path.join(source, "test", "services"), { recursive: true });
    fs.writeFileSync(
      path.join(source, "src", "services", "widget.ts"),
      "const value = 1;\n".repeat(100),
    );
    fs.writeFileSync(
      path.join(source, "test", "services", "widget.test.ts"),
      "const value = 1;\n".repeat(500),
    );
    git(["init", "-q", "-b", "main"], source);
    git(["add", "-A"], source);
    git(["commit", "-q", "-m", "base"], source, {
      GIT_AUTHOR_NAME: "audit",
      GIT_AUTHOR_EMAIL: "audit@example.invalid",
      GIT_COMMITTER_NAME: "audit",
      GIT_COMMITTER_EMAIL: "audit@example.invalid",
    });

    const clone = path.join(repo, "clone");
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${source}`, clone], {
      env: gitEnv(),
      stdio: "ignore",
    });

    const result = await runCheck(clone);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("abstained");
    expect(result.stderr).toContain("shallow");

    const strict = await runCheck(clone, ["--strict"]);
    expect(strict.code).not.toBe(0);
  });

  it("fails the abstention under --strict", async () => {
    git(["init", "-q", "-b", "trunk"]);
    write("src/services/widget.ts", 100);
    write("test/services/widget.test.ts", 500);
    commit("base");

    const result = await runCheck(repo, ["--strict"]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("WARNING");
  });
});

describe("check-test-volume.mjs: the repository's own baseline", () => {
  it("passes against the repository", async () => {
    // CI's LINT job is where the guard's verdict is enforced: that checkout
    // has the full history, so the reference is the default branch's tip and
    // the run is a real measurement. This suite's own job is not that job —
    // CI's shard job checks out shallow, so the guard abstains here and the
    // assertion below accepts that. What the suite pins is the next test:
    // that the committed baseline records exactly the families the guard
    // polices, in every checkout.
    const { stdout } = await execFileAsync("node", [SCRIPT, REPO_ROOT]);
    expect(stdout).toContain("OK");
  });

  it("records every family the guard polices, and no others", async () => {
    // `--update` sums the working tree and needs no reference commit, so this
    // works in every checkout — including the shallow one CI's shard job
    // has, where the guard itself abstains.
    //
    // The assertion is about the FAMILY SET, not the numbers. The guard
    // deliberately treats a recorded ratio that sits ABOVE the tree's as a
    // suggestion ("These recorded ceilings are higher than they need to be —
    // lower them") rather than a failure, so demanding exact numbers here
    // would fail on routine production-code growth that the guard itself
    // accepts: five lines added to src/routes/tasks.ts leave the guard at
    // exit 0 with that family in its shrinkable list. The set is what the
    // guard enforces — a family that crosses the limit without being
    // recorded is a new violation, and a recorded family that no longer
    // violates the limit has to leave the baseline — so pinning the set
    // pins the guard's own contract, and nothing more.
    const regenerated = path.join(os.tmpdir(), `test-volume-baseline-${process.pid}.json`);
    try {
      // The guard's own diagnostics are what a contributor needs to see, so
      // they are captured rather than discarded: `stdio: "ignore"` would
      // leave a failure here as "Command failed" with no reason.
      try {
        execFileSync("node", [SCRIPT, REPO_ROOT, "--update", "--baseline", regenerated], {
          env: gitEnv(),
          stdio: "pipe",
          encoding: "utf8",
        });
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        throw new Error(
          `the guard could not regenerate the baseline:\n${e.stderr ?? ""}\n${e.stdout ?? ""}\n${e.message ?? ""}`,
          { cause: err },
        );
      }
      const families = (file: string): Set<string> =>
        new Set(
          (
            JSON.parse(fs.readFileSync(file, "utf8")).families as {
              dir: string;
              stem: string;
            }[]
          ).map((family) => `${family.dir}/${family.stem}`),
        );
      const fresh = families(regenerated);
      const committed = families(path.join(REPO_ROOT, "scripts", "test-volume.baseline.json"));
      // Compared as lists of names, so a drift names the families that
      // differ rather than two thirty-element arrays.
      //
      // Only the SET is asserted, and that is deliberately all this test can
      // say without being stricter than the guard:
      //
      //   - the recorded NUMBERS are not compared. A family's test code can
      //     grow on the default branch — before this guard existed, or with a
      //     baseline refresh — and the guard absorbs that with its reference
      //     commit. Comparing numbers here would redden the suite for a
      //     change the guard itself accepts, which is the inversion this
      //     test had before;
      //   - the recorded RATIO is not compared for the same reason, and a
      //     production-code shrink in a recorded family moves it the other
      //     way.
      //
      // The SET is what the guard enforces: a family that crosses the limit
      // without being recorded is a new violation, and a recorded family that
      // no longer violates the limit has to leave the baseline.
      expect({
        notRecorded: [...fresh].filter((key) => !committed.has(key)).sort(),
        recordedButGone: [...committed].filter((key) => !fresh.has(key)).sort(),
      }).toEqual({ notRecorded: [], recordedButGone: [] });
    } finally {
      fs.rmSync(regenerated, { force: true });
    }
  });

  it("records a note for every family it lists", async () => {
    const baseline = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "scripts", "test-volume.baseline.json"), "utf8"),
    );
    // #3734 brought every recorded family back to or below the limit, so the
    // list may be empty; whatever a later change records still needs a note.
    // An empty list makes the loop below vacuous, so the file's shape is
    // pinned too: a renamed or truncated `families` key fails here.
    expect(Array.isArray(baseline.families)).toBe(true);
    expect(baseline).toMatchObject({ limit: 4, prodFloor: 100 });
    for (const family of baseline.families) {
      expect(family.note.trim(), `${family.dir}/${family.stem} has no note`).not.toBe("");
    }
  });

  it("has retired the audit's own two measurements", async () => {
    const baseline = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "scripts", "test-volume.baseline.json"), "utf8"),
    );
    // The audit's two rows — task-reconciler at 18,541 test code lines
    // against 2,572 production ones (7.21×), pty-manager at 8,712 against
    // 1,998 (4.36×) — are what this guard was built to measure (see the
    // header of scripts/check-test-volume.mjs). #3734 brought both families
    // back to or below the limit, so neither is recorded any more; a family
    // that crosses the limit again is a new violation, not a grandfathered one.
    const recorded = (stem: string) =>
      baseline.families.find(
        (family: BaselineEntry) => family.dir === "src/services" && family.stem === stem,
      );
    expect(recorded("task-reconciler")).toBeUndefined();
    expect(recorded("pty-manager")).toBeUndefined();
  });
});
