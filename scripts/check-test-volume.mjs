#!/usr/bin/env node
// The test-volume guardrail: the test code behind a module may not outgrow the
// module it covers.
//
// WHY THIS EXISTS
//
// `scripts/check-max-file-lines.mjs` is a PER-FILE rule, and the 2026-12
// code-health audit found that this is not what it appears to measure:
//
//   > **Splitting the test monoliths distributed them without reducing them.**
//   > The reconciler's suites went from 8,069 code lines in one file to 18,541
//   > across 40, while the module they cover shrank from 2,909 to 2,572 — the
//   > ratio went from 2.77× to 7.21×.
//
// A per-file ceiling cannot see that. Forty files where there was one is
// SATISFIED by a per-file rule, and the code behind them grew. The ratchet
// reported OK the whole time.
//
// So this check measures the other thing: for each module, the ratio of test
// code to production code. A module whose test suite is two thirds of its
// implementation is normal; one whose suite is seven times the implementation
// is a module nobody understands any more, and the only way it got there is
// one test at a time.
//
// THE UNIT: A MODULE FAMILY
//
// The unit is a MODULE and the test files that cover it, paired by the
// repository's own conventions:
//
//   - BACKEND. `test/` MIRRORS `src/` (AGENTS.md: "Tests live in `test/`,
//     mirror `src/`"), so a test file's production counterpart is found by
//     swapping the area root: `test/services/task-reconciler.test.ts` covers
//     `src/services/task-reconciler.ts`. The mirror is RECURSIVE, because
//     `test/services/device-drivers/` covers `src/services/device-drivers/`.
//   - TOOLING. `test/scripts/` covers `scripts/`.
//   - FRONTEND. The frontend keeps its tests COLOCATED, beside the file they
//     cover, so a frontend test file's counterpart is in the SAME directory.
//     The match is case-insensitive there, because the tree already contains
//     `frontend/src/command-palette/hostTarget.ts` next to
//     `frontend/src/command-palette/HostTarget.test.tsx`.
//
// Within one directory, a module's family is the SHORTEST production stem
// that prefixes it: `remote-host-client.ts`, `remote-host-client-core.ts` and
// `remote-host-client-cache.ts` are one family (`remote-host-client`), and so
// are `task-reconciler.ts` and `task-reconciler-*.ts`. A split keeps the
// parent's stem as its prefix — that is the repository's convention — so a
// split MOVES code between files without moving it between families, and the
// ratio it is judged by does not move either.
//
// A test file joins the family of the LONGEST production stem that prefixes
// it: `task-reconciler-auto-approve.test.ts` is the reconciler's.
//
// This rule reproduces the audit's own two measurements exactly, which is the
// check that it is the rule the audit meant:
//
//   src/services/task-reconciler.ts  2,572 prod / 18,541 test = 7.21×
//   src/services/pty-manager.ts      1,998 prod /  8,712 test = 4.36×
//
// THE CRITERION: A RATIO, NOT AN ABSOLUTE TOTAL
//
// The ratio is the criterion; the absolute totals are recorded and reported
// but do not fail. An ABSOLUTE ceiling on test code would be a policy of "no
// new tests anywhere", because a module's test code may not grow even when
// its production code grows to match — there is no sanctioned way to raise an
// absolute ceiling, so every test anyone ever writes would need a baseline
// edit. The ratio says what the audit actually meant: the test suite may grow
// IN PROPORTION to the code it covers, but not faster.
//
// A module with very little production code would divide by almost nothing, so
// the denominator is floored (`prodFloor`): a twenty-line module's ratio is
// measured against a hundred lines, not against twenty.
//
// THE CEILING, AND WHY THERE ARE TWO REFERENCES
//
// A family is out of balance when its ratio is above the global `limit`. The
// families that already are are listed in `scripts/test-volume.baseline.json`,
// each with the numbers it was recorded at and a note saying why it is still
// allowed — the same shape as `scripts/import-boundaries.baseline.json`.
//
//   - a family that is NOT listed and is over the limit FAILS: that is a new
//     violation, not a grandfathered one;
//   - a listed family whose ratio is above what it was recorded at FAILS: it
//     got worse;
//   - a listed family whose ratio has fallen to or below the limit FAILS too:
//     the baseline only turns DOWN, and an entry that no longer describes a
//     violation must leave in the same change that fixed it.
//
// A listed family's ceiling is the HIGHER of two numbers, exactly as the
// file-size ratchet's is:
//
//   ceiling(family) = max(recorded ratio, ratio at the reference commit)
//
// The second term is what makes the guard survivable. Without it the baseline
// is a snapshot that goes stale the moment `main` grows one of these test
// suites — which it does — and then EVERY later pull request fails, because
// the check reads the whole tree and not just the files the pull request
// touched. With it, a pull request is only ever judged against what it
// actually changed, and `main`'s own growth is never mistaken for someone
// else's.
//
// The reference commit is the merge base with the default branch, or a merge
// commit's second parent — which is what a pull request's CI has. See
// `scripts/check-max-file-lines.mjs` for the same resolution.
//
// Two states leave the guard unable to tell what this change did, and neither
// may pass quietly:
//
//   - NO REFERENCE AT ALL. A git checkout with no default-branch ref and a
//     HEAD that is not a merge commit. The guard cannot tell this change's
//     growth from the default branch's own, so it ABSTAINS: it says so on
//     stderr, it says so again as a CI annotation, and under `--strict` it
//     fails the build. A tree that is not a git checkout at all has no
//     default branch whose growth could be mistaken for this change's, so
//     there the recorded baseline is the only reference and the check runs.
//
//   - A SHALLOW CHECKOUT. `git clone --depth 1` resolves the reference to HEAD
//     itself, so the tree is measured against itself and nothing can fail.
//     That is inherent to merge-base semantics rather than something this
//     script can fix, but it must not be silent: the guard says so, and under
//     `--strict` it fails the build.
//
// The coupling worth knowing about: the lint job that runs this check needs
// the FULL history, and it gets it because `ci-cd.yml` passes
// `detect-secrets-scope: "changed"` to the reusable workflow, which is what
// makes that workflow check out with `fetch-depth: 0`. Tighten that input —
// it is there to scan only the changed files, and "all" would be the obvious
// thing to reach for — and the lint job's checkout becomes shallow, the
// reference resolves to HEAD, and every pull request in this repository
// fails with the abstention instead of with a verdict. The message says so,
// but the coupling is here so it can be found.
//
// (The test suite's own job does NOT need the history: `--update` sums the
// working tree, and it runs before this gate for exactly that reason.)
//
// Two details of the reference ratio are load-bearing, because a family is a
// SUM and not a file:
//
//   - a test file that did not exist at the reference counts as ZERO test
//     code there. A new test file with no new production code is exactly the
//     thing this guard exists to catch, and it must raise the current ratio
//     against the reference;
//   - a production file that did not exist at the reference counts as its
//     CURRENT code there. It did not exist, so the reference cannot say how
//     big it was; counting it as zero would divide by nothing and hand the
//     change an unbounded ceiling, which would be a way to smuggle new tests
//     past the guard by adding a one-line production file.
//
// THE LIMITS, STATED PLAINLY
//
// Not every test file belongs to a module. Test helpers, fixtures, the
// end-to-end suite and the integration suite cover the system rather than one
// module, and a few frontend test files are named after a FEATURE
// (`Settings.devices.test.tsx`) rather than after the module they cover
// (`DevicesSection.tsx`). Those files are reported as unattributed, so the
// number is visible — but they are not policed, because there is no module to
// measure them against.
//
// Usage:
//   node scripts/check-test-volume.mjs [root] [--baseline <path>] [--update]
//                                          [--strict]
//
// --update rewrites the baseline's family list from the current tree, keeping
// the note of every family that is still listed. It is how the baseline is
// born and how it shrinks; the diff it produces is meant to be read. Note
// that `--update` writes a NEW entry with an empty note, which the check then
// rejects: `--update` can record that a family is out of balance, but only a
// human can say why it is allowed, so fill the note in before the check will
// pass.
//
// --strict fails when the check abstains — when it cannot tell what this
// change did. CI passes it: there, an abstention is not "nothing to check",
// it is "the guard stopped guarding", and that must fail the build rather
// than pass it quietly.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { GIT_NO_AUTO_GC, gitEnv } from "./git-env.mjs";
import { AUDIT_ROOTS, countFileLines, countSourceFiles } from "./lib/audit-loc-core.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_BASELINE = path.join(SCRIPT_DIR, "test-volume.baseline.json");

