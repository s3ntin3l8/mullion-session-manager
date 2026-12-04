import { describe, it, expect, vi } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment for
// the empirically confirmed hoisting/ordering failure mode.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockProjectsSpawn, useProjectsDb } from "../helpers/projects-routes.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { seedHostResponse } from "../helpers/hosts.js";

// Session creation spawns a real OS process (systemd-run) via PtyManager;
// only `systemd-run` is faked — see mockProjectsSpawn's doc comment in
// test/helpers/projects-routes.ts for why nothing broader is.
vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (orig) => mockProjectsSpawn(await orig()));

const { buildApp } = await import("../../src/app.js");

describe("projects route", () => {
  useProjectsDb("placement");

  // Issue #1726 / roadmap 8.12 — the placement PREVIEW: "where would a new
  // session land right now, and why?" It is the same decision the spawn
  // path makes, so the answer cannot drift from what would happen.
  it("previews the placement of an existing project", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-preview-"));
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        createDir: true,
        allowDuplicate: true,
        name: "preview-project",
        cwd,
        placement: "auto",
      },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json();

    const preview = await app.inject({
      method: "GET",
      url: `/api/projects/${id}/placement-preview`,
    });
    expect(preview.statusCode).toBe(200);
    const body = preview.json();
    expect(body.placement).toBe("auto");
    expect(typeof body.hostId).toBe("string");
    expect(body.reason.length).toBeGreaterThan(0);
    // The comparison table rides along, so a UI can show WHY rather than
    // just the winner.
    expect(Array.isArray(body.considered)).toBe(true);
    expect(body.fellBack).toBe(false);

    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("excludes a host without the CLI of the previewed launch command (#2240)", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-preview-cli-"));
    const host = await seedHostResponse(app, {
      name: "no-claude",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const hostId = host.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(hostId);
    app.hostCapacityTracker?.record(hostId, {
      platform: "linux",
      logicalCores: 8,
      loadAverage1m: 0,
      memory: { totalBytes: 1000, freeBytes: 500 },
      sessions: { tracked: 0, alive: 0 },
    });
    app.hostAgentTracker?.record(hostId, {
      capabilities: null,
      agents: ["codex"],
      mullionVersion: null,
    });
    // The primary's own list is read on demand (a real login-shell probe).
    app.hostAgentTracker?.record("local", {
      capabilities: null,
      agents: ["claude"],
      mullionVersion: null,
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        name: "preview-cli",
        cwd,
        placement: "auto",
        hostCwds: { [hostId]: "/srv/x" },
      },
    });
    const { id } = created.json();

    const withCommand = await app.inject({
      method: "GET",
      url: `/api/projects/${id}/placement-preview?command=${encodeURIComponent("claude --model opus")}`,
    });
    expect(withCommand.json().excluded).toContainEqual({
      hostId,
      reason: "no claude CLI on this host",
    });
    const withShell = await app.inject({
      method: "GET",
      url: `/api/projects/${id}/placement-preview?command=bash`,
    });
    expect(withShell.json().excluded.map((e: { hostId: string }) => e.hostId)).not.toContain(
      hostId,
    );

    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("previews a PINNED project as pinned, without scoring anything", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-preview-"));
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { createDir: true, allowDuplicate: true, name: "pinned-preview", cwd },
    });
    const { id } = created.json();

    const preview = await app.inject({
      method: "GET",
      url: `/api/projects/${id}/placement-preview`,
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().placement).toBe("pinned");
    expect(preview.json().hostId).toBe("local");
    expect(preview.json().considered).toEqual([]);

    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("answers about the mode ASKED about, not the one the project is stored as", async () => {
    // The question a UI asks is "what would happen if this project were
    // AUTO?" — which is usually NOT the stored mode (turning the mode on is
    // the point of the control). Without the override the answer would be
    // about the stored mode: the opposite of what the user is asking.
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-preview-"));
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { createDir: true, allowDuplicate: true, name: "mode-override", cwd },
    });
    const { id } = created.json();

    const stored = await app.inject({
      method: "GET",
      url: `/api/projects/${id}/placement-preview`,
    });
    expect(stored.json().placement).toBe("pinned");

    const asked = await app.inject({
      method: "GET",
      url: `/api/projects/${id}/placement-preview?placement=auto`,
    });
    expect(asked.statusCode).toBe(200);
    expect(asked.json().placement).toBe("auto");
    // The auto answer is a SCORED one — the considered table is populated,
    // where the pinned answer scores nothing.
    expect(Array.isArray(asked.json().considered)).toBe(true);
    expect(asked.json().considered.length).toBeGreaterThan(0);

    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("rejects a GET preview for a mode outside the shared vocabulary", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-preview-"));
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { createDir: true, allowDuplicate: true, name: "bad-mode-preview", cwd },
    });
    const { id } = created.json();

    const res = await app.inject({
      method: "GET",
      url: `/api/projects/${id}/placement-preview?placement=whatever`,
    });
    expect(res.statusCode).toBe(400);

    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("404s a preview for a project that does not exist", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/api/projects/999999/placement-preview" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("previews a project that does not exist YET (the create modal's question)", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/projects/placement-preview",
      payload: { hostId: "local", placement: "auto" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().placement).toBe("auto");
    expect(typeof res.json().hostId).toBe("string");
    await app.close();
  });

  it("404s a preview for a host that is not registered", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/projects/placement-preview",
      payload: { hostId: "no-such-host", placement: "auto" },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("rejects a POST preview for a mode outside the shared vocabulary", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/projects/placement-preview",
      payload: { hostId: "local", placement: "whatever" },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});
