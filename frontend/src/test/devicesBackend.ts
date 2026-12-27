import { expect, vi, beforeEach, afterEach } from "vitest";
import type { Device, SystemImage } from "../api/index.js";
import { SERVER_INFO_FIXTURE } from "./serverInfoFixture.js";
import { jsonResponse } from "./jsonResponse.js";
import { mockFetch } from "./mockFetch.js";
import { resetStore } from "./resetStore.js";

// The fake devices backend that Settings.devices.test.tsx and
// Settings.devices.sdk.test.tsx both run against (#3799). Its state lives on
// the object createDevicesBackend() returns, so a test changes the backend by
// writing to it (`backend.availableImagesShouldFail = true`) and both suites
// share one definition instead of a copy each.
//
// Issue #1326 — same fake-in-memory-backend shape as Settings.bridges.test.tsx:
// exercises Settings -> Devices against a fake GET/POST/DELETE /api/devices
// backend (through the real `devices` store slice, not a mocked one), so the
// component/store/api wiring the plan's own risk list calls out is what's
// under test in those suites, not a hand-picked mock. The fake backend
// mirrors the hard-delete rework: DELETE removes the row, POST /:id/stop
// keeps it killed, POST /:id/start brings it back.

// Mock WebSocket for the install/license WS hooks.
export class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }
  triggerOpen() {
    this.readyState = 1;
    this.onopen?.();
  }
  triggerMessage(data: string) {
    this.onmessage?.({ data });
  }
  triggerClose() {
    this.readyState = 3;
    this.onclose?.();
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.triggerClose();
  }
}

export interface DevicesBackend {
  devicesDb: Device[];
  devicesShouldFail: boolean;
  deviceEnabled: boolean;
  createCounter: number;
  discoveredDb: Array<Record<string, unknown>>;
  pairAndConnectCalls: unknown[];
  avdsDb: string[];
  avdsShouldFail: boolean;
  avdsRefreshShouldFailAfterCreate: boolean;
  avdCreateWarning: string | null;
  systemImagesDb: SystemImage[];
  deviceProfilesDb: string[];
  avdCreateCalls: unknown[];
  availableImagesDb: Array<{
    packagePath: string;
    apiLevel: string;
    tag: string;
    tagDisplay: string;
    abi: string;
    installed: boolean;
  }>;
  availableImagesShouldFail: boolean;
  fetchMock: ReturnType<typeof vi.fn>;
  unexpectedCalls: string[];
  /** Registers the suite's beforeEach/afterEach: resets the state above,
   * stubs `fetch` and `WebSocket`, and asserts no unexpected request. Call
   * it inside the suite's `describe`, before its own hooks and tests. */
  install(): void;
}

