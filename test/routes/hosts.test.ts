import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import Fastify from "fastify";
import { buildApp } from "../../src/app.js";
import { appVersion } from "../../src/routes/server-info.js";
import {
  HOST_ADDRESS_REMOVED,
  HOST_NOTHING_TO_UPDATE,
  PER_HOST_TOKEN_REMOVED,
} from "../../src/routes/hosts.js";
import { createPairedHost, getHostRow } from "../../src/services/host-registry.js";
import { clearUpdateCheckCacheForTests } from "../../src/services/update-checker.js";
import { localProtocolInfo } from "../../src/shared/agent-protocol.js";
import { refreshRemoteHostAgents } from "../../src/services/host-agents.js";
import type { HostUpdateStatus } from "../../src/shared/api-types/hosts.js";
import {
  githubApiFetch,
  isGitHubRateLimited,
  resetGitHubRateLimitForTests,
} from "../../src/services/github-fetch.js";
import { seedHost, seedHostResponse } from "../helpers/hosts.js";
import { seedAgentIdentity, clearAgentIdentity } from "../helpers/internal-routes.js";
import {
  type App,
  closers,
  connectedHost,
  listedHost,
  open,
  patchHost,
  remoteHostId,
  useHostsRouteApps,
} from "../helpers/hosts-routes.js";
import { detectedClis } from "../helpers/detected-clis.js";

useHostsRouteApps();

