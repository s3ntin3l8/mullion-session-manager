import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * The scrcpy-server binary, fetched on demand when DEVICE_SCRCPY_SERVER_PATH
 * is empty.
 *
 * scrcpy-server is not part of the Android SDK: it is pushed onto the device
 * and run there as the shell user over adb, so its integrity is not optional.
 * The release is pinned to the protocol version @yume-chan/adb-scrcpy's
 * `AdbScrcpyOptionsLatest` speaks (2.3.2 → scrcpy 3.3.3; a test fails when the
 * dependency moves), and its sha256 is a code constant — the same pin and
 * checksum ansible-playbooks' `android-sdk` role uses, taken from the
 * release's own SHA256SUMS.txt. A download whose digest differs is refused and
 * never written where the device manager reads it.
 *
 * Fetched lazily, on the first Android stream start rather than at boot, so a
 * host that boots offline is not blocked. Written atomically (a temp file in
 * the same directory, then rename; a temp file a crash left behind is swept), reused afterwards once its digest checks
 * out again, and concurrent starts share one in-flight download.
 */
export const SCRCPY_SERVER_VERSION = "3.3.3";
export const SCRCPY_SERVER_SHA256 =
  "7e70323ba7f259649dd4acce97ac4fefbae8102b2c6d91e2e7be613fd5354be0"; // pragma: allowlist secret -- a sha256, not a secret
export const SCRCPY_SERVER_URL = `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_SERVER_VERSION}/scrcpy-server-v${SCRCPY_SERVER_VERSION}`;
/** The file name under the data dir. Not a session artifact name, so the
 * sessions-dir sweep (session-files-cleanup.ts) never matches it. */
export const SCRCPY_SERVER_FILENAME = "scrcpy-server";
/** The real asset is ~90 KB; anything far larger is not it. */
const MAX_BYTES = 8 * 1024 * 1024;

export type FetchLike = (
  url: string,
  init: { signal: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  /** The response body as chunks (a fetch Response's `body` is one). */
  body: AsyncIterable<Uint8Array> | null;
}>;

/** The whole download, headers and body: a device start waits on it, so a
 * stalled server must fail it rather than leave the device "starting". */
const DOWNLOAD_TIMEOUT_MS = 60_000;

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** A release asset pinned by URL and sha256. */
export interface PinnedAsset {
  url: string;
  sha256: string;
}

const SCRCPY_SERVER_PIN: PinnedAsset = { url: SCRCPY_SERVER_URL, sha256: SCRCPY_SERVER_SHA256 };

/** Whether `file` exists and holds exactly the pinned asset. */
async function holdsPinned(file: string, pin: PinnedAsset): Promise<boolean> {
  try {
    return sha256(await readFile(file)) === pin.sha256;
  } catch {
    return false;
  }
}

/** Reads `body` into memory, refusing it as soon as it passes MAX_BYTES, so
 * the cap bounds memory even with no (or a dishonest) content-length. */
async function readCapped(
  body: AsyncIterable<Uint8Array> | null,
  url: string,
): Promise<Uint8Array> {
  if (!body) throw new Error(`GET ${url} returned no body`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > MAX_BYTES) {
      throw new Error(`GET ${url} returned more than ${MAX_BYTES} bytes — not the pinned asset`);
    }
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Removes temp files an earlier download left behind when the process died
 * between write and rename: they carry a random suffix, so nothing else would
 * ever reuse or remove them. Only this module's own `.<name>-<hex>.part`. */
async function sweepStaleParts(dir: string, name: string): Promise<void> {
  const pattern = new RegExp(
    `^\\.${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[0-9a-f]{12}\\.part$`,
  );
  const entries = await readdir(dir).catch(() => [] as string[]);
  // Older than any download can run, so never another process's live write.
  const cutoff = Date.now() - 2 * DOWNLOAD_TIMEOUT_MS;
  await Promise.all(
    entries
      .filter((e) => pattern.test(e))
      .map(async (e) => {
        const file = path.join(dir, e);
        const st = await stat(file).catch(() => null);
        if (st && st.mtimeMs < cutoff) await unlink(file).catch(() => {});
      }),
  );
}

async function download(dest: string, pin: PinnedAsset, fetchImpl: FetchLike): Promise<string> {
  if (await holdsPinned(dest, pin)) return dest;
  const res = await fetchImpl(pin.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`GET ${pin.url} answered HTTP ${res.status}`);
  const declared = Number(res.headers?.get("content-length") ?? NaN);
  if (declared > MAX_BYTES) {
    throw new Error(`GET ${pin.url} declares ${declared} bytes — not the pinned asset`);
  }
  const body = await readCapped(res.body, pin.url);
  const digest = sha256(body);
  if (digest !== pin.sha256) {
    throw new Error(
      `the download from ${pin.url} has sha256 ${digest}, expected ${pin.sha256} — refusing it`,
    );
  }
  const dir = path.dirname(dest);
  await mkdir(dir, { recursive: true });
  await sweepStaleParts(dir, path.basename(dest));
  // Only bytes whose sha256 equals the pinned constant reach the disk: the
  // network data written below is the verified release, nothing else.
  // A dotfile in the same directory, so the rename is atomic and a reader
  // never sees a partial file under the real name.
  const tmp = path.join(dir, `.${path.basename(dest)}-${randomBytes(6).toString("hex")}.part`);
  try {
    await writeFile(tmp, body, { mode: 0o644, flag: "wx" });
    await rename(tmp, dest);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return dest;
}

const inFlight = new Map<string, Promise<string>>();

/**
 * `dest`, holding exactly `pin`'s bytes: reused when it already does, else
 * downloaded, checked and renamed into place. Concurrent calls for the same
 * `dest` share one download; a failed one is forgotten, so the next call tries
 * again. Exported for tests, which cannot serve the real asset; production
 * code goes through {@link ensureScrcpyServer}, whose pin is fixed.
 */
export function ensurePinnedFile(
  dest: string,
  pin: PinnedAsset,
  fetchImpl: FetchLike,
): Promise<string> {
  const resolved = path.resolve(dest);
  const pending = inFlight.get(resolved);
  if (pending) return pending;
  const run = download(resolved, pin, fetchImpl).finally(() => {
    inFlight.delete(resolved);
  });
  inFlight.set(resolved, run);
  return run;
}

/**
 * The path of a verified scrcpy-server under `dataDir`, downloading the pinned
 * release first when it is missing or does not match the pinned digest.
 */
export function ensureScrcpyServer(
  dataDir: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<string> {
  return ensurePinnedFile(
    path.join(path.resolve(dataDir), SCRCPY_SERVER_FILENAME),
    SCRCPY_SERVER_PIN,
    fetchImpl,
  );
}

/** The device start error for a failed download, naming the manual fix. */
export function scrcpyServerDownloadError(err: unknown): Error {
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `scrcpy-server v${SCRCPY_SERVER_VERSION} could not be downloaded (${detail}). Download it from ${SCRCPY_SERVER_URL} and set DEVICE_SCRCPY_SERVER_PATH to its path.`,
    { cause: err },
  );
}

/** The device manager's `resolveScrcpyServerPath`: the pinned download into
 * `dataDir`, a failure turned into a start error naming the manual fix. */
export function scrcpyServerResolver(
  dataDir: string,
  fetchImpl?: FetchLike,
): () => Promise<string> {
  return () =>
    ensureScrcpyServer(dataDir, fetchImpl).catch((err: unknown) => {
      throw scrcpyServerDownloadError(err);
    });
}
