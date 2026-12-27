import { spawn as spawnChild } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { existsSync } from "node:fs";
import path from "node:path";

// Issue #73 — discovers Docker Compose services running on this host so the
// Dock (src/routes/projects.ts's GET /api/projects/:id/dock) can surface
// them as ordinary DockControl entries alongside `.crs/dock.json` ones. This
// module is read-only: it never starts/stops a container itself, only
// spawns `docker` to *ask* it what's already running — same posture as
// agent-detect.ts's binary probe and git-status.ts's `git status` shell-out,
// which this file's spawn/cache/timeout shape is deliberately copied from.
//
// Local-host only. A remote-hosted project's dock route never calls this
// (see projects.ts) — same scoping as dev-server port detection
// (docs/dock.md's "Only works for local-host projects" section).

const DOCKER_TIMEOUT_MS = 5_000;
// Longer than git-status.ts's 5s cache on purpose: the frontend polls each
// dock column on an independent 15s timer (Dock.tsx), and a TTL under that
// interval only collapses concurrent polls of a SINGLE column onto one
// spawn — multiple columns polling on their own 15s clocks would otherwise
// each pay for their own `docker ps`. 10s keeps state at most 10s stale
// while still collapsing near-concurrent polls across columns via the
// in-flight map below.
const CACHE_TTL_MS = 10_000;

export type ComposeServiceState =
  "running" | "exited" | "paused" | "restarting" | "created" | "dead" | "removing";

const KNOWN_STATES: readonly ComposeServiceState[] = [
  "running",
  "exited",
  "paused",
  "restarting",
  "created",
  "dead",
  "removing",
];

export interface ComposeService {
  composeProject: string;
  service: string;
  containerName: string;
  workingDir: string;
  state: ComposeServiceState;
  status: string;
  imageRef: string;
  imageId: string;
  /** Whether this service declares a `build:` key at all. Set at discovery
   * time from `docker compose ... config --format json`
   * (refineBuildOnlyDetection below) when the stack's compose file(s) are
   * still resolvable on disk — the authoritative source, since it reads the
   * actual `build:`/`image:` keys rather than guessing from a name. Falls
   * back to the image-name heuristic (looksBuildOnly) when the probe can't
   * run (compose files gone, `docker compose` unavailable, probe timeout)
   * or a service the probe covers doesn't have one — issue #1221: a
   * rebuilt-and-pruned build-only service's OWN image (still tagged with
   * compose's default build-image name) gets pruned once superseded, so
   * its container reverts to reporting a bare `sha256:` digest that the
   * name heuristic alone can never recognize (verified live against this
   * repo's own pocket-portfolio-tracker).
   *
   * Issue #1243 — split from a single `buildOnly` boolean into this and
   * `pullable` below: a service can be BOTH (`build:` + a registry-
   * qualified `image:`), which used to force a choice between offering
   * Rebuild or Pull when both are actually valid. See `pullable`'s own doc
   * comment for the full split. The old `buildOnly` semantics are exactly
   * `buildable && !pullable`. */
  buildable: boolean;
  /** Whether this service has a registry image `docker compose pull` (or
   * the check-update probe) can actually do something useful with. Three
   * independent conditions all have to hold:
   *
   * 1. An `image:` key is present at all — no key at all means nothing to
   *    pull, full stop (a plain `build:`-only service with no `image:`).
   * 2. No `pull_policy: build` / `pull_policy: never` override — an
   *    explicit compose-file declaration that this image is only ever
   *    built locally, never pulled, regardless of what its name looks
   *    like. Authoritative; short-circuits the ref-shape check below.
   * 3. When `build:` is ALSO present (making the `image:` ref ambiguous —
   *    it might be a local build tag rather than something a registry can
   *    serve), the ref must look registry-qualified: it must contain a
   *    `/`. Docker's own domain-vs-tag disambiguation only inspects the
   *    text BEFORE the first `/`: an unqualified single-segment ref like
   *    `nanokvm-manager:local` resolves to
   *    `docker.io/library/nanokvm-manager:local` when pulled — the `:`
   *    there is a TAG separator, not a registry-host marker. Testing for
   *    `/` instead correctly leaves a namespaced ref (`ghcr.io/org/img:edge`,
   *    `myorg/img`) classified as pullable, and only misclassifies one
   *    rare, deliberately accepted residual case: `build:` + a
   *    single-segment OFFICIAL Hub image with no `pull_policy` override
   *    (e.g. `image: redis` next to a `build:` key) — see docs/dock.md.
   *    Without a `build:` key at all, any `image:` is unambiguously the
   *    thing this service runs and pulls, so this check is skipped
   *    entirely (a plain `image: redis` service IS pullable).
   *
   * A failed check-update pull for a service already flagged as not
   * `pullable` never reaches this decision at all (short-circuited by
   * the route). A failed pull for a service THIS flag says IS pullable
   * (a private registry, transient network failure, …) surfaces as
   * `reason: "pull-failed"` instead — see projects.ts's docker/check-update
   * route — rather than being memoized into `pullable` here, so a
   * transient failure doesn't permanently hide the update actions for a
   * service that legitimately has a registry image. */
  pullable: boolean;
  /** Whether every file compose originally recorded in `configFiles` still
   * exists — see composeContextArgs() for why this decides the synthesized
   * command. */
  composeResolvable: boolean;
  /** The exact `-f` list the stack was `up`ed with, in order (compose's own
   * `com.docker.compose.project.config_files` label, split on `,`) — e.g.
   * `["docker-compose.yml", "docker-compose.override.yml"]`. Verified
   * byte-exact against a live stack: reissuing `compose <flags> config
   * --hash=<service>` with this list reproduces the running container's own
   * `com.docker.compose.config-hash` label. Absolute paths (compose always
   * records them as such). Splitting on a bare `,` inherits the same
   * limitation `COMPOSE_FILE` itself has — a path containing a literal
   * comma can't round-trip — same tradeoff as every other `docker`-shell-out
   * in this file. */
  configFiles: string[];
  /** `com.docker.compose.project.environment_file` — absolute path to the
   * `--env-file` the stack was `up`ed with, or `null` when compose used no
   * explicit one (its own `.env` discovery still applies without this
   * flag). */
  envFile: string | null;
  /** `com.docker.compose.config-hash` — the hash of this service's config
   * AT THE TIME the running container was created. Compared against a
   * freshly reconstructed `compose config --hash=<service>` by the
   * recreate-precondition check (projects.ts) to tell a caller "this action
   * will recreate the container" before it runs. */
  configHash: string;
  /** #3003 — the TCP ports this container publishes on the host (`docker ps`'s
   * `{{.Ports}}`, host side only, v4/v6 duplicates collapsed, ascending). Empty
   * for a container that publishes nothing or is not running. Optional only so
   * hand-built test fixtures need not name it; discovery always sets it. */
  publishedPorts?: number[];
}