/**
 * The floor under a family's production denominator, in code lines.
 *
 * A module with twenty lines of production code would divide by twenty, and
 * one test file would be a 40× ratio — a number that says more about the
 * module's size than about its test suite. So the denominator is floored:
 * a tiny module is measured against a hundred lines.
 */
const DEFAULT_PROD_FLOOR = 100;

/**
 * The global ratio limit: a family above this is out of balance.
 *
 * The number is a policy choice, and it is recorded in the baseline file so
 * that changing it is a visible act. 4× was chosen because it sits above the
 * tree's 90th percentile (2.95× when this check was written) and below both
 * of the audit's own measurements (7.21× and 4.36×).
 */
const DEFAULT_LIMIT = 4;

/**
 * The backend areas: `test/<area>/` mirrors `src/<area>/`.
 *
 * These are the directories that exist on both sides. `test/e2e/`,
 * `test/integration/`, `test/helpers/`, `test/fixtures/` and `test/types/`
 * are deliberately absent: they cover the system rather than one module, so
 * their files are unattributed.
 */
const MIRRORED_AREAS = [
  "cli",
  "db",
  "hooks",
  "mcp",
  "plugins",
  "pty-host",
  "routes",
  "services",
  "shared",
];

/**
 * @param {string[]} argv
 * @returns {{root: string, baseline: string, update: boolean, strict: boolean}}
 */
