import { vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { buildApp } from "../../src/app.js";
import { gitEnv } from "../../src/services/git-env.js";
import { generateScaffoldContent } from "../../src/services/scaffold-generate.js";

// Shared harness for the test/routes/project-setup*.test.ts suites. Each
// suite keeps its own vi.mock of ../../src/services/scaffold-generate.js
// (vi.mock is hoisted per file), so `generateScaffoldContent` here is that
// file's mock.

export function mockValidGeneration(slug: string) {
  vi.mocked(generateScaffoldContent).mockResolvedValue({
    skill: `---\nname: ${slug}\n---\nGenerated: real invariant about ${slug}.\n`,
    reviewer: `---\nname: ${slug}-reviewer\n---\nRead .claude/skills/${slug}/SKILL.md first.\n`,
    scaffoldRegion: `The generated skill lives at .claude/skills/${slug}/SKILL.md.`,
    sandboxed: true,
    possiblyGeneric: false,
  });
}

export function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
}

export function initRepo(cwd: string) {
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(cwd, "README.md"), "# test repo\n");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "initial commit", "--no-verify"]);
}

export async function createProject(app: Awaited<ReturnType<typeof buildApp>>, cwd: string) {
  const res = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, name: "setup-test", cwd },
  });
  return res.json().id as number;
}