function warn(message: string, err?: unknown): void {
  // Same log-injection guard as project-config.ts's warn(): message/err can
  // both embed caller-controlled data (a container label), so substitute
  // rather than interpolate, and strip newlines from both.
  const safeMessage = message.replace(/[\r\n]+/g, " ");
  const safeErr =
    err === undefined
      ? ""
      : String(err instanceof Error ? err.message : err).replace(/[\r\n]+/g, " ");
  console.warn("[docker-service-detect] %s", safeMessage, safeErr);
}

function dockerEnv(): NodeJS.ProcessEnv {
  // LC_ALL=C for the same reason as git-env.ts's gitEnv(): this module
  // parses `docker`'s own CLI output structurally (tab-separated Go
  // template fields, not localized text), but pinning the locale is cheap
  // insurance against any future field that isn't.
  return { ...process.env, LC_ALL: "C" };
}

/** Runs `docker <args>`, capturing stdout on `'close'` (not `'exit'` — see
 * agent-detect.ts's probe() and git-status.ts's runGitStatus() for the same
 * documented stdout-delivery race). Never rejects; resolves `null` on any
 * non-zero exit, spawn error, or timeout — "docker failed" and "docker not
 * installed" are both just "nothing to show" here. */
function runDocker(args: string[], timeoutMs = DOCKER_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawnChild("docker", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: dockerEnv(),
    });

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, timeoutMs);

    const outText = new StringDecoder("utf8");
    const errText = new StringDecoder("utf8");
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += outText.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += errText.write(chunk);
    });
    child.on("error", (err) => {
      warn("docker spawn error", err);
      finish(null);
    });
    child.on("close", (code) => {
      if (code !== 0) {
        warn(`docker exited non-zero (code ${String(code)})`, stderr.trim());
        finish(null);
      } else {
        finish(stdout);
      }
    });
  });
}

// Field order must match the split() below. Not `--format '{{json .}}'`:
// Docker's JSON `Labels` field is a single comma-joined string, and label
// VALUES themselves contain commas (verified live against
// com.docker.compose.depends_on and …project.config_files), so it can't be
// split back apart unambiguously. A tab is never a legal character in any
// of these fields (names, image refs, and compose labels are all
// shell/DNS-safe token sets), so a literal-tab-joined template is safe to
// split on unambiguously — verified against a live multi-service stack.
const PS_FORMAT = [
  "{{.ID}}",
  "{{.Names}}",
  "{{.State}}",
  "{{.Status}}",
  "{{.Image}}",
  "{{.CreatedAt}}",
  '{{.Label "com.docker.compose.project"}}',
  '{{.Label "com.docker.compose.service"}}',
  '{{.Label "com.docker.compose.project.working_dir"}}',
  '{{.Label "com.docker.compose.image"}}',
  '{{.Label "com.docker.compose.oneoff"}}',
  '{{.Label "com.docker.compose.project.config_files"}}',
  '{{.Label "com.docker.compose.project.environment_file"}}',
  '{{.Label "com.docker.compose.config-hash"}}',
  // Last, so a row without it (an older fixture) still parses positionally.
  "{{.Ports}}",
].join("\t");

