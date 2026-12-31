// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useDashboardStore, clearTaskMasterEnvCacheForTests } from "./store/index.js";
import type { Task } from "./api/index.js";
import { DEFAULT_SETTINGS } from "./api/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { makeTask } from "./test/fixtures.js";

const SERVER_INFO_BASE = {
  version: "0.1.0",
  role: "primary" as const,
  nodeEnv: "test",
  port: 3000,
  encryptionEnabled: false,
  sessionsDir: "/tmp/sessions",
  dbPath: "/tmp/app.db",
  uptimeSeconds: 1,
  rateLimit: { max: 100, window: "1 minute" },
  projectsRoots: "",
  crsConfigDir: "~/.config/crs",
  previewsEnabled: false,
  previewBaseHost: "",
  previewAuthRequired: false,
};

// taskMasterEnv is the raw deploy-time env this suite drives — with
// settings.taskMaster.enabled left at its default "inherit" (never
// overridden in this file), the store's resolved taskMasterEnabled tracks
// this env value 1:1, same as the old (pre-Settings-UI-follow-up) direct
// server-info flag did.
function taskMasterEnv(enabled: boolean) {
  return {
    enabled,
    maxConcurrent: 2,
    budgetMinutes: 120,
    progressCommentMinutes: 15,
    issueLabel: "mullion-task",
    pollIntervalSeconds: 60,
  };
}

// This file's own default TASK carries a non-null issueNumber/body/htmlUrl
// (a synced-from-GitHub task) — test/fixtures.ts's makeTask defaults to a
// local-only task (all three null) instead, so those three are pinned back
// here rather than at every call site below.
const TASK = makeTask({
  issueNumber: 42,
  body: "details",
  htmlUrl: "https://github.com/o/r/issues/42",
});

