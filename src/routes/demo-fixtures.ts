import type { FastifyInstance } from "fastify";
import {
  attachDemoFailedSetup,
  attachDemoLimitedReviewer,
  DEMO_SIMULATORS,
  insertDemoDevices,
  insertDemoRemoteHost,
  insertDemoTasks,
  TASK_STATUSES,
} from "../services/demo-fixtures.js";
import { AUTO_APPROVE_HOLD_REASONS } from "../shared/types.js";
import { getProjectRow } from "../services/session-host.js";
import { addHtmlItem } from "../services/session-html-items.js";
import { DEMO_HTML_ITEM } from "../services/demo-html-item.js";
import { insertDemoStats } from "../services/demo-stats-fixtures.js";

// Demo-only fixture routes. The demo instance (scripts/demo/) needs tasks in
// states the REST API refuses to create — POST /api/tasks only makes
// backlog/ready (LOCAL_CREATABLE_STATUSES, routes/tasks.ts), everything else
// comes from the claim → review → approve lifecycle, which needs real agents.
// This inserts rows directly, the way the route tests do, so the board, the
// right-sidebar Tasks tab and the PR/issue origin markers can be seen with
// data.
//
// Registered ONLY when MULLION_DEMO is true (set by scripts/demo/instance.mjs,
// never in a real deployment): without the flag the route does not exist and
// answers 404. The writable columns are an explicit allow-list — a fixture
// can describe a task's state but cannot touch anything else.

const TIMESTAMP_COLUMNS = [
  "claimedAt",
  "queuedAt",
  "startedAt",
  "reviewingAt",
  "completedAt",
  "doNextAt",
  "mergedAt",
  "endedSupersededAt",
  "mergeRequestedAt",
  "archivedAt",
  "lastReviewVerdictAt",
  "lastNudgedAt",
  "connectionRetryAt",
  // Set when the machine has stopped (needs-human banner and CI-hold card).
  "autoReturnCapAnnouncedAt",
  // Fresh, so the watcher does not re-read a seeded `blockedBy` from the fake GitHub.
  "blockedByCheckedAt",
] as const;

const TEXT_COLUMNS = [
  "body",
  "htmlUrl",
  "branchName",
  "agent",
  "reviewAgent",
  "prUrl",
  "prTitle",
  "failureReason",
  "mergeError",
  "mergeBlockedThreads",
  "releaseError",
  "reviewFindings",
  "lastReviewVerdict",
  "providerSwitch",
  "needsHumanReason",
  // The note behind the two CI-hold reasons (check names and the worker's reason).
  "ciHoldNote",
  // Why a reviewing task is not pushed yet.
  "aheadHoldNote",
  // What the red check's log said (timeout / infrastructure) and the sentence for the card.
  "ciFailureKind",
  "ciFailureCause",
  // Together with ciFailureKind, these drive `ciRerun` ("offered" vs "requested")
  // on the task detail view's "Re-run failed jobs" button.
  "lastReviewedHeadSha",
  "ciManualRerunHeadSha",
  "headDivergence",
  // What blocks the PR, as task-pr-blocked.ts writes it (tasks-pr-blocked scene).
  "prBlockedNote",
  // The held workflow change: JSON `{ sha, files }`, as task-workflow-gate.ts
  // writes it. Lets a scene show the sidebar's approval panel (#3108).
  "workflowChange",
  // A run id and the id its findings were ingested from: equal means "the
  // current review has landed", which is what makes an approving verdict
  // read as awaiting approval (task-approval-state.ts) without a session.
  "reviewRunId",
  "reviewRunIngestedId",
  "autoApproveHold",
  // JSON array of open blockers, as task-dependencies.ts writes it.
  "blockedBy",
  // The epic a task belongs to and a chosen host, for a board card
  // (fold-tasks-board-cards and tasks-epic-next scenes).
  "parentIssueRepo",
  "parentIssueTitle",
  "hostOverride",
] as const;

const BOOLEAN_COLUMNS = ["lastReviewUnfinished", "mergeWaiting", "resumeQueued"] as const;