function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    baseline: DEFAULT_BASELINE,
    update: false,
    strict: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--baseline" || arg === "--root") {
      // The value is the NEXT argument, and a flag is not a path: taking
      // `--update` as a baseline path would silently write the baseline
      // somewhere absurd, or fail later with a confusing error.
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        console.error(`${arg} needs a path.`);
        process.exit(1);
      }
      i += 1;
      if (arg === "--baseline") options.baseline = path.resolve(value);
      else options.root = path.resolve(value);
    } else if (arg === "--update") {
      options.update = true;
    } else if (arg === "--strict") {
      // CI passes --strict: there, an abstention is not "nothing to check",
      // it is "the guard stopped guarding", and that must fail the build.
      options.strict = true;
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 0) options.root = path.resolve(positional[0]);
  return options;
}

/**
 * Say something where a human will see it. A line on stderr is one line in a
 * 400-line CI log; a GitHub Actions annotation shows on the pull request, next
 * to the decision to merge.
 *
 * @param {string} message
 */
function warn(message) {
  console.warn(`WARNING — ${message}`);
  if (process.env.GITHUB_ACTIONS) {
    console.warn(`::warning title=test-volume guardrail::${message}`);
  }
}

const options = parseArgs(process.argv.slice(2));

/**
 * Is this file a test file?
 *
 * @param {string} relPath
 * @returns {boolean}
 */
function isTestFile(relPath) {
  return /\.test\.[jt]sx?$/.test(relPath) || /\.spec\.[jt]sx?$/.test(relPath);
}

/**
 * The file's stem: its name without the test marker and without its
 * extension. `task-reconciler-auto-approve.test.ts` -> `task-reconciler-auto-approve`.
 *
 * @param {string} relPath
 * @returns {string}
 */
function stemOf(relPath) {
  const name = relPath.split("/").pop() ?? "";
  return name.replace(/\.(test|spec)\.[jt]sx?$/, "").replace(/\.(tsx|ts|mjs|js|cjs)$/, "");
}

