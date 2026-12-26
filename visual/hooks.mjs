// visual-kit hooks for Mullion's demo (https://github.com/s3ntin3l8/visual-kit,
// CONTRACT.md "visual/scenes.json"). This runs inside the visual-kit image and
// reaches the demo over HTTP only; anything that has to happen on the host goes
// through host() -> visual/host-hooks.sh.
//
// The demo holds the scripted agent transcripts behind release files (see
// agentTranscriptScript) so a shot can show one printed into a terminal that is
// already attached and fitted. These hooks are that wait-then-release step,
// ported from the capture script this replaced.
import { checkTerminalGeometry, parseSttySize } from "../scripts/demo/geometry.mjs";
import {
  AUTH_TRANSCRIPT,
  MOBILE_TRANSCRIPT,
  transcriptEnd,
  transcriptEndPattern,
} from "../scripts/demo/seed.mjs";

// Scenes that show a held transcript in a terminal, by the script they open.
const HELD_SCRIPT = {
  dashboard: { script: "fake-agent", lines: AUTH_TRANSCRIPT },
  "git-panel": { script: "fake-agent", lines: AUTH_TRANSCRIPT },
  terminal: { script: "mobile-demo", lines: MOBILE_TRANSCRIPT },
  // Same terminal, rendered with normal motion (see scenes.json).
  "terminal-motion": { script: "mobile-demo", lines: MOBILE_TRANSCRIPT },
};

// The landing loop is set up and released in settle() instead: the loop recorder
// never runs settle() after its steps, and the loop-demo script pauses (leadMs)
// after its release so its first lines print after the recording started.
const LOOP_SCRIPT = { "terminal-stream": "loop-demo" };

// How long a terminal's geometry must hold still, and how long a stray second
// terminal may stay mounted before that is an error rather than a remount.
const SETTLE_MS = 1500;
const EXTRA_TERMINAL_GRACE_MS = 5000;

// The backend's GitHub poller answers 204 until its first pass (~20 s after the
// demo starts), and the Tasks and GitHub views read what it caches. Wait for it
// once, from the first scene's settle() (it needs a loaded page to resolve the
// URL against), instead of letting that scene's steps time out.
let warmed;
function warmUp(page) {
  warmed ??= (async () => {
    const api = (path) => page.request.get(new URL(path, page.url()).href);
    await waitUntil(async () => {
      const projects = await (await api("/api/projects")).json();
      for (const project of projects) {
        if ((await api(`/api/projects/${project.id}/github/prs`)).status() !== 200) return false;
      }
      return projects.length > 0;
    }, "the GitHub poller's first pass");
    // A session's Working/Idle chip turns Idle once it has printed nothing for
    // notifications.idleThresholdSeconds of real time (30 s; the frozen clock
    // does not cover it), so a shot taken right after the demo starts shows
    // chips that a later shot would not. With "workers" the scenes no longer
    // render at a fixed time after the start: wait until no session's state
    // has changed for longer than the threshold, after which only a scene that
    // makes a session print (serial ones) changes them.
    const { notifications } = await waitUntil(
      async () => (await api("/api/settings")).json(),
      "the demo's settings",
    );
    const quietMs = (notifications.idleThresholdSeconds + 5) * 1000;
    let last;
    let since = Date.now();
    await waitUntil(
      async () => {
        const sessions = await (await api("/api/sessions")).json();
        const state = JSON.stringify(sessions.map((s) => [s.id, s.activity]));
        if (state !== last) {
          last = state;
          since = Date.now();
          return false;
        }
        return Date.now() - since >= quietMs;
      },
      "the sessions' Working/Idle state to settle",
      quietMs + 120_000,
    );
  })();
  return warmed;
}

// GET answers stubbed in one scene's page, by scene and exact pathname, for
// states the shared demo cannot be put in without breaking the other scenes
// that read it. visual-kit gives every scene its own browser context and closes
// it afterwards, so nothing needs restoring and a stub behaves the same on both
// sides of a check.
// The demo's "mac-mini" row (src/services/demo-fixtures.ts).
const DEMO_REMOTE_HOST_ID = "5f0c7a2e-3b1d-4c8e-9a6f-2d4b8e1c7a90";
const HANDOFF_AGENTS = [
  { id: "agent:claude", title: "claude", command: "claude", kind: "agent", available: true },
  { id: "agent:codex", title: "codex", command: "codex", kind: "agent", available: true },
];
// The settings-hosts-updating scene (#4351): one host waiting for running
// steps, a second one (not in the demo, so only the page knows it) whose
// finished update lost a session, and a third one whose packages are still
// installing (#4392).
const DEMO_SECOND_HOST_ID = "9b3e1f4a-6c2d-4e8b-8a7f-1c5d9e2b4f61";
const DEMO_THIRD_HOST_ID = "2a7d9c1e-4f8b-4a36-9d52-8e1b3c6f0a74";
function hostUpdateStub(run) {
  return {
    hostVersion: "0.3.0",
    primaryVersion: "0.4.0",
    upToDate: false,
    updatable: true,
    unavailableReason: null,
    unavailableCode: null,
    unavailableRetryAt: null,
    assetUrl: "https://example.invalid/mullion.tgz",
    checksumUrl: "https://example.invalid/mullion.tgz.sha256",
    status: { phase: "idle" },
    run: {
      version: "0.4.0",
      waitingFor: [],
      blocked: false,
      error: null,
      sessionCount: null,
      lost: [],
      unchecked: [],
      ...run,
    },
  };
}

async function stubUpdatingHosts(context) {
  await patchHosts(context, (hosts) => {
    const remote = hosts.find((host) => host.id === DEMO_REMOTE_HOST_ID);
    if (!remote) return hosts;
    const online = { ...remote, health: "online" };
    return [
      ...hosts.filter((host) => host !== remote),
      online,
      { ...online, id: DEMO_SECOND_HOST_ID, name: "build-box" },
      { ...online, id: DEMO_THIRD_HOST_ID, name: "slow-laptop" },
    ];
  });
}

