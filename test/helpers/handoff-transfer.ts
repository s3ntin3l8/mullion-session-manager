// A targeted-handoff fixture shared by the handoff route's and the recovery
// service's suites: two real repositories behind mocked host backends. Each
// suite mocks node-pty and node:child_process itself.
import { setHostCwds } from "./project-checkouts.js";
import { vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { buildApp } from "../../src/app.js";
import { hosts, projects, sessionHandoffs, sessions } from "../../src/db/schema.js";
import { gitEnv } from "../../src/services/git-env.js";
import * as sessionBackend from "../../src/services/session-backend.js";
import type { SessionBackend } from "../../src/services/session-backend.js";
import type { TranscriptEntry } from "../../src/services/session-transcript.js";
import { localProtocolInfo } from "../../src/shared/agent-protocol.js";
import { seedHost } from "./hosts.js";
import { detectedClis } from "./detected-clis.js";

export type App = Awaited<ReturnType<typeof buildApp>>;

const transferRoots: string[] = [];
export function removeTransferRoots(): void {
  for (const root of transferRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}

export function entry(
  seq: number,
  role: TranscriptEntry["role"],
  text: string,
  truncated?: true,
): TranscriptEntry {
  return { seq, role, text, ts: null, ...(truncated ? { truncated } : {}) };
}

export async function seedProjectAndSource(
  app: App,
  opts: { hostId?: string; command?: string; cwd?: string } = {},
) {
  const hostId = opts.hostId ?? "local";
  if (hostId !== "local") {
    app.db
      .insert(hosts)
      .values({ id: hostId, name: hostId, role: "worker", approvedAt: new Date() })
      .onConflictDoNothing()
      .run();
  }
  const [project] = app.db
    .insert(projects)
    .values({ name: "p", cwd: "/tmp/proj", hostId })
    .returning()
    .all();
  const [source] = app.db
    .insert(sessions)
    .values({
      projectId: project.id,
      hostId,
      cwd: opts.cwd ?? "/tmp/proj",
      command: opts.command ?? "claude",
      status: "active",
    })
    .returning()
    .all();
  return { project, source };
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" }).trim();
}

export async function setupTransfer(remoteSource = false) {
  const app = await buildApp();
  // The file shares one database: earlier cases' unsettled records go.
  app.db.delete(sessionHandoffs).run();
  const { id: remoteId } = await seedHost(app, { name: "Remote", token: "test" });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-transfer-"));
  transferRoots.push(root);
  const sourceCwd = path.join(root, "source");
  const targetCwd = path.join(root, "target");
  fs.mkdirSync(sourceCwd);
  git(sourceCwd, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(sourceCwd, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(sourceCwd, "tracked"), "committed");
  git(sourceCwd, "add", ".");
  git(sourceCwd, "commit", "-qm", "base");
  git(root, "clone", "-q", sourceCwd, targetCwd);
  fs.writeFileSync(path.join(sourceCwd, "tracked"), "dirty");
  fs.writeFileSync(path.join(sourceCwd, "untracked"), "new file");
  fs.writeFileSync(path.join(sourceCwd, ".env"), "ignored");

  const sourceHostId = remoteSource ? remoteId : "local";
  const targetHostId = remoteSource ? "local" : remoteId;
  app.hostHeartbeatTracker?.recordSuccess(remoteId);
  app.hostCapacityTracker?.record(remoteId, {
    platform: "linux",
    logicalCores: 4,
    loadAverage1m: 0.1,
    memory: { totalBytes: 1024, freeBytes: 512 },
    sessions: { tracked: 0, alive: 0 },
  });
  const agent = {
    clis: detectedClis(["claude", "codex"]),
    capabilities: [],
    mullionVersion: null,
    protocol: { ...localProtocolInfo(), legacy: false },
  };
  app.hostAgentTracker?.record(remoteId, agent);
  app.hostAgentTracker?.record("local", agent);

  const { project, source } = await seedProjectAndSource(app, {
    hostId: sourceHostId,
    cwd: sourceCwd,
  });
  app.db.update(projects).set({ cwd: sourceCwd }).where(eq(projects.id, project.id)).run();
  setHostCwds(app, project.id, { [targetHostId]: targetCwd });

  // Both ends run the real Git operations against separate temporary repos.
  // Mock the transport and PTY launch at the backend boundary.
  const local = sessionBackend.resolveBackend(app, "local");
  const sourceBackend = {
    exportWorktreeState: vi.fn(local.exportWorktreeState.bind(local)),
    terminate: vi.fn(),
    getTranscript: vi.fn().mockResolvedValue({
      ok: true,
      entries: [entry(1, "user", "Continue this work")],
      nextSeq: 1,
      more: false,
      file: "transcript",
    }),
  };
  const targetBackend = {
    importWorktreeState: vi.fn(local.importWorktreeState.bind(local)),
    listWorktrees: vi.fn(local.listWorktrees.bind(local)),
    removeWorktree: vi.fn(local.removeWorktree.bind(local)),
    removeWorktreeIfClean: vi.fn(local.removeWorktreeIfClean.bind(local)),
    deleteBranch: vi.fn(local.deleteBranch.bind(local)),
    terminate: vi.fn().mockResolvedValue(undefined),
    spawn: vi.fn<SessionBackend["spawn"]>().mockResolvedValue({ initialPromptApplied: true }),
    stashSeed: vi.fn().mockResolvedValue(undefined),
    liveStatus: vi.fn().mockResolvedValue({}),
    liveness: vi.fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, "dead"]))),
  };
  vi.spyOn(sessionBackend, "resolveBackend").mockImplementation(
    (_app, hostId) =>
      (hostId === sourceHostId ? sourceBackend : targetBackend) as unknown as typeof local,
  );

  const handoff = (override = {}) =>
    app.inject({
      method: "POST",
      url: `/api/sessions/${source.id}/handoff`,
      payload: { command: "claude", mode: "continue", targetHostId, ...override },
    });
  const projectSessions = () =>
    app.db.select().from(sessions).where(eq(sessions.projectId, project.id)).all();
  return {
    app,
    project,
    source,
    sourceHostId,
    sourceCwd,
    targetCwd,
    targetHostId,
    remoteId,
    sourceBackend,
    targetBackend,
    agent,
    handoff,
    projectSessions,
  };
}
