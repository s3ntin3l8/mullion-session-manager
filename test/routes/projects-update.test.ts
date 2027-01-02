import { describe, it, expect, vi } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment for
// the empirically confirmed hoisting/ordering failure mode.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import {
  createProject,
  mockProjectsSpawn,
  patchProject,
  postProject,
  tmpDir,
  useProjectsDb,
} from "../helpers/projects-routes.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { applySettingsPatch } from "../../src/services/settings.js";
import { clearHermesKey, setHermesKey } from "../../src/services/hermes-integration.js";
import { buildTestApp } from "../helpers/app.js";

// Session creation spawns a real OS process (systemd-run) via PtyManager;
// only `systemd-run` is faked — see mockProjectsSpawn's doc comment in
// test/helpers/projects-routes.ts for why nothing broader is.
vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (orig) => mockProjectsSpawn(await orig()));

/** A fresh app with one project registered at `/tmp/<name>`; returns both. */
async function appWithProject(name: string, cwd?: string) {
  const app = await buildTestApp();
  const created = await createProject(app, name, cwd);
  return { app, created, id: created.json().id as number };
}

describe("projects route", () => {
  useProjectsDb("update");

  describe("PATCH /api/projects/:id", () => {
    it("updates name and cwd", async () => {
      const { app, id } = await appWithProject("before");

      const patched = await patchProject(app, id, {
        createDir: true,
        allowDuplicate: true,
        name: "after",
        cwd: "/tmp/after",
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({ id, name: "after", cwd: "/tmp/after" });
    });

    it("expands a leading ~ in cwd before validating, on update", async () => {
      const { app, id } = await appWithProject("tilde-edit");

      const patched = await patchProject(app, id, {
        cwd: "~/definitely-not-here-update/edited-project",
      });
      // Same rationale as the create-side version of this test: proves
      // expandHome() runs before validation, with zero filesystem side
      // effects, rather than registering a directory under the real $HOME.
      expect(patched.statusCode).toBe(400);
      expect(patched.json().code).toBe("PROJECT_PARENT_MISSING");
      expect(patched.json().message).toContain(
        path.join(os.homedir(), "definitely-not-here-update"),
      );
    });

    it("only creates the directory when createDir is set, on update", async () => {
      const { app, id } = await appWithProject("mkdir-update", "/tmp/mkdir-update-init");
      const newCwd = path.join(tmpDir("mkdir-update-"), "project");
      expect(fs.existsSync(newCwd)).toBe(false);

      const withoutFlag = await patchProject(app, id, { cwd: newCwd });
      expect(withoutFlag.statusCode).toBe(400);
      expect(withoutFlag.json().code).toBe("PROJECT_DIR_MISSING");
      expect(fs.existsSync(newCwd)).toBe(false);

      const withFlag = await patchProject(app, id, { cwd: newCwd, createDir: true });
      expect(withFlag.statusCode).toBe(200);
      expect(withFlag.json()).toMatchObject({ dirCreated: true, gitInitialized: false });
      expect(fs.existsSync(newCwd)).toBe(true);
    });

    it("400s when the path exists as a file, on update", async () => {
      const { app, id } = await appWithProject("mkdir-fail-update", "/tmp/mkdir-fail-update-init");
      const newCwd = path.join(tmpDir("mkdir-fail-update-"), "project");
      fs.writeFileSync(newCwd, "i am a file, not a directory", "utf-8");

      const patched = await patchProject(app, id, { cwd: newCwd, createDir: true });
      expect(patched.statusCode).toBe(400);
      expect(patched.json().code).toBe("PROJECT_PATH_NOT_A_DIRECTORY");
    });

    it("createDir without cwd 400s with PROJECT_DIR_FLAG_WITHOUT_CWD", async () => {
      const { app, id } = await appWithProject("flag-without-cwd");

      const patched = await patchProject(app, id, { createDir: true });
      expect(patched.statusCode).toBe(400);
      expect(patched.json().code).toBe("PROJECT_DIR_FLAG_WITHOUT_CWD");
    });

    it("does not re-validate cwd when it's unchanged, so a project whose directory was since deleted can still be renamed", async () => {
      const app = await buildTestApp();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "unchanged-cwd-"));
      const created = await postProject(app, { name: "rename-me", cwd });
      const { id } = created.json();
      fs.rmSync(cwd, { recursive: true, force: true });

      const patched = await patchProject(app, id, { name: "renamed", cwd });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({ id, name: "renamed", cwd });
    });

    it("400s (not 500) when the body contains only createDir/gitInit and no updatable field — Hermes review, PR #620", async () => {
      const app = await buildTestApp();
      const created = await postProject(app, { name: "flags-only", cwd: tmpDir("flags-only-") });
      const { id } = created.json();

      const gitInitOnly = await patchProject(app, id, { gitInit: true });
      expect(gitInitOnly.statusCode).toBe(400);

      const createDirFalseOnly = await patchProject(app, id, { createDir: false });
      expect(createDirFalseOnly.statusCode).toBe(400);
    });

    it("gitInit without createDir 400s with PROJECT_GIT_INIT_WITHOUT_CREATE_DIR, on update", async () => {
      const app = await buildTestApp();
      const cwd = tmpDir("git-init-no-createdir-");
      const created = await postProject(app, { name: "git-init-no-createdir", cwd });
      const { id } = created.json();

      const patched = await patchProject(app, id, { name: "renamed", gitInit: true });
      expect(patched.statusCode).toBe(400);
      expect(patched.json().code).toBe("PROJECT_GIT_INIT_WITHOUT_CREATE_DIR");
    });

    it("supports a partial update (name only)", async () => {
      const { app, id } = await appWithProject("partial-before", "/tmp/partial");

      const patched = await patchProject(app, id, { name: "partial-after" });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({ name: "partial-after", cwd: "/tmp/partial" });
    });

    it("400s on hermes as defaultReviewAgent while it isn't set up, accepts it once it is (#2369)", async () => {
      const { app, id } = await appWithProject("hermes-reviewer");

      const refused = await patchProject(app, id, { defaultReviewAgent: "hermes" });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().message).toContain("GitHub & reviews");

      applySettingsPatch(app, {
        reviewRelay: { apiUrl: "http://hermes.test:8643", taskMasterReviewer: true },
      });
      setHermesKey(app, "test-key"); // pragma: allowlist secret
      try {
        const accepted = await patchProject(app, id, { defaultReviewAgent: "hermes" });
        expect(accepted.statusCode).toBe(200);
        expect(accepted.json()).toMatchObject({ defaultReviewAgent: "hermes" });
      } finally {
        clearHermesKey(app);
        applySettingsPatch(app, { reviewRelay: { apiUrl: "", taskMasterReviewer: false } });
      }

      // Clearing it, or moving to a CLI, never needs Hermes.
      const cleared = await patchProject(app, id, { defaultReviewAgent: null });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().defaultReviewAgent).toBeNull();
    });

    it("404s updating an unknown project", async () => {
      const app = await buildTestApp();
      const res = await patchProject(app, 999999, { name: "nope" });
      expect(res.statusCode).toBe(404);
    });

    it("rejects an empty body", async () => {
      const { app, id } = await appWithProject("empty-body");

      const res = await patchProject(app, id, {});
      expect(res.statusCode).toBe(400);
    });
  });
});
