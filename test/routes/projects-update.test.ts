import { describe, it, expect, vi } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment for
// the empirically confirmed hoisting/ordering failure mode.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockProjectsSpawn, useProjectsDb } from "../helpers/projects-routes.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { applySettingsPatch } from "../../src/services/settings.js";
import { clearHermesKey, setHermesKey } from "../../src/services/hermes-integration.js";

// Session creation spawns a real OS process (systemd-run) via PtyManager;
// only `systemd-run` is faked — see mockProjectsSpawn's doc comment in
// test/helpers/projects-routes.ts for why nothing broader is.
vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (orig) => mockProjectsSpawn(await orig()));

const { buildApp } = await import("../../src/app.js");

describe("projects route", () => {
  useProjectsDb("update");

  describe("PATCH /api/projects/:id", () => {
    it("updates name and cwd", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { createDir: true, allowDuplicate: true, name: "before", cwd: "/tmp/before" },
      });
      const { id } = created.json();

      const patched = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { createDir: true, allowDuplicate: true, name: "after", cwd: "/tmp/after" },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({ id, name: "after", cwd: "/tmp/after" });

      await app.close();
    });

    it("expands a leading ~ in cwd before validating, on update", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "tilde-edit",
          cwd: "/tmp/tilde-edit",
        },
      });
      const { id } = created.json();

      const patched = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { cwd: "~/definitely-not-here-update/edited-project" },
      });
      // Same rationale as the create-side version of this test: proves
      // expandHome() runs before validation, with zero filesystem side
      // effects, rather than registering a directory under the real $HOME.
      expect(patched.statusCode).toBe(400);
      expect(patched.json().code).toBe("PROJECT_PARENT_MISSING");
      expect(patched.json().message).toContain(
        path.join(os.homedir(), "definitely-not-here-update"),
      );

      await app.close();
    });

    it("only creates the directory when createDir is set, on update", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "mkdir-update",
          cwd: "/tmp/mkdir-update-init",
        },
      });
      const { id } = created.json();
      const newCwd = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mkdir-update-")), "project");
      expect(fs.existsSync(newCwd)).toBe(false);

      const withoutFlag = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { cwd: newCwd },
      });
      expect(withoutFlag.statusCode).toBe(400);
      expect(withoutFlag.json().code).toBe("PROJECT_DIR_MISSING");
      expect(fs.existsSync(newCwd)).toBe(false);

      const withFlag = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { cwd: newCwd, createDir: true },
      });
      expect(withFlag.statusCode).toBe(200);
      expect(withFlag.json()).toMatchObject({ dirCreated: true, gitInitialized: false });
      expect(fs.existsSync(newCwd)).toBe(true);

      await app.close();
    });

    it("400s when the path exists as a file, on update", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "mkdir-fail-update",
          cwd: "/tmp/mkdir-fail-update-init",
        },
      });
      const { id } = created.json();
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "mkdir-fail-update-"));
      const newCwd = path.join(parent, "project");
      fs.writeFileSync(newCwd, "i am a file, not a directory", "utf-8");

      const patched = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { cwd: newCwd, createDir: true },
      });
      expect(patched.statusCode).toBe(400);
      expect(patched.json().code).toBe("PROJECT_PATH_NOT_A_DIRECTORY");

      await app.close();
    });

    it("createDir without cwd 400s with PROJECT_DIR_FLAG_WITHOUT_CWD", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "flag-without-cwd",
          cwd: "/tmp/flag-without-cwd",
        },
      });
      const { id } = created.json();

      const patched = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { createDir: true },
      });
      expect(patched.statusCode).toBe(400);
      expect(patched.json().code).toBe("PROJECT_DIR_FLAG_WITHOUT_CWD");

      await app.close();
    });

    it("does not re-validate cwd when it's unchanged, so a project whose directory was since deleted can still be renamed", async () => {
      const app = await buildApp();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "unchanged-cwd-"));
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name: "rename-me", cwd },
      });
      const { id } = created.json();
      fs.rmSync(cwd, { recursive: true, force: true });

      const patched = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { name: "renamed", cwd },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({ id, name: "renamed", cwd });

      await app.close();
    });

    it("400s (not 500) when the body contains only createDir/gitInit and no updatable field — Hermes review, PR #620", async () => {
      const app = await buildApp();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "flags-only-"));
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name: "flags-only", cwd },
      });
      const { id } = created.json();

      const gitInitOnly = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { gitInit: true },
      });
      expect(gitInitOnly.statusCode).toBe(400);

      const createDirFalseOnly = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { createDir: false },
      });
      expect(createDirFalseOnly.statusCode).toBe(400);

      await app.close();
    });

    it("gitInit without createDir 400s with PROJECT_GIT_INIT_WITHOUT_CREATE_DIR, on update", async () => {
      const app = await buildApp();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "git-init-no-createdir-"));
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name: "git-init-no-createdir", cwd },
      });
      const { id } = created.json();

      const patched = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { name: "renamed", gitInit: true },
      });
      expect(patched.statusCode).toBe(400);
      expect(patched.json().code).toBe("PROJECT_GIT_INIT_WITHOUT_CREATE_DIR");

      await app.close();
    });

    it("supports a partial update (name only)", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "partial-before",
          cwd: "/tmp/partial",
        },
      });
      const { id } = created.json();

      const patched = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { name: "partial-after" },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({ name: "partial-after", cwd: "/tmp/partial" });

      await app.close();
    });

    it("sets, then clears, devServerUrl (issue #28)", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "dev-server",
          cwd: "/tmp/dev-server",
        },
      });
      const { id } = created.json();

      const withPort = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { devServerUrl: "5173" },
      });
      expect(withPort.statusCode).toBe(200);
      expect(withPort.json().devServerUrl).toBe("5173");

      const withUrl = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { devServerUrl: "http://localhost:5173/base" },
      });
      expect(withUrl.statusCode).toBe(200);
      expect(withUrl.json().devServerUrl).toBe("http://localhost:5173/base");

      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { devServerUrl: null },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().devServerUrl).toBeNull();

      await app.close();
    });

    it("sets, then clears, defaultAgent/defaultReviewAgent (6.2/#215)", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "agent-defaults",
          cwd: "/tmp/agent-defaults",
        },
      });
      const { id } = created.json();
      expect(created.json().defaultAgent).toBeNull();
      expect(created.json().defaultReviewAgent).toBeNull();

      const set = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { defaultAgent: "codex", defaultReviewAgent: "agy" },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ defaultAgent: "codex", defaultReviewAgent: "agy" });

      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { defaultAgent: null, defaultReviewAgent: null },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().defaultAgent).toBeNull();
      expect(cleared.json().defaultReviewAgent).toBeNull();

      await app.close();
    });

    it("400s on hermes as defaultReviewAgent while it isn't set up, accepts it once it is (#2369)", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "hermes-reviewer",
          cwd: "/tmp/hermes-reviewer",
        },
      });
      const { id } = created.json();

      const refused = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { defaultReviewAgent: "hermes" },
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().message).toContain("Review relay");

      applySettingsPatch(app, {
        reviewRelay: { apiUrl: "http://hermes.test:8643", taskMasterReviewer: true },
      });
      setHermesKey(app, "test-key"); // pragma: allowlist secret
      try {
        const accepted = await app.inject({
          method: "PATCH",
          url: `/api/projects/${id}`,
          payload: { defaultReviewAgent: "hermes" },
        });
        expect(accepted.statusCode).toBe(200);
        expect(accepted.json()).toMatchObject({ defaultReviewAgent: "hermes" });
      } finally {
        clearHermesKey(app);
        applySettingsPatch(app, { reviewRelay: { apiUrl: "", taskMasterReviewer: false } });
      }

      // Clearing it, or moving to a CLI, never needs Hermes.
      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { defaultReviewAgent: null },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().defaultReviewAgent).toBeNull();

      await app.close();
    });

    it("sets, then clears, mergeOnApprove/autoApprove", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "merge-settings",
          cwd: "/tmp/merge-settings",
        },
      });
      const { id } = created.json();
      expect(created.json().mergeOnApprove).toBeNull();
      expect(created.json().autoApprove).toBeNull();

      const set = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { mergeOnApprove: true, autoApprove: true },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ mergeOnApprove: true, autoApprove: true });

      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { mergeOnApprove: false, autoApprove: null },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().mergeOnApprove).toBe(false);
      expect(cleared.json().autoApprove).toBeNull();

      await app.close();
    });

    // Issue #2110 — the coordinator flag: per-project, default off, settable
    // and clearable through PATCH, and valid as the ONLY field in a PATCH.
    it("sets, then clears, allowCrossProjectSpawn — off by default (#2110)", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "coordinator-flag",
          cwd: "/tmp/coordinator-flag",
        },
      });
      const { id } = created.json();
      expect(created.json().allowCrossProjectSpawn).toBeNull();

      const set = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { allowCrossProjectSpawn: true },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json().allowCrossProjectSpawn).toBe(true);

      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { allowCrossProjectSpawn: false },
      });
      expect(cleared.json().allowCrossProjectSpawn).toBe(false);

      const bad = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { allowCrossProjectSpawn: "yes" },
      });
      expect(bad.statusCode).toBe(400);

      await app.close();
    });

    // Regression guard for the "nothing maps to a column" 400 check
    // (routes/projects.ts) — a PATCH carrying ONLY one of these two new
    // fields must not fall through to `.update(projects).set({})`, which
    // drizzle-orm throws on ("No values to set", a 500 not a 400).
    it("accepts a PATCH carrying only mergeOnApprove", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "merge-only-field",
          cwd: "/tmp/merge-only-field",
        },
      });
      const { id } = created.json();

      const res = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { mergeOnApprove: true },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().mergeOnApprove).toBe(true);

      await app.close();
    });

    // #756
    it("sets, then clears, maxAutoReturnRounds", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "round-cap-p",
          cwd: "/tmp/round-cap-p",
        },
      });
      const { id } = created.json();
      expect(created.json().maxAutoReturnRounds).toBeNull();

      const set = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { maxAutoReturnRounds: 5 },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json().maxAutoReturnRounds).toBe(5);

      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { maxAutoReturnRounds: null },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().maxAutoReturnRounds).toBeNull();

      await app.close();
    });

    it("accepts 0 as unlimited, and rejects a negative maxAutoReturnRounds", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "round-cap-invalid-p",
          cwd: "/tmp/round-cap-invalid-p",
        },
      });
      const { id } = created.json();

      const unlimited = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { maxAutoReturnRounds: 0 },
      });
      expect(unlimited.statusCode).toBe(200);
      expect(unlimited.json().maxAutoReturnRounds).toBe(0);

      const negative = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { maxAutoReturnRounds: -1 },
      });
      expect(negative.statusCode).toBe(400);

      await app.close();
    });

    // Regression guard for the "nothing maps to a column" 400 check, same
    // reasoning as the mergeOnApprove-only test above.
    it("accepts a PATCH carrying only maxAutoReturnRounds", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          createDir: true,
          name: "round-cap-only-field",
          cwd: "/tmp/round-cap-only-field",
        },
      });
      const { id } = created.json();

      const res = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { maxAutoReturnRounds: 3 },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().maxAutoReturnRounds).toBe(3);

      await app.close();
    });

    it("sets, then clears, conventionalCommitTitles", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "cc-titles-p",
          cwd: "/tmp/cc-titles-p",
        },
      });
      const { id } = created.json();
      expect(created.json().conventionalCommitTitles).toBeNull();

      const set = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { conventionalCommitTitles: true },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json().conventionalCommitTitles).toBe(true);

      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { conventionalCommitTitles: false },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().conventionalCommitTitles).toBe(false);

      await app.close();
    });

    // Regression guard for the "nothing maps to a column" 400 check, same
    // reasoning as the mergeOnApprove-only test above.
    it("accepts a PATCH carrying only conventionalCommitTitles", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          createDir: true,
          name: "cc-titles-only-field",
          cwd: "/tmp/cc-titles-only-field",
        },
      });
      const { id } = created.json();

      const res = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { conventionalCommitTitles: true },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().conventionalCommitTitles).toBe(true);

      await app.close();
    });

    it("updates autoTagRelease (true/false) on a project", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "auto-tag-release-p",
          cwd: "/tmp/auto-tag-release-p",
        },
      });
      const { id } = created.json();
      expect(created.json().autoTagRelease).toBeNull();

      const set = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { autoTagRelease: true },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json().autoTagRelease).toBe(true);

      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { autoTagRelease: false },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().autoTagRelease).toBe(false);

      await app.close();
    });

    it("accepts a PATCH carrying only autoTagRelease", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          createDir: true,
          name: "auto-tag-release-only-field",
          cwd: "/tmp/auto-tag-release-only-field",
        },
      });
      const { id } = created.json();

      const res = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { autoTagRelease: true },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().autoTagRelease).toBe(true);

      await app.close();
    });

    // Issue #884 — same nullable-override contract as autoFetch/autoTagRelease
    // above: null = inherit the global setting, true/false = explicit
    // per-project override.
    it("sets, then clears, injectAgentGuide/injectProjectBriefing", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "inject-overrides-p",
          cwd: "/tmp/inject-overrides-p",
        },
      });
      const { id } = created.json();
      expect(created.json().injectAgentGuide).toBeNull();
      expect(created.json().injectProjectBriefing).toBeNull();

      const set = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { injectAgentGuide: false, injectProjectBriefing: true },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ injectAgentGuide: false, injectProjectBriefing: true });

      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { injectAgentGuide: null, injectProjectBriefing: null },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().injectAgentGuide).toBeNull();
      expect(cleared.json().injectProjectBriefing).toBeNull();

      await app.close();
    });

    it("accepts a PATCH carrying only injectAgentGuide", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          createDir: true,
          name: "inject-agent-guide-only-field",
          cwd: "/tmp/inject-agent-guide-only-field",
        },
      });
      const { id } = created.json();

      const res = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { injectAgentGuide: false },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().injectAgentGuide).toBe(false);

      await app.close();
    });

    // Issue #937 — same nullable-override contract as injectAgentGuide/
    // injectProjectBriefing above: null = inherit `true` (inject), true/
    // false = explicit per-project override.
    it("sets, then clears, injectWorkflowConventions", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          createDir: true,
          name: "inject-workflow-conventions-p",
          cwd: "/tmp/inject-workflow-conventions-p",
        },
      });
      const { id } = created.json();
      expect(created.json().injectWorkflowConventions).toBeNull();

      const set = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { injectWorkflowConventions: false },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ injectWorkflowConventions: false });

      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { injectWorkflowConventions: null },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().injectWorkflowConventions).toBeNull();

      await app.close();
    });

    // TASK_ROW_COLUMNS-style regression guard: PATCH's own `.returning()`
    // proves the column round-trips through drizzle, but the frontend reads
    // the toggle's current value off GET /api/projects (the list, not a
    // per-project GET) — a column silently missing from THAT projection
    // would leave the UI toggle looking dead while the DB write succeeded.
    it("GET /api/projects includes injectWorkflowConventions in the list response", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          createDir: true,
          name: "inject-workflow-conventions-list",
          cwd: "/tmp/inject-workflow-conventions-list",
        },
      });
      const { id } = created.json();
      await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { injectWorkflowConventions: true },
      });

      const list = await app.inject({ method: "GET", url: "/api/projects" });
      expect(list.statusCode).toBe(200);
      const project = (
        list.json() as Array<{ id: number; injectWorkflowConventions?: boolean }>
      ).find((p) => p.id === id);
      expect(project?.injectWorkflowConventions).toBe(true);

      await app.close();
    });

    // Issue #1208 — a SECOND, independent opt-out from injectWorkflowConventions
    // above; same nullable-boolean contract (null/false = inject, true =
    // suppress), but it must never affect what injectWorkflowConventions
    // itself resolves to or reports.
    it("sets, then clears, suppressConventionsInjectionAfterScaffold", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          createDir: true,
          name: "suppress-conventions-injection-p",
          cwd: "/tmp/suppress-conventions-injection-p",
        },
      });
      const { id } = created.json();
      expect(created.json().suppressConventionsInjectionAfterScaffold).toBeNull();

      const set = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { suppressConventionsInjectionAfterScaffold: true },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ suppressConventionsInjectionAfterScaffold: true });

      const cleared = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { suppressConventionsInjectionAfterScaffold: null },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().suppressConventionsInjectionAfterScaffold).toBeNull();

      await app.close();
    });

    // TASK_ROW_COLUMNS-style regression guard, same rationale as
    // injectWorkflowConventions's own list-projection test above.
    it("GET /api/projects includes suppressConventionsInjectionAfterScaffold in the list response", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          createDir: true,
          name: "suppress-conventions-injection-list",
          cwd: "/tmp/suppress-conventions-injection-list",
        },
      });
      const { id } = created.json();
      await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { suppressConventionsInjectionAfterScaffold: true },
      });

      const list = await app.inject({ method: "GET", url: "/api/projects" });
      expect(list.statusCode).toBe(200);
      const project = (
        list.json() as Array<{
          id: number;
          suppressConventionsInjectionAfterScaffold?: boolean;
        }>
      ).find((p) => p.id === id);
      expect(project?.suppressConventionsInjectionAfterScaffold).toBe(true);

      await app.close();
    });

    it("accepts a PATCH carrying only autoApprove", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          createDir: true,
          name: "auto-approve-only-field",
          cwd: "/tmp/auto-approve-only",
        },
      });
      const { id } = created.json();

      const res = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { autoApprove: true },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().autoApprove).toBe(true);

      await app.close();
    });

    it("rejects an unrecognized defaultAgent name", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "bad-agent-default",
          cwd: "/tmp/bad-agent-default",
        },
      });
      const { id } = created.json();

      const res = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { defaultAgent: "not-a-real-agent" },
      });
      expect(res.statusCode).toBe(400);

      await app.close();
    });

    it("rejects an out-of-range port and a non-http(s) devServerUrl", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "bad-dev-server",
          cwd: "/tmp/bad-dev-server",
        },
      });
      const { id } = created.json();

      const badPort = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { devServerUrl: "99999" },
      });
      expect(badPort.statusCode).toBe(400);

      const badScheme = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { devServerUrl: "ftp://localhost:5173" },
      });
      expect(badScheme.statusCode).toBe(400);

      await app.close();
    });

    it("404s updating an unknown project", async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: "PATCH",
        url: "/api/projects/999999",
        payload: { name: "nope" },
      });
      expect(res.statusCode).toBe(404);
      await app.close();
    });

    it("rejects an empty body", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "empty-body",
          cwd: "/tmp/empty-body",
        },
      });
      const { id } = created.json();

      const res = await app.inject({ method: "PATCH", url: `/api/projects/${id}`, payload: {} });
      expect(res.statusCode).toBe(400);
      await app.close();
    });
  });
});