const INTEGER_COLUMNS = [
  // The issue a `ci-unfixable` park waits on (the card reads "Waiting for #N").
  "ciBlockerIssue",
  "issueNumber",
  "parentIssueNumber",
  "prNumber",
  "supersededByPrNumber",
  "supersededLeftoverFiles",
  "autoReturnRounds",
  "boardOrder",
  "nudgeCount",
  "connectionRetryCount",
  // Above zero for `blockedBy` to count (dependencyGate).
  "dependencyCount",
] as const;

const taskFixtureProps = {
  title: { type: "string", minLength: 1 },
  status: { type: "string", enum: [...TASK_STATUSES] },
  ...Object.fromEntries(TEXT_COLUMNS.map((c) => [c, { type: ["string", "null"] }])),
  // An enum column (db/schema.ts), so a typo is a 400, not a silently bad row.
  needsHumanReason: {
    enum: [
      "cap",
      "no-progress",
      "finding-persisted",
      "rebase-exhausted",
      "blocked-threads",
      "review-post-failed",
      "pr-closed",
      "review-comments-incomplete",
      "workflow-merge",
      "merge-check-cancelled",
      "ci-unfixable",
      "ci-still-red",
      "ci-cancelled",
      "code-scanning-alerts",
      "review-inconclusive",
      "rate-limited",
      "review-return-failed",
      "off-branch",
      null,
    ],
  },
  autoApproveHold: { enum: [...AUTO_APPROVE_HOLD_REASONS, null] },
  prBlockedKind: { enum: ["checks", "code-scanning", "conflict", "threads", null] },
  ...Object.fromEntries(INTEGER_COLUMNS.map((c) => [c, { type: ["integer", "null"] }])),
  ...Object.fromEntries(BOOLEAN_COLUMNS.map((c) => [c, { type: ["boolean", "null"] }])),
  // ISO-8601 strings; the route turns them into Dates.
  ...Object.fromEntries(
    TIMESTAMP_COLUMNS.map((c) => [c, { type: ["string", "null"], format: "date-time" }]),
  ),
} as const;

const createTasksSchema = {
  body: {
    type: "object",
    required: ["projectId", "tasks"],
    additionalProperties: false,
    properties: {
      projectId: { type: "integer" },
      tasks: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: {
          type: "object",
          required: ["title", "status"],
          additionalProperties: false,
          properties: taskFixtureProps,
        },
      },
    },
  },
} as const;

type FixtureTask = Record<string, string | number | boolean | null> & {
  title: string;
  status: string;
};

