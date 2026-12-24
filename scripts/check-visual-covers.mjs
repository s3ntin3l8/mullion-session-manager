#!/usr/bin/env node
// visual/covers.json stays true to the tree (issue #4292).
//
// It maps a check scene of visual/scenes.json to path patterns: the shared
// visual check (s3ntin3l8/.github) renders that scene when a pull request
// changes a matching file, whatever its visual-expect marker says. An entry
// that no longer matches, say after a rename, is skipped there silently, so
// this fails instead. Patterns are read by git itself, as `:(glob)` pathspecs,
// exactly as the shared check reads them.
//
// Usage: node scripts/check-visual-covers.mjs [repo root]
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_NO_AUTO_GC, gitEnv } from "./git-env.mjs";

const COVERS = "visual/covers.json";
const SCENES = "visual/scenes.json";
// A change to one file should not pull a narrowed check back toward a full one.
const MAX_SCENES_PER_FILE = 5;
const TEST_DIR = /(^|\/)(test|__tests__)\//;
const TEST_NAME = /\.(test|spec)\.[cm]?[jt]sx?$/;
const isTestFile = (file) => TEST_DIR.test(file) || TEST_NAME.test(file);

const ROOT = path.resolve(
  process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
);

const fail = (messages) => {
  for (const message of messages) console.error(`FAIL — ${message}`);
  process.exit(1);
};

function readJson(file) {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, file), "utf8"));
  } catch (err) {
    return fail([`cannot read ${file}: ${err.message}. Fix the file.`]);
  }
}

function trackedFiles(pattern) {
  const out = execFileSync(
    "git",
    [...GIT_NO_AUTO_GC, "ls-files", "-z", "--", `:(glob)${pattern}`],
    {
      cwd: ROOT,
      env: gitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return out.split("\0").filter(Boolean);
}

const covers = readJson(COVERS);
const isList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
if (
  typeof covers !== "object" ||
  covers === null ||
  Array.isArray(covers) ||
  !Object.values(covers).every(isList)
) {
  fail([`${COVERS} must be an object of scene names, each with a list of path patterns.`]);
}
// As the shared check picks them: tags default to both, and a loop-only scene has no shot to compare.
const isCheckScene = (scene) =>
  (scene.tags ?? ["check", "audit"]).includes("check") && scene.stills !== false;
const checkScenes = new Set(
  readJson(SCENES)
    .scenes.filter(isCheckScene)
    .map((scene) => scene.name),
);

const problems = [];
const scenesByFile = new Map();
for (const [scene, patterns] of Object.entries(covers)) {
  if (!checkScenes.has(scene)) {
    problems.push(
      `${COVERS}: "${scene}" is not a scene of ${SCENES} that the check renders (tagged "check", with stills). Rename or remove the entry.`,
    );
  }
  for (const pattern of patterns) {
    const entry = `${COVERS}: "${scene}": "${pattern}"`;
    // The shared check ignores these three.
    if (!pattern || pattern.startsWith("/") || pattern.includes("..")) {
      problems.push(`${entry} is empty, absolute or contains "..". Use a path from the repo root.`);
      continue;
    }
    const files = trackedFiles(pattern);
    const sources = files.filter((file) => !isTestFile(file));
    if (files.length === 0) {
      problems.push(
        `${entry} matches no tracked file. If the file moved, put its new path here; if it is gone, remove the pattern.`,
      );
    } else if (sources.length === 0) {
      problems.push(`${entry} matches test files only. Name the source file the scene shows.`);
    }
    for (const file of sources) {
      if (!scenesByFile.has(file)) scenesByFile.set(file, new Set());
      scenesByFile.get(file).add(scene);
    }
  }
}
for (const [file, scenes] of scenesByFile) {
  if (scenes.size > MAX_SCENES_PER_FILE) {
    problems.push(
      `${COVERS}: ${file} adds ${scenes.size} scenes (${[...scenes].join(", ")}), more than ${MAX_SCENES_PER_FILE}. ` +
        "A file that shared is left to the drift check: remove it from these entries.",
    );
  }
}

if (problems.length > 0) fail(problems);
console.log(`OK — ${COVERS}: ${Object.keys(covers).length} scenes, ${scenesByFile.size} files`);
