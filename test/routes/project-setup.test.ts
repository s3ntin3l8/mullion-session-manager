import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { execFileSync } from "node:child_process";
import { gitEnv } from "../../src/services/git-env.js";
import { PathEscapeError, __testing } from "../../src/routes/project-setup.js";
import { seedHost } from "../helpers/hosts.js";
import type * as GithubIntegration from "../../src/services/github-integration.js";
import type * as ScaffoldGenerate from "../../src/services/scaffold-generate.js";
import { createProject, git, initRepo } from "../helpers/project-setup-fixture.js";

vi.mock("../../src/services/github-integration.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GithubIntegration>();
  return { ...actual, resolveGitHubToken: vi.fn().mockResolvedValue(null) };
});

const { resolveGitHubToken } = await import("../../src/services/github-integration.js");

// Issue #956 — every `/setup/generate` test below mocks this module's own
// `generateScaffoldContent` rather than letting the route invoke a real
// CLI/LLM turn (the task brief's own instruction: mock the agent-turn
// spawn in tests). `importOriginal` keeps the real error classes
// (`UnsupportedGenerationAgentError` etc.) intact, since project-setup.ts
// imports and `instanceof`-checks those directly.
vi.mock("../../src/services/scaffold-generate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ScaffoldGenerate>();
  return { ...actual, generateScaffoldContent: vi.fn() };
});

const { generateScaffoldContent } = await import("../../src/services/scaffold-generate.js");

const tmpDb = path.join(os.tmpdir(), `project-setup-test-${process.pid}.db`);
let repoDir: string;

describe("resolveWithin (CodeQL js/path-injection containment guard)", () => {
  it("joins an ordinary relative path under root", () => {
    expect(__testing.resolveWithin("/repo", "AGENTS.md")).toBe(path.join("/repo", "AGENTS.md"));
    expect(__testing.resolveWithin("/repo", path.join(".claude", "skills", "x", "SKILL.md"))).toBe(
      path.join("/repo", ".claude", "skills", "x", "SKILL.md"),
    );
  });

  it("throws PathEscapeError for a traversal segment that would escape root", () => {
    expect(() => __testing.resolveWithin("/repo", "../outside")).toThrow(PathEscapeError);
    expect(() => __testing.resolveWithin("/repo", "../../etc/passwd")).toThrow(PathEscapeError);
  });

  it("throws PathEscapeError for an absolute path that would replace root entirely", () => {
    expect(() => __testing.resolveWithin("/repo", "/etc/passwd")).toThrow(PathEscapeError);
  });
});