/**
 * The file's directory, repo-relative, with no trailing slash.
 *
 * @param {string} relPath
 * @returns {string}
 */
function dirOf(relPath) {
  const parts = relPath.split("/");
  parts.pop();
  return parts.join("/");
}

/**
 * Does `descendant` continue `ancestor` with a separator?
 *
 * The separators are the ones the repository's own splits use: a dash
 * (`task-claim`, `remote-host-client-core`), an underscore, and a dot
 * (`DockMonitor.a11y`, `StorageSection.android`).
 *
 * @param {string} ancestor
 * @param {string} descendant
 * @returns {boolean}
 */
function continuesStem(ancestor, descendant) {
  if (ancestor === descendant) return true;
  if (!descendant.startsWith(ancestor)) return false;
  return /^[-_.]/.test(descendant.slice(ancestor.length));
}

/**
 * @typedef {object} Family
 * @property {string} dir                the production directory the family lives in
 * @property {string} stem               the family's stem
 * @property {Map<string, number>} prod  production files -> code lines
 * @property {Map<string, number>} test  test files -> code lines
 * @property {number} prodCode           summed production code lines
 * @property {number} testCode           summed test code lines
 */

/**
 * The production directory a test file's counterpart lives in, or null when
 * the file covers no module.
 *
 * @param {string} relPath  the test file's path
 * @returns {{dir: string, caseInsensitive: boolean} | null}
 */