const STUBBED_GETS = {
  "settings-hosts-updating": {
    [`/api/hosts/${DEMO_REMOTE_HOST_ID}/update`]: hostUpdateStub({
      phase: "waiting",
      waitingFor: ["starting task #142", "pushing"],
    }),
    [`/api/hosts/${DEMO_SECOND_HOST_ID}/update`]: {
      ...hostUpdateStub({
        phase: "done",
        sessionCount: 5,
        lost: [{ id: 7, name: "Speed up orders query" }],
      }),
      hostVersion: "0.4.0",
      upToDate: true,
      updatable: false,
    },
    [`/api/hosts/${DEMO_THIRD_HOST_ID}/update`]: {
      ...hostUpdateStub({ phase: "updating", sessionCount: 2 }),
      status: { phase: "installing", elapsedSeconds: 200 },
    },
  },
  // A behind agent whose release lookup hit a GitHub rate limit (#4252). The
  // demo's "mac-mini" never connects, so it has no update status of its own.
  // retryAt is 42 minutes past the scenes' frozen clock.
  "settings-hosts-update-unavailable": {
    [`/api/hosts/${DEMO_REMOTE_HOST_ID}/update`]: {
      hostVersion: "0.3.0",
      primaryVersion: "0.4.0",
      upToDate: false,
      updatable: false,
      unavailableReason:
        "Could not check the primary's own release right now — this is usually transient (a GitHub outage or rate limit); try again shortly.",
      unavailableCode: "github-rate-limited",
      unavailableRetryAt: Date.parse("2026-10-01T09:42:00Z"),
      assetUrl: null,
      checksumUrl: null,
      status: { phase: "idle" },
    },
  },
  // A behind agent whose last self-update failed (#4356).
  "settings-hosts-update-failed": {
    [`/api/hosts/${DEMO_REMOTE_HOST_ID}/update`]: {
      hostVersion: "0.3.0",
      primaryVersion: "0.4.0",
      upToDate: false,
      updatable: true,
      unavailableReason: null,
      assetUrl: null,
      checksumUrl: null,
      status: {
        phase: "failed",
        version: "0.4.0",
        error: "checksum mismatch for the downloaded release asset; nothing was installed",
      },
    },
  },
  "session-handoff": { "/api/agents": HANDOFF_AGENTS },
  "session-handoff-host": { "/api/agents": HANDOFF_AGENTS },
  // A host with no devices. The demo seeds three device rows
  // (scripts/demo/seed.mjs) that the other device scenes need; GET
  // /api/devices is the one request that fills the store's device list
  // (store/slices/devices.ts).
  "devices-empty": { "/api/devices": [] },
  // Two hosts that can both pair a phone, and a third that cannot, in the
  // pairing flow's Host picker (#3763). The demo's own answer has a picker too, but its second host, the
  // seeded remote "mac-mini" (src/services/demo-fixtures.ts), never connects,
  // so it is listed as unreachable and disabled. Here it is reachable, under
  // its real id so the backend still knows it. The primary's name is fixed,
  // not the machine's hostname, so the shot does not depend on where it
  // renders.
  "devices-pair-hosts": {
    "/api/devices/hosts": [
      {
        hostId: "local",
        name: "workstation",
        status: "ok",
        deviceKinds: ["emulator", "physical"],
        platforms: ["android"],
      },
      {
        hostId: "5f0c7a2e-3b1d-4c8e-9a6f-2d4b8e1c7a90",
        name: "mac-mini",
        status: "ok",
        deviceKinds: ["emulator", "physical"],
        platforms: ["android", "ios"],
      },
      // A Windows host cannot pair a phone: disabled, with its few words. Not
      // a registered host, which a stubbed GET does not need.
      {
        hostId: "9b3e1f4a-6c2d-4e8b-8a7f-1c5d9e2b4f60",
        name: "desktop",
        status: "ok",
        deviceKinds: [],
        platforms: [],
        unavailable: {
          android: "Android devices are not supported on Windows hosts yet.",
          androidShort: "not supported on Windows",
        },
      },
    ],
  },
};

// The subagent-transcript scene's fixtures (#3997). A subagent chip needs a
// session whose command is the real `claude` CLI (that is what makes the row
// reachable), which no demo session is, and the conversation lives in a file the
// demo never writes. So the session list gets one subagent on one session, and the
// transcript route answers with a short conversation, in this scene's page only.
const SUBAGENT_SESSION_NAME = "Document the cookie lifetime";
const SUBAGENT_FIXTURE = {
  agentId: "agent-7f3c9a2e",
  agentType: "code-reviewer",
  startedAt: Date.parse("2026-10-01T08:50:00Z"),
  endedAt: Date.parse("2026-10-01T08:56:00Z"),
  summary: "The cookie lifetime is documented; one example is missing.",
  fileChanges: 0,
  toolFailures: 1,
  eventCount: 1,
  hasTranscript: true,
};
const SUBAGENT_TRANSCRIPT = {
  entries: [
    {
      seq: 1,
      role: "user",
      text: "Check the docs on how long the session cookie lives.",
      ts: null,
    },
    { seq: 2, role: "tool", text: "Read src/auth/session.ts", ts: null },
    {
      seq: 3,
      role: "assistant",
      text: "The cookie lasts 14 days and renews on each request.\nThe docs never say what happens at the 14 day mark.",
      ts: null,
    },
  ],
  nextSeq: 3,
  more: true,
  file: "demo",
};

async function stubSubagentTranscript(context) {
  await context.route(
    (url) => url.pathname === "/api/sessions",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const sessions = await response.json();
      for (const session of sessions) {
        if (session.name !== SUBAGENT_SESSION_NAME) continue;
        session.hookEmits = [...new Set([...(session.hookEmits ?? []), "subagent"])];
        session.subagents = [SUBAGENT_FIXTURE];
      }
      return route.fulfill({ response, json: sessions });
    },
  );
  await context.route(
    (url) => /^\/api\/sessions\/\d+\/subagents\/[^/]+\/transcript$/.test(url.pathname),
    (route) => route.fulfill({ json: SUBAGENT_TRANSCRIPT }),
  );
}

const QUEUED_PROMPTS_STUB = {
  messages: [
    {
      id: "demo-q1",
      source: "human",
      text: "After the refactor finishes, run the targeted test suite and summarize any failures.",
      status: "queued",
      createdAt: Date.parse("2026-10-01T08:55:00Z"),
      expiresAt: Date.parse("2026-10-02T08:55:00Z"),
    },
    {
      id: "demo-q2",
      source: "system",
      text: "CI passed on PR #142 — ready for a final check.",
      status: "queued",
      createdAt: Date.parse("2026-10-01T08:56:00Z"),
      expiresAt: Date.parse("2026-10-02T08:56:00Z"),
      notBefore: Date.parse("2026-10-01T09:15:00Z"),
    },
    {
      id: "demo-q3",
      source: "human",
      text: "Double-check the migration rollback path.",
      status: "refused",
      reason: "Session exited before the prompt could be delivered",
      createdAt: Date.parse("2026-10-01T08:30:00Z"),
      expiresAt: Date.parse("2026-10-02T08:30:00Z"),
      finishedAt: Date.parse("2026-10-01T08:35:00Z"),
    },
  ],
};

async function stubQueuedPrompts(context) {
  await context.route(
    (url) => url.pathname === "/api/sessions",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      let response;
      let sessions;
      try {
        response = await route.fetch();
        sessions = await response.json();
      } catch {
        // The context can close while a background /api/sessions poll is in flight.
        return route.abort().catch(() => {});
      }
      const patched = sessions.map((s) =>
        typeof s.command === "string" &&
        (s.command.includes("fake-agent.sh") || s.command.includes("mobile-demo.sh"))
          ? {
              ...s,
              hookEmits: ["stop", "notification", "session_start"],
              canQueuePrompts: true,
            }
          : s,
      );
      return route.fulfill({ response, json: patched }).catch(() => {});
    },
  );
  await context.route(
    (url) => /^\/api\/sessions\/\d+\/queued-prompts$/.test(url.pathname),
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ json: QUEUED_PROMPTS_STUB }).catch(() => {})
        : route.fallback(),
  );
}

// The tasks-detail scene's parked CI-timeout task (#4093, #4103). Putting it
// in the shared demo seed would raise the needs-you count in every other scene,
// so create it through the real fixture route (exercising demo-fixtures.ts's
// allow-list on both base and head), read the backend-computed row back from
// GET /api/tasks, remove the row immediately from the shared DB, and append it
// to GET /api/tasks inside this scene's browser context only.
const TASKS_DETAIL_CI_TIMEOUT_TITLE = "Cache the session lookup (CI timeout)";