interface RawRow {
  containerName: string;
  state: string;
  status: string;
  image: string;
  createdAt: string;
  composeProject: string;
  service: string;
  workingDir: string;
  imageId: string;
  oneoff: string;
  configFiles: string;
  envFile: string;
  configHash: string;
  ports: string;
}

/**
 * #3003 — the host ports in `docker ps`'s `{{.Ports}}` column, e.g.
 * `0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 5432/tcp`: only a published
 * mapping (`<host ip>:<host port>->…`) counts, TCP only, each host port once.
 * A range (`0.0.0.0:8000-8001->8000-8001/tcp`) counts its first port only.
 */
export function parsePublishedPorts(raw: string): number[] {
  const ports = new Set<number>();
  for (const part of raw.split(",")) {
    const match = /:(\d{1,5})(?:-\d{1,5})?->\d{1,5}(?:-\d{1,5})?\/tcp$/.exec(part.trim());
    if (!match) continue;
    const port = Number(match[1]);
    if (port >= 1 && port <= 65535) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

function parsePsOutput(output: string): RawRow[] {
  const rows: RawRow[] = [];
  for (const line of output.split("\n")) {
    if (line.trim() === "") continue;
    const fields = line.split("\t");
    // id is fields[0], intentionally unused — containers are deduped by
    // (composeProject, service), not by container id.
    const [
      ,
      containerName,
      state,
      status,
      image,
      createdAt,
      composeProject,
      service,
      workingDir,
      imageId,
      oneoff,
      configFiles,
      envFile,
      configHash,
      ports,
    ] = fields;
    if (!composeProject || !service || !workingDir) continue;
    rows.push({
      containerName: containerName ?? "",
      state: state ?? "",
      status: status ?? "",
      image: image ?? "",
      createdAt: createdAt ?? "",
      composeProject,
      service,
      workingDir,
      imageId: imageId ?? "",
      oneoff: oneoff ?? "",
      configFiles: configFiles ?? "",
      envFile: envFile ?? "",
      configHash: configHash ?? "",
      ports: ports ?? "",
    });
  }
  return rows;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The two independent facts `probeBuildOnlyServices` computes per service —
 * see `ComposeService.buildable`/`pullable`'s own doc comments (issue
 * #1243). */
interface BuildPullFacts {
  buildable: boolean;
  pullable: boolean;
}

/** compose's own default build-image name (`<project>-<service>[:latest]`,
 * verified live against a build:-only stack) — a service still using that
 * name never had a registry image pulled, so `docker compose pull` /
 * `check-update` can never do anything useful for it.
 *
 * FALLBACK ONLY (issue #1221) — refineBuildOnlyDetection() below reads the
 * compose file directly and is authoritative whenever it can run; this is
 * what's left once a stack has been rebuilt at least once and its old,
 * default-named image pruned: the running container's own `imageRef`
 * reverts to a bare `sha256:<digest>`, which this name-shape guess can
 * never match. Kept as the fallback for when the stack's compose files
 * aren't resolvable on disk, `docker compose` isn't available, or the probe
 * itself fails/times out.
 *
 * This name heuristic can only ever produce a mutually-exclusive pair — it
 * has no visibility into whether the service ALSO declares a real `build:`
 * key, only whether its image name looks like compose's own default build
 * tag — so a match reports `{buildable: true, pullable: false}` and a
 * non-match reports `{buildable: false, pullable: true}` (issue #1243):
 * exactly the old `buildOnly`/`!buildOnly` split, reproduced verbatim
 * whenever the authoritative probe can't run. Don't try to make this
 * tri-state; there's no third signal available here to make it one. */
function looksBuildOnly(imageRef: string, composeProject: string, service: string): BuildPullFacts {
  const pattern = new RegExp(
    `^${escapeRegExp(composeProject)}-${escapeRegExp(service)}(:latest)?$`,
  );
  const matches = pattern.test(imageRef);
  return matches ? { buildable: true, pullable: false } : { buildable: false, pullable: true };
}

/** Result of one `docker compose ... config --format json` probe for a
 * compose project: each service's `buildable`/`pullable` facts per the
 * compose file itself, rather than a name-shape guess. */
type BuildOnlyProbeResult = ReadonlyMap<string, BuildPullFacts>;

interface BuildOnlyProbeCacheEntry {
  /** Sorted `service:configHash` fold over every service in the project at
   * probe time — changes whenever any service's config changes, or a
   * service is added/removed, invalidating the cache entry. */
  key: string;
  result: BuildOnlyProbeResult;
}

/** Keyed by composeProject. Module-scoped like `cache`/`inFlight` above —
 * this whole module is a singleton discovery cache, not per-request state. */
const buildOnlyProbeCache = new Map<string, BuildOnlyProbeCacheEntry>();

/** Folds in `composeResolvable` too (Hermes review), not just each
 * service's `configHash` — a container's `com.docker.compose.config-hash`
 * label only changes on recreate, so deleting/moving the stack's compose
 * files, or editing them without yet applying the change, leaves every
 * hash exactly as it was. Without this, a `buildable: true` result from
 * back when the files existed would stay cached forever even after they're
 * gone, contradicting this cache's own "falls back to looksBuildOnly when
 * the probe can't run" doc comment on `ComposeService.buildable`/
 * `pullable`. */
function foldConfigHashes(services: readonly ComposeService[]): string {
  const hashes = services
    .map((s) => `${s.service}:${s.configHash}`)
    .sort()
    .join(",");
  const anyResolvable = services.some((s) => s.composeResolvable);
  return `${hashes}|resolvable=${anyResolvable}`;
}

/** Runs `docker compose ... config --format json` for one compose project
 * and returns each service's `buildable`/`pullable` facts — the
 * authoritative source refineBuildOnlyDetection() below prefers over
 * looksBuildOnly's name-shape guess. `services` only needs to contain
 * members of ONE compose project; any resolvable one works as the
 * representative since composeContextArgs() only depends on project-wide
 * fields (-p/--project-directory/--env-file/-f), identical for every
 * service in the same project. Returns `null` when no service is resolvable
 * (nothing to probe against) or the probe itself fails/produces unparsable
 * output — the caller falls back to looksBuildOnly per service in that
 * case, same "can't tell" convention as reconstructConfigHash. */
async function probeBuildOnlyServices(
  services: readonly ComposeService[],
): Promise<BuildOnlyProbeResult | null> {
  const rep = services.find((s) => s.composeResolvable);
  if (!rep) return null;

  const output = await runDocker([
    "compose",
    ...composeContextArgs(rep),
    "config",
    "--format",
    "json",
  ]);
  if (output === null) return null;

  try {
    const parsed = JSON.parse(output) as {
      services?: Record<string, { build?: unknown; image?: unknown; pull_policy?: unknown }>;
    };
    const result = new Map<string, BuildPullFacts>();
    // Issue #1243 — two INDEPENDENT facts, not one tiered `buildOnly`
    // boolean. The original fix (PR #1231, then #1221's follow-up)
    // conflated "has a build: key" and "has no usable registry image" into
    // a single flag, which forced a choice between offering Rebuild or
    // Pull even for a service where both are actually valid (a `build:`
    // key next to a real registry-qualified `image:`, e.g.
    // `ghcr.io/org/img:edge`) — see docs/dock.md for the full writeup.
    //
    // `buildable` is simple: does the service declare a `build:` key at
    // all, full stop.
    //
    // `pullable` needs three independent conditions to all hold:
    // 1. `image:` key present at all (checked against the RAW value,
    //    `def.image === undefined` — not the string-narrowed one below) —
    //    no key at all means nothing to pull, full stop. A
    //    present-but-not-a-string `image:` (e.g. a stray `image:` key with
    //    no value, parsing as `null`) still counts as "has the key" here —
    //    it just can't be inspected for the `/` test below, which narrows
    //    it to "assume pullable" the same way the old predicate did for
    //    any defined-but-weird `image:` shape.
    // 2. No `pull_policy: build` / `pull_policy: never` override — an
    //    explicit compose-file declaration that this image is only ever
    //    built locally, never pulled from a registry, regardless of what
    //    its name looks like. Authoritative; short-circuits condition 3.
    //    (`build` and `never` differ in compose's own default-pull
    //    semantics outside this predicate's concern — both mean "don't
    //    bother pulling", which is all `pullable` tracks.)
    // 3. When `buildable` is ALSO true (making the `image:` ref
    //    ambiguous — it might be a local build tag rather than something a
    //    registry can serve), the ref must look registry-qualified: test
    //    for a `/` — deliberately NOT `.` or `:`. Docker's own
    //    domain-vs-tag disambiguation only inspects the text BEFORE the
    //    first `/`: an unqualified single-segment ref like
    //    `nanokvm-manager:local` resolves to
    //    `docker.io/library/nanokvm-manager:local` when pulled from a
    //    registry — the `:` there is a TAG separator, not a
    //    registry-host marker. Testing the whole ref for `.`/`:` would
    //    misclassify exactly this shape as registry-qualified (a mistake
    //    caught during #1221's own planning — don't reintroduce it).
    //    Testing for `/` instead correctly leaves a namespaced registry
    //    ref (`ghcr.io/org/img:edge`, `myorg/img`) classified as pullable,
    //    and only misclassifies one rare, deliberately accepted residual
    //    case: `build:` + a single-segment OFFICIAL Hub image with no
    //    `pull_policy` override (e.g. `image: redis` next to a `build:`
    //    key) — vanishingly rare, intentionally not special-cased, see
    //    docs/dock.md. Without a `build:` key at all, ANY `image:` is
    //    unambiguously the thing this service runs and pulls, so this `/`
    //    test is skipped entirely — a plain `image: redis` service with no
    //    `build:` key is pullable, full stop.
    //
    // `hasImageKey` and `imageRef` below look like they collapse to the
    // same narrowed value in most branches, but they are NOT the same
    // condition three lines apart — one is "key present at all" (any
    // value), the other is "key present AND usable as a string" — so they
    // stay as two named locals; collapsing them back into one check would
    // silently reintroduce the tier-2/tier-3b conflation this split
    // exists to remove.
    for (const [name, def] of Object.entries(parsed.services ?? {})) {
      const buildable = def.build !== undefined;
      const hasImageKey = def.image !== undefined;
      const imageRef = typeof def.image === "string" ? def.image : undefined;
      const pullPolicy = typeof def.pull_policy === "string" ? def.pull_policy : undefined;
      const neverPulls = pullPolicy === "build" || pullPolicy === "never";
      const refLooksPullable = !buildable || imageRef === undefined || imageRef.includes("/");
      const pullable = hasImageKey && !neverPulls && refLooksPullable;
      result.set(name, { buildable, pullable });
    }
    return result;
  } catch (err) {
    warn(`failed to parse "docker compose config" output for ${rep.composeProject}`, err);
    return null;
  }
}

/** Overrides looksBuildOnly's name-shape guess with the authoritative
 * `docker compose config` probe wherever it can run, one probe per distinct
 * compose project (in parallel — issue #1221, avoids paying `docker`'s
 * timeout N times sequentially on a cold cache with N stacks on the host),
 * cached per project until its services' config-hashes change. A service
 * the probe doesn't cover (probe failed, or the service is missing from the
 * compose config output for any reason) keeps its looksBuildOnly value
 * unchanged. */
async function refineBuildOnlyDetection(
  services: readonly ComposeService[],
): Promise<ComposeService[]> {
  const byProject = new Map<string, ComposeService[]>();
  for (const svc of services) {
    const group = byProject.get(svc.composeProject);
    if (group) group.push(svc);
    else byProject.set(svc.composeProject, [svc]);
  }

  const resultsByProject = new Map(
    await Promise.all(
      [...byProject.entries()].map(async ([composeProject, group]) => {
        const cacheKey = foldConfigHashes(group);
        const cached = buildOnlyProbeCache.get(composeProject);
        if (cached && cached.key === cacheKey) {
          return [composeProject, cached.result] as const;
        }

        const probed = await probeBuildOnlyServices(group);
        if (probed !== null) {
          buildOnlyProbeCache.set(composeProject, { key: cacheKey, result: probed });
        }
        return [composeProject, probed] as const;
      }),
    ),
  );

  return services.map((svc) => {
    const probed = resultsByProject.get(svc.composeProject)?.get(svc.service);
    if (
      probed === undefined ||
      (probed.buildable === svc.buildable && probed.pullable === svc.pullable)
    ) {
      return svc;
    }
    return { ...svc, buildable: probed.buildable, pullable: probed.pullable };
  });
}

/** Exported for tests only. */
export function clearBuildOnlyProbeCacheForTests(): void {
  buildOnlyProbeCache.clear();
}

/** Whether every file in `configFiles`, plus `envFile` when one was
 * recorded, still exists — gates using the reconstructed compose flags at
 * all. Deliberately NOT "does a default-named compose file exist in
 * workingDir": once the logs/pull commands carry an explicit `-f`, that
 * check tests the wrong thing (a stack `up`ed with `-f
 * docker-compose.prod.yml` can sit right next to an unrelated dev
 * `docker-compose.yml`, which would make the default-filename check true
 * for the wrong reason — verified live against this repo's own
 * pocket-portfolio-tracker). `envFile` has to be checked too, not just
 * `configFiles`: `docker compose --env-file <missing>` hard-fails
 * ("couldn't find env file") rather than falling back to no env file at
 * all (verified live) — so a stack whose recorded env file has since been
 * deleted/moved must fall through to the plain `docker logs -f
 * <containerName>` fallback below the same as a missing compose file
 * would, or the reconstructed command breaks instead of degrading. */
function isComposeResolvable(configFiles: string[], envFile: string | null): boolean {
  if (configFiles.length === 0) return false;
  if (envFile !== null && !(path.isAbsolute(envFile) && existsSync(envFile))) return false;
  return configFiles.every((file) => path.isAbsolute(file) && existsSync(file));
}

function parseConfigFiles(raw: string): string[] {
  // Compose's own `COMPOSE_FILE`-style comma join — inherits the same
  // limitation as that env var (a path containing a literal comma can't
  // round-trip); see ComposeService.configFiles's own doc comment.
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function toComposeState(raw: string): ComposeServiceState {
  return (KNOWN_STATES as readonly string[]).includes(raw) ? (raw as ComposeServiceState) : "dead";
}

/** Collapses replicas and stray leftovers to one entry per (project,
 * service): drops `docker compose run` one-offs entirely, then picks a
 * single representative per key — a running container over an
 * exited/other one, and among ties the most recently created (CreatedAt
 * sorts lexically here since every row shares docker's fixed timestamp
 * format). */
function dedupe(rows: RawRow[]): RawRow[] {
  const byKey = new Map<string, RawRow>();
  for (const row of rows) {
    if (row.oneoff === "True") continue;
    const key = `${row.composeProject} ${row.service}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, row);
      continue;
    }
    const existingRunning = existing.state === "running";
    const rowRunning = row.state === "running";
    if (rowRunning && !existingRunning) {
      byKey.set(key, row);
    } else if (rowRunning === existingRunning && row.createdAt > existing.createdAt) {
      byKey.set(key, row);
    }
  }
  return [...byKey.values()];
}

function toComposeService(row: RawRow): ComposeService {
  const configFiles = parseConfigFiles(row.configFiles);
  const envFile = row.envFile.length > 0 ? row.envFile : null;
  return {
    composeProject: row.composeProject,
    service: row.service,
    containerName: row.containerName,
    workingDir: row.workingDir,
    state: toComposeState(row.state),
    status: row.status,
    imageRef: row.image,
    imageId: row.imageId,
    ...looksBuildOnly(row.image, row.composeProject, row.service),
    composeResolvable: isComposeResolvable(configFiles, envFile),
    configFiles,
    envFile,
    configHash: row.configHash,
    publishedPorts: row.state === "running" ? parsePublishedPorts(row.ports) : [],
  };
}

async function probeComposeServices(): Promise<ComposeService[]> {
  const output = await runDocker([
    "ps",
    "-a",
    "--no-trunc",
    "--filter",
    "label=com.docker.compose.project",
    "--format",
    PS_FORMAT,
  ]);
  if (output === null) return [];
  const services = dedupe(parsePsOutput(output)).map(toComposeService);
  return refineBuildOnlyDetection(services);
}

let cache: { data: ComposeService[]; expiresAt: number } | null = null;
let inFlight: Promise<ComposeService[]> | null = null;

/** Best-effort discovery of every Compose service on this host, TTL-cached
 * with in-flight dedup so concurrent dock-column polls share one `docker
 * ps` spawn. Never throws — `docker` missing or failing degrades to `[]`. */
export async function getComposeServices(forceRefresh = false): Promise<ComposeService[]> {
  if (!forceRefresh && cache && cache.expiresAt > Date.now()) {
    return cache.data;
  }
  if (inFlight) return inFlight;

  const promise = probeComposeServices()
    .then((data) => {
      cache = { data, expiresAt: Date.now() + CACHE_TTL_MS };
      return data;
    })
    .finally(() => {
      inFlight = null;
    });
  inFlight = promise;
  return promise;
}

/** Exported for tests only — production never needs to clear this. */
export function clearComposeCacheForTests(): void {
  cache = null;
  inFlight = null;
}

/** Runtime probe for `docker compose` (v2 plugin) availability, cached
 * alongside the main service cache's lifetime — cheap and stable enough
 * per-process that a dedicated TTL would be pure overhead. */
let composeAvailable: boolean | null = null;

export async function isDockerComposeAvailable(forceRefresh = false): Promise<boolean> {
  if (!forceRefresh && composeAvailable !== null) return composeAvailable;
  const output = await runDocker(["compose", "version"]);
  composeAvailable = output !== null;
  return composeAvailable;
}

/** Exported for tests only. */
export function clearComposeAvailabilityCacheForTests(): void {
  composeAvailable = null;
}

// A pull can genuinely take a while on a slow link / large image — much
// longer than the 5s default used for the cheap `ps`/`inspect` probes above.
// Capped at 45s rather than left unbounded (Hermes review): check-update's
// `POST /docker/check-update` blocks on this call for the full duration
// (unlike `update`, which spawns a session specifically to avoid blocking
// the request — see projects.ts), and a value comfortably under common
// reverse-proxy default idle timeouts (nginx/most cloud load balancers
// default to ~60s) keeps a slow pull failing as a clean `reason:
// "pull-failed"` response instead of the proxy severing the connection
// while the pull keeps running server-side regardless.
const PULL_TIMEOUT_MS = 45_000;

/** Runs `docker compose ... pull --quiet <service>` for one service — an
 * argv array built entirely from this ComposeService's own fields (never
 * from a request body directly; see projects.ts's resolveOwnedService),
 * so no shell-quoting is needed here, unlike the logs command above.
 * Returns whether the pull succeeded; never throws. */
export async function pullComposeImageQuietly(service: ComposeService): Promise<boolean> {
  const output = await runDocker(
    ["compose", ...composeContextArgs(service), "pull", "--quiet", service.service],
    PULL_TIMEOUT_MS,
  );
  return output !== null;
}

/** `docker image inspect <ref> --format '{{.Id}}'` — the "latest" half of
 * the check-update comparison (the "current" half is the running
 * container's own `com.docker.compose.image` label, already in
 * ComposeService.imageId). Null on any failure. */
export async function inspectImageId(imageRef: string): Promise<string | null> {
  const output = await runDocker(["image", "inspect", imageRef, "--format", "{{.Id}}"]);
  if (output === null) return null;
  const trimmed = output.trim();
  return trimmed === "" ? null : trimmed;
}

// restart/stop/start are ordinary, bounded compose operations — none of
// them can run indefinitely the way `up -d` or a build can, so they get a
// timeout well under PULL_TIMEOUT_MS rather than sharing it. Still an order
// of magnitude above the 5s default DOCKER_TIMEOUT_MS used for cheap
// `ps`/`inspect` probes, since restart/stop wait out the container's own
// stop-grace-period — compose's own default is 10s, but a service can
// override `stop_grace_period` well past that (Hermes review, PR #857: the
// original 20s could time out and report `success:false` on a container
// that was still gracefully stopping, not actually failing). 35s covers a
// generous override while staying under PULL_TIMEOUT_MS and the ~60s
// reverse-proxy idle default reasoned about above; docs/dock.md notes the
// remaining edge case for an even longer override.
const SERVICE_ACTION_TIMEOUT_MS = 35_000;

/** Runs `docker compose <ctx> restart <service>` for one service — same
 * argv-from-ComposeService-fields shape as pullComposeImageQuietly (never
 * from a request body). Returns whether it succeeded; never throws. */
export async function restartComposeService(service: ComposeService): Promise<boolean> {
  const output = await runDocker(
    ["compose", ...composeContextArgs(service), "restart", service.service],
    SERVICE_ACTION_TIMEOUT_MS,
  );
  return output !== null;
}

/** Runs `docker compose <ctx> stop <service>` for one service. */
export async function stopComposeService(service: ComposeService): Promise<boolean> {
  const output = await runDocker(
    ["compose", ...composeContextArgs(service), "stop", service.service],
    SERVICE_ACTION_TIMEOUT_MS,
  );
  return output !== null;
}

/** Runs `docker compose <ctx> start <service>` for one service — for a
 * stopped (`exited`) service; a no-op start on an already-running one is
 * harmless but the caller (projects.ts) only offers this when state isn't
 * already `running`. */
export async function startComposeService(service: ComposeService): Promise<boolean> {
  const output = await runDocker(
    ["compose", ...composeContextArgs(service), "start", service.service],
    SERVICE_ACTION_TIMEOUT_MS,
  );
  return output !== null;
}

/** `docker compose <ctx> config --hash=<service>` — recomputes the config
 * hash for the service's definition AS IT STANDS ON DISK RIGHT NOW, for
 * comparison against `ComposeService.configHash` (the hash recorded on the
 * currently-running container, i.e. what it was `up`ed with). A mismatch
 * means the compose file has changed since the container was created, so
 * an action that can recreate (`up -d`, pull-restart, rebuild-restart)
 * would replace it — see projects.ts's willRecreateOnApply(). Output is
 * `"<service> <hash>"`; null on any failure (missing compose file, docker
 * unreachable, …), same "can't tell" convention as inspectImageId. */
export async function reconstructConfigHash(service: ComposeService): Promise<string | null> {
  const output = await runDocker([
    "compose",
    ...composeContextArgs(service),
    "config",
    `--hash=${service.service}`,
  ]);
  if (output === null) return null;
  const trimmed = output.trim();
  const hash = trimmed.split(/\s+/).pop();
  return hash && hash.length > 0 ? hash : null;
}

/**
 * Assigns each service to at most one registered project cwd: the
 * *longest* matching cwd among `allProjectCwds` that equals or is an
 * ancestor of the service's workingDir. This matters when two registered
 * projects nest (a monorepo root and a subdirectory both registered) —
 * without picking the longest match, a service that belongs to the nested
 * project would also appear in the parent project's Dock column.
 */
function resolveOwnerCwd(workingDir: string, allProjectCwds: string[]): string | null {
  const resolved = path.resolve(workingDir);
  let best: string | null = null;
  for (const candidate of allProjectCwds) {
    const resolvedCandidate = path.resolve(candidate);
    const isMatch =
      resolved === resolvedCandidate || resolved.startsWith(resolvedCandidate + path.sep);
    if (isMatch && (best === null || resolvedCandidate.length > best.length)) {
      best = resolvedCandidate;
    }
  }
  return best;
}

/** Filters `services` down to the ones owned by `projectCwd` — see
 * resolveOwnerCwd() for the nested-project tie-break. `allProjectCwds`
 * should include every registered local-host project's cwd (including
 * `projectCwd` itself). */
export function mapServicesToProject(
  services: ComposeService[],
  projectCwd: string,
  allProjectCwds: string[],
): ComposeService[] {
  const resolvedProjectCwd = path.resolve(projectCwd);
  return services.filter(
    (service) => resolveOwnerCwd(service.workingDir, allProjectCwds) === resolvedProjectCwd,
  );
}

/** Single-quote wraps a value for safe interpolation into a shell command
 * string — dock control commands run through PtyManager's shell, and every
 * component here (project name, service name, working dir) originates from
 * a container label, so this is not optional. `'` -> `'\''` (close quote,
 * escaped literal quote, reopen quote) is the standard POSIX-shell-safe
 * single-quote escape. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Reconstructs the flags the stack was originally `up`ed with, from its own
 * container labels — verified byte-exact live: reissuing `compose
 * <these flags> config --hash=<service>` reproduces the running
 * container's own `com.docker.compose.config-hash` label, for both a
 * single explicit `-f` (a prod stack started with `-f
 * docker-compose.prod.yml --env-file .env.prod`) and a multi-file one (a
 * dev stack relying on `compose.yaml` + `compose.override.yaml`). Without
 * this, a bare `-p <project> --project-directory <dir>` invocation instead
 * resolves whatever *default-named* compose file happens to sit in that
 * directory — a different stack entirely when a dev and a prod compose
 * file live side by side (this repo's own pocket-portfolio-tracker) — and
 * never auto-loads an override file either way. Argv form for spawning
 * `docker` directly (no shell involved, so no quoting needed — see
 * pullComposeImageQuietly's own comment on why). */
export function composeContextArgs(svc: ComposeService): string[] {
  return [
    "-p",
    svc.composeProject,
    "--project-directory",
    svc.workingDir,
    ...(svc.envFile ? ["--env-file", svc.envFile] : []),
    ...svc.configFiles.flatMap((file) => ["-f", file]),
  ];
}

/** Shell-string form of composeContextArgs() for commands built as a single
 * string that runs through PtyManager's shell (the logs/update commands
 * below) — every component still originates from this ComposeService's own
 * fields, so shellQuote is defense in depth, not a trust boundary. */
export function composeContextFlags(svc: ComposeService): string {
  const envFlag = svc.envFile ? `--env-file ${shellQuote(svc.envFile)} ` : "";
  const fileFlags = svc.configFiles.map((file) => `-f ${shellQuote(file)}`).join(" ");
  return (
    `-p ${shellQuote(svc.composeProject)} ` +
    `--project-directory ${shellQuote(svc.workingDir)} ` +
    `${envFlag}${fileFlags}`
  );
}

function composeLogsCommand(svc: ComposeService, composeAvailableNow: boolean): string {
  if (composeAvailableNow && svc.composeResolvable) {
    return `docker compose ${composeContextFlags(svc)} logs -f --tail=200 ${shellQuote(svc.service)}`;
  }
  // Fallback: either `docker compose` itself is unavailable (Compose
  // V1-only host), or one of the stack's own recorded `-f` files no longer
  // exists on disk (composeResolvable is false) — either way, the compose
  // invocation would fail the instant it's toggled on. `docker logs` needs
  // no compose config at all.
  return `docker logs -f --tail=200 ${shellQuote(svc.containerName)}`;
}

export interface DockerDockControl {
  id: string;
  title: string;
  command: string;
  source: "docker";
  docker: {
    composeProject: string;
    service: string;
    containerName: string;
    state: ComposeServiceState;
    status: string;
    imageRef: string;
    imageId: string;
    buildable: boolean;
    pullable: boolean;
  };
}

/** Synthesizes one DockControl-shaped object per service. Deliberately does
 * NOT round-trip through project-config.ts's normalizeRawControl() — that
 * function is the trust boundary for user-authored `.crs/dock.json`, and
 * leaving it untouched makes it structurally impossible for a project's own
 * dock.json to forge a `source`/`docker` field. */
export async function toDockControls(
  services: ComposeService[],
  // Issue #3427: a remote host's own `docker compose` availability, as the
  // agent reported it; this process's probe says nothing about that host.
  composeAvailable?: boolean,
): Promise<DockerDockControl[]> {
  const composeAvailableNow = composeAvailable ?? (await isDockerComposeAvailable());
  return services.map((svc) => ({
    id: `docker:${svc.composeProject}:${svc.service}`,
    title: svc.service,
    command: composeLogsCommand(svc, composeAvailableNow),
    source: "docker",
    docker: {
      composeProject: svc.composeProject,
      service: svc.service,
      containerName: svc.containerName,
      state: svc.state,
      status: svc.status,
      imageRef: svc.imageRef,
      imageId: svc.imageId,
      buildable: svc.buildable,
      pullable: svc.pullable,
    },
  }));
}
