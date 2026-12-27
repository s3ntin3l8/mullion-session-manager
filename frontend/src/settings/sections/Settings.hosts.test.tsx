// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SERVER_INFO_FIXTURE } from "../../test/serverInfoFixture.js";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Settings } from "../../Settings.js";
import type { Host, HostUpdateStatus, HostUpdateRun } from "../../api/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { mockFetch, type RouteTable } from "../../test/mockFetch.js";
import { resetStore } from "../../test/resetStore.js";
import { pickDropdownOption } from "../../test/dropdown.js";

// Closes the gap Hermes flagged on PR #35 (issue #26, phase 4): "the
// non-trivial 409 -> cascade retry path is entirely unverified." Exercises
// Settings -> Hosts against a fake in-memory backend (not the real HTTP
// server — mirrors backend tests' own fake-server pattern, just over
// global fetch instead of node:http) rather than mocking the store, so the
// real request()/store wiring is what's under test.

describe("Settings -> Hosts", () => {
  let hostsDb: Array<Host & { hasProjects: boolean }>;
  let fetchMock: ReturnType<typeof vi.fn>;
  // Every URL/method this fake backend didn't recognize — asserted empty in
  // afterEach so an unexpected request fails the test with a clear
  // "which URL(s)" message, rather than only the promise-rejection message
  // from wherever the app happened to swallow it (Hermes review, PR #36).
  let unexpectedCalls: string[];
  // Issue #647 / roadmap 7.8 — per-host update status this fake backend
  // returns; defaults every host to "up to date" so the four pre-existing
  // tests below (none of which care about updates) see no extra button/
  // text in the row. Individual #647 tests below override an entry before
  // rendering.
  let updateInfoDb: Record<string, HostUpdateStatus>;
  // Issue #4351 — how the next run a POST starts ends up.
  let updateRunDb: Record<string, HostUpdateRun>;

  beforeEach(() => {
    updateRunDb = {};
    hostsDb = [
      {
        id: "remote-1",
        name: "home-server",
        isLocal: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        health: "pending",
        stale: false,
        lastSeenAt: null,
        lastCheckedAt: null,
        // Issue #1725 — the drain flag: every host carries it.
        drained: false,
        role: "worker",
        hasProjects: true,
      },
    ];
    updateInfoDb = {
      "remote-1": {
        hostVersion: "0.2.20",
        primaryVersion: "0.2.20",
        upToDate: true,
        updatable: false,
        unavailableReason: null,
        assetUrl: null,
        checksumUrl: null,
        status: { phase: "idle" },
      },
    };

    ({ fetchMock, unexpectedCalls } = mockFetch(baseRoutes()));
    vi.stubGlobal("fetch", fetchMock);

    // The store is a module-level singleton — reset it so a previous
    // test's DELETE doesn't leak into this one.
    resetStore({ hosts: [], settingsLoaded: true });
  });

  /** The fake backend's route table; a test can extend it. */
  const behind = (): HostUpdateStatus => ({
    hostVersion: "0.2.18",
    primaryVersion: "0.2.20",
    upToDate: false,
    updatable: true,
    unavailableReason: null,
    assetUrl: "https://github.com/x/y/a.tgz",
    checksumUrl: "https://github.com/x/y/a.tgz.sha256",
    status: { phase: "idle" },
  });

  function baseRoutes(): RouteTable {
    return {
      "GET /api/server-info": () => jsonResponse(200, SERVER_INFO_FIXTURE),
      "GET /api/hosts": () => jsonResponse(200, hostsDb),
      "GET /api/projects": () => jsonResponse(200, []),
      "GET /api/sessions": () => jsonResponse(200, []),
      // Issue #820 PR7c — HostsSection now always renders BridgesSection
      // below the hosts list, which fetches this on mount regardless of
      // what this file's own tests care about; not asserted on by any test
      // here (see Settings.bridges.test.tsx for that).
      "GET /api/bridges": () => jsonResponse(200, []),
      // Issue #2449 — pairing activity lists pairing codes on mount.
      "GET /api/host-pairings": () => jsonResponse(200, []),
      // Issue #3440 — the Automation tokens panel lists tokens on mount.
      "GET /api/automation-tokens": () => jsonResponse(200, []),
      "GET /api/settings/addresses": () => jsonResponse(200, null),
      "DELETE /api/hosts/:id": ({ params, query }) => {
        const host = hostsDb.find((h) => h.id === params.id);
        if (!host) return jsonResponse(404, { message: "not found" });
        if (host.hasProjects && query.get("cascade") !== "true") {
          return jsonResponse(409, { message: "host still has 2 project(s) — pass ?cascade=true" });
        }
        hostsDb = hostsDb.filter((h) => h.id !== params.id);
        return jsonResponse(204);
      },
      // Issue #1725 — the drain flag (park / un-park).
      "PATCH /api/hosts/:id": ({ params, init }) => {
        const host = hostsDb.find((h) => h.id === params.id);
        if (!host) return jsonResponse(404, { message: "not found" });
        const body = init?.body
          ? (JSON.parse(init.body as string) as { drained?: boolean; role?: "worker" | "burst" })
          : {};
        if (typeof body.drained === "boolean") host.drained = body.drained;
        if (body.role) host.role = body.role;
        return jsonResponse(200, host);
      },
      "POST /api/hosts/:id/ping": () => jsonResponse(200, { online: false }),
      "GET /api/hosts/:id/config": ({ params }) =>
        jsonResponse(200, {
          role: params.id === "local" ? "primary" : "agent",
          version: "0.2.20",
          projectsRoots: params.id === "local" ? ["/home/me/projects"] : ["/remote/projects"],
          sessionsDir:
            params.id === "local" ? "/home/me/.local/state/mullion/sessions" : "/remote/sessions",
          crsConfigDir: params.id === "local" ? "/home/me/.config/crs" : "/remote/.config/crs",
          browserEnabled: false,
        }),
      "GET /api/hosts/:id/update": ({ params }) => jsonResponse(200, updateInfoDb[params.id]),
      "POST /api/hosts/:id/update/apply": ({ params, query }) => {
        const forced = query.get("force") === "true";
        const run: HostUpdateRun =
          !forced && updateRunDb[params.id]
            ? updateRunDb[params.id]
            : {
                phase: "updating",
                version: "0.2.20",
                waitingFor: [],
                blocked: false,
                error: null,
                sessionCount: null,
                lost: [],
                unchecked: [],
              };
        updateInfoDb[params.id] = { ...updateInfoDb[params.id], run };
        return jsonResponse(202, run);
      },
      "DELETE /api/hosts/:id/update/run": ({ params }) => {
        updateInfoDb[params.id] = { ...updateInfoDb[params.id], run: undefined };
        return new Response(null, { status: 204 });
      },
    };
  }

  afterEach(() => {
    expect(unexpectedCalls).toEqual([]);
    vi.unstubAllGlobals();
  });

  // Issue #1726 / roadmap 8.12 — the capacity line: how busy each host is.
  it("shows how busy a host is — its platform, cores, load and free memory", async () => {
    hostsDb[0].platform = "linux";
    hostsDb[0].capacity = {
      platform: "linux",
      logicalCores: 12,
      loadAverage1m: 1.234,
      memory: { totalBytes: 32 * 1024 ** 3, freeBytes: 8.2 * 1024 ** 3 },
      sessions: { tracked: 2, alive: 1 },
      sampledAt: new Date().toISOString(),
    };
    render(<Settings onClose={vi.fn()} initialSection="hosts" />);

    const row = await screen.findByTestId("host-row-remote-1");
    expect(within(row).getByText(/linux · 12 cores/i)).toBeInTheDocument();
    expect(within(row).getByText(/load 1\.23/)).toBeInTheDocument();
    expect(within(row).getByText(/free of/)).toBeInTheDocument();
    expect(within(row).getByText(/Linux/)).toBeInTheDocument();
  });

  it("shows a host that reports NO capacity as unknown, never as zero", async () => {
    render(<Settings onClose={vi.fn()} initialSection="hosts" />);

    const row = await screen.findByTestId("host-row-remote-1");
    expect(within(row).getByText(/capacity unknown/)).toBeInTheDocument();
    // The distinction that matters: a missing reading must never read as
    // "this machine is idle".
    expect(within(row).queryByText(/load 0\.00/)).not.toBeInTheDocument();
  });

  it("keeps the numbers but marks them as old when the reading aged out", async () => {
    hostsDb[0].health = "offline";
    hostsDb[0].capacity = {
      platform: "linux",
      logicalCores: 12,
      loadAverage1m: 1.234,
      memory: { totalBytes: 32 * 1024 ** 3, freeBytes: 8.2 * 1024 ** 3 },
      sessions: { tracked: 2, alive: 1 },
      sampledAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    };
    render(<Settings onClose={vi.fn()} initialSection="hosts" />);

    const row = await screen.findByTestId("host-row-remote-1");
    expect(within(row).getByText(/load 1\.23/)).toBeInTheDocument();
    expect(within(row).getByText(/reading from 5 min ago/)).toBeInTheDocument();
  });

  // Issue #1725 / roadmap 8.11 — the drain switch. Parking is a flag, not
  // an action, so the row keeps everything else; what changes is that the
  // host stops being chosen for new work.
  describe("the drain switch", () => {
    it("shows a parked host as parked, and un-parks it from the kebab menu", async () => {
      const user = userEvent.setup();
      hostsDb[0].drained = true;
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);

      const row = await screen.findByTestId("host-row-remote-1");
      await waitFor(() => expect(within(row).getByText("parked")).toBeInTheDocument());

      await user.click(within(row).getByTitle("More…"));
      await user.click(await screen.findByText("Unpark host"));

      await waitFor(() => expect(hostsDb[0].drained).toBe(false));
    });

    it("parks an unparked host from the kebab menu", async () => {
      const user = userEvent.setup();
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);

      const row = await screen.findByTestId("host-row-remote-1");
      await waitFor(() => expect(within(row).queryByText("parked")).not.toBeInTheDocument());

      await user.click(within(row).getByTitle("More…"));
      await user.click(await screen.findByText("Park host (take no new work)"));

      await waitFor(() => expect(hostsDb[0].drained).toBe(true));
    });

    it("sets a remote host to burst from its role select", async () => {
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);

      const row = await screen.findByTestId("host-row-remote-1");
      pickDropdownOption(within(row).getByRole("combobox", { name: /^Role of/ }), "burst");

      await waitFor(() => expect(hostsDb[0].role).toBe("burst"));
    });

    it("surfaces a failed park instead of leaving the row unchanged in silence", async () => {
      // The KebabMenu calls onClick() with no error handling of its own, so
      // a park that never reached the server would leave the user thinking
      // it had worked.
      const user = userEvent.setup();
      const { fetchMock: failing } = mockFetch({
        ...baseRoutes(),
        "PATCH /api/hosts/:id": () => jsonResponse(503, { message: "host unreachable" }),
      });
      vi.stubGlobal("fetch", failing);
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);

      const row = await screen.findByTestId("host-row-remote-1");
      await user.click(within(row).getByTitle("More…"));
      await user.click(await screen.findByText("Park host (take no new work)"));

      expect(await screen.findByText(/host unreachable/i)).toBeInTheDocument();
    });

    it("offers the switch on the primary's own row — parking it is how you drain it", async () => {
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);

      await screen.findByTestId("host-row-remote-1");
      // The remote row's switch lives in its kebab menu (closed), so the
      // only "Park" button on screen is the primary's own.
      expect(screen.getByRole("button", { name: "Park" })).toBeInTheDocument();
    });
  });

  it("prompts to cascade-delete when the host still owns projects, then removes it on confirm", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="hosts" />);

    const row = await screen.findByTestId("host-row-remote-1");

    await user.click(within(row).getByTitle("More…"));
    // The menu portals to document.body, outside `row` — query the whole
    // screen for it instead.
    await user.click(await screen.findByText("Delete host"));
    await user.click(await screen.findByText("Click again to delete"));

    expect(await screen.findByText(/host still has 2 project\(s\)/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete host and its projects" }));

    await waitFor(() => expect(screen.queryByTestId("host-row-remote-1")).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/hosts/remote-1?cascade=true",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("deletes outright when the host has no projects, without prompting", async () => {
    hostsDb[0].hasProjects = false;
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="hosts" />);

    const row = await screen.findByTestId("host-row-remote-1");

    await user.click(within(row).getByTitle("More…"));
    await user.click(await screen.findByText("Delete host"));
    await user.click(await screen.findByText("Click again to delete"));

    await waitFor(() => expect(screen.queryByTestId("host-row-remote-1")).not.toBeInTheDocument());
    expect(screen.queryByText(/pass \?cascade=true/)).not.toBeInTheDocument();
  });

  describe("stale hosts", () => {
    function markStale() {
      hostsDb[0].stale = true;
      hostsDb[0].health = "offline";
      hostsDb[0].lastSeenAt = new Date(Date.now() - 45 * 86_400_000).toISOString();
    }

    it("shows the elapsed-days badge only for a stale host", async () => {
      markStale();
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);
      const row = await screen.findByTestId("host-row-remote-1");
      expect(within(row).getByText("Not seen for 45 days")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Remove selected hosts" })).toBeDisabled();
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    });

    it("does not offer cleanup or a badge for a host not marked stale", async () => {
      hostsDb[0].lastSeenAt = new Date(Date.now() - 45 * 86_400_000).toISOString();
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);
      await screen.findByTestId("host-row-remote-1");
      expect(screen.queryByText(/Not seen for/)).not.toBeInTheDocument();
      expect(screen.queryByText("Remove stale hosts")).not.toBeInTheDocument();
    });

    it("removes only selected hosts, leaving another stale host untouched", async () => {
      markStale();
      hostsDb[0].hasProjects = false;
      hostsDb.push({ ...hostsDb[0], id: "remote-2", name: "other-server" });
      updateInfoDb["remote-2"] = updateInfoDb["remote-1"];
      const user = userEvent.setup();
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);
      await user.click(await screen.findByRole("checkbox", { name: "home-server" }));
      await user.click(screen.getByRole("button", { name: "Remove selected hosts" }));
      await waitFor(() => expect(hostsDb.map((host) => host.id)).toEqual(["remote-2"]));
      const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE");
      expect(deletes).toEqual([
        ["/api/hosts/remote-1", expect.objectContaining({ method: "DELETE" })],
      ]);
    });

    it("uses the existing cascade prompt and resumes the selected queue after confirmation", async () => {
      markStale();
      hostsDb.push({ ...hostsDb[0], id: "remote-2", name: "other-server", hasProjects: false });
      updateInfoDb["remote-2"] = updateInfoDb["remote-1"];
      const user = userEvent.setup();
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);
      await user.click(await screen.findByRole("checkbox", { name: "home-server" }));
      await user.click(screen.getByRole("checkbox", { name: "other-server" }));
      await user.click(screen.getByRole("button", { name: "Remove selected hosts" }));
      expect(await screen.findByText(/host still has 2 project\(s\)/)).toBeInTheDocument();
      expect(hostsDb).toHaveLength(2);
      await user.click(screen.getByRole("button", { name: "Delete host and its projects" }));
      await waitFor(() => expect(hostsDb).toHaveLength(0));
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/hosts/remote-1?cascade=true",
        expect.objectContaining({ method: "DELETE" }),
      );
    });

    it("stops the removal queue and surfaces an ordinary delete failure", async () => {
      markStale();
      hostsDb.push({ ...hostsDb[0], id: "remote-2", name: "other-server" });
      updateInfoDb["remote-2"] = updateInfoDb["remote-1"];
      ({ fetchMock, unexpectedCalls } = mockFetch({
        ...baseRoutes(),
        "DELETE /api/hosts/:id": () => jsonResponse(500, { message: "Could not remove host" }),
      }));
      vi.stubGlobal("fetch", fetchMock);
      const user = userEvent.setup();
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);
      await user.click(await screen.findByRole("checkbox", { name: "home-server" }));
      await user.click(screen.getByRole("checkbox", { name: "other-server" }));
      await user.click(screen.getByRole("button", { name: "Remove selected hosts" }));
      expect(await screen.findByText("Could not remove host")).toBeInTheDocument();
      expect(hostsDb).toHaveLength(2);
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
      expect(
        screen.queryByRole("button", { name: "Delete host and its projects" }),
      ).not.toBeInTheDocument();
    });

    it("cancelling a cascade prompt leaves all selected hosts in place", async () => {
      markStale();
      const user = userEvent.setup();
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);
      await user.click(await screen.findByRole("checkbox", { name: "home-server" }));
      await user.click(screen.getByRole("button", { name: "Remove selected hosts" }));
      await screen.findByText(/host still has 2 project\(s\)/);
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(hostsDb).toHaveLength(1);
      expect(fetchMock).not.toHaveBeenCalledWith(
        "/api/hosts/remote-1?cascade=true",
        expect.anything(),
      );
    });
  });

  // Issue #247 / roadmap 7.4.
  it("shows this machine's own config when its Config button is clicked", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="hosts" />);

    await user.click(await screen.findByText("Config"));

    expect(await screen.findByText("This machine — config")).toBeInTheDocument();
    expect(await screen.findByText("primary")).toBeInTheDocument();
    expect(await screen.findByText("/home/me/projects")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/hosts/local/config",
      expect.objectContaining({ credentials: "same-origin" }),
    );
  });

  it("shows a remote host's config via its kebab menu's View config item", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="hosts" />);

    const row = await screen.findByTestId("host-row-remote-1");
    await user.click(within(row).getByTitle("More…"));
    await user.click(await screen.findByText("View config"));

    expect(await screen.findByText("home-server — config")).toBeInTheDocument();
    expect(await screen.findByText("agent")).toBeInTheDocument();
    expect(await screen.findByText("/remote/projects")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/hosts/remote-1/config",
      expect.objectContaining({ credentials: "same-origin" }),
    );
  });

  // Issue #647 / roadmap 7.8.
  describe("agent updates", () => {
    // Issue #3574 — the update status is read on the update-status poll's
    // own ticks. A new row's first tick is immediate, so the status lands
    // with the row; the waits below are only a margin, not a cadence.
    const UPDATE_STATUS_TIMEOUT = 5000;

    it("shows 'up to date' with no Update button when the agent matches the primary's version", async () => {
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);

      const row = await screen.findByTestId("host-row-remote-1");
      expect(
        await within(row).findByText(/up to date/, undefined, { timeout: UPDATE_STATUS_TIMEOUT }),
      ).toBeInTheDocument();
      expect(within(row).queryByRole("button", { name: "Update" })).not.toBeInTheDocument();
    });

    it("shows the version skew and lets the user trigger an update, reflecting the in-flight phase", async () => {
      updateInfoDb["remote-1"] = {
        hostVersion: "0.2.18",
        primaryVersion: "0.2.20",
        upToDate: false,
        updatable: true,
        unavailableReason: null,
        assetUrl: "https://github.com/x/y/a.tgz",
        checksumUrl: "https://github.com/x/y/a.tgz.sha256",
        status: { phase: "idle" },
      };
      const user = userEvent.setup();
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);

      const row = await screen.findByTestId("host-row-remote-1");
      expect(
        await within(row).findByText("v0.2.18 → v0.2.20", undefined, {
          timeout: UPDATE_STATUS_TIMEOUT,
        }),
      ).toBeInTheDocument();

      await user.click(within(row).getByRole("button", { name: "Update" }));

      expect(fetchMock).toHaveBeenCalledWith(
        "/api/hosts/remote-1/update/apply",
        expect.objectContaining({ method: "POST" }),
      );
      // Optimistically disabled the instant the click fires (applyingUpdate
      // is set synchronously, before the POST resolves), then reflects the
      // agent's real in-flight phase once the response — and the next
      // status poll — land.
      await waitFor(() => expect(within(row).getByText("Updating")).toBeInTheDocument());
    });

    it("shows 'update unavailable' with no button when the primary's own release has no asset yet", async () => {
      updateInfoDb["remote-1"] = {
        hostVersion: "0.2.18",
        primaryVersion: "0.2.20",
        upToDate: false,
        updatable: false,
        unavailableReason: "The primary's own release has no downloadable asset yet.",
        assetUrl: null,
        checksumUrl: null,
        status: { phase: "idle" },
      };
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);

      const row = await screen.findByTestId("host-row-remote-1");
      expect(
        await within(row).findByText("update unavailable", undefined, {
          timeout: UPDATE_STATUS_TIMEOUT,
        }),
      ).toBeInTheDocument();
      expect(within(row).queryByRole("button", { name: "Update" })).not.toBeInTheDocument();
    });

    it("lists the steps only once the time limit passed, and forces on 'Update anyway'", async () => {
      updateInfoDb["remote-1"] = behind();
      updateRunDb["remote-1"] = {
        phase: "failed",
        version: "0.2.20",
        waitingFor: ["starting task #274"],
        blocked: true,
        error: "Steps were still running",
        sessionCount: null,
        lost: [],
        unchecked: [],
      };
      const user = userEvent.setup();
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);

      const row = await screen.findByTestId("host-row-remote-1");
      expect(within(row).queryByRole("button", { name: "Update anyway" })).not.toBeInTheDocument();
      await user.click(
        await within(row).findByRole(
          "button",
          { name: "Update" },
          { timeout: UPDATE_STATUS_TIMEOUT },
        ),
      );

      expect(await within(row).findByText("starting task #274")).toBeInTheDocument();
      await user.click(within(row).getByRole("button", { name: "Update anyway" }));

      expect(fetchMock).toHaveBeenCalledWith(
        "/api/hosts/remote-1/update/apply?force=true",
        expect.objectContaining({ method: "POST" }),
      );
      expect(await within(row).findByText("Updating")).toBeInTheDocument();
      expect(within(row).queryByText("starting task #274")).not.toBeInTheDocument();
    });

    it("shows a lost session by name until dismissed", async () => {
      updateInfoDb["remote-1"] = {
        ...behind(),
        hostVersion: "0.2.20",
        upToDate: true,
        updatable: false,
        run: {
          phase: "done",
          version: "0.2.20",
          waitingFor: [],
          blocked: false,
          error: null,
          sessionCount: 5,
          lost: [{ id: 7, name: "fix the parser" }],
          unchecked: [{ id: 8, name: "shell" }],
        },
      };
      const user = userEvent.setup();
      render(<Settings onClose={vi.fn()} initialSection="hosts" />);

      const row = await screen.findByTestId("host-row-remote-1");
      expect(
        await within(row).findByText("Updated, 1 of 5 sessions lost", undefined, {
          timeout: UPDATE_STATUS_TIMEOUT,
        }),
      ).toBeInTheDocument();
      expect(within(row).getByText("Lost: fix the parser")).toBeInTheDocument();
      expect(within(row).getByText("Could not be checked: shell")).toBeInTheDocument();

      await user.click(within(row).getByRole("button", { name: "Dismiss" }));
      await waitFor(() =>
        expect(within(row).queryByText("Lost: fix the parser")).not.toBeInTheDocument(),
      );
    });
  });
});