// A task without a GitHub issue is shown as "Task #<database id>", and the id
// of this row differs from capture to capture (each one creates and deletes it
// in the shared DB), which made the scene "change" with no change in the code
// (#4291). The browser gets this id instead. No demo task or issue uses it, and
// since the real row is already deleted, the page's requests for this task find
// nothing under either id.
//
// The other issue-less demo tasks also show their ids (tasks-tab, tasks-queued,
// tablet-tasks-list), as do the task chips in the Git and GitHub views. Those
// need no pin: scripts/demo/seed.mjs inserts them once, in a fixed order, into
// a fresh database, so every demo instance gives them the same ids, and
// visual-kit renders the base with the head's seed (baseHarness).
const TASKS_DETAIL_CI_TIMEOUT_ID = 900;

// The same task's rounds (the Rounds section, #4177). Its row is deleted right
// after it is read, so the usage is answered here; no session of these exists.
const usageRound = (sessionId, roundReason, role, startedAt, endedAt, tokens) => ({
  sessionId,
  taskId: TASKS_DETAIL_CI_TIMEOUT_ID,
  role,
  roundReason,
  agent: "claude",
  model: "claude-sonnet-5",
  inputTokens: tokens?.[0] ?? 0,
  cacheCreationInputTokens: tokens?.[1] ?? 0,
  cacheReadInputTokens: tokens?.[2] ?? 0,
  outputTokens: tokens?.[3] ?? 0,
  updatedAt: tokens ? endedAt : null,
  startedAt,
  endedAt,
});

const TASKS_DETAIL_USAGE = {
  sessions: [
    usageRound(
      901,
      "claim",
      "worker",
      "2026-10-01T07:55:00.000Z",
      "2026-10-01T08:21:00.000Z",
      [42_000, 1_760_000, 9_400_000, 61_000],
    ),
    usageRound(
      902,
      "review",
      "reviewer",
      "2026-10-01T08:22:00.000Z",
      "2026-10-01T08:31:00.000Z",
      [8_000, 240_000, 1_100_000, 9_000],
    ),
    usageRound(
      903,
      "review",
      "worker",
      "2026-10-01T08:32:00.000Z",
      "2026-10-01T08:44:00.000Z",
      [12_000, 410_000, 2_300_000, 18_000],
    ),
    usageRound(904, "ci", "worker", "2026-10-01T08:50:00.000Z", null, null),
  ],
  externalReviews: [],
  byRoundReason: {},
};

async function seedTasksDetailCiTimeout(context, demoUrl) {
  const projects = await (await context.request.get(`${demoUrl}/api/projects`)).json();
  const aurora = projects.find((p) => p.name === "aurora-web");
  if (!aurora) throw new Error("tasks-detail: could not find aurora-web project");

  const createdRes = await context.request.post(`${demoUrl}/api/demo/fixtures/tasks`, {
    data: {
      projectId: aurora.id,
      tasks: [
        {
          title: TASKS_DETAIL_CI_TIMEOUT_TITLE,
          status: "reviewing",
          prNumber: 19,
          agent: "claude",
          claimedAt: "2026-10-01T07:50:00.000Z",
          startedAt: "2026-10-01T07:55:00.000Z",
          reviewingAt: "2026-10-01T08:50:00.000Z",
          autoReturnCapAnnouncedAt: "2026-10-01T08:55:00.000Z",
          needsHumanReason: "ci-still-red",
          ciHoldNote: "test-backend",
          ciFailureKind: "timeout",
          ciFailureCause: "CI timed out in test-backend, likely a flake",
          lastReviewedHeadSha: "0123456789abcdef0123456789abcdef01234567", // pragma: allowlist secret
        },
      ],
    },
  });
  if (!createdRes.ok()) {
    throw new Error(`tasks-detail: fixture POST failed: HTTP ${createdRes.status()}`);
  }
  const {
    tasks: [created],
  } = await createdRes.json();

  let boardRow;
  let cleanupError;
  try {
    const tasksRes = await context.request.get(`${demoUrl}/api/tasks?projectId=${aurora.id}`);
    if (!tasksRes.ok()) {
      throw new Error(`tasks-detail: GET /api/tasks failed: HTTP ${tasksRes.status()}`);
    }
    const rows = await tasksRes.json();
    boardRow = rows.find((t) => t.id === created.id);
    if (!boardRow) {
      throw new Error(`tasks-detail: created fixture task ${created.id} not found in /api/tasks`);
    }
    boardRow = { ...boardRow, id: TASKS_DETAIL_CI_TIMEOUT_ID };
  } finally {
    // A local reviewing task cannot be deleted directly: move it to failed
    // first, then force-delete it so no other scene sees it.
    const giveUpRes = await context.request.post(`${demoUrl}/api/tasks/${created.id}/give-up`, {
      data: {},
    });
    const deleteRes = await context.request.delete(`${demoUrl}/api/tasks/${created.id}?force=true`);
    if (!giveUpRes.ok() || !deleteRes.ok()) {
      cleanupError = new Error(
        `tasks-detail: cleanup failed for task ${created.id} (give-up HTTP ${giveUpRes.status()}, delete HTTP ${deleteRes.status()})`,
      );
      process.stderr.write(`${cleanupError.message}\n`);
    }
  }
  if (cleanupError) throw cleanupError;

  await context.route(
    (url) => url.pathname === `/api/tasks/${TASKS_DETAIL_CI_TIMEOUT_ID}/usage`,
    (route) => route.fulfill({ json: TASKS_DETAIL_USAGE }).catch(() => {}),
  );

  await context.route(
    (url) => url.pathname === "/api/tasks",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const reqUrl = new URL(route.request().url());
      const projectIdParam = reqUrl.searchParams.get("projectId");
      const statusParam = reqUrl.searchParams.get("status");
      let response;
      let tasks;
      try {
        response = await route.fetch();
        tasks = await response.json();
      } catch {
        return route.abort().catch(() => {});
      }
      const matchesProject = !projectIdParam || Number(projectIdParam) === boardRow.projectId;
      const matchesStatus = !statusParam || statusParam === boardRow.status;
      if (matchesProject && matchesStatus && !tasks.some((t) => t.id === boardRow.id)) {
        tasks = [...tasks, boardRow];
      }
      return route.fulfill({ response, json: tasks }).catch(() => {});
    },
  );
}

