// The worker slots panel (tasks-slots, tasks-slots-phone): this machine with
// room, a full "mac-mini" with a task waiting for it, and an offline laptop.
// One of each reading (#4563): this machine is a container (CPU only) that
// borrows cores, with one busy and one waiting task (#4349); the mac-mini has a
// load average too and reports no resource decision; the laptop is an older
// agent. The shared demo has no worker on any host, its remote host never
// connects, and this machine's real load would differ in every shot.
// A sibling of hooks.mjs, which is at the file-length limit.
const GiB = 1024 ** 3;

const RESOURCES = {
  coresForAll: 14,
  guaranteedCores: 11,
  borrowCores: 14,
  otherBusyCores: 0.4,
  sessions: {
    9001: { busyCores: 9.8, share: 13, workers: 11, working: true },
    9002: { busyCores: 0.1, share: 7, workers: 5, working: false },
  },
};

export async function stubTaskSlots(context, { patchGet, patchHosts, remoteHostId }) {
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
            capacity: capacity("linux", 16, 10.3, 64, 38.4, fresh, {
              busyCores1m: 10.3,
              loadSource: "busy-cores",
              resources: RESOURCES,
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
    const remote = rows.find((h) => h.id === remoteHostId);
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
  const onMac = { workerHostId: remoteHostId };
  // #4629 — a feature build whose orchestrator waits while two parts are built.
  const part = (sessionId, title, hostId) => ({ sessionId, key: String(sessionId), title, hostId });
  const planned = (sessionId, title, state) => ({
    key: String(sessionId),
    title,
    state,
    issueNumber: null,
    sessionId,
    prNumber: null,
    prUrl: null,
  });
  const onLocal = (sessionId) => ({ status: "in_progress", workerHostId: "local", sessionId });
  // By title. The orbit-api row has two: the seed's, then its GitHub issue's once synced.
  const changes = {
    "Add rate limiting to the login route": {
      ...onMac,
      featureMode: true,
      featureWorkerIdle: true,
      // One running part in review, one idle part still being built.
      featureParts: [
        planned(9003, "Limit store and counters", "review"),
        planned(9004, "Login route responses", "working"),
        planned(9005, "Retry-After header", "working"),
      ],
      workingParts: [
        part(9003, "Limit store and counters", remoteHostId),
        part(9004, "Login route responses", "local"),
      ],
    },
    "Orders list is slow with more than 10k rows": onMac,
    "Orders list is slow with >10k rows": onMac,
    "Cache the session lookup": onLocal(9001),
    "Fix focus loss in the login form": onLocal(9002),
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
    taskMaster: { ...settings.taskMaster, maxConcurrent: 6 },
  }));
}