function productionAreaOf(relPath) {
  const dir = dirOf(relPath);
  if (dir.startsWith("frontend/src")) {
    // The frontend colocates its tests, so the counterpart is in the same
    // directory — and the tree contains `hostTarget.ts` beside
    // `HostTarget.test.tsx`, so the match there is case-insensitive.
    return { dir, caseInsensitive: true };
  }
  if (dir === "test") {
    // A root-level test file covers `src/<name>`.
    return { dir: "src", caseInsensitive: false };
  }
  if (dir === "test/scripts" || dir.startsWith("test/scripts/")) {
    const rest = dir.slice("test/scripts".length).replace(/^\//, "");
    return { dir: rest ? `scripts/${rest}` : "scripts", caseInsensitive: false };
  }
  const area = MIRRORED_AREAS.find(
    (name) => dir === `test/${name}` || dir.startsWith(`test/${name}/`),
  );
  if (!area) return null;
  // The mirror is recursive: `test/services/device-drivers/` covers
  // `src/services/device-drivers/`.
  const rest = dir.slice(`test/${area}`.length).replace(/^\//, "");
  return { dir: rest ? `src/${area}/${rest}` : `src/${area}`, caseInsensitive: false };
}

/**
 * Build every module family in the tree.
 *
 * @param {ReturnType<typeof countSourceFiles>} counts
 * @returns {{families: Map<string, Family>, unattributed: {path: string, code: number}[]}}
 */
function buildFamilies(counts) {
  /** @type {Map<string, Map<string, {path: string, code: number}[]>>} */
  const productionByDir = new Map();
  /** @type {Map<string, string>} */
  const familyStem = new Map();

  for (const c of counts) {
    if (isTestFile(c.path)) continue;
    if (!/^(src\/|frontend\/src\/|scripts\/)/.test(c.path)) continue;
    const dir = dirOf(c.path);
    const stem = stemOf(c.path);
    let dirEntry = productionByDir.get(dir);
    if (!dirEntry) {
      dirEntry = new Map();
      productionByDir.set(dir, dirEntry);
    }
    const files = dirEntry.get(stem) ?? [];
    files.push({ path: c.path, code: c.code });
    dirEntry.set(stem, files);
  }

  // A family's stem is the SHORTEST stem in the directory that prefixes it,
  // so a split's children stay in the parent's family.
  for (const [dir, stems] of productionByDir) {
    const names = [...stems.keys()];
    for (const name of names) {
      const root = names
        .filter((other) => continuesStem(other, name))
        .sort((a, b) => a.length - b.length)[0];
      familyStem.set(`${dir}::${name}`, root ?? name);
    }
  }

  /** @type {Map<string, Family>} */
  const families = new Map();
  for (const [dir, stems] of productionByDir) {
    for (const [stem, files] of stems) {
      const root = familyStem.get(`${dir}::${stem}`) ?? stem;
      const key = `${dir}/${root}`;
      let family = families.get(key);
      if (!family) {
        family = { dir, stem: root, prod: new Map(), test: new Map(), prodCode: 0, testCode: 0 };
        families.set(key, family);
      }
      for (const file of files) {
        family.prod.set(file.path, file.code);
        family.prodCode += file.code;
      }
    }
  }

  /** @type {{path: string, code: number}[]} */
  const unattributed = [];
  for (const c of counts) {
    if (!isTestFile(c.path)) continue;
    const area = productionAreaOf(c.path);
    if (!area) {
      unattributed.push({ path: c.path, code: c.code });
      continue;
    }
    const stems = productionByDir.get(area.dir);
    if (!stems) {
      unattributed.push({ path: c.path, code: c.code });
      continue;
    }
    const stem = stemOf(c.path);
    const match = [...stems.keys()]
      .filter((name) =>
        area.caseInsensitive
          ? continuesStem(name.toLowerCase(), stem.toLowerCase())
          : continuesStem(name, stem),
      )
      .sort((a, b) => b.length - a.length)[0];
    if (!match) {
      unattributed.push({ path: c.path, code: c.code });
      continue;
    }
    const root = familyStem.get(`${area.dir}::${match}`) ?? match;
    const family = families.get(`${area.dir}/${root}`);
    if (!family) {
      unattributed.push({ path: c.path, code: c.code });
      continue;
    }
    family.test.set(c.path, c.code);
    family.testCode += c.code;
  }

  return { families, unattributed };
}

/**
 * A family's ratio: its test code over its production code, with the
 * denominator floored.
 *
 * @param {number} testCode
 * @param {number} prodCode
 * @param {number} prodFloor
 * @returns {number}
 */
function ratioOf(testCode, prodCode, prodFloor) {
  return testCode / Math.max(prodCode, prodFloor);
}

/**
 * @param {string} root
 * @returns {string | null}
 */
function resolveReferenceCommit(root) {
  for (const ref of ["origin/main", "origin/master", "main", "master"]) {
    try {
      const base = execFileSync("git", [...GIT_NO_AUTO_GC, "merge-base", "HEAD", ref], {
        cwd: root,
        encoding: "utf8",
        env: gitEnv(),
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (base) return base;
    } catch {
      // Not reachable by that name.
    }
  }
  try {
    const other = execFileSync("git", [...GIT_NO_AUTO_GC, "rev-parse", "--verify", "HEAD^2"], {
      cwd: root,
      encoding: "utf8",
      env: gitEnv(),
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (other) return other;
  } catch {
    // Not a merge commit.
  }
  return null;
}

/**
 * Is this tree a git checkout at all? A tree that is not a git checkout has no
 * default branch whose growth could be mistaken for this change's, so the
 * recorded baseline is the only — and a perfectly good — reference there.
 *
 * @param {string} root
 * @returns {boolean}
 */
function isGitCheckout(root) {
  try {
    execFileSync("git", [...GIT_NO_AUTO_GC, "rev-parse", "--git-dir"], {
      cwd: root,
      env: gitEnv(),
      stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Is this checkout shallow? A `--depth 1` clone has no history to merge
 * against, so the reference resolves to HEAD itself and the tree ends up
 * measured against itself.
 *
 * @param {string} root
 * @returns {boolean}
 */
function isShallowCheckout(root) {
  try {
    const answer = execFileSync(
      "git",
      [...GIT_NO_AUTO_GC, "rev-parse", "--is-shallow-repository"],
      {
        cwd: root,
        encoding: "utf8",
        env: gitEnv(),
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    return answer === "true";
  } catch {
    // Git older than 2.15 has no such command; assume it is not shallow.
    return false;
  }
}

/**
 * The commit HEAD points at, or null.
 *
 * @param {string} root
 * @returns {string | null}
 */
function headCommit(root) {
  try {
    return execFileSync("git", [...GIT_NO_AUTO_GC, "rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      env: gitEnv(),
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * A file's code-line count at the reference commit, or null when it did not
 * exist there.
 *
 * @param {string} root
 * @param {string | null} reference
 * @param {string} relPath
 * @returns {number | null}
 */
function codeLinesAtReference(root, reference, relPath) {
  if (!reference) return null;
  try {
    const content = execFileSync("git", [...GIT_NO_AUTO_GC, "show", `${reference}:${relPath}`], {
      cwd: root,
      encoding: "utf8",
      env: gitEnv(),
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return countFileLines(content, relPath).code;
  } catch {
    return null;
  }
}

/**
 * A family's ratio at the reference commit.
 *
 * A production file that did not exist there counts as its CURRENT code: it
 * did not exist, so the reference cannot say how big it was, and counting it
 * as zero would divide by nothing and hand the change an unbounded ceiling.
 * A test file that did not exist there counts as ZERO: a new test file with
 * no new production code is exactly what this guard exists to catch.
 *
 * @param {string} root
 * @param {string | null} reference
 * @param {Family} family
 * @param {number} prodFloor
 * @returns {number | null}
 */
function ratioAtReference(root, reference, family, prodFloor) {
  if (!reference) return null;
  let prod = 0;
  for (const [file, code] of family.prod) {
    const atReference = codeLinesAtReference(root, reference, file);
    prod += atReference === null ? code : atReference;
  }
  let test = 0;
  for (const file of family.test.keys()) {
    const atReference = codeLinesAtReference(root, reference, file);
    test += atReference === null ? 0 : atReference;
  }
  return ratioOf(test, prod, prodFloor);
}

/**
 * @typedef {object} BaselineEntry
 * @property {string} dir
 * @property {string} stem
 * @property {number} prodCode
 * @property {number} testCode
 * @property {string} note
 */

/**
 * @typedef {object} Baseline
 * @property {number} limit
 * @property {number} prodFloor
 * @property {BaselineEntry[]} families
 */

/**
 * @param {string} file
 * @returns {Baseline}
 */
function readBaseline(file) {
  if (!existsSync(file)) {
    console.error(
      `No baseline file at ${file}. Without one every family over the limit ` +
        "fails — the baseline is what records the families that are already " +
        "out of balance, with a note saying why each is still allowed.",
    );
    return { limit: DEFAULT_LIMIT, prodFloor: DEFAULT_PROD_FLOOR, families: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    console.error(`The baseline file is not valid JSON: ${file}`);
    console.error(`  ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const families = [];
  for (const entry of parsed.families ?? []) {
    families.push({
      dir: String(entry.dir ?? ""),
      stem: String(entry.stem ?? ""),
      prodCode: Number(entry.prodCode ?? 0),
      testCode: Number(entry.testCode ?? 0),
      note: String(entry.note ?? ""),
    });
  }
  return {
    limit: typeof parsed.limit === "number" ? parsed.limit : DEFAULT_LIMIT,
    prodFloor: typeof parsed.prodFloor === "number" ? parsed.prodFloor : DEFAULT_PROD_FLOOR,
    families,
  };
}

const counts = countSourceFiles(options.root, AUDIT_ROOTS);
const { families, unattributed } = buildFamilies(counts);
const baseline = readBaseline(options.baseline);
const reference = resolveReferenceCommit(options.root);

/**
 * Why the guard cannot measure this change, or null when it can.
 *
 * @param {string | null} reference
 * @param {string} root
 * @returns {string | null}
 */
function degradationReason(reference, root) {
  if (reference === null) {
    if (!isGitCheckout(root)) {
      // Not a git checkout at all: there is no default branch whose growth
      // could be mistaken for this change's, so the recorded baseline is the
      // only reference there and the check can run.
      return null;
    }
    return (
      "no reference commit could be resolved (no default-branch ref, and HEAD " +
      "is not a merge commit), so this check ABSTAINS: it cannot tell what this " +
      "change did, and a recorded baseline that has since gone stale would " +
      "blame it for the default branch's own growth. " +
      `${baseline.families.length} family/families are recorded in the baseline.`
    );
  }
  if (isShallowCheckout(root) && headCommit(root) === reference) {
    return (
      "this checkout is shallow, so the reference commit resolved to HEAD " +
      "itself: the tree was measured against itself and nothing here could " +
      "fail. Fetch the full history (`git fetch --unshallow`) and run it again."
    );
  }
  return null;
}

/** @type {{family: Family, ratio: number}[]} */
const measured = [];
for (const family of families.values()) {
  if (family.testCode === 0) continue;
  measured.push({ family, ratio: ratioOf(family.testCode, family.prodCode, baseline.prodFloor) });
}
measured.sort((a, b) => b.ratio - a.ratio);

if (options.update) {
  const listed = new Map(baseline.families.map((entry) => [`${entry.dir}/${entry.stem}`, entry]));
  const next = [];
  for (const { family, ratio } of measured) {
    if (ratio <= baseline.limit) continue;
    const existing = listed.get(`${family.dir}/${family.stem}`);
    next.push({
      dir: family.dir,
      stem: family.stem,
      prodCode: family.prodCode,
      testCode: family.testCode,
      note: existing?.note ?? "",
    });
  }
  const payload = {
    $comment:
      "The test-volume baseline — issue #3730. Every module family whose test " +
      "code outgrows its production code is listed here with the numbers it was " +
      "recorded at and a note saying why it is still allowed. The guard " +
      "(scripts/check-test-volume.mjs) fails on a family that is NOT listed and " +
      "is over the limit, on a listed family whose ratio rose, and on a listed " +
      "family whose ratio has fallen to or below the limit — the baseline only " +
      "turns DOWN. Regenerate with `node scripts/check-test-volume.mjs --update` " +
      "and read the diff — and note that `--update` writes a NEW entry with an " +
      "empty note, which the check then rejects: `--update` can record that a " +
      "family is out of balance, but only a human can say why it is allowed, so " +
      "fill the note in before the check will pass.",
    limit: baseline.limit,
    prodFloor: baseline.prodFloor,
    families: next,
  };
  writeFileSync(options.baseline, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(
    `Wrote ${next.length} family/families to ${options.baseline} — ` +
      "fill in every empty note, or the check will reject them.",
  );
  process.exit(0);
}

// `--update` is deliberately BEFORE the abstention gate: it only sums the
// working tree, so it needs no reference commit and works in every checkout.
// Gating it would mean a contributor following the header's own instruction
// got a success-looking message and an empty diff.
const degradation = degradationReason(reference, options.root);
if (degradation !== null) {
  warn(degradation);
  if (options.strict) {
    console.error(
      "The guard could not determine what this change did, and --strict is on, " +
        "so this fails. Run it with a default-branch ref available, or without " +
        "--strict to accept the abstention.",
    );
    process.exit(1);
  }
  console.log("OK — abstained: see the warning above.");
  process.exit(0);
}

/** @type {{path: string, reason: string, detail: string}[]} */
const failures = [];
/** @type {{path: string, ceiling: number, ratio: number}[]} */
const shrinkable = [];

const listed = new Map(baseline.families.map((entry) => [`${entry.dir}/${entry.stem}`, entry]));

for (const { family, ratio } of measured) {
  const key = `${family.dir}/${family.stem}`;
  const entry = listed.get(key);
  if (!entry) {
    if (ratio > baseline.limit) {
      failures.push({
        path: key,
        reason: "new violation",
        detail:
          `${ratio.toFixed(2)}× the limit of ${baseline.limit}× ` +
          `(${family.testCode} test code lines against ${family.prodCode} production)`,
      });
    }
    continue;
  }
  const recorded = ratioOf(entry.testCode, entry.prodCode, baseline.prodFloor);
  const atReference = ratioAtReference(options.root, reference, family, baseline.prodFloor);
  const ceiling = Math.max(recorded, atReference ?? 0);
  if (ratio > ceiling + 1e-9) {
    failures.push({
      path: key,
      reason: "got worse",
      detail:
        `${ratio.toFixed(2)}× against a ceiling of ${ceiling.toFixed(2)}× ` +
        `(${family.testCode} test code lines against ${family.prodCode} production)`,
    });
    continue;
  }
  if (ratio <= baseline.limit) {
    failures.push({
      path: key,
      reason: "no longer a violation",
      detail:
        `${ratio.toFixed(2)}× is at or below the limit of ${baseline.limit}× — ` +
        "this entry no longer describes a violation, so it has to leave the " +
        "baseline (or run `node scripts/check-test-volume.mjs --update`)",
    });
    continue;
  }
  if (ratio < recorded - 1e-9) {
    shrinkable.push({ path: key, ceiling: recorded, ratio });
  }
}

for (const [key, entry] of listed) {
  if (measured.some(({ family }) => `${family.dir}/${family.stem}` === key)) {
    if (entry.note.trim() === "") {
      failures.push({
        path: key,
        reason: "no note",
        detail:
          "an entry in the baseline has to say why this family is allowed to be " +
          "out of balance — `--update` can record that it is, but only a human " +
          "can say why it is allowed",
      });
    }
    continue;
  }
  failures.push({
    path: key,
    reason: "the family is gone",
    detail: `no module matches ${key} any more — remove this entry`,
  });
}

const totalTest = counts.filter((c) => isTestFile(c.path)).reduce((sum, c) => sum + c.code, 0);
const totalProd = counts
  .filter((c) => !isTestFile(c.path) && /^(src\/|frontend\/src\/|scripts\/)/.test(c.path))
  .reduce((sum, c) => sum + c.code, 0);
const unattributedCode = unattributed.reduce((sum, u) => sum + u.code, 0);

if (failures.length > 0) {
  console.error("These module families are out of balance:");
  for (const f of failures) {
    console.error(`  ${f.path} — ${f.reason}: ${f.detail}`);
  }
  console.error(
    `\nA family's ratio is its test code over its production code (floored at ` +
      `${baseline.prodFloor} lines). The limit is ${baseline.limit}×.\n` +
      "A family that is not listed and is over the limit is a NEW violation: " +
      "add it to\nscripts/test-volume.baseline.json with a note saying why it is " +
      "allowed, or bring the\nratio down. A listed family that got worse must go " +
      "back below its recorded\nratio. A listed family that no longer violates " +
      "the limit must LEAVE the baseline\nin the same change that fixed it — the " +
      "baseline only turns down.",
  );
  process.exit(1);
}

console.log(
  `OK — no module family's test code outgrew its production code ` +
    `(${baseline.limit}× limit, ${listed.size} recorded, ${measured.length} measured).`,
);
console.log("");
console.log("The most out-of-balance families:");
for (const { family, ratio } of measured.slice(0, 10)) {
  console.log(
    `  ${ratio.toFixed(2).padStart(6)}×  ${String(family.testCode).padStart(6)} test / ` +
      `${String(family.prodCode).padStart(6)} prod  ${family.dir}/${family.stem}`,
  );
}
console.log("");
console.log(
  `Tree-wide: ${totalTest} test code lines against ${totalProd} production ` +
    `(${(totalTest / Math.max(totalProd, 1)).toFixed(2)}×).`,
);
console.log(
  `Unattributed test code (helpers, fixtures, end-to-end and integration ` +
    `suites, and test files named\nafter a feature rather than a module): ` +
    `${unattributedCode} lines in ${unattributed.length} files — reported, not policed.`,
);
if (shrinkable.length > 0) {
  console.log("");
  console.log("These recorded ceilings are higher than they need to be — lower them:");
  for (const s of shrinkable) {
    console.log(`  ${s.path} — ${s.ceiling.toFixed(2)}× -> ${s.ratio.toFixed(2)}×`);
  }
}
