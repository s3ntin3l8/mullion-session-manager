// The bin/gh wrapper's issue report (#4170), run for real against a stub `gh`
// and a stub credential helper.
import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const wrapper = fileURLToPath(new URL("../../src/hooks/bin/gh", import.meta.url));
const URL_7 = "https://github.com/o/r/issues/7";
let dir: string | null = null;

afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = null;
});

/** Runs the wrapper in a task session; returns what it reported. */
function run(args: string[]) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-wrapper-"));
  const log = path.join(dir, "reported");
  const script = (name: string, body: string) => {
    const file = path.join(dir!, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  script("gh", `echo ${URL_7}`);
  const node = script(
    "node-stub",
    `if [ "$2" = gh-token ]; then echo "ok false tok"; else echo "$3" >> "$REPORT_LOG"; fi`,
  );
  const stdout = execFileSync("sh", [wrapper, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      MULLION_FORWARDER_NODE: node,
      REPORT_LOG: log,
    },
  });
  expect(stdout.trim()).toBe(URL_7);
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim() : null;
}

describe("bin/gh issue report", () => {
  it.each([
    ["issue", "create", "--title", "t"],
    ["issue", "new"],
    ["-R", "o/r", "issue", "create"],
    ["--repo", "o/r", "issue", "create"],
    ["--repo=o/r", "issue", "create"],
    ["issue", "-R", "o/r", "create"],
  ])("reports the issue made by gh %s %s %s", (...args) => {
    expect(run(args.filter((a) => a !== undefined))).toBe(URL_7);
  });

  it.each([
    ["issue", "view", "7"],
    ["-R", "issue", "create"],
  ])("reports nothing for gh %s %s %s", (...args) => {
    expect(run(args)).toBeNull();
  });
});