// The tasks-connection-lost scene's two cards, in this scene's browser context
// only, so no other board shot gains them. Both are created as failed (the only
// status that can be deleted again at once) through the real fixture route, so
// the backend computes their fields, then removed from the shared DB; the
// running one gets its status back in the stubbed answer. The ids are pinned
// for the reason TASKS_DETAIL_CI_TIMEOUT_ID is. The scene is serial, like
// tasks-detail: until they are removed, the two failed rows raise the needs-you
// count of any scene rendering beside it.
async function stubConnectionLostTasks(context, demoUrl) {
  const projects = await (await context.request.get(`${demoUrl}/api/projects`)).json();
  const aurora = projects.find((p) => p.name === "aurora-web");
  if (!aurora) throw new Error("tasks-connection-lost: could not find aurora-web project");

  const createdRes = await context.request.post(`${demoUrl}/api/demo/fixtures/tasks`, {
    data: {
      projectId: aurora.id,
      tasks: [
        {
          title: "Retry the webhook delivery",
          status: "failed",
          agent: "claude",
          claimedAt: "2026-10-01T08:40:00.000Z",
          startedAt: "2026-10-01T08:42:00.000Z",
          connectionRetryCount: 2,
          connectionRetryAt: "2026-10-01T08:58:00.000Z",
        },
        {
          title: "Validate the signup form",
          status: "failed",
          agent: "claude",
          claimedAt: "2026-10-01T07:40:00.000Z",
          startedAt: "2026-10-01T07:42:00.000Z",
          completedAt: "2026-10-01T08:59:00.000Z",
          failureReason:
            "lost the connection to the model provider (server_error) after 3 attempts to continue" +
            " — the work so far is saved on the branch, Retry continues it",
        },
      ],
    },
  });
  if (!createdRes.ok()) {
    throw new Error(`tasks-connection-lost: fixture POST failed: HTTP ${createdRes.status()}`);
  }
  const { tasks: created } = await createdRes.json();

  const rows = await (
    await context.request.get(`${demoUrl}/api/tasks?projectId=${aurora.id}`)
  ).json();
  const [running, failed] = created.map(({ id }, i) => {
    const row = rows.find((t) => t.id === id);
    if (!row) throw new Error(`tasks-connection-lost: fixture task ${id} not found`);
    return { ...row, id: 901 + i };
  });
  running.status = "in_progress";
  for (const { id } of created) {
    const res = await context.request.delete(`${demoUrl}/api/tasks/${id}?force=true`);
    if (!res.ok()) {
      throw new Error(`tasks-connection-lost: could not delete task ${id}: HTTP ${res.status()}`);
    }
  }
  await patchGet(context, "/api/tasks", (tasks) => [...tasks, running, failed]);
}

// The tasks-merge-cancelled scene's approved task, held by a cancelled check.
// Created, read back and removed like the tasks-detail one above, under a fixed id.
async function seedTasksMergeCancelled(context, demoUrl) {
  const projects = await (await context.request.get(`${demoUrl}/api/projects`)).json();
  const aurora = projects.find((p) => p.name === "aurora-web");
  if (!aurora) throw new Error("tasks-merge-cancelled: could not find aurora-web project");
  const createdRes = await context.request.post(`${demoUrl}/api/demo/fixtures/tasks`, {
    data: {
      projectId: aurora.id,
      tasks: [
        {
          title: "Ship the offline sync banner (cancelled check)",
          status: "done",
          prNumber: 27,
          agent: "claude",
          claimedAt: "2026-10-01T06:10:00.000Z",
          startedAt: "2026-10-01T06:12:00.000Z",
          reviewingAt: "2026-10-01T06:40:00.000Z",
          completedAt: "2026-10-01T06:55:00.000Z",
          needsHumanReason: "merge-check-cancelled",
          mergeError:
            "Mobile CI (iOS mock compile) was cancelled on GitHub and Mullion's re-runs did not clear it or GitHub refused them",
        },
      ],
    },
  });
  if (!createdRes.ok()) {
    throw new Error(`tasks-merge-cancelled: fixture POST failed: HTTP ${createdRes.status()}`);
  }
  const {
    tasks: [created],
  } = await createdRes.json();
  const rows = await (
    await context.request.get(`${demoUrl}/api/tasks?projectId=${aurora.id}`)
  ).json();
  const row = rows.find((t) => t.id === created.id);
  const deleted = await context.request.delete(`${demoUrl}/api/tasks/${created.id}?force=true`);
  if (!row || !deleted.ok()) {
    throw new Error(`tasks-merge-cancelled: could not read back and remove task ${created.id}`);
  }
  await patchGet(context, "/api/tasks", (tasks) => [...tasks, { ...row, id: 903 }]);
  await context.route(
    (url) => url.pathname === "/api/tasks/903/usage",
    (route) =>
      route
        .fulfill({ json: { sessions: [], externalReviews: [], byRoundReason: {} } })
        .catch(() => {}),
  );
}

/** Edits the demo's own answer to one GET, in this scene's browser context only. */
function patchGet(context, pathname, edit) {
  return context.route(
    (url) => url.pathname === pathname,
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      try {
        const response = await route.fetch();
        return await route.fulfill({ response, json: await edit(await response.json()) });
      } catch {
        return route.abort().catch(() => {});
      }
    },
  );
}

// This machine's reading in every scene that does not set its own. The real load
// would differ in every shot: from 100% per core on, the phone's host status
// button turns amber and says "This machine overloaded".
const GiB = 1024 ** 3;
const FIXED_CAPACITY = {
  platform: "linux",
  logicalCores: 16,
  loadAverage1m: 4,
  memory: { totalBytes: 64 * GiB, freeBytes: 40 * GiB },
  sessions: { tracked: 0, alive: 0 },
  sampledAt: "2026-10-01T09:00:00Z",
};

/** GET /api/hosts with the fixed reading, then a scene's own edit. The last call for a scene wins. */
function patchHosts(context, edit = (hosts) => hosts) {
  return patchGet(context, "/api/hosts", (hosts) =>
    edit(hosts.map((host) => (host.isLocal ? { ...host, capacity: FIXED_CAPACITY } : host))),
  );
}

// The tasks-overlap-hold scene's two Ready cards (#4365): the seed's own tasks,
// given a file-overlap hold in this scene's browser context only. The second
// path is over 100 characters with no break opportunity.
const OVERLAP_HOLD_PATHS = {
  "Document the session cookie lifetime": "services/api/src/routes/transactions/tax.ts",
  "perf(db): speed up orders query with an index":
    "services/api/src/routes/transactions/reconciliation/internationalWithholdingTaxAdjustmentCalculator.ts",
};

async function stubOverlapHold(context) {
  await patchGet(context, "/api/tasks", (tasks) =>
    tasks.map((task) => {
      const path = OVERLAP_HOLD_PATHS[task.title];
      if (!path) return task;
      const failureReason = `Held for file overlap: task #3884180 (issue #1418) is changing ${path}`;
      return { ...task, failureReason };
    }),
  );
}

// An approved task whose merge only waits for a check (#4565), a copy of the
// seed's merge-pending one. Added in these scenes' browser context only: a seeded
// task would show on every other board scene too.
async function stubWaitingMerge(context) {
  await patchGet(context, "/api/tasks", (tasks) => {
    const base = tasks.find((t) => t.title === "Tighten the session cookie flags");
    if (!base) return tasks;
    const waiting = {
      ...base,
      id: 990,
      title: "Show the running version on the about page",
      issueNumber: null,
      htmlUrl: null,
      prNumber: 36,
      prUrl: base.prUrl.replace(/\d+$/, "36"),
      branchName: "feat/about-version",
      mergeError: "Waiting for 1 check: visual / visual-check",
      mergeWaiting: true,
    };
    return [...tasks, waiting];
  });
}

// The demo's remote host never connects and no project has a path on it, so
// the handoff dialog would list it as unable to take the session. Here it is
// online, has Codex, and aurora-web has a checkout there.
async function stubHandoffHost(context) {
  await patchHosts(context, (hosts) =>
    hosts.map((host) => {
      if (host.id !== DEMO_REMOTE_HOST_ID) return host;
      return {
        ...host,
        health: "online",
        agents: ["claude", "codex"],
        capacity: hosts.find((h) => h.isLocal).capacity,
      };
    }),
  );
  await patchGet(context, "/api/projects", (projects) =>
    projects.map((project) =>
      project.name === "aurora-web"
        ? { ...project, hostCwds: { ...project.hostCwds, [DEMO_REMOTE_HOST_ID]: project.cwd } }
        : project,
    ),
  );
}

