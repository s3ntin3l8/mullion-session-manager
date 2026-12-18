import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  agentAuth,
  waitUntil,
} from "../helpers/internal-routes.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const ptyHarness = createInternalPtyHarness();
const childProcessHarness = createInternalChildProcessHarness();
const bundleSyncHarness = createBundleSyncHarness();

vi.mock("node-pty", () => ptyHarness.mockModule());
vi.mock("node:child_process", async (importOriginal) =>
  childProcessHarness.mockModule(await importOriginal()),
);
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncHarness.mockModule());
const { buildApp } = await import("../../src/app.js");
const { clearAgentsCacheForTests } = await import("../../src/services/agent-detect.js");

const { fakePtyChildren } = ptyHarness;

// Issue #3996 — GET /internal/sessions/:id/subagents/:agentId/transcript.
describe("internal route: a subagent's transcript", () => {
  const env = createInternalAgentEnv();
  beforeAll(() => env.setup());
  afterAll(() => env.teardown());
  beforeEach(() => {
    ptyHarness.reset();
    childProcessHarness.reset();
    bundleSyncHarness.reset();
    clearAgentsCacheForTests();
  });

  const line = (text: string) =>
    `${JSON.stringify({ type: "user", message: { content: text } })}\n`;

  it("serves a reported file, and never outside the project roots or through a symlink", async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-claude-cfg-"));
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      const project = path.join(configDir, "projects", "-tmp");
      fs.mkdirSync(project, { recursive: true });
      const good = path.join(project, "agent-good.jsonl");
      fs.writeFileSync(good, line("subagent says hi"));
      const outside = path.join(configDir, "secret.jsonl");
      fs.writeFileSync(outside, line("a secret"));
      const otherProject = path.join(configDir, "projects", "-elsewhere");
      fs.mkdirSync(otherProject, { recursive: true });
      const other = path.join(otherProject, "agent-other.jsonl");
      fs.writeFileSync(other, line("another project"));
      const link = path.join(project, "agent-link.jsonl");
      fs.symlinkSync(outside, link);

      const app = await buildApp();
      const before = fakePtyChildren.length;
      for (const id of ["701", "702"]) {
        await app.inject({
          method: "POST",
          url: "/internal/sessions",
          headers: agentAuth(app),
          payload: { id, cwd: "/tmp", command: "claude", cols: 80, rows: 24 },
        });
      }
      await waitUntil(() => fakePtyChildren.length >= before + 2);
      const read = async (id: string, agent: string) =>
        (
          await app.inject({
            method: "GET",
            url: `/internal/sessions/${id}/subagents/${agent}/transcript`,
            headers: agentAuth(app),
          })
        ).json();
      const subagent = (id: string, agentId: string, transcriptPath?: string) => {
        app.pty.emitHookEvent(id, { kind: "subagent", state: "started", agentId });
        app.pty.emitHookEvent(id, {
          kind: "subagent",
          state: "finished",
          agentId,
          ...(transcriptPath ? { transcriptPath } : {}),
        });
      };

      subagent("701", "good", good);
      subagent("701", "none");
      subagent("701", "forged", outside);
      subagent("701", "cross", other);
      subagent("701", "link", link);

      expect(await read("701", "good")).toMatchObject({
        ok: true,
        entries: [{ role: "user", text: "subagent says hi" }],
        more: false,
      });
      expect(await read("701", "unknown")).toMatchObject({ ok: false, status: 404 });
      expect(await read("701", "none")).toMatchObject({ ok: false, status: 404 });
      for (const agent of ["forged", "cross", "link"]) {
        expect(await read("701", agent)).toMatchObject({ ok: false, status: 404 });
      }
      // One session cannot read another session's subagent.
      expect(await read("702", "good")).toMatchObject({ ok: false, status: 404 });
      expect(await read("never-spawned", "good")).toMatchObject({ ok: false, status: 404 });

      // The client-facing info says a transcript exists, never where.
      const info = JSON.stringify(app.pty.get("701")!.toInfo());
      expect(info).toContain('"hasTranscript":true');
      expect(info).toContain('"hasTranscript":false');
      expect(info).not.toContain("agent-good");
      expect(info).not.toContain("transcriptPath");
      await app.close();
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("says a shell session has no subagent transcripts", async () => {
    const app = await buildApp();
    const before = fakePtyChildren.length;
    await app.inject({
      method: "POST",
      url: "/internal/sessions",
      headers: agentAuth(app),
      payload: { id: "703", cwd: "/tmp", command: "bash", cols: 80, rows: 24 },
    });
    await waitUntil(() => fakePtyChildren.length > before);
    const res = await app.inject({
      method: "GET",
      url: "/internal/sessions/703/subagents/a/transcript?limit=501",
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(400);
    const ok = await app.inject({
      method: "GET",
      url: "/internal/sessions/703/subagents/a/transcript",
      headers: agentAuth(app),
    });
    expect(ok.json()).toMatchObject({ ok: false, status: 501 });
    await app.close();
  });
});
