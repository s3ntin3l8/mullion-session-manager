import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  TEST_TOKEN,
  createRealSession,
  fullScopeSocket,
  sessionScopeSocket,
  useControlSocketApp,
  ask,
  SCOPE_REFUSED,
} from "../helpers/control-socket.js";

const ptyMock = createControlSocketPtyMock();
vi.mock("../../src/services/hook-adapters/codex-trust.js", () => ({
  getCodexHookTrust: () => "pending" as const,
}));
vi.mock("../../src/services/bundle-sync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isBundleSyncedFor: () => false,
}));
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockControlSocketChildProcess(await importOriginal<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");

// HOME/MULLION_HOME redirected to scratch directories: unlike every other op
// here, bundle.resync/remove do real filesystem writes under os.homedir() (see
// bundle-sync.ts) — this must never touch the real machine running the suite,
// same posture as test/services/bundle-sync.test.ts.
function useScratchHome() {
  const originalHome = process.env.HOME;
  const originalMullionHome = process.env.MULLION_HOME;
  let homeDir: string;
  let mullionHomeDir: string;

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "control-socket-bundle-fakehome-"));
    mullionHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "control-socket-bundle-fakebundle-"));
    process.env.HOME = homeDir;
    process.env.MULLION_HOME = mullionHomeDir;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalMullionHome === undefined) delete process.env.MULLION_HOME;
    else process.env.MULLION_HOME = originalMullionHome;
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(mullionHomeDir, { recursive: true, force: true });
  });
}