describe("store.refreshTasks (Phase 6 Task Master, 6.5/#218)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let taskMasterEnabled: boolean;
  let tasksResponse: Task[];
  let serverInfoCalls: number;

  beforeEach(() => {
    clearTaskMasterEnvCacheForTests();
    taskMasterEnabled = true;
    tasksResponse = [TASK];
    serverInfoCalls = 0;
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/server-info") {
        serverInfoCalls++;
        return jsonResponse(200, {
          ...SERVER_INFO_BASE,
          taskMasterEnabled,
          taskMasterEnv: taskMasterEnv(taskMasterEnabled),
        });
      }
      if (url === "/api/tasks") {
        return jsonResponse(200, tasksResponse);
      }
      if (url === "/api/tasks/1/claim") {
        const session = { id: 99, projectId: 1, command: "claude", seedDelivered: true };
        return jsonResponse(201, { ...session, waitingForSlot: true });
      }
      if (url === "/api/tasks/1/approve") {
        return jsonResponse(200, { ...TASK, status: "done" });
      }
      if (url === "/api/tasks/1/reject") {
        return jsonResponse(200, { ...TASK, status: "in_progress" });
      }
      if (url === "/api/tasks/1/retry") {
        // Queued, not started: the response is the task row (202, like claim).
        return jsonResponse(202, { ...TASK, status: "ready" });
      }
      if (url === "/api/tasks/1/give-up") {
        return jsonResponse(200, { ...TASK, status: "failed" });
      }
      if (url === "/api/tasks/1/start-fresh") {
        // #3194 — the task is re-queued as a new claim; only the task list
        // changes now.
        return jsonResponse(202, { ...TASK, status: "ready", retryHostId: null });
      }
      if (url === "/api/sessions") {
        return jsonResponse(200, []);
      }
      throw new Error(`unhandled fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    useDashboardStore.setState({
      tasks: [],
      taskMasterEnabled: false,
      taskMasterEnv: null,
      settings: DEFAULT_SETTINGS,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches the task list and sets taskMasterEnabled from server-info", async () => {
    await useDashboardStore.getState().refreshTasks();
    expect(useDashboardStore.getState().taskMasterEnabled).toBe(true);
    expect(useDashboardStore.getState().tasks).toEqual([TASK]);
  });

  it("fetches the task list even when taskMasterEnabled is false — the local board works regardless", async () => {
    taskMasterEnabled = false;
    await useDashboardStore.getState().refreshTasks();
    expect(useDashboardStore.getState().taskMasterEnabled).toBe(false);
    expect(useDashboardStore.getState().tasks).toEqual([TASK]);
  });

  it("only fetches /api/server-info once across repeated calls", async () => {
    await useDashboardStore.getState().refreshTasks();
    await useDashboardStore.getState().refreshTasks();
    await useDashboardStore.getState().refreshTasks();
    expect(serverInfoCalls).toBe(1);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).startsWith("/api/tasks"))).toHaveLength(
      3,
    );
  });

  it("preserves the previous task list on a transient GET /api/tasks failure", async () => {
    await useDashboardStore.getState().refreshTasks();
    expect(useDashboardStore.getState().tasks).toEqual([TASK]);

    // server-info is already cached, so this next call only fetches
    // /api/tasks — mockImplementationOnce intercepts exactly that request.
    fetchMock.mockImplementationOnce(() => Promise.reject(new Error("network down")));
    await useDashboardStore.getState().refreshTasks();

    expect(useDashboardStore.getState().tasks).toEqual([TASK]);
  });

  it("refreshes only the open tasks, keeps archived ones, and reloads all when a task leaves the board", async () => {
    const archived = { ...TASK, id: 2, status: "done", archivedAt: "2026-01-01T00:00:00.000Z" };
    let all = [TASK, archived];
    fetchMock.mockImplementation(async (input: RequestInfo | URL) =>
      jsonResponse(
        200,
        String(input) === "/api/tasks" ? all : all.filter((t) => t.archivedAt === null),
      ),
    );
    const refresh = async () => {
      fetchMock.mockClear();
      await useDashboardStore.getState().refreshTasks();
      return fetchMock.mock.calls
        .map((c) => String(c[0]))
        .filter((u) => u.startsWith("/api/tasks"));
    };

    expect(await refresh()).toEqual(["/api/tasks"]);
    expect(await refresh()).toEqual(["/api/tasks?archived=false"]);
    expect(useDashboardStore.getState().tasks).toEqual([TASK, archived]);

    all = [{ ...TASK, status: "done", archivedAt: "2026-01-02T00:00:00.000Z" }];
    expect(await refresh()).toEqual(["/api/tasks?archived=false", "/api/tasks"]);
    expect(useDashboardStore.getState().tasks).toEqual(all);

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    expect(await refresh()).toEqual(["/api/tasks"]);
    vi.restoreAllMocks();
  });

  it.each([
    ["deleteTask", () => useDashboardStore.getState().deleteTask(2)],
    ["clearDoneTasks", () => useDashboardStore.getState().clearDoneTasks()],
  ])("drops a deleted archived task after %s, also during a full load", async (_name, remove) => {
    const archived = { ...TASK, id: 2, status: "done", archivedAt: "2026-01-01T00:00:00.000Z" };
    let all = [TASK, archived];
    let release: (() => void) | undefined;
    let hold = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") !== "GET") {
        all = [TASK];
        return jsonResponse(200, {});
      }
      const rows = String(input) === "/api/tasks" ? all : [TASK];
      if (hold && String(input) === "/api/tasks")
        await new Promise<void>((resolve) => (release = resolve));
      return jsonResponse(200, rows);
    });
    const { refreshTasks } = useDashboardStore.getState();
    const settled = () =>
      vi.waitFor(() => expect(useDashboardStore.getState().tasks).toEqual([TASK]));
    const nextMs = () => new Promise((resolve) => setTimeout(resolve, 2));

    await refreshTasks();
    await nextMs();
    await remove();
    await settled();

    // Again, with the delete landing while a full load that still has the row runs.
    all = [TASK, archived];
    useDashboardStore.setState({ tasks: [] });
    hold = true;
    void refreshTasks();
    await vi.waitFor(() => expect(release).toBeDefined());
    await nextMs();
    await remove();
    await nextMs();
    hold = false;
    release!();
    await refreshTasks();
    await settled();
  });

  it("re-fetches once more when a call arrives while one is already in flight, instead of silently dropping it (independent review, PR #477)", async () => {
    // Prime taskMasterEnvLoaded so both refreshes below only need to
    // fetch /api/tasks, not also /api/server-info — keeps the "in flight"
    // window unambiguous.
    await useDashboardStore.getState().refreshTasks();

    const written = { ...TASK, title: "written meanwhile" };
    let releaseFirst: (() => void) | undefined;
    let tasksCallCount = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.startsWith("/api/tasks")) throw new Error(`unhandled fetch in test: ${url}`);
      tasksCallCount++;
      if (tasksCallCount === 1) {
        // Simulates a still-in-flight GET issued before a mutation's own
        // write landed — held open until the test releases it below.
        return new Promise<Response>((resolve) => {
          releaseFirst = () => resolve(jsonResponse(200, [TASK]));
        });
      }
      // The second call reflects state a mutation has since changed —
      // this is what a real createTask/updateTask/... call's own
      // `refreshTasks()` is trying to observe.
      return Promise.resolve(jsonResponse(200, [written]));
    });

    void useDashboardStore.getState().refreshTasks();
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());

    // Simulates the mutation's own post-write refreshTasks() call, arriving
    // while the (now-stale) first GET is still in flight.
    const second = useDashboardStore.getState().refreshTasks();
    const third = useDashboardStore.getState().refreshTasks();
    expect(third).toBe(second);

    releaseFirst!();
    await second;

    expect(tasksCallCount).toBe(2);
    expect(useDashboardStore.getState().tasks).toEqual([written]);
  });

  it("claimTask returns the spawned session and refreshes sessions + tasks", async () => {
    tasksResponse = []; // simulates the claimed task dropping out of the ready column
    const session = await useDashboardStore.getState().claimTask(1);
    expect(session).toMatchObject({ id: 99, projectId: 1 });
    expect(useDashboardStore.getState().toasts.map((t) => t.message)).toContain(
      "Queued. It starts when a slot is free.",
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks/1/claim",
      expect.objectContaining({ method: "POST" }),
    );
    await vi.waitFor(() => expect(useDashboardStore.getState().tasks).toEqual([]));
  });

  it("claimTask says nothing when a slot is free", async () => {
    fetchMock.mockImplementation(async () => jsonResponse(202, { ...TASK, waitingForSlot: false }));
    useDashboardStore.setState({ toasts: [] });
    await useDashboardStore.getState().claimTask(1);
    expect(useDashboardStore.getState().toasts).toEqual([]);
  });

  it("approveTask returns the updated task and refreshes the list", async () => {
    const task = await useDashboardStore.getState().approveTask(1);
    expect(task.status).toBe("done");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks/1/approve",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("rejectTask sends feedback and refreshes sessions + tasks", async () => {
    const task = await useDashboardStore.getState().rejectTask(1, "please fix X");
    expect(task.status).toBe("in_progress");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks/1/reject",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ feedback: "please fix X" }),
      }),
    );
  });

  // #483
  it("retryTask returns the queued task and refreshes the task list", async () => {
    tasksResponse = []; // simulates the retried task dropping out of the failed column
    const task = await useDashboardStore.getState().retryTask(1);
    expect(task).toMatchObject({ id: 1, status: "ready" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks/1/retry",
      expect.objectContaining({ method: "POST" }),
    );
    await vi.waitFor(() => expect(useDashboardStore.getState().tasks).toEqual([]));
  });

  // #3194 — "Start fresh" on a retry that is waiting for its original host.
  it("startFreshTask re-queues the task and refreshes the task list", async () => {
    tasksResponse = []; // the re-queued task is a new claim, not a failed one
    const task = await useDashboardStore.getState().startFreshTask(1);
    expect(task).toMatchObject({ id: 1, status: "ready" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks/1/start-fresh",
      expect.objectContaining({ method: "POST" }),
    );
    await vi.waitFor(() => expect(useDashboardStore.getState().tasks).toEqual([]));
  });

  it("giveUpTask sends a reason and refreshes the list", async () => {
    const task = await useDashboardStore.getState().giveUpTask(1, "wrong approach");
    expect(task.status).toBe("failed");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks/1/give-up",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ reason: "wrong approach" }),
      }),
    );
  });
});

describe("store.createTask / updateTask / deleteTask (local-board CRUD, 6.9/#233)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearTaskMasterEnvCacheForTests();
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/server-info") {
        return jsonResponse(200, {
          ...SERVER_INFO_BASE,
          taskMasterEnabled: false,
          taskMasterEnv: taskMasterEnv(false),
        });
      }
      if (url === "/api/tasks" && init?.method === "POST") {
        return jsonResponse(200, makeTask({ id: 2, title: "New task", issueNumber: null }));
      }
      if (url === "/api/tasks") {
        return jsonResponse(200, []);
      }
      if (url === "/api/tasks/2" && init?.method === "PATCH") {
        return jsonResponse(200, makeTask({ id: 2, status: "ready", boardOrder: 1 }));
      }
      if (
        (url === "/api/tasks/2" || url === "/api/tasks/2?force=true") &&
        init?.method === "DELETE"
      ) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`unhandled fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    useDashboardStore.setState({
      tasks: [],
      taskMasterEnabled: false,
      taskMasterEnv: null,
      settings: DEFAULT_SETTINGS,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("createTask posts the new task and refreshes the list", async () => {
    const task = await useDashboardStore.getState().createTask(1, "New task");
    expect(task.title).toBe("New task");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ projectId: 1, title: "New task", body: undefined }),
      }),
    );
  });

  it("updateTask patches boardOrder/status and refreshes the list", async () => {
    const task = await useDashboardStore
      .getState()
      .updateTask(2, { status: "ready", boardOrder: 1 });
    expect(task).toMatchObject({ status: "ready", boardOrder: 1 });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks/2",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ status: "ready", boardOrder: 1 }),
      }),
    );
  });

  it("deleteTask sends DELETE and refreshes the list", async () => {
    await useDashboardStore.getState().deleteTask(2);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks/2",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  // #2723 — a 204 is a clean Abandon. A 200 means the task is gone but part of
  // the host-side cleanup lost its connection mid-request, so it may or may not
  // have run: the store says so in a toast, since the drawer closes right after.
  it("deleteTask raises a toast when the Abandon's cleanup outcome is unknown", async () => {
    useDashboardStore.setState({ toasts: [] });
    const message = "Host connection lost mid-request: the branch delete MAY HAVE BEEN DELIVERED";
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse(200, { outcomeUnknown: ["the branch delete"], message }),
    );
    await useDashboardStore.getState().deleteTask(2, { force: true });
    expect(useDashboardStore.getState().toasts).toEqual([
      expect.objectContaining({ message, kind: "error" }),
    ]);
  });

  it("deleteTask raises no toast for a clean delete", async () => {
    useDashboardStore.setState({ toasts: [] });
    await useDashboardStore.getState().deleteTask(2);
    expect(useDashboardStore.getState().toasts).toEqual([]);
  });

  // #1014 (Abandon) — force is opt-in via the querystring, mirroring
  // api/hosts.ts's deleteHost cascade pattern; a plain call must never send
  // it.
  it("deleteTask with force sends ?force=true", async () => {
    await useDashboardStore.getState().deleteTask(2, { force: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tasks/2?force=true",
      expect.objectContaining({ method: "DELETE" }),
    );
  });
});

