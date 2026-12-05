// The app lifecycle and host lookups the hosts-route suites
// (test/routes/hosts*.test.ts) share.
import { afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { connectTestChannel, seedHostResponse } from "./hosts.js";

export type App = Awaited<ReturnType<typeof buildApp>>;

// What a test opened, closed after it in reverse order (an app before the
// agent stub it talks to), whether or not the test got to the end. A
// closer that throws skips neither the others nor the env restore.
export const closers: Array<() => Promise<unknown>> = [];

/** Registers the suite's teardown: the closers after each test, the DB after the file. */
export function useHostsRouteApps() {
  afterAll(() => {
    closeDb();
  });
  afterEach(async () => {
    let failure: unknown;
    for (const close of closers.splice(0).reverse()) await close().catch((e) => (failure ??= e));
    vi.unstubAllEnvs();
    if (failure) throw failure;
  });
}

export async function open() {
  const app = await buildApp();
  closers.push(() => app.close());
  return app;
}
/** A remote host's id, created through the API (unreachable unless a channel is connected). */
export async function remoteHostId(
  app: App,
  name: string,
  baseUrl = "http://127.0.0.1:1",
  token = "t",
) {
  return (await seedHostResponse(app, { name, baseUrl, token })).json().id as string;
}
/** A new app with a host named `name`, connected to `agent`; both closed after the test. */
export async function connectedHost(name: string, agent: FastifyInstance, baseUrl?: string) {
  await agent.ready();
  closers.push(() => agent.close());
  const app = await open();
  const id = (await seedHostResponse(app, { name, baseUrl, token: "t" })).json().id as string;
  connectTestChannel(app, agent, id);
  return { app, id };
}
export const patchHost = (app: App, id: string, payload: Record<string, unknown>) =>
  app.inject({ method: "PATCH", url: `/api/hosts/${id}`, payload });
/** The host `id` as GET /api/hosts lists it. */
export async function listedHost(app: App, id: string) {
  const res = await app.inject({ method: "GET", url: "/api/hosts" });
  return (res.json() as Array<Record<string, unknown>>).find((h) => h.id === id);
}
