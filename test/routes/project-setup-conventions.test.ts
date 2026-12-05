import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import type * as GithubIntegration from "../../src/services/github-integration.js";
import type * as ScaffoldGenerate from "../../src/services/scaffold-generate.js";
import { createProject, initRepo } from "../helpers/project-setup-fixture.js";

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

const tmpDb = path.join(os.tmpdir(), `project-setup-conventions-test-${process.pid}.db`);
let repoDir: string;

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

  // Hermes-style regression for a hazard this pass's own verification
  // found: /setup/apply used to have no way to know what conventions text
  // the preview it's committing actually used, and re-resolving live
  // settings AT APPLY TIME would stamp a hash for text that was never the
  // text actually committed — a `PreviewRecord` lives for a ~15-minute TTL,
  // easily long enough for someone to edit Settings -> Sessions in between.
  it("stamps conventionsHash from what preview actually resolved, not from settings changed afterward", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { sessions: { workflowConventionsText: "Text at preview time." } },
    });

    const previewRes = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/preview`,
      payload: { slug: "demo" },
    });
    const { previewId } = previewRes.json();

    // Settings change AFTER preview, BEFORE apply.
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { sessions: { workflowConventionsText: "Different text, changed after preview." } },
    });

    const applyRes = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/apply`,
      payload: { previewId },
    });
    expect(applyRes.statusCode).toBe(200);

    const { workflowConventionsSection } = await import("../../src/services/mullion-scaffold.js");
    const { createHash } = await import("node:crypto");
    const expectedHash = createHash("sha256")
      .update(workflowConventionsSection("Text at preview time."))
      .digest("hex");

    const { projects } = await import("../../src/db/schema.js");
    const { eq } = await import("drizzle-orm");
    const [project] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();
    expect(project?.conventionsHash).toBe(expectedHash);

    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { sessions: { workflowConventionsText: "" } },
    });
    await app.close();
  });

  // Phase 3 (drift detection, issue #1205, follow-up to #1201) — GET /api/projects's own
  // conventionsDrifted field, computed in routes/projects.ts by re-deriving
  // the SAME workflowConventionsSection+hash pair /setup/apply itself used
  // to stamp `conventionsHash`. Exercised here (rather than in
  // routes/projects.test.ts) because this file already has the full real
  // preview -> apply flow this needs, without duplicating that setup.
  describe("GET /api/projects conventionsDrifted (issue #1205, Phase 3)", () => {
    it("is false for a project that has never been scaffolded (null hash is 'unscaffolded', not 'drifted')", async () => {
      const app = await buildApp();
      await createProject(app, repoDir);

      const listed = await app.inject({ method: "GET", url: "/api/projects" });
      const project = listed.json().find((p: { cwd: string }) => p.cwd === repoDir);
      expect(project.conventionsHash).toBeNull();
      expect(project.conventionsDrifted).toBe(false);

      await app.close();
    });

    it("is false immediately after apply — the just-committed text matches current settings", async () => {
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);

      const previewRes = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/preview`,
        payload: { slug: "demo" },
      });
      await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/apply`,
        payload: { previewId: previewRes.json().previewId },
      });

      const listed = await app.inject({ method: "GET", url: "/api/projects" });
      const project = listed.json().find((p: { id: number }) => p.id === projectId);
      expect(project.conventionsDrifted).toBe(false);

      await app.close();
    });

    it("becomes true once the install's own conventions text changes after apply", async () => {
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);

      const previewRes = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/preview`,
        payload: { slug: "demo" },
      });
      await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/apply`,
        payload: { previewId: previewRes.json().previewId },
      });

      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { workflowConventionsText: "Our conventions changed." } },
      });

      try {
        const listed = await app.inject({ method: "GET", url: "/api/projects" });
        const project = listed.json().find((p: { id: number }) => p.id === projectId);
        expect(project.conventionsDrifted).toBe(true);
      } finally {
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { workflowConventionsText: "" } },
        });
        await app.close();
      }
    });

    it("stays false for a project that opted out before ever being scaffolded, even after the install's text changes", async () => {
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);

      const previewRes = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/preview`,
        payload: { slug: "demo" },
      });
      await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/apply`,
        payload: { previewId: previewRes.json().previewId },
      });
      await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { injectWorkflowConventions: false },
      });

      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { workflowConventionsText: "Our conventions changed." } },
      });

      try {
        const listed = await app.inject({ method: "GET", url: "/api/projects" });
        const project = listed.json().find((p: { id: number }) => p.id === projectId);
        // Settings held "" (never configured) at apply time here, so the
        // opted-out project's committed hash was already derived from the
        // fixed defaults (resolveScaffoldWorkflowConventionsText returns
        // "" for it) — the changed install text is irrelevant to this
        // project either way. See the next test for the case this one
        // does NOT cover: opting out AFTER a real, non-default text was
        // already committed.
        expect(project.conventionsDrifted).toBe(false);
      } finally {
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { workflowConventionsText: "" } },
        });
        await app.close();
      }
    });

    it("stays false for a project that opted out AFTER real (non-default) text was already committed — Hermes review, PR #1206 round 1", async () => {
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);

      // Real, non-default text is live in settings BEFORE this project is
      // ever scaffolded, so apply commits and stamps a hash derived from
      // THIS text, not from the fixed defaults.
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { workflowConventionsText: "Our real, hand-authored conventions." } },
      });

      const previewRes = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/preview`,
        payload: { slug: "demo" },
      });
      await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/apply`,
        payload: { previewId: previewRes.json().previewId },
      });

      // Only now does the project opt out — after its committed AGENTS.md
      // already carries the real text, not the defaults. Before the
      // Hermes-flagged fix, resolveWorkflowConventionsText would resolve
      // this opted-out project to "" from this point on, so its stamped
      // hash (of the real text) would stop matching hash("") and
      // conventionsDrifted would flip to a false positive — and the
      // drift banner's own "re-run the scaffold" suggestion would
      // then silently replace the real text with the generic defaults on
      // the next apply.
      await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { injectWorkflowConventions: false },
      });

      try {
        const listed = await app.inject({ method: "GET", url: "/api/projects" });
        const project = listed.json().find((p: { id: number }) => p.id === projectId);
        expect(project.conventionsDrifted).toBe(false);
      } finally {
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { workflowConventionsText: "" } },
        });
        await app.close();
      }
    });

    // Issue #1208 — the discriminating test. This is what proves
    // suppressConventionsInjectionAfterScaffold is a genuinely SEPARATE
    // signal from injectWorkflowConventions, not a renamed duplicate of it:
    // a project scaffolded with real (non-default) text, then suppressed
    // via the new column, must STILL report conventionsDrifted: true once
    // the install's text changes — the exact opposite of the test above
    // (opting out via injectWorkflowConventions), which stays false. If a
    // future edit wires the new column into conventionsDrifted's
    // computation (routes/projects.ts) the same way injectWorkflowConventions
    // is, this test's final assertion FAILS (expects `true`, gets `false`)
    // — that failure is this invariant being violated, not a stale test to
    // update; see that column's own doc comment (schema.ts) for why the two
    // must stay independent.
    it("stays TRUE (keeps tracking) for a project that suppressed per-session injection after real text was committed — unlike injectWorkflowConventions opt-out", async () => {
      const app = await buildApp();
      const projectId = await createProject(app, repoDir);

      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { workflowConventionsText: "Our real, hand-authored conventions." } },
      });

      const previewRes = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/preview`,
        payload: { slug: "demo" },
      });
      await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/apply`,
        payload: { previewId: previewRes.json().previewId },
      });

      // Suppress per-session delivery — this must NOT be treated like
      // injectWorkflowConventions: false above.
      await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { suppressConventionsInjectionAfterScaffold: true },
      });

      try {
        const beforeChange = await app.inject({ method: "GET", url: "/api/projects" });
        const beforeProject = beforeChange.json().find((p: { id: number }) => p.id === projectId);
        expect(beforeProject.conventionsDrifted).toBe(false);

        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { workflowConventionsText: "Our conventions changed." } },
        });

        const afterChange = await app.inject({ method: "GET", url: "/api/projects" });
        const afterProject = afterChange.json().find((p: { id: number }) => p.id === projectId);
        expect(afterProject.conventionsDrifted).toBe(true);
      } finally {
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { workflowConventionsText: "" } },
        });
        await app.close();
      }
    });
  });

  // Issue #1201 — before this, the committed AGENTS.md always got
  // computeScaffold's own fixed SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS
  // defaults, regardless of what this install's own
  // settings.sessions.workflowConventionsText actually said — a
  // route-level test is needed because a computeScaffold-only unit test
  // can't catch a missing settings read in the route itself.
  it("commits this install's own settings.sessions.workflowConventionsText into the scaffolded AGENTS.md, not the fixed defaults", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const settingsRes = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: {
        sessions: { workflowConventionsText: "Our team's own hand-authored conventions." },
      },
    });
    expect(settingsRes.statusCode).toBe(200);

    try {
      const preview = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/preview`,
        payload: { slug: "demo" },
      });
      expect(preview.statusCode).toBe(200);

      const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
      const onDisk = fs.readFileSync(path.join(worktreeDir, "AGENTS.md"), "utf8");
      expect(onDisk).toContain("Our team's own hand-authored conventions.");
      expect(onDisk).not.toContain("Never commit directly to the default branch");
    } finally {
      // `settings` is a singleton row shared across every test in this
      // describe's tmpDb — reset it so a later test (which asserts the
      // fixed-default fallback, e.g. the byte-identical-when-unset
      // guarantee in mullion-scaffold.test.ts's own unit tests, or any
      // future test added to this describe) never silently inherits this
      // test's own text.
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { workflowConventionsText: "" } },
      });
      await app.close();
    }
  });

  // Hermes review, PR #1200 round 1 (W1) — before this, both /setup/preview
  // and /setup/generate resolved workflowConventionsText straight off the
  // install-wide settings row, with no regard for
  // projects.injectWorkflowConventions — the exact per-project opt-out
  // session-lifecycle.ts's own createSessionRecord gates the per-session
  // INJECTION on ("this project's own AGENTS.md is authoritative instead").
  // For an opted-out project, the scaffold would still commit the global
  // text into AGENTS.md, silently breaking "committed == injected" — this
  // whole feature's design premise — for exactly that project.
  it("does not commit this install's own settings text when the project has opted out of workflow-conventions injection", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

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
      const preview = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/preview`,
        payload: { slug: "demo" },
      });
      expect(preview.statusCode).toBe(200);

      const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
      const onDisk = fs.readFileSync(path.join(worktreeDir, "AGENTS.md"), "utf8");
      // The opted-out project's own settings text never lands here...
      expect(onDisk).not.toContain("Our team's own hand-authored conventions.");
      // ...it falls back to the exact same fixed defaults an install with
      // no settings text configured at all would have gotten — same
      // resolution as the byte-identical-when-unset guard, just reached
      // via the opt-out path instead of an empty settings row.
      expect(onDisk).toContain("Never commit directly to the default branch");
    } finally {
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { workflowConventionsText: "" } },
      });
      await app.close();
    }
  });

  it("still commits this install's own settings text when injectWorkflowConventions is explicitly true (not just the null default)", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, repoDir);

    const settingsRes = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: {
        sessions: { workflowConventionsText: "Our team's own hand-authored conventions." },
      },
    });
    expect(settingsRes.statusCode).toBe(200);

    const optInRes = await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { injectWorkflowConventions: true },
    });
    expect(optInRes.statusCode).toBe(200);

    try {
      const preview = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/setup/preview`,
        payload: { slug: "demo" },
      });
      expect(preview.statusCode).toBe(200);

      const worktreeDir = path.join(repoDir, ".mullion-worktrees", "setup-demo");
      const onDisk = fs.readFileSync(path.join(worktreeDir, "AGENTS.md"), "utf8");
      expect(onDisk).toContain("Our team's own hand-authored conventions.");
    } finally {
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { workflowConventionsText: "" } },
      });
      await app.close();
    }
  });
});