describe("store proposal actions", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("approveProposal posts what the human saw, then refreshes the task list", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url.endsWith("/approve-proposal")
        ? jsonResponse(200, makeTask({ id: 3, proposalState: "approved" }))
        : jsonResponse(200, []),
    );
    vi.stubGlobal("fetch", fetchMock);
    const refreshTasks = vi.fn(async () => {});
    useDashboardStore.setState({ refreshTasks });
    await useDashboardStore.getState().approveProposal(3, { title: "t", body: "b" });
    const call = fetchMock.mock.calls.find((c) =>
      String(c[0]).endsWith("/api/tasks/3/approve-proposal"),
    )!;
    expect(JSON.parse((call[1] as RequestInit).body as string)).toEqual({ title: "t", body: "b" });
    expect(refreshTasks).toHaveBeenCalled();
  });

  it("dismissProposal posts, then refreshes the task list", async () => {
    const fetchMock = vi.fn(async (_url: string) => jsonResponse(200, makeTask({ id: 3 })));
    vi.stubGlobal("fetch", fetchMock);
    const refreshTasks = vi.fn(async () => {});
    useDashboardStore.setState({ refreshTasks });
    await useDashboardStore.getState().dismissProposal(3);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/tasks/3/dismiss-proposal");
    expect(refreshTasks).toHaveBeenCalled();
  });
});
