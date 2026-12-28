import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import type * as HostFiles from "../../src/services/host-files.js";
import { createProject, initRepo } from "../helpers/project-setup-fixture.js";
import { commitAll, link } from "../helpers/symlink-repo.js";

vi.mock("../../src/services/host-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof HostFiles>();
  return {
    ...actual,
    readHostFilesWithRealPaths: vi.fn(actual.readHostFilesWithRealPaths),
    writeHostFiles: vi.fn(actual.writeHostFiles),
  };
});

const { readHostFilesWithRealPaths, writeHostFiles } =
  await import("../../src/services/host-files.js");
const { PathEscapeError } = await import("../../src/services/safe-path.js");

// Issue #4420 — a repository's own committed symlinks must not lead a setup
// preview's reads or writes out of the scratch worktree.

const tmpDb = path.join(os.tmpdir(), `project-setup-symlinks-test-${process.pid}.db`);

describe("setup preview and committed symlinks", () => {
  let base: string;
  let repo: string;
  let outside: string;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "project-setup-links-"));
    repo = path.join(base, "repo");
    outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "operator secret\n");
    initRepo(repo);
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  async function preview(payload: Record<string, unknown> = {}) {
    const app = await buildApp();
    const projectId = await createProject(app, repo);
    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo", ...payload },
    });
    await app.close();
    return res;
  }

  function expectOutsideUnchanged() {
    expect(fs.readdirSync(outside)).toEqual(["secret.txt"]);
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("operator secret\n");
  }

  const escapes: Array<[string, string, () => string, "file" | "dir"]> = [
    ["a linked file", "AGENTS.md", () => path.join(outside, "secret.txt"), "file"],
    // Relative, from repo/.mullion-worktrees/setup-demo.
    ["a relative link out", "CLAUDE.md", () => "../../../outside/secret.txt", "file"],
    ["a dangling link", "AGENTS.md", () => path.join(outside, "missing.md"), "file"],
    ["a linked ancestor directory", ".claude/skills", () => outside, "dir"],
  ];

  it.each(escapes)(
    "refuses %s with a 400 naming the path",
    async (_name, relPath, target, type) => {
      link(repo, relPath, target(), type);
      commitAll(repo);

      const res = await preview();

      expect(res.statusCode).toBe(400);
      expect(res.json().message.replaceAll("\\", "/")).toContain(relPath);
      expect(res.body).not.toContain("operator secret");
      expectOutsideUnchanged();
    },
  );

  it("refuses a linked ancestor of the symlink-mode skill mirror", async () => {
    link(repo, ".agents", outside, "dir");
    commitAll(repo);

    const res = await preview({ symlinkAgentsSkills: true });

    expect(res.statusCode).toBe(400);
    expectOutsideUnchanged();
  });

  it("still previews links that stay inside the repository", async () => {
    fs.writeFileSync(path.join(repo, "CLAUDE.md"), "# instructions\n");
    link(repo, "AGENTS.md", "CLAUDE.md");
    fs.mkdirSync(path.join(repo, ".agents", "skills"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "skills", ".keep"), "");
    link(repo, ".claude/skills", path.join("..", ".agents", "skills"), "dir");
    // The ignore check must cope with a path beyond a linked directory.
    fs.writeFileSync(path.join(repo, ".gitignore"), "SKILL.md\n");
    commitAll(repo);

    const res = await preview();

    expect(res.statusCode).toBe(200);
    expect(
      res.json().ignoredPaths.map((i: { path: string }) => i.path.replaceAll("\\", "/")),
    ).toContain(".claude/skills/demo/SKILL.md");
    const worktree = path.join(repo, ".mullion-worktrees", "setup-demo");
    expect(fs.lstatSync(path.join(worktree, "AGENTS.md")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(worktree, ".agents", "skills", "demo", "SKILL.md"))).toBe(true);
  });

  it.each([
    ["AGENTS.md", "CLAUDE.md"],
    ["CLAUDE.md", "AGENTS.md"],
  ])("writes one instruction file when %s links to %s", async (linked, real) => {
    fs.writeFileSync(path.join(repo, real), "# mine\n\n@AGENTS.md\n");
    link(repo, linked, real);
    commitAll(repo);

    const res = await preview();

    expect(res.statusCode).toBe(200);
    expect(res.json().files).toContain(real);
    expect(res.json().files).not.toContain(linked);
    expect(res.json().diff).toContain("mullion:briefing:start");
    const worktree = path.join(repo, ".mullion-worktrees", "setup-demo");
    expect(fs.lstatSync(path.join(worktree, linked)).isSymbolicLink()).toBe(true);
    const written = fs.readFileSync(path.join(worktree, real), "utf8");
    expect(written).toContain("# mine");
    expect(written).toContain("mullion:briefing:start");
    expect(written).not.toMatch(/^@AGENTS\.md/m);
    expect(written).not.toContain("mullion:pointer");
  });

  it.each([
    [".claude/skills", ".agents/skills"],
    [".agents/skills", ".claude/skills"],
  ])("keeps the skill when %s links to %s in symlink mode", async (linked, real) => {
    fs.mkdirSync(path.join(repo, real), { recursive: true });
    fs.writeFileSync(path.join(repo, real, ".keep"), "");
    link(repo, linked, path.join("..", real), "dir");
    commitAll(repo);

    const res = await preview({ symlinkAgentsSkills: true });

    expect(res.statusCode).toBe(200);
    const files = res.json().files.map((f: string) => f.replaceAll("\\", "/"));
    expect(files).not.toContain(".agents/skills/demo");
    const skill = path.join(repo, ".mullion-worktrees", "setup-demo", real, "demo");
    expect(fs.lstatSync(skill).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(skill, "SKILL.md"), "utf8")).toContain("name: demo");
  });

  // A remote host's agent answers 400 through `viaRemote`; a refusal raised
  // only at write time is the other way in.
  it.each([
    [
      "a remote host's refused read",
      () =>
        vi.mocked(readHostFilesWithRealPaths).mockResolvedValueOnce({
          ok: false,
          reason: "unreachable",
          status: 400,
          detail: 'Refusing to resolve "AGENTS.md"',
        }),
    ],
    [
      "a remote host's refused write",
      () =>
        vi.mocked(writeHostFiles).mockResolvedValueOnce({
          ok: false,
          reason: "unreachable",
          status: 400,
          detail: 'Refusing to resolve "AGENTS.md"',
        }),
    ],
    [
      "a local refusal at write time",
      () =>
        vi
          .mocked(writeHostFiles)
          .mockRejectedValueOnce(new PathEscapeError("/worktree", "AGENTS.md")),
    ],
  ])("answers 400 for %s", async (_name, arrange) => {
    arrange();
    const res = await preview();
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain("AGENTS.md");
  });
});
