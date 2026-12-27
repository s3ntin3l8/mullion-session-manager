// The tasks-merge-cancelled scene's approved task, held by a cancelled check.
// Created, read back and removed like seedTasksDetailCiTimeout in visual/hooks.mjs, under a fixed id.
// A sibling of hooks.mjs, which is at the file-length limit.
export async function seedTasksMergeCancelled(context, demoUrl, patchGet) {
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
