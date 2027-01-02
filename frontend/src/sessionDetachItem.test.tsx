// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { sessionDetachItem } from "./sessionDetachItem.js";
import { useDashboardStore } from "./store/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { mockFetch } from "./test/mockFetch.js";
import { makeSession } from "./test/fixtures.js";
import { resetStore } from "./test/resetStore.js";

const parent = makeSession({ id: 1 });
const kids = [2, 3].map((id) => makeSession({ id, parentSessionId: 1 }));
const ended = makeSession({ id: 4, parentSessionId: 1, status: "exited" });
const family = [parent, ...kids, ended];

beforeEach(() => resetStore());
afterEach(() => vi.unstubAllGlobals());

describe("sessionDetachItem", () => {
  it("is offered to a parent and a running child, not to others or a task's family", () => {
    expect(sessionDetachItem(parent, family)?.label).toBe("Detach 2 children");
    expect(sessionDetachItem(kids[0]!, family)?.label).toBe("Detach from parent");
    expect(sessionDetachItem(ended, family)).toBeNull();
    expect(sessionDetachItem(parent, [parent])).toBeNull();
    const worker = makeSession({ id: 1, taskId: 9 });
    expect(sessionDetachItem(worker, [worker, ...kids])).toBeNull();
    expect(sessionDetachItem(kids[0]!, [worker, ...kids])).toBeNull();
  });

  it("detaches every running child and reports a refusal", async () => {
    const { fetchMock } = mockFetch({
      "PATCH /api/sessions/:id": ({ params }) =>
        params.id === "3" ? jsonResponse(409, { message: "nope" }) : jsonResponse(200, {}),
      "GET /api/sessions": () => jsonResponse(200, []),
    });
    vi.stubGlobal("fetch", fetchMock);
    const reportError = vi.fn();
    useDashboardStore.setState({ reportError });

    sessionDetachItem(parent, family)!.onClick();

    await waitFor(() => expect(reportError).toHaveBeenCalledTimes(1));
    const patches = fetchMock.mock.calls.filter((c) => c[1]?.method === "PATCH");
    expect(patches.map((c) => [c[0], c[1]?.body])).toEqual(
      [2, 3].map((id) => [`/api/sessions/${id}`, '{"parentSessionId":null}']),
    );
  });
});
