// The tasks-feature-build scenes (#4623): a feature build stopped at a preview,
// with its parts and one sub-issue it holds, and a planned one with its button. The fixtures route knows none of
// the feature-mode fields, so the rows are created, read back and removed (like
// seedTasksMergeCancelled) and served with those fields under fixed ids. The
// issue numbers are served too, not created: deleting a task that has one needs
// GitHub, which the demo cannot reach.
// A sibling of hooks.mjs, which is near the file-length limit.
const REPO = "acme/orbit-api";
const issueUrl = (n) => `https://github.com/${REPO}/issues/${n}`;

export async function seedTasksFeatureBuild(context, demoUrl, patchGet) {
  const get = async (path) => (await context.request.get(`${demoUrl}${path}`)).json();
  const orbit = (await get("/api/projects")).find((p) => p.name === "orbit-api");
  if (!orbit) throw new Error("tasks-feature-build: could not find orbit-api project");
  const sessions = await get("/api/sessions");
  const [session] = sessions;
  // The running part's session, so its dot reads as one in a turn.
  const busy = sessions.find((s) => s.sessionStatus === "working") ?? session;
  const createdRes = await context.request.post(`${demoUrl}/api/demo/fixtures/tasks`, {
    data: {
      projectId: orbit.id,
      tasks: [
        {
          title: "feat(export): Scheduled exports",
          status: "backlog",
          agent: "claude",
          claimedAt: "2026-10-01T06:10:00.000Z",
          startedAt: "2026-10-01T06:12:00.000Z",
        },
        {
          title: "feat(export): Send the export by email",
          status: "backlog",
          parentIssueNumber: 40,
          parentIssueRepo: REPO,
          parentIssueTitle: "Scheduled exports",
        },
        { title: "feat(billing): Usage-based billing", status: "backlog" },
      ],
    },
  });
  if (!createdRes.ok()) {
    throw new Error(`tasks-feature-build: fixture POST failed: HTTP ${createdRes.status()}`);
  }
  const { tasks: created } = await createdRes.json();
  const rows = await get(`/api/tasks?projectId=${orbit.id}`);
  const read = [];
  for (const { id } of created) {
    const row = rows.find((t) => t.id === id);
    const deleted = await context.request.delete(`${demoUrl}/api/tasks/${id}?force=true`);
    if (!row || !deleted.ok()) {
      throw new Error(`tasks-feature-build: could not read back and remove task ${id}`);
    }
    read.push(row);
  }
  const part = (key, title, state, issueNumber, prNumber, sessionId = null) => ({
    key,
    title,
    state,
    issueNumber,
    sessionId,
    prNumber,
    prUrl: prNumber === null ? null : `https://github.com/${REPO}/pull/${prNumber}`,
  });
  const build = {
    ...read[0],
    id: 904,
    issueNumber: 40,
    htmlUrl: issueUrl(40),
    status: "in_progress",
    sessionId: session?.id ?? null,
    workerRoundModel: "opus",
    subIssueTotal: 5,
    subIssueCompleted: 0,
    featureMode: true,
    featureWorkerIdle: true,
    featureStopKind: "preview",
    featureStopNote: [
      "**New:** the schedule form and the runner.",
      "",
      "- Open the export page and create a daily export.",
      "- The next run time should read right.",
      "",
      "**Not final:** the email is still in review. Do the times read right?",
    ].join("\n"),
    branchName: "mullion/task-904-scheduled-exports",
    needsHumanReason: "feature-stop",
    featureParts: [
      part("model", "Store the schedules", "merged", 41, 51, 9001),
      part("form", "Schedule form", "merged", 42, 52, 9002),
      part("runner", "Run due exports", "merged", null, 53, 9003),
      {
        ...part("email", "Send the export by email", "review", 43, 54, busy?.id ?? null),
        model: "high",
      },
      part("retention", "Prune old runs", "working", null, null),
      part("history", "List past runs", "planned", 44, null),
    ],
    workingParts: [
      { sessionId: busy?.id, key: "email", title: "Send the export by email", hostId: "local" },
    ],
  };
  const held = {
    ...read[1],
    id: 905,
    issueNumber: 43,
    htmlUrl: issueUrl(43),
    featureBuildOf: 40,
  };
  const planned = {
    ...read[2],
    id: 906,
    issueNumber: 60,
    htmlUrl: issueUrl(60),
    subIssueTotal: 3,
    subIssueCompleted: 0,
  };
  await patchGet(context, "/api/tasks", (tasks) => [...tasks, build, held, planned]);
  // The planned epic's sub-issues, for the Parts card of its detail.
  await context.route(
    (url) => url.pathname === `/api/projects/${orbit.id}/github/issues/60`,
    (route) =>
      route
        .fulfill({
          json: {
            subIssues: [
              { number: 61, title: "Meter the API calls", state: "open" },
              { number: 62, title: "Price the usage tiers", state: "open" },
              { number: 63, title: "Show the usage on the invoice", state: "open" },
            ],
          },
        })
        .catch(() => {}),
  );
  // The planned task exists only in the list above, so the demo's backend would
  // answer its detail's placement preview with a 404.
  await context.route(
    (url) => url.pathname === "/api/tasks/906/placement-preview",
    (route) =>
      route
        .fulfill({
          json: {
            hostId: "local",
            reason: "the project's host",
            source: "project",
            placement: "pinned",
            requirement: null,
          },
        })
        .catch(() => {}),
  );
  // The orchestrator and the three merged parts.
  const round = (sessionId, roundReason, model, newInput, partTitle = null) => ({
    sessionId,
    partTitle,
    taskId: 904,
    role: "worker",
    roundReason,
    agent: "claude",
    model,
    inputTokens: newInput,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: newInput * 12,
    outputTokens: Math.round(newInput / 10),
    updatedAt: "2026-10-01T08:00:00.000Z",
    startedAt: "2026-10-01T06:12:00.000Z",
    endedAt: null,
  });
  const rounds = [
    round(9000, "claim", "opus", 567_000),
    round(9001, "part", "sonnet", 310_000, "Store the schedules"),
    round(9002, "part", "sonnet", 420_000, "Schedule form"),
    round(9003, "part", "sonnet", 265_000, "Run due exports"),
  ];
  for (const [id, sessions] of [
    [904, rounds],
    [906, []],
  ]) {
    await context.route(
      (url) => url.pathname === `/api/tasks/${id}/usage`,
      (route) =>
        route
          .fulfill({ json: { sessions, externalReviews: [], byRoundReason: {} } })
          .catch(() => {}),
    );
  }
}