// project-git-pull (#4519): aurora-web with checkouts on three hosts. Its own
// pulls, the "mac-mini" one has uncommitted changes and the laptop is offline,
// so it gets no request. The pull itself is stubbed: nothing is fetched.
async function stubProjectPull(context) {
  const laptopId = "c2d94b17-8e3f-4a60-b5d1-7f0a6e9c3b28";
  await patchHosts(context, (hosts) => {
    const rows = hosts.map((host) =>
      host.id === DEMO_REMOTE_HOST_ID ? { ...host, health: "online" } : host,
    );
    const remote = rows.find((h) => h.id === DEMO_REMOTE_HOST_ID);
    if (!remote) return rows;
    return [...rows, { ...remote, id: laptopId, name: "travel-laptop", health: "offline" }];
  });
  await patchGet(context, "/api/projects", (projects) =>
    projects.map((project) =>
      project.name === "aurora-web"
        ? {
            ...project,
            hostCwds: { [DEMO_REMOTE_HOST_ID]: project.cwd, [laptopId]: project.cwd },
          }
        : project,
    ),
  );
  await context.route(
    (url) => /^\/api\/projects\/\d+\/git-pull$/.test(url.pathname),
    (route) =>
      route.fulfill({
        json: new URL(route.request().url()).searchParams.has("hostId")
          ? { pulled: false, reason: "dirty-tree", branch: "main" }
          : { pulled: true, branch: "main" },
      }),
  );
}

// git-panel (#4551): aurora-web also checked out on "mac-mini", online, far
// behind and dirty, so Source Control shows its checkout picker.
async function stubCheckoutPicker(context) {
  await patchHosts(context, (hosts) =>
    hosts.map((host) => (host.id === DEMO_REMOTE_HOST_ID ? { ...host, health: "online" } : host)),
  );
  await patchGet(context, "/api/projects", (projects) =>
    projects.map((project) =>
      project.name === "aurora-web"
        ? { ...project, hostCwds: { ...project.hostCwds, [DEMO_REMOTE_HOST_ID]: project.cwd } }
        : project,
    ),
  );
  await context.route(
    (url) =>
      /^\/api\/projects\/\d+\/git-status$/.test(url.pathname) &&
      url.searchParams.get("hostId") === DEMO_REMOTE_HOST_ID,
    (route) =>
      route.fulfill({
        json: {
          branch: "main",
          hash: "3f9a1c2",
          ahead: 0,
          behind: 507,
          files: ["package.json", "src/index.ts", "src/server.ts"].map((path) => ({
            path,
            status: "M",
          })),
          isClean: false,
          hasConflicts: false,
        },
      }),
  );
}

// The worker slots panel (tasks-slots, tasks-slots-phone): this machine with
// room, a full "mac-mini" with a task waiting for it, and an offline laptop.
// One of each reading (#4563): this machine is a container (CPU only), the
// mac-mini has a load average too, and the laptop is an older agent. The
// shared demo has no worker on any host, its remote host never connects, and
// this machine's real load would differ in every shot.
async function stubTaskSlots(context) {
  const capacity = (platform, logicalCores, loadAverage1m, totalGb, freeGb, sampledAt, cpu) => ({
    ...cpu,
    platform,
    logicalCores,
    loadAverage1m,
    memory: { totalBytes: totalGb * GiB, freeBytes: freeGb * GiB },
    sessions: { tracked: 0, alive: 0 },
    sampledAt,
  });
  const fresh = "2026-10-01T09:00:00Z";
  await patchHosts(context, (hosts) => {
    const rows = hosts.map((host) =>
      host.isLocal
        ? {
            ...host,
            health: "online",
            capacity: capacity("linux", 16, 5.6, 64, 38.4, fresh, {
              busyCores1m: 5.6,
              loadSource: "busy-cores",
            }),
          }
        : {
            ...host,
            health: "online",
            capacity: capacity("darwin", 10, 13.2, 32, 4.1, fresh, {
              busyCores1m: 5.9,
              loadSource: "loadavg",
            }),
          },
    );
    const remote = rows.find((h) => h.id === DEMO_REMOTE_HOST_ID);
    if (!remote) return rows;
    const laptop = {
      ...remote,
      id: "c2d94b17-8e3f-4a60-b5d1-7f0a6e9c3b28",
      name: "travel-laptop",
      health: "offline",
      role: "burst",
      maxConcurrentTasks: 1,
      capacity: capacity("linux", 8, 0.4, 16, 9.5, "2026-10-01T08:20:00Z"),
    };
    return [...rows, laptop];
  });
  const onMac = { workerHostId: DEMO_REMOTE_HOST_ID };
  // By title. The orbit-api row has two: the seed's, then its GitHub issue's once synced.
  const changes = {
    "Add rate limiting to the login route": onMac,
    "Orders list is slow with more than 10k rows": onMac,
    "Orders list is slow with >10k rows": onMac,
    "Cache the session lookup": { status: "in_progress", workerHostId: "local" },
    "Document the session cookie lifetime": {
      status: "claimed",
      failureReason: "Waiting for a free worker slot on mac-mini",
    },
  };
  await patchGet(context, "/api/tasks", (tasks) =>
    tasks.map((task) => ({ ...task, ...changes[task.title] })),
  );
  // The seed's own limit is one slot, which would read "3 of 1".
  await patchGet(context, "/api/settings", (settings) => ({
    ...settings,
    taskMaster: { ...settings.taskMaster, maxConcurrent: 5 },
  }));
}

// The host status button of the phone's Tasks row (tasks-phone,
// tasks-selection-phone, tasks-phone-host-warning): both hosts with the fixed
// reading, since the demo's remote host never connects. `remoteOffline` is the warning scene.
async function stubPhoneHosts(context, { remoteOffline }) {
  await patchHosts(context, (hosts) =>
    hosts.map((host) => ({
      ...host,
      health: remoteOffline && host.id === DEMO_REMOTE_HOST_ID ? "offline" : "online",
      capacity: FIXED_CAPACITY,
    })),
  );
}

// The claim dialog's list (#4218). Stubbed: rows with every state would have to
// be seeded as tasks, which every other board scene would then show too.
const CLAIM_PREREQUISITES = {
  truncated: false,
  blockersUnknown: false,
  prerequisites: [
    { issueNumber: 3, title: "Orders list is slow with >10k rows", state: "queueable" },
    { issueNumber: 4, title: "Add an index on orders.created_at", state: "backlog", after: 3 },
    {
      issueNumber: 6,
      title: "Choose the export file format",
      state: "unavailable",
      reason: "No task for this issue",
    },
  ].map(({ after, ...p }) => ({
    key: `acme/orbit-api#${p.issueNumber}`,
    htmlUrl: null,
    projectId: null,
    projectName: p.state === "unavailable" ? null : "orbit-api",
    taskId: p.state === "unavailable" ? null : p.issueNumber,
    waitsFor: after ? [{ key: `acme/orbit-api#${after}`, issueNumber: after }] : [],
    reason: null,
    blockersUnknown: false,
    ...p,
  })),
};

// The terminal-copy-phone scene's program runs fullscreen: the alternate
// screen, with nothing ever written to the normal one. No demo script does
// that, and another session would show up in every other scene's session list,
// so this scene's page gets these bytes in place of the session's own output.
const FULLSCREEN_OUTPUT = `\x1b[?1049h\x1b[2J\x1b[H${MOBILE_TRANSCRIPT.join("\r\n")}`;

