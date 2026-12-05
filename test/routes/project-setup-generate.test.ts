import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { writeProjectSkill } from "../../src/services/project-tooling.js";
import { seedHost } from "../helpers/hosts.js";
import type * as GithubIntegration from "../../src/services/github-integration.js";
import type * as ScaffoldGenerate from "../../src/services/scaffold-generate.js";
import {
  createProject,
  git,
  initRepo,
  mockValidGeneration,
} from "../helpers/project-setup-fixture.js";

vi.mock("../../src/services/github-integration.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GithubIntegration>();
  return { ...actual, resolveGitHubToken: vi.fn().mockResolvedValue(null) };
});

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

const tmpDb = path.join(os.tmpdir(), `project-setup-generate-test-${process.pid}.db`);
let repoDir: string;

// Issue #956 — `/setup/generate`: extends the same preview/apply worktree
// machinery above with a real (here, mocked) generation pass ahead of it.
describe("project-setup route — /setup/generate (issue #956)", () => {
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
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "project-setup-generate-repo-"));
    initRepo(repoDir);
    vi.mocked(generateScaffoldContent).mockReset();
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it("404s for an unknown project id", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/projects/999999/setup/generate",
      payload: { slug: "demo" },
    });
    expect(res.statusCode).toBe(404);
    expect(generateScaffoldContent).not.toHaveBeenCalled();
    await app.close();
  });

  // Issue #1101 — the 501 guard was lifted (a real remote-hosted generate
  // round trip is covered end-to-end against a real second agent in
  // test/integration/multi-host-scaffold-setup.test.ts); this route still
  // needs to degrade cleanly, not crash, when the remote host it's asked to
  // talk to is genuinely unreachable — same precedent as /setup/preview's
  // own "surfaces a clean 500" test above. `ensureSetupWorktree` fails
  // before generateScaffoldContent is ever reached, so the mock is still
  // never called.
  it("surfaces a clean 500 (not a crash) when a remote-hosted project's own host is unreachable — never calls the generation agent", async () => {
    const app = await buildApp();
    const hostId = (
      await seedHost(app, { name: "remote-generate-test", baseUrl: "http://127.0.0.1:59998" })
    ).id;
    const projectRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "remote-generate", cwd: "/remote/path", hostId },
    });
    const projectId = projectRes.json().id as number;

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo" },
    });
    expect(res.statusCode).toBe(500);
    expect(generateScaffoldContent).not.toHaveBeenCalled();
    await app.close();
  });

  it("rejects an unsafe slug with 400 without calling the generation agent", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);
    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "../evil" },
    });
    expect(res.statusCode).toBe(400);
    expect(generateScaffoldContent).not.toHaveBeenCalled();
    await app.close();
  });

  it("uses the generated content — not the static placeholder — for the skill, reviewer, and AGENTS.md region", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);
    mockValidGeneration("demo");

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.previewId).toBeTypeOf("string");
    expect(body.files).toEqual(
      expect.arrayContaining([
        "AGENTS.md",
        ".claude/skills/demo/SKILL.md",
        ".claude/agents/demo-reviewer.md",
      ]),
    );

    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    const skill = fs.readFileSync(
      path.join(worktreeDir, ".claude", "skills", "demo", "SKILL.md"),
      "utf8",
    );
    const reviewer = fs.readFileSync(
      path.join(worktreeDir, ".claude", "agents", "demo-reviewer.md"),
      "utf8",
    );
    const agentsMd = fs.readFileSync(path.join(worktreeDir, "AGENTS.md"), "utf8");

    expect(skill).toContain("Generated: real invariant about demo.");
    expect(skill).not.toContain("Replace this section");
    expect(reviewer).toContain("Read .claude/skills/demo/SKILL.md first.");
    expect(agentsMd).toContain("The generated skill lives at");

    // The apply route works completely unchanged off this previewId.
    const applyRes = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/apply`,
      payload: { previewId: body.previewId },
    });
    expect(applyRes.statusCode).toBe(200);

    await app.close();
  });

  // Issue #1201 — before this, an agent-generated scaffoldRegion replaced
  // the WHOLE AGENTS.md region, so a generated scaffold's committed
  // conventions came from wherever the generation turn happened to infer
  // them from (or nowhere, if it didn't). Both mocked here via
  // mockValidGeneration's own scaffoldRegion — the pointer prose the mock
  // returns carries no conventions section at all — so this proves
  // /setup/generate's own AGENTS.md now ALWAYS gets computeScaffold's own
  // conventions section layered on top, sourced from this install's
  // settings, not from the mocked generation output.
  it("layers this install's own workflowConventionsText onto the generated AGENTS.md region too", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);
    mockValidGeneration("demo");

    const settingsRes = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: {
        sessions: { workflowConventionsText: "Our team's own hand-authored conventions." },
      },
    });
    expect(settingsRes.statusCode).toBe(200);

    try {
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo" },
      });
      expect(res.statusCode).toBe(200);

      const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
      const agentsMd = fs.readFileSync(path.join(worktreeDir, "AGENTS.md"), "utf8");
      // The mocked generation's own pointer prose is still there...
      expect(agentsMd).toContain("The generated skill lives at");
      // ...and this install's own conventions are layered on top of it.
      expect(agentsMd).toContain("Our team's own hand-authored conventions.");
    } finally {
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { workflowConventionsText: "" } },
      });
      await app.close();
    }
  });

  // Hermes review, PR #1200 round 1 (W1) — same opt-out gate as
  // /setup/preview's own regression test above; /setup/generate resolves
  // workflowConventionsText through the identical
  // resolveScaffoldWorkflowConventionsText helper, so this proves that
  // shared resolution, not a per-route duplicate that could drift.
  it("does not layer this install's own settings text onto the generated AGENTS.md when the project has opted out", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);
    mockValidGeneration("demo");

    const settingsRes = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: {
        sessions: { workflowConventionsText: "Our team's own hand-authored conventions." },
      },
    });
    expect(settingsRes.statusCode).toBe(200);

    const optOutRes = await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { injectWorkflowConventions: false },
    });
    expect(optOutRes.statusCode).toBe(200);

    try {
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo" },
      });
      expect(res.statusCode).toBe(200);

      const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
      const agentsMd = fs.readFileSync(path.join(worktreeDir, "AGENTS.md"), "utf8");
      expect(agentsMd).toContain("The generated skill lives at");
      expect(agentsMd).not.toContain("Our team's own hand-authored conventions.");
      expect(agentsMd).toContain("Never commit directly to the default branch");
    } finally {
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { workflowConventionsText: "" } },
      });
      await app.close();
    }
  });

  it("surfaces possiblyGeneric in the response when the generation output is flagged", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);
    vi.mocked(generateScaffoldContent).mockResolvedValue({
      skill: "---\nname: generic-demo\n---\nCreate src/index.ts.\n",
      reviewer: "---\nname: generic-demo-reviewer\n---\nRead the skill.\n",
      scaffoldRegion: "Generic content.",
      sandboxed: true,
      possiblyGeneric: true,
    });

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "generic-demo" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.possiblyGeneric).toBe(true);
    expect(body.sandboxed).toBe(true);
    await app.close();
  });

  it("resolves the generating agent via project.defaultAgent, falling back to settings.launchers.defaultAgent", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);
    mockValidGeneration("demo");

    await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo" },
    });

    expect(generateScaffoldContent).toHaveBeenCalledTimes(1);
    const call = vi.mocked(generateScaffoldContent).mock.calls[0][0];
    // No project.defaultAgent was set, so this must be
    // settings.launchers.defaultAgent's own default ("claude").
    expect(call.agentCommand).toBe("claude");

    await app.close();
  });

  // Issue #1133 — this route resolves the primary's own sandbox opt-out
  // from app.config and passes it into generateScaffoldContent's own
  // `sandbox` option (only ever consulted for a LOCAL_HOST_ID project — see
  // that function's own doc comment). Mirrors
  // test/routes/internal-scaffold.test.ts's own "honors this agent's own
  // MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED" test for the remote-agent
  // side of the same split.
  it("threads MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED into generateScaffoldContent's sandbox option", async () => {
    const previous = process.env.MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED;
    process.env.MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED = "false";
    try {
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);
      mockValidGeneration("demo");

      await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo" },
      });

      const call = vi.mocked(generateScaffoldContent).mock.calls[0][0];
      expect(call.sandbox).toBe(false);

      await app.close();
    } finally {
      if (previous === undefined) delete process.env.MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED;
      else process.env.MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED = previous;
    }
  });

  it("computes hasSkill/hasReviewer/hasScaffoldRegion from the project's real checkout, not the scratch worktree", async () => {
    const app = await buildApp();
    fs.mkdirSync(path.join(repoDir, ".claude", "skills", "demo"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".claude", "skills", "demo", "SKILL.md"), "hand-written\n");
    fs.writeFileSync(
      path.join(repoDir, "AGENTS.md"),
      "# Project\n\n```html\n<!-- mullion:briefing:start -->\nexample\n<!-- mullion:briefing:end -->\n```\n",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "pre-existing skill and fenced marker example", "--no-verify"]);
    const projectId = await createProject(app, repoDir);
    mockValidGeneration("demo");
    await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo" },
    });

    const call = vi.mocked(generateScaffoldContent).mock.calls[0][0];
    expect(call.hasSkill).toBe(true);
    expect(call.hasReviewer).toBe(false);
    expect(call.hasScaffoldRegion).toBe(false);

    const real = "# P\n\n<!-- mullion:briefing:start -->\nreal\n<!-- mullion:briefing:end -->\n";
    fs.writeFileSync(path.join(repoDir, "AGENTS.md"), real);
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "real scaffold region", "--no-verify"]);
    mockValidGeneration("demo-real");
    await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo-real" },
    });
    expect(vi.mocked(generateScaffoldContent).mock.calls[1][0].hasScaffoldRegion).toBe(true);

    await app.close();
  });

  it("threads the project_tooling DB draft into the generation seed", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);
    writeProjectSkill(app.db, projectId, "a DB-authored draft skill description");
    mockValidGeneration("demo");

    await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo" },
    });

    const call = vi.mocked(generateScaffoldContent).mock.calls[0][0];
    expect(call.seed.skill).toBe("a DB-authored draft skill description");

    await app.close();
  });

  // Issue #1082(c) — diff-aware refresh. Exact committed content, exported
  // so the "untouched target" assertions below can assert byte-equality
  // against it rather than a substring — matching the mirror-vs-skill
  // byte-identity check a few lines below in the same describe block,
  // instead of the weaker toContain/not.toContain pair a review pass found
  // here originally (a mutation that appended to, rather than replaced,
  // the untouched file's content would have slipped past those).
  const HAND_WRITTEN_SKILL =
    "---\nname: demo\ndescription: hand-written\n---\nhand-written skill content — do not touch\n";
  function handWrittenReviewer(slug: string) {
    return `---\nname: ${slug}-reviewer\n---\nhand-written reviewer content — do not touch\n`;
  }
  function commitBothScaffoldFiles(cwd: string, slug: string) {
    const skillDir = path.join(cwd, ".claude", "skills", slug);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), HAND_WRITTEN_SKILL);
    const agentsDir = path.join(cwd, ".claude", "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, `${slug}-reviewer.md`), handWrittenReviewer(slug));
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "pre-existing skill+reviewer", "--no-verify"]);
  }

  // Regression — this is the exact behavior issue #956 built and issue
  // #1082(c) explicitly must NOT relax as a side effect of adding refresh:
  // absent an explicit `refresh`, both files already committed still means
  // "don't spend a real agent turn on content computeScaffold would throw
  // away anyway."
  describe("existingInstructions (issue #2316)", () => {
    function commitAgentsMd(cwd: string, text: string) {
      fs.writeFileSync(path.join(cwd, "AGENTS.md"), text);
      git(cwd, ["add", "-A"]);
      git(cwd, ["commit", "-m", "add AGENTS.md", "--no-verify"]);
    }

    it("rejects an unknown mode", async () => {
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo", existingInstructions: "rewrite-everything" },
      });
      expect(res.statusCode).toBe(400);
      expect(generateScaffoldContent).not.toHaveBeenCalled();
      await app.close();
    });

    it("answers 500 (not a crash, nothing written) when a body without a placeholder gets past the parser", async () => {
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);
      vi.mocked(generateScaffoldContent).mockResolvedValue({
        skill: "---\nname: demo\n---\nS\n",
        reviewer: "---\nname: demo-reviewer\n---\nRead .claude/skills/demo/SKILL.md first.\n",
        scaffoldRegion: "Pointer.",
        sandboxed: true,
        possiblyGeneric: false,
        agentsMdBody: "# P\n\nno placeholder\n",
      });
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo", existingInstructions: "restructure" },
      });
      expect(res.statusCode).toBe(500);
      expect(res.json().message).toContain("<<<MULLION_REGION>>>");
      await app.close();
    });

    it("keep (the default) passes the mode through and returns no report fields", async () => {
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);
      mockValidGeneration("demo");
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo" },
      });
      expect(res.statusCode).toBe(200);
      expect(vi.mocked(generateScaffoldContent).mock.calls[0][0].existingInstructions).toBe("keep");
      expect([res.json().conflicts, res.json().possiblyLossy]).toEqual([undefined, undefined]);
      // The response names the agent the server actually ran.
      expect([res.json().agent, res.json().agentsMdSize]).toEqual(["claude", undefined]);
      await app.close();
    });

    it("report returns the conflicts and the dropped-line count, and writes no AGENTS.md rewrite", async () => {
      commitAgentsMd(repoDir, "# P\n\n## Workflow rules\n- comment @bot Review\n");
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);
      vi.mocked(generateScaffoldContent).mockResolvedValue({
        skill: "---\nname: demo\n---\nS\n",
        reviewer: "---\nname: demo-reviewer\n---\nRead .claude/skills/demo/SKILL.md first.\n",
        scaffoldRegion: "Pointer.",
        sandboxed: true,
        possiblyGeneric: false,
        conflicts: [
          { file: "AGENTS.md", excerpt: "comment @bot Review", kind: "contradicts", note: "n" },
        ],
        droppedConflictLines: 2,
      });
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo", existingInstructions: "report" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().conflicts).toHaveLength(1);
      expect([res.json().droppedConflictLines, res.json().agentsMdSize]).toEqual([2, undefined]);
      const call = vi.mocked(generateScaffoldContent).mock.calls[0][0];
      expect(call.existingInstructions).toBe("report");
      expect(call.originalAgentsMd).toContain("## Workflow rules");
      const agentsMd = fs.readFileSync(
        path.join(repoDir, ".mullion-worktrees", "setup-demo", "AGENTS.md"),
        "utf8",
      );
      // Original content is kept (report never rewrites), region inserted before it.
      expect(agentsMd).toContain("- comment @bot Review");
      await app.close();
    });

    it("restructure splices Mullion's region over the placeholder and writes the moved text to CONTRIBUTING.md", async () => {
      commitAgentsMd(repoDir, "# P\n\n## Workflow rules\n- comment @bot Review\n");
      fs.writeFileSync(path.join(repoDir, "CONTRIBUTING.md"), "# Contributing\n\nExisting.\n");
      git(repoDir, ["add", "-A"]);
      git(repoDir, ["commit", "-m", "add contributing", "--no-verify"]);
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);
      vi.mocked(generateScaffoldContent).mockResolvedValue({
        skill: "---\nname: demo\n---\nS\n",
        reviewer: "---\nname: demo-reviewer\n---\nRead .claude/skills/demo/SKILL.md first.\n",
        scaffoldRegion: "Pointer.",
        sandboxed: true,
        possiblyGeneric: false,
        agentsMdBody:
          "# P\n\nIntro.\n\n<<<MULLION_REGION>>>\n\n## Repo specifics\n- make install\n",
        contributingAppend: "## Pinning actions\nSteps.\n",
        possiblyLossy: true,
      });
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo", existingInstructions: "restructure" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ possiblyLossy: true, agentsMdSize: { before: 45 } });
      expect(res.json().agentsMdSize.after).toBeGreaterThan(0);

      const wt = path.join(repoDir, ".mullion-worktrees", "setup-demo");
      const agentsMd = fs.readFileSync(path.join(wt, "AGENTS.md"), "utf8");
      expect(agentsMd).not.toContain("<<<MULLION_REGION>>>");
      expect(agentsMd).not.toContain("@bot Review");
      expect(agentsMd.indexOf("<!-- mullion:briefing:start -->")).toBeLessThan(
        agentsMd.indexOf("## Repo specifics"),
      );
      const contributing = fs.readFileSync(path.join(wt, "CONTRIBUTING.md"), "utf8");
      expect(contributing).toContain("Existing.");
      expect(contributing).toContain("<!-- mullion:moved:start -->");
      expect(contributing).toContain("## Pinning actions");
      await app.close();
    });

    it("a keep generate after a restructure does not commit the earlier restructured AGENTS.md", async () => {
      commitAgentsMd(repoDir, "# P\n\n## Workflow rules\n- original rule\n");
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);
      vi.mocked(generateScaffoldContent).mockResolvedValueOnce({
        skill: "---\nname: demo\n---\nS\n",
        reviewer: "---\nname: demo-reviewer\n---\nRead .claude/skills/demo/SKILL.md first.\n",
        scaffoldRegion: "Pointer.",
        sandboxed: true,
        possiblyGeneric: false,
        agentsMdBody: "# P\n\n<<<MULLION_REGION>>>\n\n## Repo specifics\n- restructured\n",
        contributingAppend: "## Moved\nx\n",
      });
      const first = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo", existingInstructions: "restructure" },
      });
      expect(first.statusCode).toBe(200);

      mockValidGeneration("demo");
      const second = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo", existingInstructions: "keep" },
      });
      expect(second.statusCode).toBe(200);
      const wt = path.join(repoDir, ".mullion-worktrees", "setup-demo");
      const agentsMd = fs.readFileSync(path.join(wt, "AGENTS.md"), "utf8");
      expect(agentsMd).toContain("- original rule");
      expect(agentsMd).not.toContain("- restructured");
      expect(fs.existsSync(path.join(wt, "CONTRIBUTING.md"))).toBe(false);
      // The first preview's id was dropped with its worktree.
      const stale = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/apply`,
        payload: { previewId: first.json().previewId },
      });
      expect(stale.statusCode).toBe(400);
      await app.close();
    });

    it("a plain preview after a restructure starts from the repo's real files too", async () => {
      commitAgentsMd(repoDir, "# P\n\n## Workflow rules\n- original rule\n");
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);
      vi.mocked(generateScaffoldContent).mockResolvedValueOnce({
        skill: "---\nname: demo\n---\nS\n",
        reviewer: "---\nname: demo-reviewer\n---\nRead .claude/skills/demo/SKILL.md first.\n",
        scaffoldRegion: "Pointer.",
        sandboxed: true,
        possiblyGeneric: false,
        agentsMdBody: "# P\n\n<<<MULLION_REGION>>>\n\n## Repo specifics\n- restructured\n",
      });
      await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo", existingInstructions: "restructure" },
      });
      const preview = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/preview`,
        payload: { slug: "demo" },
      });
      expect(preview.statusCode).toBe(200);
      const agentsMd = fs.readFileSync(
        path.join(repoDir, ".mullion-worktrees", "setup-demo", "AGENTS.md"),
        "utf8",
      );
      expect(agentsMd).toContain("- original rule");
      expect(agentsMd).not.toContain("- restructured");
      await app.close();
    });

    it("passes the repo's real AGENTS.md (not a previous rewrite) as the lossiness baseline on a second restructure", async () => {
      commitAgentsMd(repoDir, "# P\n\n## Workflow rules\n- original rule\n");
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);
      vi.mocked(generateScaffoldContent).mockResolvedValue({
        skill: "---\nname: demo\n---\nS\n",
        reviewer: "---\nname: demo-reviewer\n---\nRead .claude/skills/demo/SKILL.md first.\n",
        scaffoldRegion: "Pointer.",
        sandboxed: true,
        possiblyGeneric: false,
        agentsMdBody: "# P\n\n<<<MULLION_REGION>>>\n\n## Repo specifics\n- restructured\n",
      });
      for (let i = 0; i < 2; i++) {
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/setup/generate`,
          payload: { slug: "demo", existingInstructions: "restructure" },
        });
      }
      const calls = vi.mocked(generateScaffoldContent).mock.calls;
      expect(calls[1][0].originalAgentsMd).toContain("- original rule");
      expect(calls[1][0].originalAgentsMd).not.toContain("- restructured");
      await app.close();
    });

    it("does not 409 an instructions pass when the skill and reviewer already exist", async () => {
      const app = await buildApp();
      commitBothScaffoldFiles(repoDir, "demo");
      const projectId = await createProject(app, repoDir);
      mockValidGeneration("demo");
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo", existingInstructions: "report" },
      });
      expect(res.statusCode).toBe(200);
      expect(generateScaffoldContent).toHaveBeenCalledTimes(1);
      // The pre-existing skill is still not overwritten.
      const skill = fs.readFileSync(
        path.join(repoDir, ".mullion-worktrees", "setup-demo", ".claude/skills/demo/SKILL.md"),
        "utf8",
      );
      expect(skill).toBe(HAND_WRITTEN_SKILL);
      // Issue #2320 — the turn is told it need not write them.
      expect(vi.mocked(generateScaffoldContent).mock.calls[0][0].instructionsOnly).toBe(true);
      await app.close();
    });

    it("an instructions pass that also refreshes the skill is not instructions-only", async () => {
      const app = await buildApp();
      commitBothScaffoldFiles(repoDir, "demo");
      const projectId = await createProject(app, repoDir);
      mockValidGeneration("demo");
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo", existingInstructions: "report", refresh: ["skill"] },
      });
      expect(res.statusCode).toBe(200);
      expect(vi.mocked(generateScaffoldContent).mock.calls[0][0].instructionsOnly).toBe(false);
      await app.close();
    });

    it("an instructions pass with no skill yet is not instructions-only", async () => {
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);
      mockValidGeneration("demo");
      await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo", existingInstructions: "report" },
      });
      expect(vi.mocked(generateScaffoldContent).mock.calls[0][0].instructionsOnly).toBe(false);
      await app.close();
    });

    it("a short result (no skill or reviewer) leaves both committed files byte-identical", async () => {
      const app = await buildApp();
      commitBothScaffoldFiles(repoDir, "demo");
      const projectId = await createProject(app, repoDir);
      vi.mocked(generateScaffoldContent).mockResolvedValue({
        scaffoldRegion: "Pointer.",
        sandboxed: true,
        possiblyGeneric: false,
        conflicts: [],
        droppedConflictLines: 0,
      });
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: "demo", existingInstructions: "report" },
      });
      expect(res.statusCode).toBe(200);
      const wt = path.join(repoDir, ".mullion-worktrees", "setup-demo");
      expect(fs.readFileSync(path.join(wt, ".claude/skills/demo/SKILL.md"), "utf8")).toBe(
        HAND_WRITTEN_SKILL,
      );
      expect(fs.readFileSync(path.join(wt, ".agents/skills/demo/SKILL.md"), "utf8")).toBe(
        HAND_WRITTEN_SKILL,
      );
      expect(fs.readFileSync(path.join(wt, ".claude/agents/demo-reviewer.md"), "utf8")).toBe(
        fs.readFileSync(path.join(repoDir, ".claude/agents/demo-reviewer.md"), "utf8"),
      );
      expect(res.json().possiblyGeneric).toBeFalsy();
      await app.close();
    });
  });

  it("both files already committed, no refresh requested -> 409, no agent turn spawned", async () => {
    const app = await buildApp();
    commitBothScaffoldFiles(repoDir, "demo");
    const projectId = await createProject(app, repoDir);

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo" },
    });
    expect(res.statusCode).toBe(409);
    expect(generateScaffoldContent).not.toHaveBeenCalled();

    await app.close();
  });

  it('refresh: ["skill"] spawns the agent turn and overwrites only the skill file — the reviewer is left byte-identical', async () => {
    const app = await buildApp();
    commitBothScaffoldFiles(repoDir, "demo");
    const projectId = await createProject(app, repoDir);
    mockValidGeneration("demo");

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo", refresh: ["skill"] },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // finishPreview's own comment assumes every entry is BRAND NEW (an
    // untracked file `git diff HEAD` would otherwise show nothing for) —
    // refresh is the first path where that's false: the skill file is
    // already tracked and committed, so this is the one case that actually
    // exercises "does getFileDiff show a MODIFICATION", not just "does a
    // new file get staged."
    expect(body.diff).toContain(".claude/skills/demo/SKILL.md");
    expect(body.diff).toContain("Generated: real invariant about demo.");
    expect(generateScaffoldContent).toHaveBeenCalledTimes(1);
    // The seed booleans must reflect what's actually present (both exist),
    // not the write-view refresh is about to clear — otherwise a refresh
    // would wrongly start re-injecting a stale DB draft.
    const call = vi.mocked(generateScaffoldContent).mock.calls[0][0];
    expect(call.hasSkill).toBe(true);
    expect(call.hasReviewer).toBe(true);

    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    const skill = fs.readFileSync(
      path.join(worktreeDir, ".claude", "skills", "demo", "SKILL.md"),
      "utf8",
    );
    // The `.agents/skills/<slug>` mirror carries whatever the skill's final
    // resolved content is (mullion-scaffold.ts's own `skillContent`) — a
    // refresh that updated `.claude/skills` but left this mirror stale
    // would be a real, silent divergence bug.
    const mirror = fs.readFileSync(
      path.join(worktreeDir, ".agents", "skills", "demo", "SKILL.md"),
      "utf8",
    );
    const reviewer = fs.readFileSync(
      path.join(worktreeDir, ".claude", "agents", "demo-reviewer.md"),
      "utf8",
    );

    expect(skill).toContain("Generated: real invariant about demo.");
    expect(skill).not.toContain("hand-written skill content");
    expect(mirror).toContain("Generated: real invariant about demo.");
    expect(mirror).not.toContain("hand-written skill content");
    // Not just "both contain the generated marker" — the mirror must carry
    // the EXACT same bytes as `.claude/skills`, not an independently
    // resolved (and potentially diverging) copy.
    expect(mirror).toBe(skill);

    // Reviewer was NOT named in `refresh` — must still be exactly the bytes
    // committed before this call, not the mocked generation's own content.
    // Exact equality, not toContain/not.toContain: a mutation that appended
    // to (rather than replaced) the untouched file would slip past a
    // substring check but not this one — same posture as the mirror-vs-
    // skill byte-identity assertion just above.
    expect(reviewer).toBe(handWrittenReviewer("demo"));

    await app.close();
  });

  it('refresh: ["reviewer"] spawns the agent turn and overwrites only the reviewer file — the skill is left byte-identical', async () => {
    const app = await buildApp();
    commitBothScaffoldFiles(repoDir, "demo");
    const projectId = await createProject(app, repoDir);
    mockValidGeneration("demo");

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo", refresh: ["reviewer"] },
    });
    expect(res.statusCode).toBe(200);
    expect(generateScaffoldContent).toHaveBeenCalledTimes(1);

    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    const skill = fs.readFileSync(
      path.join(worktreeDir, ".claude", "skills", "demo", "SKILL.md"),
      "utf8",
    );
    const reviewer = fs.readFileSync(
      path.join(worktreeDir, ".claude", "agents", "demo-reviewer.md"),
      "utf8",
    );

    expect(reviewer).toContain("Read .claude/skills/demo/SKILL.md first.");
    expect(reviewer).not.toContain("hand-written reviewer content");

    // Skill was NOT named in `refresh` — must still be exactly the bytes
    // committed before this call. Exact equality, not toContain/
    // not.toContain — see the sibling skill-refresh test's identical note.
    expect(skill).toBe(HAND_WRITTEN_SKILL);

    await app.close();
  });

  it('refresh: ["skill", "reviewer"] regenerates both already-committed files in one turn', async () => {
    const app = await buildApp();
    commitBothScaffoldFiles(repoDir, "demo");
    const projectId = await createProject(app, repoDir);
    mockValidGeneration("demo");

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo", refresh: ["skill", "reviewer"] },
    });
    expect(res.statusCode).toBe(200);
    expect(generateScaffoldContent).toHaveBeenCalledTimes(1);

    const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
    const skill = fs.readFileSync(
      path.join(worktreeDir, ".claude", "skills", "demo", "SKILL.md"),
      "utf8",
    );
    const reviewer = fs.readFileSync(
      path.join(worktreeDir, ".claude", "agents", "demo-reviewer.md"),
      "utf8",
    );

    expect(skill).toContain("Generated: real invariant about demo.");
    expect(skill).not.toContain("hand-written skill content");
    expect(reviewer).toContain("Read .claude/skills/demo/SKILL.md first.");
    expect(reviewer).not.toContain("hand-written reviewer content");

    await app.close();
  });

  it("maps a generation-agent failure to a 502, never partially writing a preview", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);
    const { GenerationOutputError } = await import("../../src/services/scaffold-generate.js");
    vi.mocked(generateScaffoldContent).mockRejectedValue(
      new GenerationOutputError("reviewer never referenced the skill path"),
    );

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo" },
    });
    expect(res.statusCode).toBe(502);

    await app.close();
  });

  // Issue #1201 — /setup/generate goes through the same
  // scaffoldableRelPaths()/existingFiles read as /setup/preview, so the
  // hasAgentsOverride signal must propagate through this route too, not
  // just the static preview path.
  it("reports hasAgentsOverride for /setup/generate too", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);
    mockValidGeneration("demo");

    fs.writeFileSync(
      path.join(repoDir, "AGENTS.override.md"),
      "# AGENTS.override.md\n\nCodex-specific overrides.\n",
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "hand-written AGENTS.override.md", "--no-verify"]);

    const res = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/generate`,
      payload: { slug: "demo" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().hasAgentsOverride).toBe(true);

    await app.close();
  });

  // Gap #3 (issue #956) — a separate, stricter bucket from SETUP_RATE_LIMIT
  // (10/min). Hammering /setup/generate to its own limit must not affect
  // /setup/preview's independent budget.
  it("rate-limits /setup/generate far below /setup/preview's own budget, in a separate bucket", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);
    mockValidGeneration("demo");

    const results: number[] = [];
    // GENERATE_RATE_LIMIT's own max (project-setup.ts) — one more than the
    // limit to actually trip it, not just reach it.
    for (let i = 0; i < 6; i++) {
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/generate`,
        payload: { slug: `demo${i}` },
      });
      results.push(res.statusCode);
    }
    expect(results).toContain(429);
    // The unrelated /setup/preview route is completely unaffected — a
    // shared bucket would already be exhausted by the loop above.
    const previewRes = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo-preview-check" },
    });
    expect(previewRes.statusCode).toBe(200);

    await app.close();
  });
});
