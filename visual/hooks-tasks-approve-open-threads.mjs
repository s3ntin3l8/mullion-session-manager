// The tasks-approve-open-threads scene: a reviewing task with changes requested,
// whose Approve is answered with the open-findings 409 (the demo's fake GitHub
// has no threads of Mullion's own). Created, read back and removed like the
// tasks-merge-cancelled one, under a fixed id.
export async function seedTasksApproveOpenThreads(context, demoUrl, patchGet) {
  const projects = await (await context.request.get(`${demoUrl}/api/projects`)).json();
  const aurora = projects.find((p) => p.name === "aurora-web");
  if (!aurora) throw new Error("tasks-approve-open-threads: could not find aurora-web project");
  const createdRes = await context.request.post(`${demoUrl}/api/demo/fixtures/tasks`, {
    data: {
      projectId: aurora.id,
      tasks: [
        {
          title: "Rate limit the password reset form",
          // Seeded "done" (a reviewing row cannot be deleted again), served
          // as "reviewing" below.
          status: "done",
          prNumber: 27,
          agent: "claude",
          claimedAt: "2026-10-01T06:10:00.000Z",
          startedAt: "2026-10-01T06:12:00.000Z",
          reviewingAt: "2026-10-01T06:40:00.000Z",
          lastReviewVerdict: "changes-requested",
          lastReviewVerdictAt: "2026-10-01T06:50:00.000Z",
          reviewFindings: "## Round 1\n\nChanges requested: three minor findings.",
        },
      ],
    },
  });
  if (!createdRes.ok()) {
    throw new Error(`tasks-approve-open-threads: fixture POST failed: HTTP ${createdRes.status()}`);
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
    throw new Error(
      `tasks-approve-open-threads: could not read back and remove task ${created.id}`,
    );
  }
  await patchGet(context, "/api/tasks", (tasks) => [
    ...tasks,
    { ...row, id: 904, status: "reviewing" },
  ]);
  await context.route(
    (url) => url.pathname === "/api/tasks/904/usage",
    (route) =>
      route
        .fulfill({ json: { sessions: [], externalReviews: [], byRoundReason: {} } })
        .catch(() => {}),
  );
  await context.route(
    (url) => url.pathname === "/api/tasks/904/approve",
    (route) =>
      route
        .fulfill({
          status: 409,
          json: {
            statusCode: 409,
            error: "Conflict",
            message: "3 review conversations opened by Mullion are still open.",
            code: "open-review-threads",
            openThreads: { own: 3, others: 1 },
          },
        })
        .catch(() => {}),
  );
}
