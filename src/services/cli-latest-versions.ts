// The newest version of each agent CLI and since when it is out, read by the
// primary (#4883, #4994) and stored in `cli_releases`, so a restart knows both.
// Nothing about this install or its user is sent.

import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { cliReleases } from "../db/schema.js";
import { MANAGED_CLIS, type AgentCli } from "../shared/agent-clis.js";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_CACHE_TTL_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 64 * 1024;

const NPM = "https://registry.npmjs.org";
const GROK_LATEST = "https://x.ai/cli/unified/latest";
/** `DOWNLOAD_BASE_URL` in the vendor's install.sh. */
const AGY_MANIFESTS =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const AGY_PLATFORMS = ["linux_amd64", "darwin_arm64", "windows_amd64"];

/** What a demo instance shows instead of asking the vendors. One CLI only: a
 * demo's own host reports whatever is installed where it renders, and that
 * must not move the screenshots. */
const DEMO_VERSIONS: Record<string, string> = { codex: "0.180.0" };

/** When each CLI's answer is due to be read again. */
const expiresAt = new Map<string, number>();
const reading = new Map<string, Promise<void>>();

const request = (url: string, method = "GET") =>
  fetch(url, { method, signal: AbortSignal.timeout(TIMEOUT_MS) });

/** The answer's text and date. Throws for a failure and for one that is too long. */
async function read(url: string): Promise<{ text: string; date: string | null }> {
  const res = await request(url);
  if (!res.ok || !res.body) throw new Error(`no answer from ${url}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_ANSWER_BYTES) throw new Error(`too long an answer from ${url}`);
    chunks.push(chunk);
  }
  return { text: Buffer.concat(chunks).toString("utf8"), date: res.headers.get("last-modified") };
}

const jsonVersion = async (url: string): Promise<unknown> =>
  (JSON.parse((await read(url)).text) as { version?: unknown } | null)?.version;

/** The version a vendor answers, unchecked, and how to learn its date. */
async function askVendor(
  cli: AgentCli,
): Promise<{ version: unknown; date?: (version: string) => Promise<string | null> }> {
  const pkg = cli.npmPackage;
  if (pkg) {
    return {
      version: await jsonVersion(`${NPM}/${pkg}/latest`),
      // The package document has the date too, but is 24 MB for Codex.
      date: async (version) => {
        const tarball = `${NPM}/${pkg}/-/${pkg.split("/").pop()}-${version}.tgz`;
        const res = await request(tarball, "HEAD");
        return res.ok ? res.headers.get("last-modified") : null;
      },
    };
  }
  if (cli.bin === "grok") {
    const { text, date } = await read(GROK_LATEST);
    return { version: text.trim(), date: async () => date };
  }
  // All three must agree, so that a half-finished release is not offered.
  const versions = await Promise.all(
    AGY_PLATFORMS.map((platform) => jsonVersion(`${AGY_MANIFESTS}/${platform}.json`)),
  );
  return { version: versions.every((v) => v === versions[0]) ? versions[0] : undefined };
}

async function readOne(app: FastifyInstance, cli: AgentCli): Promise<void> {
  let ttl = FAILURE_CACHE_TTL_MS;
  try {
    const { version, date } = await askVendor(cli);
    if (typeof version === "string" && /^\d{1,9}(\.\d{1,9}){1,3}$/.test(version)) {
      // The stored time stays while the version does.
      if (cliRelease(app, cli.bin)?.version !== version) {
        const now = Date.now();
        const published = Date.parse((await date?.(version).catch(() => null)) ?? "");
        const releasedAt = new Date(published <= now ? published : now);
        app.db
          .insert(cliReleases)
          .values({ bin: cli.bin, version, releasedAt })
          .onConflictDoUpdate({ target: cliReleases.bin, set: { version, releasedAt } })
          .run();
      }
      ttl = CACHE_TTL_MS;
    }
  } catch {
    // Unreachable, timed out or not readable: the last good version stays.
  }
  expiresAt.set(cli.bin, Date.now() + ttl);
}

/** Reads what has expired (or everything), joining a read already running. */
async function readAll(app: FastifyInstance, force: boolean): Promise<void> {
  await Promise.all(
    MANAGED_CLIS.map((cli) => {
      let run = reading.get(cli.bin);
      if (!run && (force || (expiresAt.get(cli.bin) ?? 0) <= Date.now())) {
        run = readOne(app, cli).finally(() => reading.delete(cli.bin));
        reading.set(cli.bin, run);
      }
      return run;
    }),
  );
}

/** The newest known version of a CLI and since when it is out (when Mullion
 * first saw it, for a vendor that gives no date). */
export function cliRelease(
  app: FastifyInstance,
  bin: string,
): { version: string; releasedAt: Date } | undefined {
  return app.db.select().from(cliReleases).where(eq(cliReleases.bin, bin)).get();
}

function known(app: FastifyInstance): Record<string, string> {
  return Object.fromEntries(
    app.db
      .select()
      .from(cliReleases)
      .all()
      .map(({ bin, version }) => [bin, version]),
  );
}

/** What is known now; anything expired is re-read in the background. */
export function latestCliVersions(app: FastifyInstance): Record<string, string> {
  if (app.config.MULLION_DEMO) return DEMO_VERSIONS;
  void readAll(app, false);
  return known(app);
}

export async function refreshLatestCliVersions(
  app: FastifyInstance,
): Promise<Record<string, string>> {
  if (app.config.MULLION_DEMO) return DEMO_VERSIONS;
  await readAll(app, true);
  return known(app);
}

export function clearLatestCliVersionsForTests(): void {
  expiresAt.clear();
  reading.clear();
}