describe("project, preview, and agent ops (Phase 4, #134 PR6)", () => {
  const { start, caller } = useControlSocketApp(buildApp, ptyMock);

  describe("session scope: full-scope-only ops are refused", () => {
    useScratchHome();
    beforeEach(() => {
      process.env.PREVIEW_BASE_HOST = "preview.example.com";
    });

    it.each([
      { name: "projects.dock — session scope: rejected — full-scope-only op", op: "projects.dock" },
      {
        name: "projects.set_tooling — session scope: rejected — full-scope-only op",
        op: "projects.set_tooling",
      },
      {
        name: "session scope: previews.create is rejected — full-scope-only op",
        op: "previews.create",
        body: {
          kind: "external",
          url: "https://example.com",
        },
      },
      {
        name: "session scope: previews.list is rejected — full-scope-only op",
        op: "previews.list",
      },
      { name: "agents.list — session scope: rejected — full-scope-only op", op: "agents.list" },
      { name: "bundle.status — session scope: rejected — full-scope-only op", op: "bundle.status" },
      { name: "bundle.resync — session scope: rejected — full-scope-only op", op: "bundle.resync" },
      { name: "bundle.remove — session scope: rejected — full-scope-only op", op: "bundle.remove" },
      {
        name: "projects.list — rejects a session-scoped connection calling a full-scope-only op",
        op: "projects.list",
      },
      {
        name: "sessions.create — session scope: rejected — full-scope-only op",
        op: "sessions.create",
        body: { projectId: 1, command: "bash" },
      },
    ])("$name", async ({ op, body }) => {
      const { socket } = await caller();
      expect(await ask(socket, op, body)).toEqual(SCOPE_REFUSED);
      socket.destroy();
    });
  });

  describe("project/preview/agent ops (Phase 4, #134 PR6)", () => {
    describe("projects.actions", () => {
      it("full scope: dispatches to GET /api/projects/:id/actions with an explicit projectId", async () => {
        const app = await start();
        const authHeaders = { authorization: `Bearer ${TEST_TOKEN}` };
        const project = await app.inject({
          method: "POST",
          url: "/api/projects",
          headers: authHeaders,
          payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
        });
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "projects.actions", { projectId: project.json().id });
        expect(reply.ok).toBe(true);
        expect(Array.isArray(reply.result)).toBe(true);
        socket.destroy();
      });

      it("full scope: 400s with no projectId", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "projects.actions");
        expect(reply).toEqual({
          id: 1,
          ok: false,
          status: 400,
          error: "'projectId' is required",
        });
        socket.destroy();
      });

      it("session scope: defaults to its own pinned session's project with no projectId given", async () => {
        const { socket } = await caller();

        const reply = await ask(socket, "projects.actions");
        expect(reply.ok).toBe(true);
        expect(Array.isArray(reply.result)).toBe(true);
        socket.destroy();
      });

      it("session scope: rejects targeting a DIFFERENT project id", async () => {
        const app = await start();
        const { hookToken } = await createRealSession(app, ptyMock);
        const otherProject = await app.inject({
          method: "POST",
          url: "/api/projects",
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { allowDuplicate: true, createDir: true, name: "other", cwd: "/tmp/other" },
        });
        const socket = await sessionScopeSocket(app, hookToken);

        const reply = await ask(socket, "projects.actions", { projectId: otherProject.json().id });
        expect(reply).toEqual({
          id: 1,
          ok: false,
          status: 403,
          error: "session-scoped connections may only target their own session's project",
        });
        socket.destroy();
      });
    });

    describe("projects.dock", () => {
      it("full scope: dispatches to GET /api/projects/:id/dock", async () => {
        const app = await start();
        const project = await app.inject({
          method: "POST",
          url: "/api/projects",
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
        });
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "projects.dock", { projectId: project.json().id });
        expect(reply.ok).toBe(true);
        expect(Array.isArray(reply.result)).toBe(true);
        socket.destroy();
      });

      it("full scope: 400s with no projectId", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "projects.dock");
        expect(reply).toEqual({
          id: 1,
          ok: false,
          status: 400,
          error: "'projectId' is required",
        });
        socket.destroy();
      });
    });

    describe("projects.get_tooling", () => {
      it("full scope: returns the project's tooling row (nulls for fields not yet authored)", async () => {
        const app = await start();
        const project = await app.inject({
          method: "POST",
          url: "/api/projects",
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
        });
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "projects.get_tooling", { projectId: project.json().id });
        expect(reply.ok).toBe(true);
        expect(reply.result).toEqual({
          briefing: null,
          skill: null,
          reviewerAgent: null,
        });
        socket.destroy();
      });

      it("full scope: returns the written fields when a row exists", async () => {
        const app = await start();
        const project = await app.inject({
          method: "POST",
          url: "/api/projects",
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
        });
        const projectId = project.json().id;
        await app.inject({
          method: "PUT",
          url: `/api/projects/${projectId}/tooling`,
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { briefing: "run tests before commit" },
        });
        await app.inject({
          method: "PUT",
          url: `/api/projects/${projectId}/tooling/skill`,
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: {
            skill: "---\nname: x\ndescription: y\n---\nbody",
          },
        });
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "projects.get_tooling", { projectId });
        expect(reply.ok).toBe(true);
        expect(reply.result).toEqual({
          briefing: "run tests before commit",
          skill: "---\nname: x\ndescription: y\n---\nbody",
          reviewerAgent: null,
        });
        socket.destroy();
      });

      it("full scope: 400s with no projectId", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "projects.get_tooling");
        expect(reply).toEqual({
          id: 1,
          ok: false,
          status: 400,
          error: "'projectId' is required",
        });
        socket.destroy();
      });

      it("full scope: 404s on unknown project id", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "projects.get_tooling", { projectId: 9999 });
        expect(reply.ok).toBe(false);
        expect(reply.status).toBe(404);
        socket.destroy();
      });

      it("session scope: returns the pinned session's project's tooling with no projectId", async () => {
        const { socket } = await caller();

        const reply = await ask(socket, "projects.get_tooling");
        expect(reply.ok).toBe(true);
        expect(reply.result).toEqual({
          briefing: null,
          skill: null,
          reviewerAgent: null,
        });
        socket.destroy();
      });
    });

    describe("projects.set_tooling", () => {
      it("full scope: upserts all three fields and returns the per-field PUT results", async () => {
        const app = await start();
        const project = await app.inject({
          method: "POST",
          url: "/api/projects",
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
        });
        const projectId = project.json().id;
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "projects.set_tooling", {
          projectId,
          briefing: "don't run on Fridays",
          skill: "---\nname: s\ndescription: d\n---\nbody",
          reviewerAgent: "---\nname: r\ndescription: d\n---\nbody",
        });
        expect(reply.id).toBe(1);
        expect(reply.ok).toBe(true);
        // Per-field PUTs are spread at the top level alongside `ok`,
        // not nested under a `result` key.
        expect(reply.briefing).toEqual({
          ok: true,
          status: 200,
          result: { briefing: "don't run on Fridays" },
        });
        expect(reply.skill).toEqual({
          ok: true,
          status: 200,
          result: { skill: "---\nname: s\ndescription: d\n---\nbody" },
        });
        expect(reply.reviewerAgent).toEqual({
          ok: true,
          status: 200,
          result: { reviewerAgent: "---\nname: r\ndescription: d\n---\nbody" },
        });
        // Round-trip via get_tooling to confirm persistence.

        const getReply = await ask(socket, "projects.get_tooling", { projectId }, 2);
        expect(getReply.result).toEqual({
          briefing: "don't run on Fridays",
          skill: "---\nname: s\ndescription: d\n---\nbody",
          reviewerAgent: "---\nname: r\ndescription: d\n---\nbody",
        });
        socket.destroy();
      });

      it("full scope: partial upsert — only the provided fields are forwarded", async () => {
        const app = await start();
        const project = await app.inject({
          method: "POST",
          url: "/api/projects",
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
        });
        const projectId = project.json().id;
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "projects.set_tooling", {
          projectId,
          briefing: "only briefing",
        });
        expect(reply.id).toBe(1);
        expect(reply.ok).toBe(true);
        // Per-field results are spread at the top level alongside `ok`,
        // not nested under a `result` key.
        expect(reply.briefing).toEqual({
          ok: true,
          status: 200,
          result: { briefing: "only briefing" },
        });
        // skill and reviewerAgent were not sent, so no entries.
        expect(reply).not.toHaveProperty("skill");
        expect(reply).not.toHaveProperty("reviewerAgent");
        socket.destroy();
      });

      it("full scope: top-level ok is false when any individual field PUT fails", async () => {
        const app = await start();
        const project = await app.inject({
          method: "POST",
          url: "/api/projects",
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
        });
        const projectId = project.json().id;
        const socket = await fullScopeSocket(app);
        // Oversized briefing exceeds MAX_PROJECT_BRIEFING_FIELD_BYTES
        // (512 bytes), and an invalid skill frontmatter is rejected by
        // the PUT route.

        const reply = await ask(socket, "projects.set_tooling", {
          projectId,
          briefing: "x".repeat(10_000),
          skill: "not-valid-frontmatter",
        });
        expect(reply.id).toBe(1);
        expect(reply.ok).toBe(false);
        // projects.set_tooling nests each field's own result under its
        // name — the reply's shape is the op's, not the socket's generic
        // one, so it is narrowed here.
        const briefing = reply.briefing as { ok: boolean; status: number };
        const skill = reply.skill as { ok: boolean; status: number };
        expect(briefing.ok).toBe(false);
        expect(briefing.status).toBeGreaterThanOrEqual(400);
        expect(skill.ok).toBe(false);
        expect(skill.status).toBeGreaterThanOrEqual(400);
        socket.destroy();
      });

      it("full scope: 400s with no projectId", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "projects.set_tooling");
        expect(reply).toEqual({
          id: 1,
          ok: false,
          status: 400,
          error: "'projectId' is required",
        });
        socket.destroy();
      });
    });

    describe("previews.create / .get / .delete", () => {
      beforeEach(() => {
        process.env.PREVIEW_BASE_HOST = "preview.example.com";
      });

      it("full scope: creates an external preview and can get/delete it by slug", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const createReply = await ask(socket, "previews.create", {
          kind: "external",
          url: "https://example.com",
        });
        expect(createReply.ok).toBe(true);
        expect(createReply.status).toBe(201);
        const slug = (createReply.result as { slug: string }).slug;
        expect(typeof slug).toBe("string");
        socket.destroy();

        const getSocket = await fullScopeSocket(app);

        const getReply = await ask(getSocket, "previews.get", { slug }, 2);
        expect(getReply.ok).toBe(true);
        expect((getReply.result as { slug: string }).slug).toBe(slug);
        getSocket.destroy();

        const deleteSocket = await fullScopeSocket(app);

        const deleteReply = await ask(deleteSocket, "previews.delete", { slug }, 3);
        expect(deleteReply.ok).toBe(true);
        expect(deleteReply.status).toBe(204);
        deleteSocket.destroy();
      });

      it("previews.get: 400s with no slug", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "previews.get");
        expect(reply).toEqual({ id: 1, ok: false, status: 400, error: "'slug' is required" });
        socket.destroy();
      });

      it("previews.get: 404s for an unknown slug, reshaped from the REST route", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "previews.get", { slug: "nonexistent" });
        expect(reply.ok).toBe(false);
        expect(reply.status).toBe(404);
        socket.destroy();
      });

      it("full scope: previews.list dispatches to GET /api/previews", async () => {
        const app = await start();
        const createSocket = await fullScopeSocket(app);

        const createReply = await ask(createSocket, "previews.create", {
          kind: "external",
          url: "https://example.com",
        });
        const slug = (createReply.result as { slug: string }).slug;
        createSocket.destroy();

        const listSocket = await fullScopeSocket(app);

        const listReply = await ask(listSocket, "previews.list", undefined, 2);
        expect(listReply.ok).toBe(true);
        expect(listReply.status).toBe(200);
        const slugs = (listReply.result as { slug: string }[]).map((p) => p.slug);
        expect(slugs).toContain(slug);
        listSocket.destroy();
      });
    });

    describe("agents.list", () => {
      it("full scope: dispatches to GET /api/agents", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "agents.list");
        expect(reply.ok).toBe(true);
        expect(reply.status).toBe(200);
        socket.destroy();
      });
    });

    // Issue #944/#945 — bundle.status/resync/remove.
    describe("bundle.status / bundle.resync / bundle.remove", () => {
      useScratchHome();

      it("bundle.status — full scope: dispatches to GET /api/bundle-sync/status", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "bundle.status");
        expect(reply.ok).toBe(true);
        expect(reply.status).toBe(200);
        socket.destroy();
      });

      it("bundle.resync — full scope: dispatches to POST /api/bundle-sync/resync", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "bundle.resync");
        expect(reply.status).toBe(200);
        expect(reply.result).toEqual({ changed: expect.any(Boolean) });
        socket.destroy();
      });

      it("bundle.remove — full scope: dispatches to POST /api/bundle-sync/remove", async () => {
        const app = await start();
        const socket = await fullScopeSocket(app);

        const reply = await ask(socket, "bundle.remove");
        expect(reply.status).toBe(200);
        expect(reply.result).toEqual({
          removed: expect.any(Number),
          legacySwept: expect.any(Number),
          settingDisabled: true,
        });
        socket.destroy();
      });
    });
  });
});
