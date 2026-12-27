// @vitest-environment jsdom
// Issue #4425 — `seq` restarts at 0 with its host's process: the store and the
// notifier together, with a real store behind a fake /ws/events socket.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useAttentionNotifications } from "../../hooks/useAttentionNotifications.js";
import { useDashboardStore } from "../index.js";
import { unreadEventSummary } from "../../eventDescriptions.js";
import { fromLiveEvent } from "../../eventHistory.js";
import { DEFAULT_SETTINGS } from "../../api/index.js";
import type { NotificationEvent } from "../../api/index.js";
import { NOTIFICATION_COALESCE_MS } from "../../desktopNotify.js";
import { makeSession } from "../../test/fixtures.js";

vi.mock("../../notifySound.js", () => ({ playNotificationSound: vi.fn() }));

const sockets: FakeSocket[] = [];
class FakeSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = 1;
  sent: string[] = [];
  private onMessage: (e: { data: string }) => void = () => {};
  constructor() {
    sockets.push(this);
  }
  addEventListener(type: string, cb: (e: { data: string }) => void) {
    if (type === "message") this.onMessage = cb;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
  receive(frame: unknown) {
    act(() => this.onMessage({ data: JSON.stringify(frame) }));
  }
}

const socket = () => sockets.at(-1)!;

const notified = vi.fn();
class FakeNotification {
  static permission: NotificationPermission = "granted";
  constructor() {
    notified();
  }
}

const event = (seq: number, sessionId = 1): NotificationEvent => ({
  seq,
  sessionId,
  kind: "attention",
  ts: Date.now(),
  payload: { attention: true, signal: "bell" },
});

const cursors = (bootId: string, map: Record<number, number> = {}, hostId?: string) =>
  socket().receive({
    type: "cursors",
    bootId,
    hostId,
    cursors: Object.fromEntries(
      Object.entries(map).map(([id, seen]) => [id, { seen, head: seen }]),
    ),
  });

const state = () => useDashboardStore.getState();
const unread = (id = 1) =>
  unreadEventSummary(
    id,
    state().events[id],
    state().lastSeenSeq[id] ?? 0,
    state().dismissedEventKeys,
  ).count;
const later = () => vi.advanceTimersByTime(NOTIFICATION_COALESCE_MS + 1);

let stop: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("Notification", FakeNotification);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  useDashboardStore.setState({
    events: {},
    lastSeenSeq: {},
    dismissedEventKeys: {},
    refreshSessions: () => Promise.resolve(),
    sessions: [
      makeSession({ id: 1, sessionStatus: "awaiting_permission" }),
      makeSession({ id: 2, sessionStatus: "awaiting_permission", resolvedHostId: "remote-a" }),
    ],
  });
  stop = state().startEventsStream();
  renderHook(() =>
    useAttentionNotifications({
      events: useDashboardStore((s) => s.events),
      sessions: useDashboardStore((s) => s.sessions),
      settings: DEFAULT_SETTINGS,
      activePanelId: null,
    }),
  );
});

afterEach(() => {
  stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// `count` events, each past the coalesce window, then all read.
const handle = (count: number, sessionId = 1) => {
  for (let seq = 1; seq <= count; seq++) {
    socket().receive(event(seq, sessionId));
    later();
  }
  act(() => state().markSessionRead(sessionId));
  notified.mockClear();
};

describe("after a restart (issue #4425)", () => {
  it.each([50, 200])("notifies and counts the first new event after %i handled ones", (count) => {
    cursors("boot-1");
    handle(count);

    // Session 1 is not in the frame: not attached yet after the restart.
    cursors("boot-2");
    expect(unread()).toBe(0);
    socket().receive(event(1));

    expect(notified).toHaveBeenCalledTimes(1);
    expect(unread()).toBe(1);
    expect(state().events[1].at(-1)?.wireSeq).toBe(1);
    expect(state().events[1]).toHaveLength(Math.min(count + 1, 200));

    // An ordinary reconnect replaying it: nothing new.
    later();
    cursors("boot-2", { 1: 0 });
    socket().receive({ ...state().events[1].at(-1), seq: 1, wireSeq: undefined });
    expect(notified).toHaveBeenCalledTimes(1);
    expect(unread()).toBe(1);
  });

  it("talks to the server in the server's own seq", () => {
    cursors("boot-1");
    handle(3);
    cursors("boot-2");
    socket().receive(event(1));
    socket().sent.length = 0;

    act(() => state().markSessionRead(1));
    expect(JSON.parse(socket().sent[0])).toMatchObject({ seq: 1 });
    act(() => state().markEventSeen(1, 2));
    expect(socket().sent).toHaveLength(1);

    socket().receive(event(2));
    socket().receive({ type: "seen", sessionId: 1, seq: 2 });
    expect(unread()).toBe(0);

    // Dismissals outlive the page and the history rows carry the server's seq.
    const newest = state().events[1].at(-1)!;
    act(() => state().dismissEvent(1, newest.seq));
    act(() => state().dismissEvents(1, [newest.seq - 1]));
    expect(Object.keys(state().dismissedEventKeys).map((k) => k.split(":")[1])).toEqual(["2", "1"]);
    expect(fromLiveEvent(newest).seq).toBe(2);
  });

  it("takes another client's read cursor from the new process", () => {
    cursors("boot-1");
    handle(3);
    cursors("boot-2", { 1: 1 });
    socket().receive(event(1));
    expect(unread()).toBe(0);
  });

  it("leaves the other host's sessions alone", () => {
    cursors("boot-1");
    cursors("remote-1", {}, "remote-a");
    handle(5);
    handle(5, 2);

    cursors("remote-2", {}, "remote-a");
    socket().receive(event(1, 2));
    expect(notified).toHaveBeenCalledTimes(1);
    expect(unread(2)).toBe(1);

    later();
    cursors("boot-1", { 1: 5 });
    socket().receive(event(6));
    expect(state().events[1].at(-1)).not.toHaveProperty("wireSeq");
    expect(unread()).toBe(1);
  });
});
