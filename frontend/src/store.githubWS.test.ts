// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useDashboardStore } from "./store/index.js";

// /ws/github integration — mirrors store.tasksStream.test.ts's own
// convention (mock the platform WebSocket, not a client wrapper).
class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = MockWebSocket.CONNECTING;
  readonly OPEN = MockWebSocket.OPEN;
  readonly CLOSING = MockWebSocket.CLOSING;
  readonly CLOSED = MockWebSocket.CLOSED;

  readyState = MockWebSocket.CONNECTING;
  url: string;
  private listeners: Record<string, ((event: { data?: unknown }) => void)[]> = {};
  // A spy (not a bare no-op) — P12's subscribe/unsubscribe tests below need
  // to assert on the exact frames sent.
  send = vi.fn();

  constructor(url: string) {
    this.url = url;
    instances.push(this);
  }

  addEventListener(type: string, cb: (event: { data?: unknown }) => void) {
    (this.listeners[type] ??= []).push(cb);
  }

  private emit(type: string, data?: unknown) {
    for (const cb of this.listeners[type] ?? []) cb({ data });
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.emit("close");
  }

  __open() {
    this.readyState = MockWebSocket.OPEN;
    this.emit("open");
  }

  __message(data: unknown) {
    this.emit("message", data);
  }
}

let instances: MockWebSocket[] = [];

const trigger = (projectId: number) =>
  useDashboardStore.getState().prsRefreshTriggerByProject[projectId] ?? 0;

