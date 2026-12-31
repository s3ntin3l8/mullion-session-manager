// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" (e.g. the `node:child_process` import a
// few lines down) — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  createProject,
  createSession,
  lastSystemdRun,
  mockSpawnModule,
  opencodeTransferMock,
  setupSessionsRouteLifecycle,
} from "../helpers/sessions-routes.js";
import { GET, PATCH } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { describe, expect, it, vi } from "vitest";
import { spawn as spawnChildProcess } from "node:child_process";
import { eq } from "drizzle-orm";
import { sessions } from "../../src/db/schema.js";
// Session creation spawns real OS processes (systemd-run, dtach) via
// PtyManager — faked here the same way as test/helpers/pty-manager-harness.ts,
// so these files exercise the route/DB layer without depending on a real
// systemd --user session existing in CI. See that file for why.
//
// Each spawned fake PTY's onData listener array is captured here (not just
// created and discarded) so a scrollback-identity test can push real,
// distinguishable output through a specific session's PTY after the fact —
// see the "returns the base64-encoded scrollback buffer" test in test/routes/sessions-read.test.ts.
// `ptyMock.spawnedPtys[n].emitData(...)` (mock-pty.ts's listener-capturing
// variant) replaces the pre-split file's hand-rolled `fakePtyListeners` array.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));

// Issue #1733 — the agent's own argv reaches the dtach MASTER's spawn (the
// child_process one), not the attach client's node-pty spawn, so the mock's
// calls have to be reachable from the test.
vi.mock("node:child_process", async (importOriginal) => mockSpawnModule(await importOriginal()));

// Issue #271 follow-up — the opencode session transfer's own subprocess
// calls would otherwise hang; see mockSpawnModule's and opencodeTransferMock's
// doc comments in test/helpers/sessions-routes.ts.
vi.mock("../../src/services/opencode-session-transfer.js", () => opencodeTransferMock());

// This suite's own database, reset between tests — no test in this file can
// see another's rows, and no mock state leaks from one test into the next
// (see test/helpers/sessions-routes.ts).
setupSessionsRouteLifecycle("model");

async function setup() {
  const app = await buildTestApp();
  return { app, projectId: await createProject(app) };
}

describe("sessions route: explicit model validation", () => {
  // Issue #1423 — an explicit, caller-supplied model/smallModel used to
  // reach argv (for claude-code/codex/agy) or OPENCODE_CONFIG_CONTENT (for
  // opencode) with no validation at all — only shell-quoted. This is
  // reachable from spawn_child_session (MCP) and the control socket, not
  // just this REST route directly.
  describe("explicit model validation (issue #1423)", () => {
    it("accepts a valid opusplan model for Claude Code and lands it as --model in argv", async () => {
      const { app, projectId } = await setup();

      const res = await createSession(app, projectId, { command: "claude", model: "opusplan" });

      expect(res.json().model).toBe("opusplan");

      const { args } = lastSystemdRun(spawnChildProcess);
      expect(args?.at(-1)).toContain("--model 'opusplan'");
    });

    for (const { title, body } of [
      {
        title: "rejects a flag-injection attempt as an explicit model for a Claude Code command",
        body: { command: "claude", model: "--dangerously-skip-permissions" },
      },
      {
        title: "rejects an invalid explicit model for a Codex command",
        body: { command: "codex", model: "a b" },
      },
      {
        title: "rejects an opencode model that isn't provider/model-shaped",
        body: { command: "opencode", model: "sonnet" },
      },
      {
        title:
          "rejects an opencode smallModel that is provider/model-shaped but still shell-hostile",
        body: { command: "opencode", smallModel: "-x/$(y)" },
      },
    ])
      it(title, async () => {
        const { app, projectId } = await setup();
        const res = await createSession(app, projectId, body);
        expect(res.statusCode).toBe(400);
        expect(res.json().message).toMatch(/model/i);
        // No session row was created for the rejected request.
        expect((await GET(app, `/api/sessions?projectId=${projectId}`)).json()).toEqual([]);
      });

    it("keeps a valid smallModel for a Claude Code command and rejects an unsafe one", async () => {
      const { app, projectId } = await setup();
      const claude = (body: Record<string, string>) =>
        createSession(app, projectId, { command: "claude", ...body });

      const ok = await claude({ model: "sonnet", smallModel: "claude-haiku-5-5" });
      expect(ok.json()).toMatchObject({ model: "sonnet", smallModel: "claude-haiku-5-5" });

      expect((await claude({ smallModel: "-x/$(y)" })).statusCode).toBe(400);

      // Issue #2032 — an alias would be exported as ANTHROPIC_DEFAULT_HAIKU_MODEL,
      // which the `haiku` alias itself resolves to, so it is rejected outright…
      const alias = await claude({ smallModel: "haiku" });
      expect(alias.statusCode).toBe(400);
      expect(alias.json().message).toContain("full model id");
      // …while the same alias is still fine as the main model.
      expect((await claude({ model: "haiku" })).statusCode).toBe(201);
    });

    it("drops a model a command has no setting for, without rejecting it", async () => {
      const { app, projectId } = await setup();
      const sent = { model: "gpt-5", smallModel: "irrelevant here" };
      const bash = await createSession(app, projectId, sent);
      const codex = await createSession(app, projectId, { command: "codex", ...sent });
      expect(bash.json()).toMatchObject({ model: null, smallModel: null });
      expect(codex.json()).toMatchObject({ model: "gpt-5", smallModel: null });
    });

    it("resolves a tier a parent spawns a child with, for the child's CLI", async () => {
      const { app, projectId } = await setup();
      await PATCH(app, "/api/settings", { models: { tiers: { opencode: { high: "or/big" } } } });
      const parent = await createSession(app, projectId, { command: "bash" });
      const spawn = { command: "opencode", parentSessionId: parent.json().id, model: "High" };
      expect((await createSession(app, projectId, spawn)).json().model).toBe("or/big");
    });

    it("falls through to the settings tiers when a parent's stored opencode models are invalid", async () => {
      const { app, projectId } = await setup();
      const opencode = (body: object) =>
        createSession(app, projectId, { command: "opencode", ...body });
      const parentId = (await opencode({})).json().id as number;
      // As an older build could have written it: straight to the DB, unchecked.
      const bad = { model: "-x/$(y)", smallModel: "sonnet" };
      app.db.update(sessions).set(bad).where(eq(sessions.id, parentId)).run();
      const tiers = { medium: "openrouter/minimax-m3", low: "opencode-go/cheap" };
      await PATCH(app, "/api/settings", { models: { tiers: { opencode: tiers } } });
      const res = await opencode({ parentSessionId: parentId });

      expect(res.json()).toMatchObject({ model: tiers.medium, smallModel: tiers.low });
    });
  });
});