export function createDevicesBackend(): DevicesBackend {
  const backend = { install } as DevicesBackend;

  function install() {
    beforeEach(() => {
      backend.devicesDb = [];
      backend.devicesShouldFail = false;
      backend.deviceEnabled = true;
      backend.createCounter = 0;
      backend.discoveredDb = [];
      backend.pairAndConnectCalls = [];
      // Seeded with one AVD by default so the picker isn't empty in tests
      // that don't specifically exercise the empty-AVDs state.
      backend.avdsDb = ["pixel_7"];
      backend.avdsShouldFail = false;
      backend.avdsRefreshShouldFailAfterCreate = false;
      backend.avdCreateWarning = null;
      backend.systemImagesDb = [
        {
          packagePath: "system-images;android-35;google_apis;x86_64",
          apiLevel: "35",
          tagDisplay: "Google APIs",
          abi: "x86_64",
        },
      ];
      backend.deviceProfilesDb = ["pixel_6"];
      backend.avdCreateCalls = [];
      backend.availableImagesDb = [
        {
          packagePath: "system-images;android-35;google_apis;x86_64",
          apiLevel: "35",
          tag: "google_apis",
          tagDisplay: "Google APIs",
          abi: "x86_64",
          installed: true,
        },
      ];
      backend.availableImagesShouldFail = false;

      ({ fetchMock: backend.fetchMock, unexpectedCalls: backend.unexpectedCalls } = mockFetch({
        "GET /api/server-info": () => jsonResponse(200, SERVER_INFO_FIXTURE),
        "GET /api/hosts": () => jsonResponse(200, []),
        "GET /api/projects": () => jsonResponse(200, []),
        "GET /api/sessions": () => jsonResponse(200, []),
        "GET /api/devices": () =>
          backend.devicesShouldFail
            ? jsonResponse(500, { message: "internal error" })
            : jsonResponse(200, backend.devicesDb),
        // Deliberately unconditional on `deviceEnabled`, unlike the POST
        // routes below — the real backend does gate these too (see
        // test/routes/avds.test.ts for that coverage), but
        // Settings.devices.test.tsx's own "create surfaces
        // DEVICE_ENABLED=false" test needs the picker populated to even
        // reach a POST /api/devices attempt.
        "GET /api/avds": () =>
          backend.avdsShouldFail
            ? jsonResponse(400, { message: "DEVICE_AVDMANAGER_PATH is not configured." })
            : jsonResponse(200, { avds: backend.avdsDb }),
        "GET /api/system-images": () => jsonResponse(200, { systemImages: backend.systemImagesDb }),
        "GET /api/device-profiles": () =>
          jsonResponse(200, { deviceProfiles: backend.deviceProfilesDb }),
        "POST /api/avds": ({ init }) => {
          if (!backend.deviceEnabled) {
            return jsonResponse(400, {
              message: "Device panel is disabled — set DEVICE_ENABLED=true.",
            });
          }
          const body = JSON.parse(init?.body as string) as {
            name: string;
            systemImage: string;
            deviceProfile: string;
          };
          backend.avdCreateCalls.push(body);
          backend.avdsDb = [...backend.avdsDb, body.name];
          // Simulates creation succeeding but the picker's own post-create
          // refresh failing — a separate failure mode from creation itself.
          if (backend.avdsRefreshShouldFailAfterCreate) backend.avdsShouldFail = true;
          return jsonResponse(201, {
            name: body.name,
            ...(backend.avdCreateWarning ? { warning: backend.avdCreateWarning } : {}),
          });
        },
        "POST /api/devices": ({ init }) => {
          if (!backend.deviceEnabled) {
            return jsonResponse(400, {
              message: "Device panel is disabled — set DEVICE_ENABLED=true.",
            });
          }
          const body = JSON.parse(init?.body as string) as {
            kind?: "physical";
            avdName?: string;
            address?: string;
            name?: string;
          };
          backend.createCounter += 1;
          const isPhysical = body.kind === "physical";
          const device: Device = {
            id: backend.createCounter,
            hostId: "local",
            projectId: null,
            name: body.name ?? null,
            platform: "android",
            kind: isPhysical ? "physical" : "emulator",
            avdName: isPhysical ? null : (body.avdName ?? null),
            serial: isPhysical ? (body.address ?? null) : null,
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            live: null,
          };
          backend.devicesDb = [...backend.devicesDb, device];
          return jsonResponse(201, device);
        },
        "GET /api/devices/hosts": () => jsonResponse(200, []),
        "GET /api/devices/discovered": () => jsonResponse(200, backend.discoveredDb),
        // Mirrors routes/devices.ts's own pair-and-connect handler (issue
        // #1378): inserts a physical row at the resolved connect address.
        "POST /api/devices/pair-and-connect": ({ init }) => {
          if (!backend.deviceEnabled) {
            return jsonResponse(400, {
              message: "Device panel is disabled — set DEVICE_ENABLED=true.",
            });
          }
          const body = JSON.parse(init?.body as string) as {
            discoveryId?: string;
            connectAddress?: string;
            name?: string;
          };
          backend.pairAndConnectCalls.push(body);
          const cached = backend.discoveredDb.find((d) => d.id === body.discoveryId);
          backend.createCounter += 1;
          const device: Device = {
            id: backend.createCounter,
            hostId: "local",
            projectId: null,
            name: body.name ?? null,
            platform: "android",
            kind: "physical",
            avdName: null,
            serial: body.connectAddress ?? (cached?.connectAddress as string | undefined) ?? null,
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            live: null,
          };
          backend.devicesDb = [...backend.devicesDb, device];
          return jsonResponse(201, device);
        },
        "DELETE /api/devices/:id": ({ params }) => {
          const id = Number(params.id);
          if (!backend.devicesDb.some((d) => d.id === id))
            return jsonResponse(404, { message: "not found" });
          // Mirrors routes/devices.ts's own DELETE handler: two-phase (teardown,
          // then REMOVE the row). The row is GONE from the list afterwards —
          // the hard-delete rework is exactly what makes the suites' delete test
          // possible.
          backend.devicesDb = backend.devicesDb.filter((d) => d.id !== id);
          return jsonResponse(204);
        },
        "POST /api/devices/:id/stop": ({ params }) => {
          const id = Number(params.id);
          if (!backend.devicesDb.some((d) => d.id === id))
            return jsonResponse(404, { message: "not found" });
          // Mirrors routes/devices.ts's /stop: flips `status` to "killed",
          // keeps the row (that's the reversible half of the lifecycle).
          backend.devicesDb = backend.devicesDb.map((d) =>
            d.id === id ? { ...d, status: "killed", live: null } : d,
          );
          return jsonResponse(204);
        },
        "POST /api/devices/:id/start": ({ params }) => {
          const id = Number(params.id);
          const existing = backend.devicesDb.find((d) => d.id === id);
          if (!existing) return jsonResponse(404, { message: "not found" });
          // Mirrors routes/devices.ts's /start: flips back to active (the real
          // server also (re)spawns behind it, which this fake doesn't model —
          // `live` stays null either way for a row that never connected).
          const updated: Device = { ...existing, status: "active" };
          backend.devicesDb = backend.devicesDb.map((d) => (d.id === id ? updated : d));
          return jsonResponse(200, updated);
        },
        "PATCH /api/devices/:id": ({ params, init }) => {
          const id = Number(params.id);
          const existing = backend.devicesDb.find((d) => d.id === id);
          if (!existing) return jsonResponse(404, { message: "not found" });
          const body = JSON.parse(init?.body as string) as { address?: string };
          // Mirrors routes/devices.ts's own PATCH handler: rewrites `serial`
          // in place, keeps `id`/`name`/`status`/`createdAt` unchanged.
          const updated: Device = { ...existing, serial: body.address ?? existing.serial };
          backend.devicesDb = backend.devicesDb.map((d) => (d.id === id ? updated : d));
          return jsonResponse(200, updated);
        },
        "GET /api/system-images/available": () =>
          backend.availableImagesShouldFail
            ? jsonResponse(500, { message: "sdkmanager not found" })
            : jsonResponse(200, { systemImages: backend.availableImagesDb }),
      }));
      vi.stubGlobal("fetch", backend.fetchMock);

      resetStore({ devices: [], settingsLoaded: true });

      // Mock WebSocket for the system image install and SDK license hooks.
      MockWebSocket.instances = [];
      vi.stubGlobal("WebSocket", MockWebSocket);
    });

    afterEach(() => {
      expect(backend.unexpectedCalls).toEqual([]);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });
  }

  return backend;
}
