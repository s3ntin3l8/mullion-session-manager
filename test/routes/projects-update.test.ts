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

    it("sets, then clears, devServerUrl (issue #28)", async () => {
      const { app, id } = await appWithProject("dev-server");

      const withPort = await patchProject(app, id, { devServerUrl: "5173" });
      expect(withPort.statusCode).toBe(200);
      expect(withPort.json().devServerUrl).toBe("5173");

      const withUrl = await patchProject(app, id, { devServerUrl: "http://localhost:5173/base" });
      expect(withUrl.statusCode).toBe(200);
      expect(withUrl.json().devServerUrl).toBe("http://localhost:5173/base");

      const cleared = await patchProject(app, id, { devServerUrl: null });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().devServerUrl).toBeNull();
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

    // Each row: a project starts with every field `null` (inherit), a PATCH
    // sets them, a second PATCH writes the cleared values back. Issue #884
    // (injectAgentGuide/injectProjectBriefing), #937 (injectWorkflowConventions)
    // and #1208 (suppressConventionsInjectionAfterScaffold, a SECOND,
    // independent opt-out that must never affect what
    // injectWorkflowConventions itself resolves to) share the same
    // nullable-override contract: null = inherit the global setting,
    // true/false = explicit per-project override.
    for (const [title, name, set, cleared] of [
      [
        "sets, then clears, defaultAgent/defaultReviewAgent (6.2/#215)",
        "agent-defaults",
        { defaultAgent: "codex", defaultReviewAgent: "agy" },
        { defaultAgent: null, defaultReviewAgent: null },
      ],
      [
        "sets, then clears, mergeOnApprove/autoApprove",
        "merge-settings",
        { mergeOnApprove: true, autoApprove: true },
        { mergeOnApprove: false, autoApprove: null },
      ],
      // #756
      [
        "sets, then clears, maxAutoReturnRounds",
        "round-cap-p",
        { maxAutoReturnRounds: 5 },
        { maxAutoReturnRounds: null },
      ],
      [
        "sets, then clears, conventionalCommitTitles",
        "cc-titles-p",
        { conventionalCommitTitles: true },
        { conventionalCommitTitles: false },
      ],
      [
        "updates autoTagRelease (true/false) on a project",
        "auto-tag-release-p",
        { autoTagRelease: true },
        { autoTagRelease: false },
      ],
      [
        "sets, then clears, injectAgentGuide/injectProjectBriefing",
        "inject-overrides-p",
        { injectAgentGuide: false, injectProjectBriefing: true },
        { injectAgentGuide: null, injectProjectBriefing: null },
      ],
      [
        "sets, then clears, injectWorkflowConventions",
        "inject-workflow-conventions-p",
        { injectWorkflowConventions: false },
        { injectWorkflowConventions: null },
      ],
      [
        "sets, then clears, suppressConventionsInjectionAfterScaffold",
        "suppress-conventions-injection-p",
        { suppressConventionsInjectionAfterScaffold: true },
        { suppressConventionsInjectionAfterScaffold: null },
      ],
    ] as const) {
      it(title, async () => {
        const { app, created, id } = await appWithProject(name);
        for (const field of Object.keys(set)) expect(created.json()[field]).toBeNull();

        const setRes = await patchProject(app, id, set);
        expect(setRes.statusCode).toBe(200);
        expect(setRes.json()).toMatchObject(set);

        const clearedRes = await patchProject(app, id, cleared);
        expect(clearedRes.statusCode).toBe(200);
        for (const [field, value] of Object.entries(cleared)) {
          expect(clearedRes.json()[field]).toBe(value);
        }
      });
    }

    // Issue #2110 — the coordinator flag: per-project, default off, settable
    // and clearable through PATCH, and valid as the ONLY field in a PATCH.
    it("sets, then clears, allowCrossProjectSpawn — off by default (#2110)", async () => {
      const { app, created, id } = await appWithProject("coordinator-flag");
      expect(created.json().allowCrossProjectSpawn).toBeNull();

      const set = await patchProject(app, id, { allowCrossProjectSpawn: true });
      expect(set.statusCode).toBe(200);
      expect(set.json().allowCrossProjectSpawn).toBe(true);

      const cleared = await patchProject(app, id, { allowCrossProjectSpawn: false });
      expect(cleared.json().allowCrossProjectSpawn).toBe(false);

      const bad = await patchProject(app, id, { allowCrossProjectSpawn: "yes" });
      expect(bad.statusCode).toBe(400);
    });

    // Regression guard for the "nothing maps to a column" 400 check
    // (routes/projects.ts) — a PATCH carrying ONLY one of these fields must
    // not fall through to `.update(projects).set({})`, which drizzle-orm
    // throws on ("No values to set", a 500 not a 400).
    for (const [field, value, name] of [
      ["mergeOnApprove", true, "merge-only-field"],
      ["maxAutoReturnRounds", 3, "round-cap-only-field"],
      ["conventionalCommitTitles", true, "cc-titles-only-field"],
      ["autoTagRelease", true, "auto-tag-release-only-field"],
      ["injectAgentGuide", false, "inject-agent-guide-only-field"],
      ["autoApprove", true, "auto-approve-only-field"],
    ] as const) {
      it(`accepts a PATCH carrying only ${field}`, async () => {
        const { app, id } = await appWithProject(name);

        const res = await patchProject(app, id, { [field]: value });
        expect(res.statusCode).toBe(200);
        expect(res.json()[field]).toBe(value);
      });
    }

    it("stores, returns and clears autoClaim and maxConcurrentTasks (#4215)", async () => {
      const { app, id } = await appWithProject("project-slots-p");

      const set = await patchProject(app, id, { autoClaim: false, maxConcurrentTasks: 2 });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ autoClaim: false, maxConcurrentTasks: 2 });
      const list = await app.inject({ method: "GET", url: "/api/projects" });
      expect(list.json().find((p: { id: number }) => p.id === id)).toMatchObject({
        autoClaim: false,
        maxConcurrentTasks: 2,
      });

      for (const bad of [0, -1, 1.5, "2", true, "", []]) {
        const res = await patchProject(app, id, { maxConcurrentTasks: bad });
        expect(res.statusCode, `value ${JSON.stringify(bad)}`).toBe(400);
      }

      const cleared = await patchProject(app, id, { autoClaim: null, maxConcurrentTasks: null });
      expect(cleared.json()).toMatchObject({ autoClaim: null, maxConcurrentTasks: null });
    });

    it("accepts 0 as unlimited, and rejects a negative maxAutoReturnRounds", async () => {
      const { app, id } = await appWithProject("round-cap-invalid-p");

      const unlimited = await patchProject(app, id, { maxAutoReturnRounds: 0 });
      expect(unlimited.statusCode).toBe(200);
      expect(unlimited.json().maxAutoReturnRounds).toBe(0);

      const negative = await patchProject(app, id, { maxAutoReturnRounds: -1 });
      expect(negative.statusCode).toBe(400);
    });

    // TASK_ROW_COLUMNS-style regression guard: PATCH's own `.returning()`
    // proves the column round-trips through drizzle, but the frontend reads
    // the toggle's current value off GET /api/projects (the list, not a
    // per-project GET) — a column silently missing from THAT projection
    // would leave the UI toggle looking dead while the DB write succeeded.
    for (const [field, name] of [
      ["injectWorkflowConventions", "inject-workflow-conventions-list"],
      ["suppressConventionsInjectionAfterScaffold", "suppress-conventions-injection-list"],
    ] as const) {
      it(`GET /api/projects includes ${field} in the list response`, async () => {
        const { app, id } = await appWithProject(name);
        await patchProject(app, id, { [field]: true });

        const list = await app.inject({ method: "GET", url: "/api/projects" });
        expect(list.statusCode).toBe(200);
        const project = (list.json() as Array<Record<string, unknown>>).find((p) => p.id === id);
        expect(project?.[field]).toBe(true);
      });
    }

    it("rejects an unrecognized defaultAgent name", async () => {
      const { app, id } = await appWithProject("bad-agent-default");

      const res = await patchProject(app, id, { defaultAgent: "not-a-real-agent" });
      expect(res.statusCode).toBe(400);
    });

    it("rejects an out-of-range port and a non-http(s) devServerUrl", async () => {
      const { app, id } = await appWithProject("bad-dev-server");

      const badPort = await patchProject(app, id, { devServerUrl: "99999" });
      expect(badPort.statusCode).toBe(400);

      const badScheme = await patchProject(app, id, { devServerUrl: "ftp://localhost:5173" });
      expect(badScheme.statusCode).toBe(400);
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