describe("project-setup route", () => {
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
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "project-setup-repo-"));
    initRepo(repoDir);
    vi.mocked(resolveGitHubToken).mockResolvedValue(null);
    vi.mocked(generateScaffoldContent).mockReset();
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it("404s for an unknown project id", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/projects/999999/setup/preview",
      payload: { slug: "demo" },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  // Issue #895 — preview's own 501 guard was lifted (a real remote-hosted
  // preview/apply round trip is covered end-to-end against a real second
  // agent in test/integration/multi-host-scaffold-setup.test.ts); this
  // route still needs to degrade cleanly, not crash, when the remote host
  // it's asked to talk to is genuinely unreachable — see
  // reuseOrCreateWorktree's own HostRequestError/other-throw split.
  it("surfaces a clean 500 (not a crash) when a remote-hosted project's own host is unreachable", async () => {
    const app = await buildApp();
    const hostId = (
      await seedHost(app, { name: "remote-setup-test", baseUrl: "http://127.0.0.1:59999" })
    ).id;
    const projectRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "remote-setup", cwd: "/remote/path", hostId },
    });
    const projectId = projectRes.json().id as number;

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    expect(res.statusCode).toBe(500);

    await app.close();
  });

  it("rejects an unsafe slug with 400", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);
    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "../evil" },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("preview creates a worktree, writes the scaffold, and returns a diff naming every file", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.previewId).toBeTypeOf("string");
    expect(body.files).toEqual(
      expect.arrayContaining([
        "AGENTS.md",
        "CLAUDE.md",
        ".claude/skills/demo/SKILL.md",
        ".claude/agents/demo-reviewer.md",
        // Issue #943 — the codex-readable reviewer mirror. Presence here
        // confirms scaffoldableRelPaths() (this route's own hardcoded read
        // list) was extended in lockstep with computeScaffold's emitted
        // entries, not just that computeScaffold itself emits it.
        ".agents/skills/demo-reviewer/SKILL.md",
      ]),
    );
    expect(body.diff).toContain("AGENTS.md");

    // The scratch worktree really exists and really has the files.
    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    expect(fs.existsSync(path.join(worktreeDir, "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(worktreeDir, "CLAUDE.md"))).toBe(true);
    expect(fs.existsSync(path.join(worktreeDir, ".claude", "skills", "demo", "SKILL.md"))).toBe(
      true,
    );
    expect(
      fs.existsSync(path.join(worktreeDir, ".agents", "skills", "demo-reviewer", "SKILL.md")),
    ).toBe(true);

    await app.close();
  });

  it("re-previewing with the same slug reuses the existing worktree rather than failing", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const first = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    expect(first.statusCode).toBe(200);

    const second = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo", includeContributingPointer: true },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().files).toContain("CONTRIBUTING.md");

    await app.close();
  });

  it("apply with an unknown previewId is rejected", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/apply`,
      payload: { previewId: "does-not-exist" },
    });
    expect(res.statusCode).toBe(400);

    await app.close();
  });

  it("apply commits the scaffold and falls back to local-branch mode when no GitHub token is configured", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const previewRes = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    const { previewId } = previewRes.json();

    const applyRes = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/apply`,
      payload: { previewId },
    });
    expect(applyRes.statusCode).toBe(200);
    const body = applyRes.json();
    expect(body).toMatchObject({ ok: true, mode: "local-branch", branch: "mullion/setup-demo" });

    // The commit actually landed in the worktree.
    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    const log = execFileSync("git", ["log", "-1", "--pretty=%s"], {
      cwd: worktreeDir,
      env: gitEnv(),
    })
      .toString()
      .trim();
    expect(log).toContain("scaffold Mullion integration");

    // Issue #1082(a) — apply stamps `projects.slug` at the point the
    // scaffold's files are actually committed, sourced from the preview's
    // own `record.slug` (never re-read from a request body this route
    // doesn't have one for) — see schema.ts's own doc comment on this
    // column and session-lifecycle.ts's consumer of it.
    const { projects } = await import("../../src/db/schema.js");
    const { eq } = await import("drizzle-orm");
    const [project] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();
    expect(project?.slug).toBe("demo");
    // Phase 3 (drift detection) — apply also stamps conventionsHash, in the
    // same update as slug.
    expect(project?.conventionsHash).toBeTypeOf("string");
    expect(project?.conventionsHash).not.toBe("");

    await app.close();
  });

  it("re-applying the same previewId after it's already been consumed is rejected", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const previewRes = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    const { previewId } = previewRes.json();

    await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/apply`,
      payload: { previewId },
    });
    const secondApply = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/apply`,
      payload: { previewId },
    });
    expect(secondApply.statusCode).toBe(400);

    await app.close();
  });

  // Hermes review, PR #896 round 1 — after apply commits the scratch
  // worktree, its HEAD IS the scaffold commit; a naive "reuse whatever's at
  // the predicted path" would diff a later same-slug preview against that
  // stale HEAD and silently show "no changes" even though nothing about
  // this preview's OWN inputs repeats the prior one.
  it("previewing again after apply removes the now-stale worktree and starts fresh, rather than silently diffing against the applied commit", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const firstPreview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/apply`,
      payload: { previewId: firstPreview.json().previewId },
    });

    const secondPreview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo", includeContributingPointer: true },
    });
    expect(secondPreview.statusCode).toBe(200);
    const body = secondPreview.json();
    // A fresh worktree re-derived off the real base branch shows the new
    // pointer as an actual change — a stale, already-applied worktree
    // would still contain the FIRST preview's AGENTS.md/skill/reviewer as
    // already-committed (no diff), and CONTRIBUTING.md wouldn't even be new
    // relative to a HEAD that never had it — this only passes if the
    // worktree was genuinely rebuilt.
    expect(body.files).toContain("CONTRIBUTING.md");
    expect(body.diff).toContain("CONTRIBUTING.md");

    await app.close();
  });

  // Hermes review, PR #896 round 1 — the old EEXIST swallow assumed
  // anything already at the symlink's target path was a matching symlink
  // from a prior preview. Switching modes mid-session (still the same
  // live preview window, so the worktree is genuinely reused) used to
  // leave the stale plain-file directory in place and silently skip
  // creating the symlink.
  it("switching from the plain-file to the symlink variant mid-preview actually replaces the stale directory", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const plainPreview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo", symlinkAgentsSkills: false },
    });
    expect(plainPreview.statusCode).toBe(200);
    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    const agentsSkillsPath = path.join(worktreeDir, ".agents", "skills", "demo");
    expect(fs.statSync(agentsSkillsPath).isDirectory()).toBe(true);

    const symlinkPreview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo", symlinkAgentsSkills: true },
    });
    expect(symlinkPreview.statusCode).toBe(200);
    expect(fs.lstatSync(agentsSkillsPath).isSymbolicLink()).toBe(true);

    await app.close();
  });

  // Hermes review, PR #896 round 2 — the reverse direction of the test
  // above: switching OFF symlinkAgentsSkills left a stale symlink at
  // exactly the path the plain-file write's mkdirSync needs to create as
  // a real directory, which threw (reproduced: ENOENT) rather than
  // silently succeeding.
  it("switching from the symlink to the plain-file variant mid-preview actually replaces the stale symlink", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const symlinkPreview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo", symlinkAgentsSkills: true },
    });
    expect(symlinkPreview.statusCode).toBe(200);
    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    const agentsSkillsPath = path.join(worktreeDir, ".agents", "skills", "demo");
    expect(fs.lstatSync(agentsSkillsPath).isSymbolicLink()).toBe(true);

    const plainPreview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo", symlinkAgentsSkills: false },
    });
    expect(plainPreview.statusCode).toBe(200);
    expect(fs.lstatSync(agentsSkillsPath).isSymbolicLink()).toBe(false);
    expect(fs.statSync(agentsSkillsPath).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(agentsSkillsPath, "SKILL.md"))).toBe(true);

    await app.close();
  });

  // Hermes review, PR #896 round 2 — a re-preview must not clobber a
  // skill/reviewer/dock-config the target repo already committed or
  // hand-edited; only the AGENTS.md briefing region is designed for
  // repeated safe upserts.
  it("does not clobber an already-committed skill file on a re-preview", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const customSkill =
      "---\nname: demo\ndescription: hand-written before scaffolding\n---\nmy own content\n";
    fs.mkdirSync(path.join(repoDir, ".claude", "skills", "demo"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".claude", "skills", "demo", "SKILL.md"), customSkill);
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "hand-written skill", "--no-verify"]);

    const preview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().files).not.toContain(".claude/skills/demo/SKILL.md");

    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    const onDisk = fs.readFileSync(
      path.join(worktreeDir, ".claude", "skills", "demo", "SKILL.md"),
      "utf8",
    );
    expect(onDisk).toBe(customSkill);

    await app.close();
  });

  // Issue #942 — the route's own readExistingFiles must pick up an
  // existing CONTRIBUTING.md so computeScaffold upserts into it rather
  // than treating it as absent and overwriting it with a pointer-only
  // file. A computeScaffold-only unit test can't catch a missing entry in
  // the route's own scaffoldableRelPaths() read list — this has to go
  // through the real preview route.
  it("upserts the pointer into an already-committed CONTRIBUTING.md instead of overwriting it", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const customContributing =
      "# Contributing\n\n## Code of Conduct\n\nBe excellent to each other.\n";
    fs.writeFileSync(path.join(repoDir, "CONTRIBUTING.md"), customContributing);
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "hand-written CONTRIBUTING.md", "--no-verify"]);

    const preview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo", includeContributingPointer: true },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().files).toContain("CONTRIBUTING.md");

    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    const onDisk = fs.readFileSync(path.join(worktreeDir, "CONTRIBUTING.md"), "utf8");
    expect(onDisk).toContain("Code of Conduct");
    expect(onDisk).toContain("Be excellent to each other.");
    expect(onDisk).toContain("AGENTS.md");

    await app.close();
  });

  // Issue #942 (this restructure) — CLAUDE.md is unconditional, not
  // opt-in, so the route's own readExistingFiles must ALWAYS pick it up so
  // computeScaffold upserts into it rather than treating it as absent and
  // overwriting a real, hand-authored CLAUDE.md with a scaffold-only
  // `@AGENTS.md` import file. A computeScaffold-only unit test can't catch
  // a missing entry in the route's own scaffoldableRelPaths() read list —
  // this has to go through the real preview route (same reasoning as the
  // CONTRIBUTING.md test above).
  it("upserts the @AGENTS.md import into an already-committed CLAUDE.md instead of overwriting it", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const customClaude =
      "# CLAUDE.md — Demo Project\n\n## Architecture\n\nSome hand-written architecture notes nobody wants clobbered.\n";
    fs.writeFileSync(path.join(repoDir, "CLAUDE.md"), customClaude);
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "hand-written CLAUDE.md", "--no-verify"]);

    const preview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().files).toContain("CLAUDE.md");

    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    const onDisk = fs.readFileSync(path.join(worktreeDir, "CLAUDE.md"), "utf8");
    expect(onDisk).toContain("## Architecture");
    expect(onDisk).toContain("Some hand-written architecture notes nobody wants clobbered.");
    expect(onDisk).toContain("@AGENTS.md");

    await app.close();
  });

  // Issue #1201 — codex reads AGENTS.override.md INSTEAD OF AGENTS.md when
  // it exists (agent-rules.ts's own precedence table); the scaffold must
  // never write to it, but the preview response should surface its
  // presence so a project with one doesn't silently think its committed
  // conventions reach codex when they don't.
  it("reports hasAgentsOverride when the target repo has its own AGENTS.override.md, and never writes to it", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    fs.writeFileSync(
      path.join(repoDir, "AGENTS.override.md"),
      "# AGENTS.override.md\n\nCodex-specific overrides.\n",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "hand-written AGENTS.override.md", "--no-verify"]);

    const preview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().hasAgentsOverride).toBe(true);
    expect(preview.json().files).not.toContain("AGENTS.override.md");

    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    const onDisk = fs.readFileSync(path.join(worktreeDir, "AGENTS.override.md"), "utf8");
    expect(onDisk).toBe("# AGENTS.override.md\n\nCodex-specific overrides.\n");

    await app.close();
  });

  it("reports hasAgentsOverride as false when the target repo has no AGENTS.override.md", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const preview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().hasAgentsOverride).toBe(false);

    await app.close();
  });
});
