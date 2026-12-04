import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdbScrcpyOptionsLatest } from "@yume-chan/adb-scrcpy";
import {
  SCRCPY_SERVER_URL,
  SCRCPY_SERVER_VERSION,
  ensurePinnedFile,
  ensureScrcpyServer,
  scrcpyServerDownloadError,
  scrcpyServerResolver,
  type FetchLike,
} from "../../src/services/scrcpy-server-fetch.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "scrcpy-fetch-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const PAYLOAD = new TextEncoder().encode("pretend scrcpy-server");
const PIN = {
  url: "https://example.invalid/scrcpy-server",
  sha256: createHash("sha256").update(PAYLOAD).digest("hex"),
};

/** A mocked fetch answering `body`; no real network is ever touched. */
function serving(
  body: Uint8Array,
  init: { ok?: boolean; status?: number; contentLength?: number } = {},
) {
  return vi.fn<FetchLike>(async () => ({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    headers: {
      get: (name: string) =>
        name === "content-length" && init.contentLength !== undefined
          ? String(init.contentLength)
          : null,
    },
    body: (async function* () {
      yield body.slice();
    })(),
  }));
}

describe("the pinned scrcpy-server release", () => {
  it("is the protocol version @yume-chan/adb-scrcpy's AdbScrcpyOptionsLatest speaks", () => {
    // A dependency bump that moves the protocol fails here, not on a device.
    expect(new AdbScrcpyOptionsLatest({}).version).toBe(SCRCPY_SERVER_VERSION);
    expect(SCRCPY_SERVER_URL).toBe(
      "https://github.com/Genymobile/scrcpy/releases/download/v3.3.3/scrcpy-server-v3.3.3",
    );
  });
});

describe("ensureScrcpyServer", () => {
  it("refuses a download whose sha256 is not the pinned one, and writes nothing", async () => {
    const fetchImpl = serving(PAYLOAD);
    await expect(ensureScrcpyServer(dir, fetchImpl)).rejects.toThrow(/expected .* refusing it/);
    // Bounded by a timeout, so a stalled server fails the start.
    expect(fetchImpl).toHaveBeenCalledWith(SCRCPY_SERVER_URL, {
      signal: expect.any(AbortSignal),
    });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("refuses an HTTP error", async () => {
    const fetchImpl = serving(PAYLOAD, { ok: false, status: 404 });
    await expect(ensureScrcpyServer(dir, fetchImpl)).rejects.toThrow(/HTTP 404/);
  });

  it("is the device manager's resolver, a failure naming the manual fix", async () => {
    const failing = scrcpyServerResolver(dir, serving(PAYLOAD, { ok: false, status: 500 }));
    await expect(failing()).rejects.toThrow(/HTTP 500.*set DEVICE_SCRCPY_SERVER_PATH/);
  });

  it("names DEVICE_SCRCPY_SERVER_PATH as the manual fix when it fails", () => {
    const err = scrcpyServerDownloadError(new Error("getaddrinfo ENOTFOUND github.com"));
    expect(err.message).toMatch(/ENOTFOUND/);
    expect(err.message).toMatch(/set DEVICE_SCRCPY_SERVER_PATH/);
    expect(err.message).toContain(SCRCPY_SERVER_URL);
  });
});

describe("ensurePinnedFile", () => {
  it("writes a verified download by rename, leaving no temp file behind", async () => {
    const dest = path.join(dir, "data", "scrcpy-server");
    await expect(ensurePinnedFile(dest, PIN, serving(PAYLOAD))).resolves.toBe(dest);
    expect(fs.readFileSync(dest)).toEqual(Buffer.from(PAYLOAD));
    expect(fs.readdirSync(path.dirname(dest))).toEqual(["scrcpy-server"]);
  });

  it("leaves an existing file alone when the new download is refused", async () => {
    const dest = path.join(dir, "scrcpy-server");
    fs.writeFileSync(dest, "old");
    const bad = new TextEncoder().encode("tampered");
    await expect(ensurePinnedFile(dest, PIN, serving(bad))).rejects.toThrow(/refusing it/);
    expect(fs.readFileSync(dest, "utf8")).toBe("old");
    expect(fs.readdirSync(dir)).toEqual(["scrcpy-server"]);
  });

  it("reuses a file that already matches, without fetching", async () => {
    const dest = path.join(dir, "scrcpy-server");
    fs.writeFileSync(dest, PAYLOAD);
    const fetchImpl = serving(PAYLOAD);
    await ensurePinnedFile(dest, PIN, fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("shares one in-flight download between concurrent callers", async () => {
    const dest = path.join(dir, "scrcpy-server");
    const fetchImpl = serving(PAYLOAD);
    const results = await Promise.all([
      ensurePinnedFile(dest, PIN, fetchImpl),
      ensurePinnedFile(dest, PIN, fetchImpl),
      ensurePinnedFile(dest, PIN, fetchImpl),
    ]);
    expect(results).toEqual([dest, dest, dest]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("forgets a failed download, so the next start tries again", async () => {
    const dest = path.join(dir, "scrcpy-server");
    await expect(
      ensurePinnedFile(dest, PIN, serving(PAYLOAD, { ok: false, status: 503 })),
    ).rejects.toThrow(/HTTP 503/);
    await expect(ensurePinnedFile(dest, PIN, serving(PAYLOAD))).resolves.toBe(dest);
  });

  it("refuses a declared length far larger than the asset before reading the body", async () => {
    const fetchImpl = serving(PAYLOAD, { contentLength: 50 * 1024 * 1024 });
    await expect(ensurePinnedFile(path.join(dir, "scrcpy-server"), PIN, fetchImpl)).rejects.toThrow(
      /declares/,
    );
  });

  it("sweeps a stale temp file a crash left behind, and only that", async () => {
    const stale = path.join(dir, ".scrcpy-server-0123456789ab.part");
    const fresh = path.join(dir, ".scrcpy-server-ba9876543210.part");
    const other = path.join(dir, "keep.part");
    for (const f of [stale, fresh, other]) fs.writeFileSync(f, "x");
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    fs.utimesSync(other, old, old);
    await ensurePinnedFile(path.join(dir, "scrcpy-server"), PIN, serving(PAYLOAD));
    expect(fs.readdirSync(dir).sort()).toEqual(
      [".scrcpy-server-ba9876543210.part", "keep.part", "scrcpy-server"].sort(),
    );
  });

  it("stops reading a body once it passes the cap, with no content-length", async () => {
    let chunksRead = 0;
    const fetchImpl = vi.fn<FetchLike>(async () => ({
      ok: true,
      status: 200,
      body: (async function* () {
        for (let i = 0; i < 100; i++) {
          chunksRead++;
          yield new Uint8Array(1024 * 1024);
        }
      })(),
    }));
    await expect(ensurePinnedFile(path.join(dir, "scrcpy-server"), PIN, fetchImpl)).rejects.toThrow(
      /more than/,
    );
    expect(chunksRead).toBeLessThan(10);
  });

  it("refuses a response with no body", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => ({ ok: true, status: 200, body: null }));
    await expect(ensurePinnedFile(path.join(dir, "scrcpy-server"), PIN, fetchImpl)).rejects.toThrow(
      /no body/,
    );
  });

  it("refuses a body far larger than the asset", async () => {
    const huge = new Uint8Array(9 * 1024 * 1024);
    await expect(
      ensurePinnedFile(path.join(dir, "scrcpy-server"), PIN, serving(huge)),
    ).rejects.toThrow(/not the pinned asset/);
  });
});