async function stubFullscreenTerminal(page) {
  await page.routeWebSocket(
    (url) => url.pathname === "/ws/terminal",
    (ws) => {
      const server = ws.connectToServer();
      let printed = false;
      server.onMessage((message) => {
        // Control messages (strings) pass through; the session's own output
        // is dropped. The bytes go once, after the first message, which is
        // the geometry control message sent on attach.
        if (typeof message === "string") ws.send(message);
        if (printed) return;
        printed = true;
        ws.send(Buffer.from(FULLSCREEN_OUTPUT));
      });
    },
  );
}

// The terminal-copy-conversation-phone scene (#4383): the same fullscreen
// program, in a session whose agent has a transcript. The demo's session is a
// shell script, so the session list marks it in this scene's page, and the
// transcript route answers with a short conversation.
const CONVERSATION_SESSION_NAME = "mobile demo";
const CONVERSATION = [
  ["user", "fix the flaky login test"],
  ["assistant", "Looking at the test file."],
  ["tool", 'Read {"file_path":"auth.test.ts"}'],
  [
    "assistant",
    "Found it: the test reads the mock clock before the pending timer has run, so it " +
      "passes or fails depending on scheduling. I will await the timer flush first.",
  ],
  ["tool", 'Edit {"file_path":"auth.test.ts","new_string":"await flush();"}'],
  ["tool", 'Bash {"command":"npm test -- auth"}'],
  ["assistant", "Fixed and green: 12 passed. Want a PR opened?"],
].map(([role, text], i) => ({ seq: (i + 2) * 1000, role, text, ts: null }));

async function stubConversation(context) {
  await context.route(
    (url) => url.pathname === "/api/sessions",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      try {
        const response = await route.fetch();
        const sessions = await response.json();
        const source = sessions.find((session) => session.name === CONVERSATION_SESSION_NAME);
        if (source) source.hasTranscript = true;
        return await route.fulfill({ response, json: sessions });
      } catch {
        return route.abort().catch(() => {});
      }
    },
  );
  await context.route(
    (url) => /^\/api\/sessions\/\d+\/transcript$/.test(url.pathname),
    (route) =>
      route.fulfill({
        json: {
          ok: true,
          entries: CONVERSATION,
          nextSeq: 9999,
          more: false,
          older: true,
          file: "3f9a1c2e",
        },
      }),
  );
}

export async function beforeScene({ context, page, scene, cfg }) {
  await patchHosts(context); // first: a scene's own call below replaces it
  if (/^tasks-(merge-pending|groups|groups-phone)$/.test(scene.name)) {
    await stubWaitingMerge(context);
  }
  if (/^terminal-copy(-conversation)?-phone$/.test(scene.name)) await stubFullscreenTerminal(page);
  if (scene.name === "terminal-copy-conversation-phone") await stubConversation(context);
  // These scenes' cards sit in groups that start folded (#4495).
  if (scene.name === "tasks-claim-prerequisites" || scene.name === "tasks-overlap-hold") {
    await context.addInitScript(() =>
      globalThis.localStorage.setItem(
        "crs.taskGroupFolds",
        JSON.stringify({ "on-hold": false, blocked: false }),
      ),
    );
  }
  if (scene.name === "tasks-claim-prerequisites") {
    await page.route(
      (url) => /^\/api\/tasks\/\d+\/prerequisites$/.test(url.pathname),
      (route) => route.fulfill({ json: CLAIM_PREREQUISITES }),
    );
  }
  if (scene.name === "session-handoff-host") await stubHandoffHost(context);
  if (scene.name === "project-git-pull") await stubProjectPull(context);
  if (scene.name === "git-panel") await stubCheckoutPicker(context);
  if (scene.name === "tasks-phone" || scene.name === "tasks-selection-phone") {
    await stubPhoneHosts(context, { remoteOffline: false });
  }
  if (scene.name === "tasks-phone-host-warning") {
    await stubPhoneHosts(context, { remoteOffline: true });
  }
  if (scene.name === "settings-hosts-updating") await stubUpdatingHosts(context);
  if (scene.name === "tasks-slots" || scene.name === "tasks-slots-phone") {
    await stubTaskSlots(context);
  }
  if (scene.name === "session-handoff" || scene.name === "session-handoff-host") {
    // Keep the scripted demo terminal and give its row a Claude Code launch command.
    await context.route(
      (url) => url.pathname === "/api/sessions",
      async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        try {
          const response = await route.fetch();
          const sessions = await response.json();
          const source = sessions.find((session) => session.name === SUBAGENT_SESSION_NAME);
          if (source) source.command = "claude";
          return await route.fulfill({ response, json: sessions });
        } catch {
          return route.abort().catch(() => {});
        }
      },
    );
  }
  if (scene.name === "subagent-transcript") await stubSubagentTranscript(context);
  if (scene.name === "prompt-queue" || scene.name === "prompt-queue-phone") {
    await stubQueuedPrompts(context);
  }
  const stubs = STUBBED_GETS[scene.name];
  if (stubs) {
    await page.route(
      (url) => Object.hasOwn(stubs, url.pathname),
      // GET only: POST to the same path can create something (POST
      // /api/devices creates a device, api/device.ts), and a bare fulfill
      // would fake that too. Everything else goes to the demo.
      (route) =>
        route.request().method() === "GET"
          ? route.fulfill({ json: stubs[new URL(route.request().url()).pathname] })
          : route.fallback(),
    );
  }
  const demoUrl = cfg.demo.url;
  if (scene.name === "tasks-detail") await seedTasksDetailCiTimeout(context, demoUrl);
  if (scene.name === "tasks-merge-cancelled") await seedTasksMergeCancelled(context, demoUrl);
  if (scene.name === "tasks-connection-lost") await stubConnectionLostTasks(context, demoUrl);
  if (scene.name === "tasks-overlap-hold") await stubOverlapHold(context);
  // The demo seeds one `show_html` item for the "html-pane" scene. Its chip is
  // fixed on every page, so the other scenes are told there is nothing new.
  if (scene.name !== "html-pane") {
    await context.route(
      (url) => url.pathname === "/api/html-items",
      (route) =>
        route.request().method() === "GET" ? route.fulfill({ json: [] }) : route.fallback(),
    );
  }
  // The layout a scene saves (an open pane, say) is stored server-side in its
  // workspace, so a scene reusing another's workspace would start from that
  // instead of a fresh one. A serial scene renders alone (visual-kit "workers"),
  // so it resets them all as before: deleting the workspaces and reading the
  // list back re-seeds the one default row with no layout, which is what a first
  // load looks like (and drops the workspaces the parallel scenes created). A
  // parallel scene renders beside others and gets a workspace of its own
  // instead, which its page is the only one to see.
  if (scene.serial) await resetWorkspaces(context, demoUrl);
  else await ownWorkspace(context, demoUrl);
  // The disk and memory banners would sit over every shot, and they read the
  // host's real free space and memory: a "Critical disk space" or "Low memory"
  // banner came and went between captures. The page is told every filesystem
  // and memory are fine (except the memory-alert scene, which gets a fixed
  // warning); disk numbers stay real. GitHub is reachable too, except in the
  // github-unreachable scene, whose outage began 5 minutes before the scenes'
  // frozen clock, and the github-rate-limited scene's limit lifts 15 minutes
  // after it.
  await context.route(
    (url) => url.pathname === "/api/system-stats",
    async (route) => {
      const response = await route.fetch();
      const stats = await response.json();
      for (const filesystem of stats.filesystems ?? []) filesystem.severity = "normal";
      stats.github = {
        unreachableSince:
          scene.name === "github-unreachable" ? Date.parse("2026-10-01T08:55:00Z") : null,
        rateLimit: {
          limitedUntil:
            scene.name === "github-rate-limited" ? Date.parse("2026-10-01T09:15:00Z") : null,
          backgroundPausedUntil: null,
        },
      };
      if (stats.memory) {
        if (scene.name === "memory-alert") {
          stats.memory = {
            totalBytes: 32 * GiB,
            freeBytes: 1.5 * GiB,
            availableBytes: 2.4 * GiB,
            severity: "warning",
            topSessions: [
              { id: 1, name: "Workspace build", projectName: "aurora-web", bytes: 6.8 * GiB },
              { id: 2, name: "Integration tests", projectName: "orbit-api", bytes: 4.2 * GiB },
              { id: 3, name: "Codex", projectName: "aurora-web", bytes: 1.6 * GiB },
            ],
          };
        } else {
          stats.memory.severity = "normal";
        }
      }
      return route.fulfill({ response, json: stats });
    },
  );
  await context.addInitScript(normalizeRunDependentText);
}

