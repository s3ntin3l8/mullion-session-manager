import type { FastifyInstance } from "fastify";

/**
 * One-line `app.inject` calls for the route suites (#3734).
 *
 * A route test's request is almost always a method, a URL and maybe a JSON
 * body, and spelling each one out as a five-line `app.inject({ ... })` object
 * made the request boilerplate a large share of the sessions and tasks route
 * suites. These pass exactly what the long form passed — `payload` and
 * `headers` are omitted from the request when the caller gives none — so a
 * call site can switch between the two forms without changing the request.
 */
type Injectable = Pick<FastifyInstance, "inject">;
type Headers = Record<string, string>;

function send(
  app: Injectable,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  url: string,
  payload?: object,
  headers?: Headers,
) {
  return app.inject({
    method,
    url,
    ...(payload === undefined ? {} : { payload }),
    ...(headers === undefined ? {} : { headers }),
  });
}

export const GET = (app: Injectable, url: string, headers?: Headers) =>
  send(app, "GET", url, undefined, headers);
export const POST = (app: Injectable, url: string, payload?: object, headers?: Headers) =>
  send(app, "POST", url, payload, headers);
export const PATCH = (app: Injectable, url: string, payload?: object, headers?: Headers) =>
  send(app, "PATCH", url, payload, headers);
export const PUT = (app: Injectable, url: string, payload?: object, headers?: Headers) =>
  send(app, "PUT", url, payload, headers);
export const DELETE = (app: Injectable, url: string, payload?: object, headers?: Headers) =>
  send(app, "DELETE", url, payload, headers);

/** POST /api/sessions with `payload` and return the new session's id. */
export async function createSessionId(
  app: Injectable,
  payload: Record<string, unknown>,
): Promise<number> {
  const res = await POST(app, "/api/sessions", payload);
  return res.json().id as number;
}