/** POST /api/projects (allowDuplicate) and the new project's id. */
async function createProject(app: App, payload: Record<string, unknown>) {
  const res = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, ...payload },
  });
  return res.json().id as number;
}
describe("hosts route (issue #26)", () => {
  it("lists the seeded local host, with no token ever exposed", async () => {
    const app = await open();
    const res = await app.inject({ method: "GET", url: "/api/hosts" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      expect.objectContaining({ id: "local", isLocal: true, needsRepair: false }),
    ]);
    // The raw response body must never contain a token field at all.
    expect(res.body).not.toMatch(/authToken/i);
  });

  // Issue #1725 / roadmap 8.11 — the DRAIN flag: a host can be parked, so
  // the placement policy stops choosing it for new work.
  it("parks a host and un-parks it, and the flag survives a restart", async () => {
    const app = await buildApp(); // closed below: the close is the restart
    const created = await seedHostResponse(app, { name: "parked", token: "t" });
    const hostId = created.json().id as string;
    // A new host is never parked.
    expect(created.json().drained).toBe(false);

    const parked = await patchHost(app, hostId, { drained: true });
    expect(parked.statusCode).toBe(200);
    expect(parked.json().drained).toBe(true);

    expect((await listedHost(app, hostId))?.drained).toBe(true);

    // The flag is a COLUMN, so it survives a primary restart — an
    // operator's decision to park a machine must not expire with the
    // process. Re-opening the app on the same database is the restart.
    //
    // The restart happens WHILE THE HOST IS PARKED: parking, closing,
    // reopening, and only then reading the flag back. Restarting after
    // un-parking would prove nothing — it would re-assert the column's
    // default, and would stay green even if the flag were never
    // persisted at all.
    await app.close();
    const restarted = await open();
    expect((await listedHost(restarted, hostId))?.drained).toBe(true);

    // And it can still be un-parked after the restart.
    const unparked = await patchHost(restarted, hostId, { drained: false });
    expect(unparked.statusCode).toBe(200);
    expect(unparked.json().drained).toBe(false);
  });

  it("sets a remote host's role to burst and back; main and local are refused (issue #2239)", async () => {
    const app = await open();
    const created = await seedHostResponse(app, { name: "laptop", token: "t" });
    const hostId = created.json().id as string;
    expect(created.json().role).toBe("worker");

    const burst = await patchHost(app, hostId, { role: "burst" });
    expect(burst.statusCode).toBe(200);
    expect(burst.json().role).toBe("burst");

    const main = await patchHost(app, hostId, { role: "main" });
    expect(main.statusCode).toBe(400);

    const local = await patchHost(app, "local", { role: "burst" });
    expect(local.statusCode).toBe(400);

    expect((await listedHost(app, "local"))?.role).toBe("main");
    expect((await listedHost(app, hostId))?.role).toBe("burst");
  });

  it("parks the LOCAL host — parking the primary is how you drain it", async () => {
    // The local host takes no other edits (it has no identity to edit),
    // but the drain flag is a PLACEMENT decision, not an edit of its
    // identity — and it is the one thing about the primary an operator
    // needs to be able to change. Parking it is what makes the
    // no-eligible-host fallback reachable.
    const app = await open();
    const parked = await patchHost(app, "local", { drained: true });
    expect(parked.statusCode).toBe(200);
    expect(parked.json().drained).toBe(true);

    // Everything else about the local host is still off limits.
    const renamed = await patchHost(app, "local", { name: "not this machine" });
    expect(renamed.statusCode).toBe(400);

    // And a body that carries the drain flag ALONG WITH something else is
    // refused too — otherwise the whole patch (the name, the token) would
    // be applied to the primary, which is exactly what the check above
    // exists to prevent.
    const smuggled = await patchHost(app, "local", {
      drained: true,
      name: "pwned",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    expect(smuggled.statusCode).toBe(400);
    const local = (await listedHost(app, "local"))!;
    expect(local.name).toBe("Local");
    // Still parked from the legitimate call above — the smuggled body
    // changed nothing.
    expect(local.drained).toBe(true);
  });

  it("parks a host WITHOUT touching anything that runs on it", async () => {
    // Draining is an INTENT, not an action: no session is killed, no
    // worktree removed, no agent contacted. The host stays exactly as it
    // was — it just stops being CHOSEN for new work.
    const app = await open();
    const hostId = await remoteHostId(app, "busy");

    const parked = await patchHost(app, hostId, { drained: true });
    expect(parked.statusCode).toBe(200);

    // The row is otherwise untouched: same name, same origin. Parking is not a teardown and not a rename.
    const host = (await listedHost(app, hostId))!;
    expect(host.drained).toBe(true);
    expect(host.origin).toBe("manual");
  });

  it("rejects a drain value that is not a boolean", async () => {
    const app = await open();
    const hostId = await remoteHostId(app, "h");
    const rejected = await patchHost(app, hostId, { drained: "yes please" });
    expect(rejected.statusCode).toBe(400);
  });

  // Issue #1721 / roadmap 8.7 — the CAPACITY signal, merged into the same
  // list the health signal already lives in (and the platform the agent
  // reported at enrollment).
  it("measures the LOCAL host's capacity on demand, and reports the platform it recorded", async () => {
    const app = await open();
    const res = await app.inject({ method: "GET", url: "/api/hosts" });
    expect(res.statusCode).toBe(200);
    const local = (res.json() as Array<Record<string, unknown>>).find((h) => h.isLocal === true);
    // The local host has no remote poll to ride, so its numbers are
    // measured fresh on every request — through the same function an agent
    // uses, which is what makes the two comparable.
    expect(local?.capacity).toEqual(
      expect.objectContaining({
        platform: process.platform,
        logicalCores: expect.any(Number),
        loadAverage1m: expect.any(Number),
        memory: expect.objectContaining({ totalBytes: expect.any(Number) }),
        sessions: expect.objectContaining({ tracked: expect.any(Number) }),
        sampledAt: expect.any(String),
      }),
    );
    // The LOCAL host's platform is this process's own — the row never had
    // one (nothing self-reported it), so the API fills it in. One fact,
    // one place: without this, the same response would say
    // `platform: null` and `capacity.platform: "linux"` for the same host.
    expect(local?.platform).toBe(process.platform);
  });

  it("reports null capacity for a remote host that has never reported any", async () => {
    const app = await open();
    const id = await remoteHostId(app, "quiet", "http://127.0.0.1:4002");
    const row = await listedHost(app, id);
    expect(row?.capacity).toBeNull();
  });

  it("exposes a host's agent CLIs and Mullion version, null while unknown (#2240)", async () => {
    const app = await open();
    const id = await remoteHostId(app, "agents", "http://127.0.0.1:4004");
    const list = () => listedHost(app, id);
    expect(await list()).toMatchObject({ agents: null, mullionVersion: null });
    expect(await list()).toMatchObject({ capabilities: null });
    app.hostAgentTracker?.record(id, {
      clis: detectedClis(["claude"]),
      capabilities: ["xcode"],
      mullionVersion: "0.3.40",
    });
    expect(await list()).toMatchObject({
      clis: detectedClis(["claude"]),
      agents: ["claude"],
      capabilities: ["xcode"],
      mullionVersion: "0.3.40",
    });
  });

  it("reports a remote host's cached capacity, with the age of the reading", async () => {
    const app = await open();
    const id = await remoteHostId(app, "busy", "http://127.0.0.1:4003");
    app.hostCapacityTracker?.record(
      id,
      {
        platform: "darwin",
        logicalCores: 16,
        loadAverage1m: 2.1,
        memory: { totalBytes: 100, freeBytes: 50 },
        sessions: { tracked: 3, alive: 3 },
      },
      1_700_000_000_000,
    );
    const row = await listedHost(app, id);
    expect(row?.capacity).toEqual(
      expect.objectContaining({
        platform: "darwin",
        logicalCores: 16,
        sessions: { tracked: 3, alive: 3 },
        sampledAt: new Date(1_700_000_000_000).toISOString(),
      }),
    );
  });

  it("does not 500 the fleet list on a capacity entry with an unusable timestamp", async () => {
    // The sweep stamps a finite time when it records a reading, so the
    // route's own guard is defence in depth — and defence in depth that no
    // test reaches is defence in depth that can be deleted. This pins it:
    // a NaN straight into the tracker must still render the list.
    const app = await open();
    const id = await remoteHostId(app, "bad-stamp", "http://127.0.0.1:4005");
    app.hostCapacityTracker?.record(
      id,
      {
        platform: "linux",
        logicalCores: 4,
        loadAverage1m: 0,
        memory: { totalBytes: 1, freeBytes: 1 },
        sessions: { tracked: 0, alive: 0 },
      },
      Number.NaN,
    );

    const res = await app.inject({ method: "GET", url: "/api/hosts" });
    expect(res.statusCode).toBe(200);
    const row = (res.json() as Array<Record<string, unknown>>).find((h) => h.id === id);
    expect(row?.capacity).toEqual(expect.objectContaining({ platform: "linux" }));
  });

  it.each<[string, "GET" | "POST" | "PATCH" | "DELETE", string, object | undefined, number]>([
    ["404s patching an unknown host", "PATCH", "/api/hosts/does-not-exist", { name: "x" }, 404],
    ["refuses to edit the local host", "PATCH", "/api/hosts/local", { name: "renamed" }, 400],
    ["refuses to delete the local host", "DELETE", "/api/hosts/local", undefined, 400],
    ["404s deleting an unknown host", "DELETE", "/api/hosts/does-not-exist", undefined, 404],
    ["404s pinging an unknown host", "POST", "/api/hosts/does-not-exist/ping", undefined, 404],
    [
      "404s getting config for an unknown host",
      "GET",
      "/api/hosts/does-not-exist/config",
      undefined,
      404,
    ],
  ])("%s", async (_title, method, url, payload, status) => {
    const app = await open();
    const res = await app.inject({ method, url, payload });
    expect(res.statusCode).toBe(status);
  });

  // Issue #3617 — a host's credential comes from pairing, so PATCH refuses a
  // token instead of silently dropping it, and applies nothing else either.
  it("refuses a token on PATCH and changes nothing", async () => {
    const app = await open();
    const created = await seedHostResponse(app, {
      name: "box-2",
      baseUrl: "http://127.0.0.1:4002",
      token: "old-token",
    });
    const { id } = created.json();
    const before = getHostRow(app, id);

    for (const payload of [
      { name: "box-2-renamed", token: "new-token" },
      { token: "new-token" },
      { token: null },
    ]) {
      const patched = await patchHost(app, id, payload);
      expect(patched.statusCode).toBe(400);
      expect(patched.json().message).toBe(PER_HOST_TOKEN_REMOVED);
    }
    expect(getHostRow(app, id)).toEqual(before);

    const renamed = await patchHost(app, id, { name: "box-2-renamed" });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: "box-2-renamed" });
    expect(renamed.json()).not.toHaveProperty("hasToken");
  });

  // Issue #3619 — a host stores no address. An old client's PATCH that still
  // carries one is answered 400 when the address is all it carries (never a
  // 500 from an empty update), and still renames when it carries a name too.
  it("ignores a stale baseUrl on PATCH and refuses one with nothing else", async () => {
    const app = await open();
    const created = await seedHostResponse(app, { name: "box-3", token: "t" });
    const { id } = created.json();
    const before = getHostRow(app, id);

    for (const payload of [{ baseUrl: "http://10.0.0.9:4000" }, { baseUrl: null }]) {
      const patched = await patchHost(app, id, payload);
      expect(patched.statusCode).toBe(400);
      expect(patched.json().message).toBe(HOST_ADDRESS_REMOVED);
    }
    // A body whose only field the schema strips (a typo for `drained`) is not
    // blamed on the address.
    const typo = await patchHost(app, id, { drain: true });
    expect(typo.statusCode).toBe(400);
    expect(typo.json().message).toBe(HOST_NOTHING_TO_UPDATE);
    expect(getHostRow(app, id)).toEqual(before);

    const renamed = await patchHost(app, id, {
      name: "box-3-renamed",
      baseUrl: "http://10.0.0.9:4000",
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: "box-3-renamed" });
    expect(renamed.json()).not.toHaveProperty("baseUrl");
  });

  // Issue #213 cross-host capture — proves the wiring (this route calls the
  // decorator with the right args), not remote-event-subscriber.ts's own
  // reconcile behavior (already covered by
  // test/services/remote-event-subscriber.test.ts). Mocked out rather than
  // left to run for real: its real body would open an actual (harmless but
  // pointless-to-exercise-here) network connection attempt to the test
  // host's fake baseUrl.
  it("reconfigures remote event subscriptions after creating a host", async () => {
    const app = await open();
    await app.ready();
    const spy = vi.spyOn(app, "reconfigureRemoteEventSubscriptions").mockImplementation(() => {});

    await seedHostResponse(app, { name: "box-3", baseUrl: "http://127.0.0.1:4003", token: "t" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith();
  });

  it("reconfigures remote event subscriptions after deleting a host", async () => {
    const app = await open();
    await app.ready();
    const id = await remoteHostId(app, "box-5", "http://127.0.0.1:4005");
    const spy = vi.spyOn(app, "reconfigureRemoteEventSubscriptions").mockImplementation(() => {});

    const res = await app.inject({ method: "DELETE", url: `/api/hosts/${id}` });
    expect(res.statusCode).toBe(204);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith();
  });

  it("refuses to cascade-delete the local host, without touching its projects (Hermes review, PR #34)", async () => {
    const app = await open();
    const projectId = await createProject(app, {
      createDir: true,
      name: "local-project",
      cwd: "/tmp/local-project",
    });

    const res = await app.inject({ method: "DELETE", url: "/api/hosts/local?cascade=true" });
    expect(res.statusCode).toBe(400);

    // The guard must run before any cascade side effect — the local
    // project must still exist afterward, not have been swept up by the
    // cascade block ahead of deleteHost's own (too-late) local-host check.
    const projects = await app.inject({ method: "GET", url: "/api/projects" });
    expect((projects.json() as Array<{ id: number }>).some((p) => p.id === projectId)).toBe(true);
  });

  it("409s deleting a host that still has projects, without cascade", async () => {
    const app = await open();
    const id = await remoteHostId(app, "box-3", "http://127.0.0.1:4003");
    await createProject(app, { name: "on-box-3", cwd: "/remote/path", hostId: id });

    const res = await app.inject({ method: "DELETE", url: `/api/hosts/${id}` });
    expect(res.statusCode).toBe(409);
  });

  it("cascade-deletes a host, its projects, and their sessions (best-effort, host unreachable)", async () => {
    const app = await open();
    const hostId = await remoteHostId(app, "box-4");
    const projectId = await createProject(app, { name: "on-box-4", cwd: "/remote/path", hostId });

    const res = await app.inject({ method: "DELETE", url: `/api/hosts/${hostId}?cascade=true` });
    expect(res.statusCode).toBe(204);

    expect(await listedHost(app, hostId)).toBeUndefined();

    const projects = await app.inject({ method: "GET", url: "/api/projects" });
    expect((projects.json() as Array<{ id: number }>).some((p) => p.id === projectId)).toBe(false);
  });

  it("local host always pings online", async () => {
    const app = await open();
    const res = await app.inject({ method: "POST", url: "/api/hosts/local/ping" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ online: true });
  });

  it("reports offline for an unreachable remote host", async () => {
    const app = await open();
    const id = await remoteHostId(app, "box-5");

    const res = await app.inject({ method: "POST", url: `/api/hosts/${id}/ping` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ online: false });
  });

  // Issue #247 / roadmap 7.4 — end-to-end coverage against a real listening
  // agent lives in test/integration/multi-host.test.ts (the only file with
  // one); these cover the edge cases that don't need one.

  // #819/#822 SSH-agent follow-up — the `local` branch calls buildAgentConfig()
  // directly rather than proxying, so this exercises the actual route (not
  // just the builder) the way Hermes review flagged for #822: a schema or
  // route-level omission wouldn't show up in a unit test of the builder alone.
  it("reports sshAuthSock as the primary's own materialized bridge socket by default (unconfigured) — #873 PR-B", async () => {
    // Hermes review, PR #828 — don't trust ambient absence of
    // MULLION_SSH_AUTH_SOCK; a shell that actually has this feature
    // configured (e.g. on mgmt) would otherwise make this assertion fail.
    // Issue #820 PR7a — same treatment for the ambient SSH_AUTH_SOCK tier:
    // before PR7a this leaked silently (resolveSshAuthSock's ambient tier
    // always resolved to path "" -> null regardless), but now that the
    // ambient tier reports the real inherited path tagged `source:
    // "ambient"`, a shell with a real ambient agent (e.g. this one, under
    // Mullion) makes this assertion fail without the same save/restore
    // internal.test.ts and multi-host.test.ts already do for it.
    //
    // #873 PR-B — this used to assert `sshAuthSock: null` here: before
    // PR-B, materializesBridgeSocket() was agent-role-only, so an
    // unconfigured, no-ambient primary fell all the way through to `none`.
    // Now the primary materializes its own bridge socket too
    // (plugins/ssh-agent.ts), so the same unconfigured/no-ambient state
    // resolves to the `bridge` tier instead — this is the intended point
    // of PR-B, not a regression.
    vi.stubEnv("MULLION_SSH_AUTH_SOCK", undefined);
    vi.stubEnv("SSH_AUTH_SOCK", undefined);
    const app = await open();
    const res = await app.inject({ method: "GET", url: "/api/hosts/local/config" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      role: "primary",
      sshAuthSock: {
        path: path.join(path.dirname(app.pty.hookSocketPath), "ssh-agent.sock"),
        present: true,
        source: "bridge",
      },
    });
  });

  it("reports sshAuthSock present/absent on the local host from MULLION_SSH_AUTH_SOCK", async () => {
    const socketDir = fs.mkdtempSync(path.join(os.tmpdir(), "hosts-local-ssh-sock-"));
    const sockPath = path.join(socketDir, "agent.sock");
    fs.writeFileSync(sockPath, "");
    closers.push(async () => fs.rmSync(socketDir, { recursive: true, force: true }));
    vi.stubEnv("MULLION_SSH_AUTH_SOCK", sockPath);
    const app = await open();
    const res = await app.inject({ method: "GET", url: "/api/hosts/local/config" });
    expect(res.json().sshAuthSock).toEqual({
      path: sockPath,
      present: true,
      source: "configured",
    });
  });

  it("503s getting config for an unreachable remote host", async () => {
    const app = await open();
    const id = await remoteHostId(app, "box-6-config");

    const res = await app.inject({ method: "GET", url: `/api/hosts/${id}/config` });
    expect(res.statusCode).toBe(503);
  });

  // Hermes review, PR #527 — a *reachable* agent that rejects the request
  // (here: an old build with no /internal/config route at all) must not be
  // folded into the same "Host X is unreachable" 503 a genuine connectivity
  // failure gets — see forwardHostRequestError's own doc comment and the
  // #244 precedent in projects.ts this mirrors.
  it("forwards a genuine 404 from the agent, not a misleading 'unreachable' 503", async () => {
    const agent = Fastify();
    agent.get("/internal/config", async (_req, reply) =>
      reply.code(404).send({ message: "no such route" }),
    );
    const { app, id } = await connectedHost("old-agent", agent);

    const res = await app.inject({ method: "GET", url: `/api/hosts/${id}/config` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ message: "no such route" });
  });

  // Issue #1951 follow-up — editing a remote host's project roots from the
  // config dialog. The AGENT decides (validation, the operator's lock); the
  // primary only relays and translates its refusal.
  describe("PUT /api/hosts/:id/config/projects-roots (issue #1951)", () => {
    type Stub = { status: number; body: unknown };
    async function withAgent(
      stub: Stub,
      run: (ctx: {
        app: Awaited<ReturnType<typeof buildApp>>;
        id: string;
        received: () => string;
      }) => Promise<void>,
    ) {
      let seen = "";
      const agent = Fastify();
      agent.put("/internal/projects-roots", async (req, reply) => {
        seen = `${req.method} ${req.url} ${JSON.stringify(req.body)}`;
        return reply
          .code(stub.status)
          .header("content-type", "application/json")
          .send(typeof stub.body === "string" ? stub.body : JSON.stringify(stub.body));
      });
      const { app, id } = await connectedHost(`roots-${Math.random()}`, agent);
      await run({ app, id, received: () => seen });
    }
    const put = (app: Awaited<ReturnType<typeof buildApp>>, id: string, roots: unknown) =>
      app.inject({
        method: "PUT",
        url: `/api/hosts/${id}/config/projects-roots`,
        payload: { roots },
      });

    it("relays the roots to the agent and returns its fresh config", async () => {
      const config = {
        role: "agent",
        projectsRoots: ["/Users/x/work"],
        projectsRootsSource: "override",
      };
      await withAgent({ status: 200, body: config }, async ({ app, id, received }) => {
        const res = await put(app, id, ["/Users/x/work"]);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject(config);
        expect(received()).toBe('PUT /internal/projects-roots {"roots":["/Users/x/work"]}');
      });
    });

    it("sends null through to remove the saved override", async () => {
      await withAgent({ status: 200, body: { role: "agent" } }, async ({ app, id, received }) => {
        expect((await put(app, id, null)).statusCode).toBe(200);
        expect(received()).toBe('PUT /internal/projects-roots {"roots":null}');
      });
    });

    it("turns the agent's 422 {status: 400} into a 400 carrying its message", async () => {
      await withAgent(
        { status: 422, body: { status: 400, error: '"/x" does not exist on this host' } },
        async ({ app, id }) => {
          const res = await put(app, id, ["/x"]);
          expect(res.statusCode).toBe(400);
          expect(res.json().message).toBe('"/x" does not exist on this host');
        },
      );
    });

    it("turns the agent's 422 {status: 409} (pinned by its operator) into a 409", async () => {
      await withAgent(
        { status: 422, body: { status: 409, error: "pinned (PROJECTS_ROOTS_LOCKED)" } },
        async ({ app, id }) => {
          const res = await put(app, id, ["/x"]);
          expect(res.statusCode).toBe(409);
          expect(res.json().message).toMatch(/pinned/);
        },
      );
    });

    it("reports an agent too old to have the route as 501 'upgrade it', not a bare 404", async () => {
      await withAgent({ status: 404, body: { message: "no such route" } }, async ({ app, id }) => {
        const res = await put(app, id, ["/x"]);
        expect(res.statusCode).toBe(501);
        expect(res.json().message).toMatch(/too old.*upgrade/);
      });
    });

    it("falls back to the generic forwarding for an unparseable refusal", async () => {
      await withAgent({ status: 422, body: "not json" }, async ({ app, id }) => {
        const res = await put(app, id, ["/x"]);
        expect(res.statusCode).not.toBe(200);
        expect(res.statusCode).toBeLessThan(600);
      });
    });

    it("503s for an unreachable host", async () => {
      const app = await open();
      const id = await remoteHostId(app, "roots-down");
      expect((await put(app, id, ["/x"])).statusCode).toBe(503);
    });

    it("refuses the local host — its roots are Settings → Projects & discovery's", async () => {
      const app = await open();
      const res = await put(app, "local", ["/x"]);
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/Settings/);
    });

    it("404s an unknown host and rejects a malformed body", async () => {
      const app = await open();
      expect((await put(app, "does-not-exist", ["/x"])).statusCode).toBe(404);
      const id = await remoteHostId(app, "roots-bad-body");
      const res = await app.inject({
        method: "PUT",
        url: `/api/hosts/${id}/config/projects-roots`,
        payload: { roots: { not: "a list" } },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  // Issue #647 / roadmap 7.8 — proxied host-update status/apply. Every
  // scenario needs a real listening agent stub (like the /config tests
  // above), routed by path since a single check touches both
  // /internal/config and /internal/updates/status; `updatable`/apply
  // scenarios also need MULLION_UPDATE_REPO's GitHub lookup
  // (resolveReleaseByTag) mocked via global fetch.
  describe("an agent host's update state and POST /api/hosts/:id/update/apply", () => {
    // A plain vi.stubGlobal("fetch", ...) here would ALSO intercept
    // RemoteHostClient's own calls to the real stub agent server below —
    // both go through the global fetch. Routed by URL instead: only a
    // https://api.github.com/* call is faked (via the githubResponses
    // queue); everything else — including every call this describe block
    // makes to its own startStubAgent servers — passes through to the real
    // fetch untouched.
    const realFetch = globalThis.fetch;
    let githubResponses: Response[];
    let githubCallCount: number;

    beforeEach(() => {
      githubResponses = [];
      githubCallCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          // Parsed and checked against the exact hostname (CodeQL
          // js/incomplete-url-substring-sanitization) rather than a
          // startsWith/substring check — "https://api.github.com" is a
          // string PREFIX of "https://api.github.com.evil.example/", which
          // a naive check would wrongly route to the GitHub fixture queue.
          // No untrusted input reaches this test-only router, but the
          // pattern is worth getting right regardless.
          if (new URL(url).hostname === "api.github.com") {
            githubCallCount++;
            const next = githubResponses.shift();
            if (!next) throw new Error("unexpected GitHub API call in test");
            return Promise.resolve(next);
          }
          return realFetch(input, init);
        }),
      );
      clearUpdateCheckCacheForTests();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function jsonResponse(status: number, body: unknown): Response {
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }

    /** An agent stub answering each path in `routes`, and 404 elsewhere. */
    function stubAgent(routes: Record<string, { status: number; body: unknown }>) {
      const agent = Fastify();
      // A current build's handshake, so the "updates" operation is negotiated.
      agent.get("/internal/protocol", async () => localProtocolInfo());
      for (const [p, route] of Object.entries(routes)) {
        agent.all(p, async (_req, reply) => reply.code(route.status).send(route.body));
      }
      agent.setNotFoundHandler(async (_req, reply) =>
        reply.code(404).send({ message: "no such route" }),
      );
      return agent;
    }

    const agentConfig = (version: string) => ({
      status: 200,
      body: { role: "agent", version, projectsRoots: [], sessionsDir: "/x" },
    });

    /** The primary's own release, with its tarball and checksum assets. */
    const releaseWithAssets = (htmlUrl: string) =>
      jsonResponse(200, {
        tag_name: `v${appVersion}`,
        html_url: htmlUrl,
        assets: [
          {
            name: `mullion-${appVersion}.tgz`,
            browser_download_url: "https://github.com/x/y/a.tgz",
          },
          {
            name: `mullion-${appVersion}.tgz.sha256`,
            browser_download_url: "https://github.com/x/y/a.tgz.sha256",
          },
        ],
      });

    /** An app with a host named `name`, connected to an agent stub serving `routes`. */
    const hostWithAgent = (
      name: string,
      routes: Record<string, { status: number; body: unknown }>,
    ) => connectedHost(name, stubAgent(routes), "http://127.0.0.1:1");

    it.each([
      ["400s the local host", "local", 400],
      ["404s an unknown host", "does-not-exist", 404],
    ])("apply %s", async (_title, id, code) => {
      const app = await open();
      const apply = await app.inject({ method: "POST", url: `/api/hosts/${id}/update/apply` });
      expect(apply.statusCode).toBe(code);
    });

    /** The host's update state once its agent was read and the release looked up. */
    const updateOf = async (app: App, id: string): Promise<HostUpdateStatus> =>
      vi.waitFor(async () => {
        await refreshRemoteHostAgents(app, id);
        const update = (await listedHost(app, id))?.update as HostUpdateStatus;
        expect(update?.upToDate || update?.updatable || update?.unavailableCode).toBeTruthy();
        return update;
      });

    const behindAgent = (status: unknown = { phase: "idle" }) => ({
      "/internal/config": agentConfig("0.0.1"),
      "/internal/updates/status": { status: 200, body: status },
    });

    it("reports upToDate when the agent is already on the primary's version, skipping the release lookup", async () => {
      const { app, id } = await hostWithAgent("same-version-agent", {
        "/internal/config": agentConfig(appVersion),
      });

      expect(await updateOf(app, id)).toEqual({
        hostVersion: appVersion,
        primaryVersion: appVersion,
        upToDate: true,
        updatable: false,
        unavailableReason: null,
        unavailableCode: null,
        status: { phase: "idle" },
      });
      // upToDate short-circuits the GitHub release lookup entirely.
      expect(githubCallCount).toBe(0);
    });

    it("reports updatable: true, and why the agent's last update failed, when it is behind", async () => {
      githubResponses.push(releaseWithAssets("https://github.com/x/y/releases/tag/vX"));
      const failed = { phase: "failed", version: appVersion, error: "npm ci failed" };
      const { app, id } = await hostWithAgent("behind-agent", behindAgent(failed));

      expect(await updateOf(app, id)).toMatchObject({
        hostVersion: "0.0.1",
        primaryVersion: appVersion,
        upToDate: false,
        updatable: true,
        unavailableReason: null,
        status: failed,
      });
    });

    it("shows an offline host's last known version, and nothing for one never read", async () => {
      const routes = behindAgent();
      githubResponses.push(releaseWithAssets("https://x"));
      const { app, id } = await hostWithAgent("going-away-agent", routes);
      await updateOf(app, id);
      routes["/internal/config"].status = 500;

      expect(await updateOf(app, id)).toMatchObject({ hostVersion: "0.0.1" });
      const unread = await remoteHostId(app, "unreachable-agent");
      expect((await listedHost(app, unread))?.update).toBeUndefined();
    });

    it("re-reads a host whose own update is still running", async () => {
      githubResponses.push(releaseWithAssets("https://x"));
      const routes = behindAgent({ phase: "installing" });
      const { app, id } = await hostWithAgent("self-updating-agent", routes);
      expect((await updateOf(app, id)).status.phase).toBe("installing");
      routes["/internal/updates/status"].body = { phase: "idle" };

      // No refresh here: listing the host is what asks it again.
      await vi.waitFor(async () =>
        expect((await listedHost(app, id))?.update).toMatchObject({ status: { phase: "idle" } }),
      );
    });

    it.each<[string, Record<string, string>]>([
      [
        "its hourly budget is spent",
        {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
        },
      ],
      ["GitHub asked it to back off", { "retry-after": "600" }],
    ])("reports updatable: true while the shared token is paused: %s", async (title, headers) => {
      resetGitHubRateLimitForTests();
      try {
        githubResponses.push(new Response("{}", { status: 403, headers }));
        await githubApiFetch("/repos/o/r", { headers: { Authorization: "Bearer shared-token" } });
        expect(isGitHubRateLimited("shared-token")).toBe(true);
        githubResponses.push(releaseWithAssets("https://github.com/x/y/releases/tag/vX"));

        expect(await statusOfBehindAgent(`paused-token-agent ${title}`)).toMatchObject({
          updatable: true,
          unavailableCode: null,
        });
        expect(githubCallCount).toBe(2);
      } finally {
        resetGitHubRateLimitForTests();
      }
    });

    it("reports updatable: false with a reason when the primary's own release has no asset yet", async () => {
      githubResponses.push(
        jsonResponse(200, { tag_name: `v${appVersion}`, html_url: "https://x", assets: [] }),
      );
      expect(await statusOfBehindAgent("no-asset-agent")).toMatchObject({
        updatable: false,
        unavailableReason: expect.any(String),
        unavailableCode: "no-asset",
        unavailableRetryAt: null,
      });
    });

    const statusOfBehindAgent = async (name: string) => {
      const { app, id } = await hostWithAgent(name, behindAgent());
      return updateOf(app, id);
    };

    it("reports no-asset when the tarball exists but its checksum does not", async () => {
      githubResponses.push(
        jsonResponse(200, {
          tag_name: `v${appVersion}`,
          html_url: "https://x",
          assets: [{ name: "a.tgz", browser_download_url: "https://github.com/x/y/a.tgz" }],
        }),
      );
      expect(await statusOfBehindAgent("no-checksum-agent")).toMatchObject({
        updatable: false,
        unavailableCode: "no-asset",
        unavailableReason: expect.any(String),
        unavailableRetryAt: null,
      });
    });

    it("reports github-rate-limited with the time the limit ends, stable across the failure cache", async () => {
      resetGitHubRateLimitForTests();
      try {
        githubResponses.push(
          new Response("{}", { status: 429, headers: { "retry-after": "600" } }),
        );
        const before = Date.now();
        const { app, id } = await hostWithAgent("rate-limited-agent", behindAgent());
        const first = await updateOf(app, id);
        const second = await updateOf(app, id);

        expect(first).toMatchObject({
          updatable: false,
          unavailableCode: "github-rate-limited",
          unavailableReason: expect.any(String),
        });
        expect(first.unavailableRetryAt).toBeGreaterThanOrEqual(before + 600_000);
        expect(first.unavailableRetryAt).toBeLessThanOrEqual(Date.now() + 600_000);
        expect(second.unavailableRetryAt).toBe(first.unavailableRetryAt);
        expect(githubCallCount).toBe(1);
      } finally {
        resetGitHubRateLimitForTests();
      }
    });

    it("reports lookup-failed, with no retry time, for any other GitHub failure", async () => {
      githubResponses.push(jsonResponse(500, {}));
      const { app, id } = await hostWithAgent("lookup-failed-agent", behindAgent());
      const warn = vi.spyOn(app.log, "warn");
      expect(await updateOf(app, id)).toMatchObject({
        updatable: false,
        unavailableCode: "lookup-failed",
        unavailableReason: expect.any(String),
        unavailableRetryAt: null,
      });
      // The cached failure is read again, but logged once.
      await updateOf(app, id);
      const logged = warn.mock.calls.filter((call) =>
        call.includes("release lookup unavailable" as never),
      );
      expect(logged).toHaveLength(1);
    });

    // The #647 "old agent build" signal — a 404 specifically from
    // /internal/updates/status (not /internal/config, which this agent DOES
    // have — it just predates the update routes) must read as "update this
    // agent by hand once".
    it("surfaces a 404 from /internal/updates/status as updatable: false", async () => {
      const { app, id } = await hostWithAgent("old-build-agent", {
        "/internal/config": agentConfig("0.0.1"),
      });

      expect(await updateOf(app, id)).toMatchObject({
        hostVersion: "0.0.1",
        updatable: false,
        unavailableCode: "agent-too-old",
      });
      expect(githubCallCount).toBe(0);
    });

    it("apply 400s when the host is already on the primary's version, without spending a GitHub call", async () => {
      const { app, id } = await hostWithAgent("already-current-agent", {
        "/internal/config": agentConfig(appVersion),
      });
      // What an earlier read saw, before the host was updated by other means.
      app.hostAgentTracker?.record(id, { clis: null, capabilities: null, mullionVersion: "0.0.1" });
      const res = await app.inject({ method: "POST", url: `/api/hosts/${id}/update/apply` });
      expect(res.statusCode).toBe(400);
      expect(githubCallCount).toBe(0);
      // The refusal also corrects a row that still offered the update.
      expect((await listedHost(app, id))?.update).toMatchObject({ upToDate: true });
    });

    it("apply 400s when the primary's own release has no downloadable asset yet", async () => {
      githubResponses.push(
        jsonResponse(200, { tag_name: `v${appVersion}`, html_url: "https://x", assets: [] }),
      );
      const { app, id } = await hostWithAgent("no-asset-agent-2", {
        "/internal/config": agentConfig("0.0.1"),
      });
      const res = await app.inject({ method: "POST", url: `/api/hosts/${id}/update/apply` });
      expect(res.statusCode).toBe(400);
    });

    it("proxies a valid apply to the agent's own applyUpdate and returns its 202", async () => {
      githubResponses.push(releaseWithAssets("https://x"));
      const { app, id } = await hostWithAgent("apply-target-agent", {
        "/internal/config": agentConfig("0.0.1"),
        "/internal/updates/apply": {
          status: 202,
          body: { phase: "downloading", version: appVersion },
        },
      });
      const res = await app.inject({ method: "POST", url: `/api/hosts/${id}/update/apply` });

      expect(res.statusCode).toBe(202);
      // #4351 — the answer is the safe update's run, not the agent's own.
      expect(res.json()).toMatchObject({ version: appVersion, blocked: false });
    });

    it("reports a genuine 404 apply response from an old agent build in the run", async () => {
      // /internal/config succeeds (an older build still has it — #647 only
      // ever added the update routes) so this genuinely reaches — and
      // 404s at — POST /internal/updates/apply specifically, not the
      // up-to-date guard's own config.read() call.
      githubResponses.push(releaseWithAssets("https://x"));
      const { app, id } = await hostWithAgent("old-build-apply-agent", {
        "/internal/config": agentConfig("0.0.1"),
      });
      const res = await app.inject({ method: "POST", url: `/api/hosts/${id}/update/apply` });

      expect(res.statusCode).toBe(202);
      await vi.waitFor(async () => {
        expect((await listedHost(app, id))?.update).toMatchObject({ run: expect.anything() });
        const update = (await listedHost(app, id))!.update as HostUpdateStatus;
        expect(update.run).toMatchObject({ phase: "failed", error: "no such route" });
      });
    });
  });

  // Issue #246 — GET /api/hosts merges the heartbeat tracker's live status
  // in at the route layer (see routes/hosts.ts); these exercise that merge
  // directly against the tracker rather than waiting on a real timer tick
  // (test/plugins/host-heartbeat.test.ts covers the real timer wiring).
  it("merges live heartbeat health into GET /api/hosts", async () => {
    const app = await open();
    const id = await remoteHostId(app, "box-6", "http://127.0.0.1:4006");

    // Never swept yet.
    let host = await listedHost(app, id);
    expect(host).toMatchObject({ health: "pending", lastSeenAt: null, lastCheckedAt: null });

    app.hostHeartbeatTracker?.recordSuccess(id);
    host = await listedHost(app, id);
    expect(host?.health).toBe("online");
    expect(typeof host?.lastSeenAt).toBe("string");
    expect(typeof host?.lastCheckedAt).toBe("string");
    const lastSeenAtOnSuccess = host?.lastSeenAt;

    app.hostHeartbeatTracker?.recordFailure(id);
    app.hostHeartbeatTracker?.recordFailure(id);
    app.hostHeartbeatTracker?.recordFailure(id);
    host = await listedHost(app, id);
    expect(host?.health).toBe("offline");
    // lastSeenAt (last success) must not advance on a failure, but
    // lastCheckedAt (last sweep result, success or failure) must.
    expect(host?.lastSeenAt).toBe(lastSeenAtOnSuccess);
    expect(typeof host?.lastCheckedAt).toBe("string");

    const localHost = await listedHost(app, "local");
    expect(localHost).toMatchObject({ health: "online", lastSeenAt: null, lastCheckedAt: null });
  });

  describe("hosts still waiting for their agent, and the removed token routes", () => {
    it("answers 409, not 500, for agent-bound routes on a host still waiting for its agent", async () => {
      const app = await open();
      const created = (await seedHostResponse(app, { name: "waiting" })).json();
      for (const [method, url] of [
        ["POST", `/api/hosts/${created.id}/ping`],
        ["GET", `/api/hosts/${created.id}/config`],
        ["POST", `/api/hosts/${created.id}/update/apply`],
      ] as const) {
        const res = await app.inject({ method, url });
        expect(res.statusCode, `${method} ${url}`).toBe(409);
        expect(res.json().message).toMatch(/no machine identity — re-pair it/);
      }
    });

    it("refuses to create a project on a host still waiting for its agent", async () => {
      const app = await open();
      const created = (await seedHostResponse(app, { name: "waiting-2" })).json();
      const res = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "p", cwd: "/tmp/p", hostId: created.id },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/has no machine identity — re-pair it/);
    });

    // Issue #3617 — rotate-token is gone for every kind of host.
    it("answers 404 for rotate-token on every host", async () => {
      const app = await open();
      const manual = await seedHost(app, { name: "manual-token-host" });
      const enrolled = createPairedHost(app, {
        hostname: "box-7",
      });
      const before = getHostRow(app, manual.id);
      for (const id of [manual.id, enrolled.hostId, "local", "nope"]) {
        const res = await app.inject({ method: "POST", url: `/api/hosts/${id}/rotate-token` });
        expect(res.statusCode, id).toBe(404);
      }
      expect(getHostRow(app, manual.id)).toEqual(before);
    });
  });

  it("does not register a heartbeat tracker on the agent role", async () => {
    vi.stubEnv("MULLION_ROLE", "agent");
    seedAgentIdentity();
    closers.push(async () => clearAgentIdentity());
    vi.stubEnv("PROJECTS_ROOTS", os.tmpdir());
    const app = await open();
    await app.ready();
    expect(app.hostHeartbeatTracker).toBeUndefined();
  });
});