// The default workspace's name (src/services/workspaces-store.ts) and the key
// the dashboard keeps the active workspace under (frontend/src/lib/persistedState.ts).
// Neither can drift silently: a renamed default shows up in every shot's
// workspace switcher, and the page's list holds only the scene's workspace, so
// the dashboard picks it even without the key.
const DEFAULT_WORKSPACE_NAME = "Default";
const ACTIVE_WORKSPACE_KEY = "crs.activeWorkspaceId";

async function resetWorkspaces(context, demoUrl) {
  const workspaces = await (await context.request.get(`${demoUrl}/api/workspaces`)).json();
  for (const workspace of workspaces) {
    await context.request.delete(`${demoUrl}/api/workspaces/${workspace.id}`);
  }
  await context.request.get(`${demoUrl}/api/workspaces`);
}

/**
 * Creates a fresh workspace named like the default one, makes it the page's
 * active workspace, and answers the page's workspace list with that row only,
 * so neither the workspace switcher nor the layout shows another scene's.
 */
async function ownWorkspace(context, demoUrl) {
  const created = await context.request.post(`${demoUrl}/api/workspaces`, {
    data: { name: DEFAULT_WORKSPACE_NAME },
  });
  if (!created.ok())
    throw new Error(`could not create the scene's workspace: HTTP ${created.status()}`);
  const { id } = await created.json();
  await context.route(
    (url) => url.pathname === "/api/workspaces",
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const workspaces = await response.json();
      return route.fulfill({ response, json: workspaces.filter((w) => w.id === id) });
    },
  );
  await context.addInitScript(
    ([key, value]) => globalThis.localStorage.setItem(key, value),
    [ACTIVE_WORKSPACE_KEY, String(id)],
  );
}

/**
 * Runs in the page. Two things the demo prints depend on the run, not on the
 * code, and would make every shot differ from the last: the scratch directory's
 * random name inside a session's script path, and the ages git computes on the
 * server ("82 seconds ago"; the frontend's own relative times follow the frozen
 * browser clock and are already stable). Both are rewritten to fixed text as the
 * page renders, which also reads better in a README than a mktemp name.
 */
function normalizeRunDependentText() {
  const rewrite = (text) =>
    text
      .replace(/\/tmp\/mullion-demo-[A-Za-z0-9]+\//g, "/tmp/mullion-demo/")
      .replace(/\b\d+ (?:second|minute|hour)s? ago\b/g, "2 minutes ago");
  const walk = (root) => {
    const walker = globalThis.document.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const next = rewrite(node.nodeValue ?? "");
      if (next !== node.nodeValue) node.nodeValue = next;
    }
  };
  const start = () => {
    walk(globalThis.document.body);
    new globalThis.MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "characterData") {
          const next = rewrite(record.target.nodeValue ?? "");
          if (next !== record.target.nodeValue) record.target.nodeValue = next;
        } else {
          for (const added of record.addedNodes) {
            if (added.nodeType === 3) {
              const next = rewrite(added.nodeValue ?? "");
              if (next !== added.nodeValue) added.nodeValue = next;
            } else walk(added);
          }
        }
      }
    }).observe(globalThis.document.body, { childList: true, characterData: true, subtree: true });
  };
  if (globalThis.document.body) start();
  else globalThis.addEventListener("DOMContentLoaded", start);
}

export async function settle({ page, scene, host }) {
  await warmUp(page);
  await projectsLoaded(page);
  if (scene.name === "memory-alert") {
    const summary = page.locator(".resource-alert-sessions details:not([open]) > summary");
    // The merge base still needs a shot when it predates the expandable list.
    if (await summary.count()) await summary.click();
  }
  const api = (path) => page.request.get(new URL(path, page.url()).href).then((r) => r.json());
  const sessionRunning = (script) => async () =>
    (await api("/api/sessions")).find((s) => s.command?.endsWith(`/${script}.sh`));

  const loop = LOOP_SCRIPT[scene.name];
  if (loop) {
    // The loop recorder runs no settle() after its steps and trims everything
    // before they start, so the setup lives here: open the session, let its
    // terminal settle, release the transcript. It prints leadMs later, inside
    // the recording, and the scene's wait steps keep recording until it is done.
    await page.addStyleTag({ content: ".discover-block { display: none !important; }" });
    await page.click('role=button[name="Add project"] >> nth=-1');
    await page.click('text="aurora-web" >> nth=-1');
    await page.click('role=button[name="Collapse dock"]');
    await page.click(`.session-item:has-text("${loop}.sh")`);
    await waitForSettledTerminal(page, sessionRunning(loop), loop);
    await host("release", loop);
    return;
  }
  const held = HELD_SCRIPT[scene.name];
  if (!held) return;
  // settle() also runs right after the page loads, before the scene's steps
  // open the session: only act once there is a terminal to settle.
  if ((await page.locator(".xterm-screen").count()) === 0) return;

  const find = sessionRunning(held.script);

  await waitForSettledTerminal(page, find, held.script);
  await host("release", held.script);
  // The last line and the blank lines after it: the script prints them 0.25 s apart, and a shot taken between
  // them has the cursor one row higher than one taken after (a 384 px difference on the README terminal shot).
  const finished = transcriptEndPattern(held.lines);
  await waitUntil(async () => {
    const session = await find();
    if (!session) return false;
    const { b64 } = await api(`/api/sessions/${session.id}/scrollback`);
    return finished.test(Buffer.from(b64, "base64").toString("utf8"));
  }, `${held.script} to finish its transcript`);
  // The scrollback being complete is the server's view. A terminal that replays it on attach (every variant after
  // the first) can still be drawing the last lines. Two waits cover that, for different renderers:
  //  - DOM renderer (the mobile variants): the cursor row must sit where the transcript leaves it.
  //  - Every renderer, WebGL canvases included (the desktop variants, which have no rows to read): the terminal's
  //    pixels must hold still across three equal 250 ms samples (about 750 ms).
  const { last, lineBreaks } = transcriptEnd(held.lines);
  const cursorRow = await waitUntil(
    () =>
      page.evaluate(
        ({ lastLine, breaks }) => {
          const wanted = lastLine.trim(); // the rows are compared trimmed, and transcript lines may be indented
          const rows = [...globalThis.document.querySelectorAll(".xterm-rows > div")];
          const cursor = rows.findIndex((r) => r.querySelector(".xterm-cursor"));
          if (cursor < 0) return "none"; // no DOM rows to read: the pixel wait below is all there is
          const text = (r) => r.textContent.replaceAll("\u00a0", " ").trim();
          const lastText = rows.findLastIndex((r) => text(r) !== "");
          if (lastText < 0 || cursor - lastText !== breaks) return false;
          const row = text(rows[lastText]);
          // A line wider than the terminal ends on a row holding only its tail.
          return row.includes(wanted) || wanted.endsWith(row) ? "read" : false;
        },
        { lastLine: last, breaks: lineBreaks },
      ),
    `the terminal to draw the end of ${held.script}'s transcript`,
  );
  if (cursorRow === "none") {
    console.error(
      `[screenshots] ${scene.name}: no DOM cursor row to read (canvas renderer); waiting on pixels only`,
    );
  }
  await waitForStillPixels(page);

  const { terminal } = await api("/api/settings");
  const pty = parseSttySize(await host("size", held.script));
  await checkTerminalGeometry({
    name: scene.name,
    measure: () => measureTerminal(page),
    // xterm rescales its canvases when the device pixel ratio changes, not when
    // the window does: a replayed transcript (every variant after the first)
    // otherwise leaves the text layer drawn at 1x on a 2x display. Toggle the
    // ratio through the DevTools protocol, then put the emulation back.
    refit: async () => {
      const viewport = page.viewportSize();
      const { dpr, mobile } = await page.evaluate(() => ({
        dpr: globalThis.devicePixelRatio,
        mobile: globalThis.matchMedia("(pointer: coarse)").matches,
      }));
      const cdp = await page.context().newCDPSession(page);
      const emulate = (deviceScaleFactor) =>
        cdp.send("Emulation.setDeviceMetricsOverride", {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor,
          mobile,
        });
      await emulate(1);
      await page.waitForTimeout(500);
      await emulate(dpr);
      await page.waitForTimeout(500);
      await cdp.detach();
      await waitForSettledTerminal(page, find, held.script);
    },
    pty,
    fontSize: terminal.fontSize,
    log: (line) => console.log(line),
  });
}