describe("store /ws/github integration", () => {
  beforeEach(() => {
    instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("connects exactly one WebSocket to /ws/github on connectGitHubWS()", () => {
    const stop = useDashboardStore.getState().connectGitHubWS();
    expect(instances).toHaveLength(1);
    expect(instances[0].url).toMatch(/\/ws\/github$/);
    stop();
  });

  // The bug this pass fixes: prsRefreshTrigger alone only ever reaches
  // GitHubPanel's own effect dependency — every other consumer
  // (Sidebar's SessionRow, UnifiedBoard's TaskCard, TaskDetail) reads
  // prsByProject directly and previously only saw a real GitHub push after
  // refreshGitRefs' own ~60s throttle next fired. Debounced (Hermes review,
  // PR #577/#580 — refreshGitRefs itself has no time throttle, only
  // in-flight dedup, so a burst of events would otherwise fire one refetch
  // per event) — same shape as store.tasksStream.test.ts's own debounce test.
  it("refreshes prsByProject (not just prsRefreshTrigger) on a message carrying a projectId", async () => {
    vi.useFakeTimers();
    const refreshGitRefs = vi.fn(async () => {});
    useDashboardStore.setState({ refreshGitRefs });
    const stop = useDashboardStore.getState().connectGitHubWS();
    instances[0].__open();
    const triggerBefore = trigger(1);

    instances[0].__message(JSON.stringify({ projectId: 1 }));

    expect(refreshGitRefs).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(refreshGitRefs).toHaveBeenCalledTimes(1);
    expect(trigger(1)).toBe(triggerBefore + 1);

    stop();
  });

  it("ignores an open and a message queued before the connection was closed", () => {
    const stop = useDashboardStore.getState().connectGitHubWS();
    const triggerBefore = trigger(1);
    stop();

    instances[0].__open();
    instances[0].__message(JSON.stringify({ projectId: 1 }));

    expect(useDashboardStore.getState().githubWSConnected).toBe(false);
    expect(trigger(1)).toBe(triggerBefore);
  });

  it("bumps only the trigger of the project the event is about", () => {
    const stop = useDashboardStore.getState().connectGitHubWS();
    instances[0].__open();

    const before = [trigger(1), trigger(2)];

    instances[0].__message(JSON.stringify({ projectId: 1 }));

    expect(trigger(1)).toBe(before[0] + 1);
    expect(trigger(2)).toBe(before[1]);
    stop();
  });

  it("marks only that project's cached GitHub entries stale", () => {
    useDashboardStore.setState({
      githubCache: {
        "1:status": { data: { a: 1 }, fetchedAt: 123, error: null },
        "2:status": { data: { a: 2 }, fetchedAt: 456, error: null },
      },
    });
    const stop = useDashboardStore.getState().connectGitHubWS();
    instances[0].__open();

    instances[0].__message(JSON.stringify({ projectId: 1 }));

    const cache = useDashboardStore.getState().githubCache;
    expect(cache["1:status"].fetchedAt).toBe(0);
    expect(cache["1:status"].data).toEqual({ a: 1 });
    expect(cache["2:status"].fetchedAt).toBe(456);
    stop();
  });

  it("drops a response that was in flight when an event for its project arrived", async () => {
    let resolve!: (v: string) => void;
    const slow = useDashboardStore
      .getState()
      .githubFetch("1:late", () => new Promise<string>((r) => (resolve = r)));
    const stop = useDashboardStore.getState().connectGitHubWS();
    instances[0].__open();

    instances[0].__message(JSON.stringify({ projectId: 1 }));
    resolve("pre-event");
    await slow;

    expect(useDashboardStore.getState().githubCache["1:late"]).toBeUndefined();
    stop();
  });

  it("debounces a burst of messages (e.g. a check suite's started/completed events) into a single refresh", async () => {
    vi.useFakeTimers();
    const refreshGitRefs = vi.fn(async () => {});
    useDashboardStore.setState({ refreshGitRefs });
    const stop = useDashboardStore.getState().connectGitHubWS();
    instances[0].__open();
    const triggerBefore = trigger(1);

    instances[0].__message(JSON.stringify({ projectId: 1 }));
    instances[0].__message(JSON.stringify({ projectId: 1 }));
    instances[0].__message(JSON.stringify({ projectId: 1 }));

    await vi.advanceTimersByTimeAsync(300);
    expect(refreshGitRefs).toHaveBeenCalledTimes(1);
    // prsRefreshTrigger itself is NOT debounced — every message still bumps
    // it, since GitHubPanel's own effect is cheap and unrelated to the
    // refetch cost this debounce protects against.
    expect(trigger(1)).toBe(triggerBefore + 3);

    stop();
  });

  // Production incident this pass fixes: an unscoped refreshGitRefs() call
  // here refetched EVERY project's git-branches + github/prs on every
  // debounce tick, regardless of which project's event triggered it. A
  // busy check suite firing faster than the 250ms debounce window kept
  // re-triggering that full-refetch, exhausting git-branches' 30/min rate
  // limit within seconds and starving an unrelated dialog's own fetch.
  it("scopes the refresh to the project id(s) an event actually named", async () => {
    vi.useFakeTimers();
    const refreshGitRefs = vi.fn(async () => {});
    useDashboardStore.setState({ refreshGitRefs });
    const stop = useDashboardStore.getState().connectGitHubWS();
    instances[0].__open();

    instances[0].__message(JSON.stringify({ projectId: "12" }));
    await vi.advanceTimersByTimeAsync(300);

    expect(refreshGitRefs).toHaveBeenCalledExactlyOnceWith([12]);

    stop();
  });

  it("merges project ids from a burst spanning multiple projects into one scoped refresh", async () => {
    vi.useFakeTimers();
    const refreshGitRefs = vi.fn(async () => {});
    useDashboardStore.setState({ refreshGitRefs });
    const stop = useDashboardStore.getState().connectGitHubWS();
    instances[0].__open();

    instances[0].__message(JSON.stringify({ projectId: "1" }));
    instances[0].__message(JSON.stringify({ projectId: "2" }));
    instances[0].__message(JSON.stringify({ projectId: "1" }));

    await vi.advanceTimersByTimeAsync(300);
    expect(refreshGitRefs).toHaveBeenCalledExactlyOnceWith([1, 2]);

    // A later, separate burst starts from an empty accumulator rather than
    // re-including project 1/2 from the already-fired batch above.
    instances[0].__message(JSON.stringify({ projectId: "3" }));
    await vi.advanceTimersByTimeAsync(300);
    expect(refreshGitRefs).toHaveBeenLastCalledWith([3]);

    stop();
  });

  it("does not refresh on a message with no projectId", async () => {
    vi.useFakeTimers();
    const refreshGitRefs = vi.fn(async () => {});
    useDashboardStore.setState({ refreshGitRefs });
    const stop = useDashboardStore.getState().connectGitHubWS();
    instances[0].__open();

    instances[0].__message(JSON.stringify({ type: "ping" }));
    await vi.advanceTimersByTimeAsync(300);

    expect(refreshGitRefs).not.toHaveBeenCalled();

    stop();
  });

  it("ignores a malformed frame without throwing", () => {
    const stop = useDashboardStore.getState().connectGitHubWS();
    instances[0].__open();

    expect(() => instances[0].__message("not json")).not.toThrow();

    stop();
  });

  // P12 — unsubscribeFromGitHubProject used to only delete the local
  // gitHubWSSubscriptions entry; the server was never told, so it kept
  // pushing events for a project whose UI section had already unmounted.
  // Mirrors subscribeToGitHubProject's own frame shape/send mechanism (see
  // that action right above this one in store.ts).
  describe("P12 — subscribe/unsubscribe frames", () => {
    it("sends a subscribe frame immediately when the socket is already open", () => {
      const stop = useDashboardStore.getState().connectGitHubWS();
      instances[0].__open();
      instances[0].send.mockClear();

      useDashboardStore.getState().subscribeToGitHubProject(7);

      expect(instances[0].send).toHaveBeenCalledWith(
        JSON.stringify({ type: "subscribe", projectId: 7 }),
      );

      useDashboardStore.getState().unsubscribeFromGitHubProject(7);
      stop();
    });

    it("sends an unsubscribe frame mirroring the subscribe frame's shape", () => {
      const stop = useDashboardStore.getState().connectGitHubWS();
      instances[0].__open();
      useDashboardStore.getState().subscribeToGitHubProject(7);
      instances[0].send.mockClear();

      useDashboardStore.getState().unsubscribeFromGitHubProject(7);

      expect(instances[0].send).toHaveBeenCalledWith(
        JSON.stringify({ type: "unsubscribe", projectId: 7 }),
      );

      stop();
    });

    // Ref-counting: GitHubPanel, the sidebar's project rows and the right
    // sidebar's GitHub view can watch one project at the same time.
    it("keeps a project subscribed until its LAST subscriber leaves", () => {
      const stop = useDashboardStore.getState().connectGitHubWS();
      instances[0].__open();
      const { subscribeToGitHubProject, unsubscribeFromGitHubProject } =
        useDashboardStore.getState();
      subscribeToGitHubProject(31);
      subscribeToGitHubProject(31);
      instances[0].send.mockClear();

      unsubscribeFromGitHubProject(31);
      // One subscriber remains: no frame, still replayed on reconnect.
      expect(instances[0].send).not.toHaveBeenCalled();
      const stop2 = useDashboardStore.getState().connectGitHubWS();
      instances[1].__open();
      const replayed = instances[1].send.mock.calls.map(
        (c) => (JSON.parse(c[0] as string) as { projectId: number }).projectId,
      );
      expect(replayed).toContain(31);

      // The store now talks to the newest socket (instances[1]).
      instances[1].send.mockClear();
      unsubscribeFromGitHubProject(31);
      expect(instances[1].send).toHaveBeenCalledWith(
        JSON.stringify({ type: "unsubscribe", projectId: 31 }),
      );

      stop();
      stop2();
    });

    it("does not throw when unsubscribing while the socket isn't open yet", () => {
      const stop = useDashboardStore.getState().connectGitHubWS();
      // Deliberately no __open() — readyState stays CONNECTING.

      expect(() => useDashboardStore.getState().unsubscribeFromGitHubProject(7)).not.toThrow();
      expect(instances[0].send).not.toHaveBeenCalled();

      stop();
    });

    it("a fresh connection's re-subscribe no longer includes a project that was unsubscribed", () => {
      // connectGitHubWS's own onopen replays every project still in the
      // local gitHubWSSubscriptions set (see store.ts) — this is what
      // proves unsubscribeFromGitHubProject's local `.delete(projectId)`
      // (unchanged by this fix) and its new frame-send are both still
      // correct together: project 7 must be gone from BOTH.
      const stop = useDashboardStore.getState().connectGitHubWS();
      instances[0].__open();
      useDashboardStore.getState().subscribeToGitHubProject(7);
      useDashboardStore.getState().unsubscribeFromGitHubProject(7);
      stop();

      // A fresh connection (e.g. after a reconnect) re-subscribes every
      // project still in the local set on its own open.
      const stop2 = useDashboardStore.getState().connectGitHubWS();
      instances[1].__open();

      const subscribedProjectIds = instances[1].send.mock.calls
        .map((call) => JSON.parse(call[0] as string) as { type: string; projectId: number })
        .filter((frame) => frame.type === "subscribe")
        .map((frame) => frame.projectId);
      expect(subscribedProjectIds).not.toContain(7);

      stop2();
    });
  });

  describe("reconnect", () => {
    const subscribed = [41, 42];
    let refresh: ReturnType<typeof vi.fn<(projectId: number) => void>>;
    let realRefresh: (projectId: number) => void;
    let stop: () => void;

    const frames = (socket: MockWebSocket) =>
      socket.send.mock.calls.map((c) => JSON.parse(c[0] as string) as unknown);
    const expectedFrames = subscribed.map((projectId) => ({ type: "subscribe", projectId }));

    beforeEach(() => {
      vi.useFakeTimers();
      refresh = vi.fn();
      realRefresh = useDashboardStore.getState().refreshGithubProject;
      useDashboardStore.setState({ refreshGithubProject: refresh });
      for (const id of subscribed) useDashboardStore.getState().subscribeToGitHubProject(id);
      stop = useDashboardStore.getState().connectGitHubWS();
    });

    afterEach(() => {
      stop();
      for (const id of subscribed) useDashboardStore.getState().unsubscribeFromGitHubProject(id);
      useDashboardStore.setState({ refreshGithubProject: realRefresh });
    });

    it("opens a new socket after a close and subscribes each project again", async () => {
      instances[0].__open();
      instances[0].close();
      expect(useDashboardStore.getState().githubWSConnected).toBe(false);

      await vi.advanceTimersByTimeAsync(500);
      expect(instances).toHaveLength(2);
      instances[1].__open();

      expect(frames(instances[1])).toEqual(expectedFrames);
      expect(useDashboardStore.getState().githubWSConnected).toBe(true);
    });

    it("refreshes each subscribed project once per reconnect, not on the first connect", async () => {
      instances[0].__open();
      expect(refresh).not.toHaveBeenCalled();

      instances[0].close();
      await vi.advanceTimersByTimeAsync(500);
      instances[1].close();
      await vi.advanceTimersByTimeAsync(1000);
      expect(refresh).not.toHaveBeenCalled();

      instances[2].__open();
      expect(refresh.mock.calls).toEqual(subscribed.map((id) => [id]));
    });

    it("grows the delay over repeated failures, caps it, and resets after an open", async () => {
      for (const delay of [500, 1000, 2000, 4000, 8000, 8000]) {
        const count = instances.length;
        instances[count - 1].close();
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(instances).toHaveLength(count);
        await vi.advanceTimersByTimeAsync(1);
        expect(instances).toHaveLength(count + 1);
      }

      const count = instances.length;
      instances[count - 1].__open();
      instances[count - 1].close();
      await vi.advanceTimersByTimeAsync(500);
      expect(instances).toHaveLength(count + 1);
    });

    it("cancels a pending reconnect on cleanup", async () => {
      instances[0].close();
      stop();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(instances).toHaveLength(1);
    });

    it("leaves one live socket after mount, cleanup, mount", async () => {
      stop();
      stop = useDashboardStore.getState().connectGitHubWS();
      instances[1].__open();

      // A browser delivers the replaced socket's close late.
      instances[0].close();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(instances).toHaveLength(2);
      expect(useDashboardStore.getState().githubWSConnected).toBe(true);
    });

    it("ignores a late close from a socket it has already replaced", async () => {
      instances[0].close();
      await vi.advanceTimersByTimeAsync(500);
      instances[1].__open();

      instances[0].close();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(instances).toHaveLength(2);
      expect(useDashboardStore.getState().githubWSConnected).toBe(true);
    });
  });
});
