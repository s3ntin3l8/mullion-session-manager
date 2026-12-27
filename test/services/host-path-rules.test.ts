import path from "node:path";
import { describe, expect, it } from "vitest";
import { pathRulesByShape } from "../../src/services/host-path-rules.js";

describe("pathRulesByShape", () => {
  it.each([
    ["D:\\work\\app", path.win32],
    ["d:/work/app", path.win32],
    ["\\\\srv\\share\\app", path.win32],
    ["/srv/app", path.posix],
    ["relative/app", path.posix],
  ])("picks the rules for %j", (cwd, rules) => {
    expect(pathRulesByShape(cwd)).toBe(rules);
  });
});