// visual-kit's own stylesheet (animations and transitions off), which it adds
// after navigation and which a reload drops.
const KIT_STYLE = `*, *::before, *::after { animation-delay: 0s !important; animation-duration: 0s !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }`;

/**
 * Waits for the sidebar's project list. The Dock's "Add project" stays disabled
 * and mobile's drawer lists no sessions until it has loaded, and on a loaded
 * host the first fetch can fail or come back late, which left a scene's first
 * click waiting out its whole timeout. A failed load gets a reload, up to
 * three times.
 */
async function projectsLoaded(page) {
  for (let attempt = 0; ; attempt++) {
    const ready = await page
      .waitForFunction(
        () => {
          const text = globalThis.document.body.textContent ?? "";
          return !text.includes("Loading projects") && !text.includes("Could not load projects");
        },
        null,
        { timeout: 20_000 },
      )
      .then(
        () => true,
        () => false,
      );
    if (ready) return;
    if (attempt >= 2) throw new Error("the project list did not load after 3 attempts");
    await page.reload({ waitUntil: "load" });
    await page.addStyleTag({ content: KIT_STYLE });
  }
}

/** Polls until `check` returns a truthy value; an API error on a loaded host is "not yet". */
async function waitUntil(check, what, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check().catch(() => false);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * Waits until the terminal's pixels are identical across four samples 250 ms apart (three equal transitions, about 750 ms): a renderer-independent
 * "it has stopped drawing". Gives up quietly after 10 s (a terminal that never holds still is reported by the
 * geometry check that follows, not by this).
 */
async function waitForStillPixels(page) {
  let previous;
  let same = 0;
  await waitUntil(
    async () => {
      const shot = await page
        .locator(".xterm-screen")
        .first()
        .screenshot({ animations: "disabled" });
      same = previous && shot.equals(previous) ? same + 1 : 0;
      previous = shot;
      return same >= 3;
    },
    "the terminal to stop changing",
    10_000,
  ).catch(() => {
    console.error(
      "[screenshots] the terminal's pixels never held still for three samples in a row; shooting anyway (this line is only in the run log)",
    );
  });
}

/**
 * Waits until the page's terminal is attached to `script`'s session (a live
 * subscriber on its PTY, no "Connecting..." overlay) and its geometry has held
 * still for SETTLE_MS: fonts loaded and the `.xterm-screen` box unchanged.
 * Output printed before then lands at an interim geometry and shows scrolled or
 * clipped. Exactly one terminal must be mounted (the page has no per-session
 * marker); more than one for EXTRA_TERMINAL_GRACE_MS is an error.
 */
async function waitForSettledTerminal(page, find, script) {
  let last = null;
  let since = 0;
  let terminals = 0;
  let extraSince = null;
  let extraPersisted = false;
  await waitUntil(async () => {
    const session = await find();
    const measured = await page.evaluate(() => {
      const doc = globalThis.document;
      const screens = doc.querySelectorAll(".xterm-screen");
      if (screens.length !== 1) return { terminals: screens.length, geometry: null };
      const [screen] = screens;
      const ready =
        !doc.querySelector(".terminal-status-overlay") &&
        doc.fonts.status === "loaded" &&
        screen.offsetWidth > 0 &&
        screen.offsetHeight > 0;
      return {
        terminals: 1,
        geometry: ready ? `${screen.offsetWidth}x${screen.offsetHeight}` : null,
      };
    });
    terminals = measured.terminals;
    if (terminals > 1) {
      extraSince ??= Date.now();
      last = null;
      // Ends the wait so the throw below fails loudly; throwing here would be
      // swallowed by waitUntil's catch into a slow, misleading timeout.
      extraPersisted = Date.now() - extraSince >= EXTRA_TERMINAL_GRACE_MS;
      return extraPersisted;
    }
    extraSince = null;
    if (!(session?.subscriberCount > 0) || measured.geometry === null) {
      last = null;
      return false;
    }
    if (measured.geometry !== last) {
      last = measured.geometry;
      since = Date.now();
      return false;
    }
    return Date.now() - since >= SETTLE_MS;
  }, `the terminal attached to ${script} to settle`);
  if (extraPersisted) {
    throw new Error(
      `expected one mounted terminal while waiting for ${script}, found ${terminals}`,
    );
  }
}

/** The page's terminals and, when there is exactly one, its geometry. */
function measureTerminal(page) {
  return page.evaluate(() => {
    const screens = globalThis.document.querySelectorAll(".xterm-screen");
    if (screens.length !== 1) return { terminals: screens.length };
    const [screen] = screens;
    return {
      terminals: 1,
      screen: { width: screen.offsetWidth, height: screen.offsetHeight },
      canvases: [...screen.querySelectorAll("canvas")].map((c) => ({
        cssWidth: c.getBoundingClientRect().width,
        cssHeight: c.getBoundingClientRect().height,
        width: c.width,
        height: c.height,
      })),
      dpr: globalThis.devicePixelRatio,
    };
  });
}
