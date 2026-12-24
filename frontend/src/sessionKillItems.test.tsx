// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { sessionKillItems } from "./sessionKillItems.js";
import { useDashboardStore } from "./store/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { mockFetch } from "./test/mockFetch.js";
import { makeSession } from "./test/fixtures.js";
import { resetStore } from "./test/resetStore.js";

const PARENT = makeSession({ id: 1 });
const child = (id: number) => makeSession({ id, parentSessionId: 1 });

function items(sessions = [PARENT], confirmBeforeKill = true, onSessionEnded = vi.fn()) {
  return sessionKillItems(PARENT, { sessions, confirmBeforeKill, onSessionEnded });
}

function stubDelete(status: number) {
  const result = mockFetch({
    "DELETE /api/sessions/:id": () =>
      status === 204 ? new Response(null, { status }) : jsonResponse(status, { message: "nope" }),
    "GET /api/sessions": () => jsonResponse(200, []),
  });
  vi.stubGlobal("fetch", result.fetchMock);
  return result.fetchMock;
}

beforeEach(() => resetStore());
afterEach(() => vi.unstubAllGlobals());

describe("sessionKillItems", () => {
  it("offers one item without children, and the confirm setting decides its second tap", () => {
    expect(items().map((i) => [i.label, i.confirm])).toEqual([["Kill session", true]]);
    expect(items([PARENT], false)[0]!.confirm).toBe(false);
  });

  it("offers both choices with children, each keyed and confirmed on its own", () => {
    expect(items([PARENT, child(2)]).map((i) => i.label)).toEqual([
      "Kill this session only (1 child keeps running)",
      "Kill with 1 child",
    ]);
    const several = items([PARENT, child(2), child(3)], false);
    expect(several.map((i) => [i.key, i.label, i.confirm])).toEqual([
      ["kill-1", "Kill this session only (2 children keep running)", true],
      ["kill-all-1", "Kill with 2 children", true],
    ]);
  });

  it("offers nothing for a session that has ended", () => {
    for (const status of ["killed", "exited"] as const) {
      const ended = makeSession({ id: 1, status });
      expect(
        sessionKillItems(ended, {
          sessions: [ended],
          confirmBeforeKill: true,
          onSessionEnded: vi.fn(),
        }),
      ).toEqual([]);
    }
  });

  it("deletes with the chosen cascade and reports the end after success", async () => {
    const fetchMock = stubDelete(204);
    const onSessionEnded = vi.fn();
    const [only, all] = items([PARENT, child(2)], true, onSessionEnded);
    only!.onClick();
    all!.onClick();
    await waitFor(() => expect(onSessionEnded).toHaveBeenCalledTimes(2));
    const urls = fetchMock.mock.calls.filter((c) => c[1]?.method === "DELETE").map((c) => c[0]);
    expect(urls).toEqual(["/api/sessions/1", "/api/sessions/1?cascade=kill"]);
  });

  it("keeps the pane and reports the error when the request fails", async () => {
    stubDelete(500);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const reportError = vi.fn();
    useDashboardStore.setState({ reportError });
    const onSessionEnded = vi.fn();
    items([PARENT], true, onSessionEnded)[0]!.onClick();
    await waitFor(() =>
      expect(reportError).toHaveBeenCalledWith(
        "Could not kill the session.",
        expect.stringContaining("nope"),
      ),
    );
    expect(onSessionEnded).not.toHaveBeenCalled();
  });
});
