import { vi } from "vitest";
import type { Session } from "../api/index.js";
import { jsonResponse } from "./jsonResponse.js";
import { mockFetch } from "./mockFetch.js";

// A session list that a DELETE really shortens, for the menus that kill from a
// list: the store re-reads it after every kill.
export function stubKillBackend(initial: Session[], options: { fail?: boolean } = {}) {
  let sessions = initial;
  const result = mockFetch({
    "DELETE /api/sessions/:id": ({ params }) => {
      if (options.fail) return jsonResponse(500, { message: "nope" });
      sessions = sessions.filter((s) => s.id !== Number(params.id));
      return new Response(null, { status: 204 });
    },
    "GET /api/sessions": () => jsonResponse(200, sessions),
    // What a launcher beside the list asks for.
    "GET /api/hosts": () => jsonResponse(200, []),
    "GET /api/projects/:id/actions": () => jsonResponse(200, []),
    "GET /api/projects/:id/git-branches": () => new Response(null, { status: 204 }),
  });
  vi.stubGlobal("fetch", result.fetchMock);
  return {
    deletes: () =>
      result.fetchMock.mock.calls.filter((c) => c[1]?.method === "DELETE").map((c) => String(c[0])),
  };
}
