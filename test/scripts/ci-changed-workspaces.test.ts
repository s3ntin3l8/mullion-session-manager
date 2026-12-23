import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { classify, parseFileList } from "../../scripts/ci-changed-workspaces.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/ci-changed-workspaces.mjs", import.meta.url));

const both = { backend: true, frontend: true };
const backend = { backend: true, frontend: false };
const frontend = { backend: false, frontend: true };
const neither = { backend: false, frontend: false };

describe("ci-changed-workspaces.mjs", () => {
  it.each([
    ["frontend/src/App.tsx", frontend],
    ["frontend/package-lock.json", frontend],
    ["src/shared/types.ts", both],
    ["src/services/hook-adapters/shared.ts", both],
    ["test/fixtures/loopback-hosts.json", both],
    [".github/workflows/ci-cd.yml", both],
    [".claude/skills/mullion-review-invariants/SKILL.md", both],
    [".agents/skills/x/SKILL.md", both],
    ["package.json", both],
    ["package-lock.json", both],
    ["tsconfig.json", both],
    ["vitest.shared.ts", both],
    ["docs/ci-cd.md", neither],
    ["docs/assets/logo.png", neither],
    ["README.md", neither],
    ["visual/notes.md", neither],
    ["docs/agent-guide.md", backend],
    ["src/app.ts", backend],
    ["src/bundle/skills/x.md", backend],
    ["test/app.test.ts", backend],
    ["drizzle/0001_x.sql", backend],
    ["deploy/README.md", backend],
    ["scripts/merge-pr.mjs", backend],
    ["visual/scenes.json", both],
    ["some-new-dir/file.ts", both],
  ])("classifies %s", (file, expected) => {
    expect(classify([file])).toEqual(expected);
  });

  it("combines mixed changes", () => {
    expect(classify(["frontend/src/App.tsx", "src/app.ts"])).toEqual(both);
    expect(classify(["frontend/src/App.tsx", "docs/cli.md"])).toEqual(frontend);
    expect(classify(["src/app.ts", "README.md"])).toEqual(backend);
  });

  it("runs both suites for an empty list", () => {
    expect(classify([])).toEqual(both);
  });

  it("parses NUL- and newline-separated lists", () => {
    expect(parseFileList("a\0b c\0")).toEqual(["a", "b c"]);
    expect(parseFileList("a\nb\n")).toEqual(["a", "b"]);
  });

  it("prints GITHUB_OUTPUT lines for the list on stdin", () => {
    const run = (input: string) =>
      execFileSync("node", [SCRIPT], { input, encoding: "utf8", stdio: "pipe" });
    expect(run("frontend/src/App.tsx\0")).toBe("backend=false\nfrontend=true\n");
    expect(run("")).toBe("backend=true\nfrontend=true\n");
  });
});