export async function demoFixturesRoute(app: FastifyInstance): Promise<void> {
  if (!app.config.MULLION_DEMO) return;

  app.post<{ Body: { projectId: number; tasks: FixtureTask[] } }>(
    "/api/demo/fixtures/tasks",
    { schema: createTasksSchema },
    async (request, reply) => {
      const { projectId, tasks: fixtures } = request.body;
      const project = getProjectRow(app, projectId);
      if (!project) return reply.notFound(`project ${projectId} not found`);

      // All or nothing: a throw on fixture N (e.g. the unique
      // (project_id, issue_number) index) must not leave 1..N-1 behind.
      const created = insertDemoTasks(
        app,
        fixtures.map((fixture) => {
          const values: Record<string, unknown> = {
            projectId,
            title: fixture.title,
            status: fixture.status,
          };
          // Only the listed columns are ever copied, whatever else got through.
          for (const column of [...TEXT_COLUMNS, ...BOOLEAN_COLUMNS, ...INTEGER_COLUMNS]) {
            if (fixture[column] !== undefined) values[column] = fixture[column];
          }
          if (fixture.prBlockedKind !== undefined) values.prBlockedKind = fixture.prBlockedKind;
          for (const column of TIMESTAMP_COLUMNS) {
            const raw = fixture[column];
            if (raw !== undefined) values[column] = raw === null ? null : new Date(raw as string);
          }
          return values;
        }),
      );
      return reply.code(201).send({ tasks: created });
    },
  );

  // A task's worker session with a failed setup run, for the
  // "tasks-setup-failed" scene. Fixed status: the body only names the rows.
  app.post<{ Body: { taskId: number; sessionId: number } }>(
    "/api/demo/fixtures/setup-failed",
    {
      schema: {
        body: {
          type: "object",
          required: ["taskId", "sessionId"],
          additionalProperties: false,
          properties: {
            taskId: { type: "integer", minimum: 1 },
            sessionId: { type: "integer", minimum: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const { taskId, sessionId } = request.body;
      if (!attachDemoFailedSetup(app, taskId, sessionId)) {
        return reply.notFound("task or session not found");
      }
      return reply.code(204).send();
    },
  );

  // A review held at the reviewer's usage limit, for the
  // "tasks-reviewer-limited" scene.
  app.post<{ Body: { taskId: number; resetAt: string } }>(
    "/api/demo/fixtures/reviewer-limited",
    {
      schema: {
        body: {
          type: "object",
          required: ["taskId", "resetAt"],
          additionalProperties: false,
          properties: {
            taskId: { type: "integer", minimum: 1 },
            resetAt: { type: "string", format: "date-time" },
          },
        },
      },
    },
    async (request, reply) => {
      const { taskId, resetAt } = request.body;
      if (!attachDemoLimitedReviewer(app, taskId, new Date(resetAt))) {
        return reply.notFound("task not found");
      }
      return reply.code(204).send();
    },
  );

  // Merged tasks with sessions and token usage, for the stats page. Fixed
  // content: the body only names the project.
  app.post<{ Body: { projectId: number } }>(
    "/api/demo/fixtures/stats",
    {
      schema: {
        body: {
          type: "object",
          required: ["projectId"],
          additionalProperties: false,
          properties: { projectId: { type: "integer", minimum: 1 } },
        },
      },
    },
    async (request, reply) => {
      const { projectId } = request.body;
      if (!getProjectRow(app, projectId)) return reply.notFound(`project ${projectId} not found`);
      return reply.code(201).send({ tasks: insertDemoStats(app, projectId, Date.now()) });
    },
  );

  // Settings → Devices rows (an Android emulator, a physical phone, an iOS
  // Simulator). Fixed: the body names nothing, so a request cannot choose
  // columns. The simulator row's UDID is one of DEMO_SIMULATORS.
  app.post("/api/demo/fixtures/devices", async (_request, reply) => {
    const createdAt = new Date("2026-09-20T09:00:00Z");
    const [sim] = DEMO_SIMULATORS;
    const created = insertDemoDevices(app, [
      {
        name: "Pixel 8 emulator",
        platform: "android",
        kind: "emulator",
        avdName: "Pixel_8_API_35",
        port: 5554,
        createdAt,
      },
      {
        name: "Pixel 7 (desk)",
        platform: "android",
        kind: "physical",
        serial: "192.168.1.42:37215",
        createdAt,
      },
      { name: sim.name, platform: "ios", kind: "emulator", udid: sim.udid, createdAt },
    ]);
    return reply.code(201).send({ devices: created });
  });

  // A second, never-connected execution host ("mac-mini"), so the multi-host
  // UI renders. Fixed, like the devices: the body names nothing. Nothing is
  // reconfigured or probed — a host is reached only over the channel it
  // dials itself, and this one never dials.
  app.post("/api/demo/fixtures/hosts", async (_request, reply) => {
    const host = insertDemoRemoteHost(app);
    // #4883 — codex is behind the demo's fixed latest version, so the host row
    // shows the update warning. claude is listed without a version.
    app.hostAgentTracker?.record(host.id, {
      clis: ["claude", "codex"].map((bin) => ({
        id: bin,
        title: bin,
        command: bin,
        kind: "agent",
        available: true,
        path: `/usr/local/bin/${bin}`,
        ...(bin === "codex" && { version: "0.170.0" }),
        emits: [],
      })),
      capabilities: null,
      mullionVersion: null,
    });
    return reply.code(201).send({ host: { id: host.id, name: host.name } });
  });

  // One `show_html` item (a static SVG chart) for a session, so the
  // "html-pane" scene has something to open. Fixed content: the body only
  // names the session.
  app.post<{ Body: { sessionId: number } }>(
    "/api/demo/fixtures/html-item",
    {
      schema: {
        body: {
          type: "object",
          required: ["sessionId"],
          additionalProperties: false,
          properties: { sessionId: { type: "integer", minimum: 1 } },
        },
      },
    },
    async (request, reply) => {
      const item = await addHtmlItem(
        app.pty.sessionsDir,
        String(request.body.sessionId),
        DEMO_HTML_ITEM,
      );
      return reply.code(201).send({ item });
    },
  );
}
