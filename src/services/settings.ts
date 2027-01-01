import { sanitizeCacheDirIds } from "./cache-storage.js";
import { sanitizeOptInIds } from "./cleanup-opt-ins.js";
import { clampGitIdentityField } from "./git-identity.js";
import { DEVICE_EMULATOR_GPU_PATTERN } from "./device-defaults.js";
import { eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { broadcastTaskEvent } from "./task-events.js";
import type { FastifyInstance } from "fastify";
import { settings as settingsTable } from "../db/schema.js";
import type { getDb } from "../db/client.js";
// Theme/CursorStyle/SidebarDensity/SoundName (AppSettings's leaf unions)
// now physically live in src/shared/types.ts (hand-mirrored 1:1 on the
// frontend — see frontend/src/api.ts's own re-export). Re-exported below so
// every existing backend importer of this module keeps working unchanged.
// AppSettings itself stays declared here — see shared/types.ts's own doc
// comment for why (its notificationMatrix field is a real, deliberate
// backend/frontend type divergence, not cosmetic drift).
import type { Theme, CursorStyle, SidebarDensity, SoundName, LayoutMode } from "../shared/types.js";
import { buildWorkflowConventionsText } from "./workflow-conventions.js";
import {
  resolveGitHubPoll,
  resolveHeartbeatSeconds,
  resolveLogLevel,
  toActivityIntervals,
} from "./runtime-config.js";

export type { Theme, CursorStyle, SidebarDensity, SoundName, LayoutMode };

// The server side of the Settings blob: one opaque JSON row, understood here
// only. Every reader goes through `getStoredSettings` below rather than
// re-implementing "read the singleton row and merge over defaults". The
// defaults and the merge itself live in src/shared/settings-defaults.ts.

import { LOG_LEVELS, type AppSettings, type LogLevel } from "./settings-types.js";
import { isPlainObject } from "../shared/is-plain-object.js";
import { sanitizeModelSettings, withWholeModelTiers } from "../shared/model-tiers.js";
import { convertModelSettings } from "./legacy-model-settings.js";
import { KNOWN_AGENTS } from "./agent-detect.js";
import { parseBareOrigin } from "../shared/pairing-link.js";
import { parseMcpServers } from "../shared/mcp-servers.js";
import { parseSavedViews } from "../shared/saved-task-views.js";
import { DEFAULT_SETTINGS, deepMerge } from "../shared/settings-defaults.js";
import { checkSettingValue, SETTING_RULES } from "../shared/settings-rules.js";
export { LOG_LEVELS, type AppSettings, type LogLevel, DEFAULT_SETTINGS, deepMerge };

// A `-gpu` mode is one token, the same bound as env.ts's
// DEVICE_EMULATOR_GPU pattern (DEVICE_EMULATOR_GPU_PATTERN). `null` (and
// anything that isn't) means "inherit the env default" — never forward a
// blank or a multi-word string to the emulator.
const EMULATOR_GPU_TOKEN = new RegExp(DEVICE_EMULATOR_GPU_PATTERN);

function sanitizeEmulatorGpu(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  // "inherit" is the UI sentinel for null, not a -gpu mode. A client that
  // PATCHes the dropdown's value literally would otherwise pass the token
  // check and launch with `-gpu inherit`.
  if (trimmed.toLowerCase() === "inherit") return null;
  return EMULATOR_GPU_TOKEN.test(trimmed) ? trimmed : null;
}

/** Keep only entries that are an absolute or `~/`-prefixed directory path and
 * not the filesystem root / home dir themselves (too broad to be a "narrow
 * plan folder" — they'd expose ~/.ssh and friends). Trailing slashes are
 * dropped and duplicates collapsed. */
export function sanitizeExternalReadRoots(roots: unknown): string[] {
  if (!Array.isArray(roots)) return [];
  const out: string[] = [];
  for (const raw of roots) {
    if (typeof raw !== "string" || raw.includes("\0")) continue;
    // Not a /\/+$/ regex: that backtracks quadratically on a long run of "/".
    let trimmed = raw.trim();
    while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
    if (trimmed === "" || trimmed === "~") continue;
    if (!trimmed.startsWith("/") && !trimmed.startsWith("~/")) continue;
    if (trimmed.split("/").includes("..")) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/** Trimmed, repo-relative patterns; an over-long entry is dropped, not cut. */
function sanitizeFileOverlapIgnore(value: unknown, defaults: string[]): string[] {
  if (!Array.isArray(value)) return [...defaults];
  const patterns = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(
      (entry) =>
        entry !== "" &&
        entry.length <= 200 &&
        !entry.includes("..") &&
        !/^(?:[/\\]|[A-Za-z]:)/.test(entry),
    );
  return [...new Set(patterns)].slice(0, 50);
}

function sanitizeProviders(value: unknown[]): string[] {
  const known = value.filter((v): v is string => KNOWN_AGENTS.some((agent) => agent === v));
  return known.length > 0 ? [...new Set(known)] : DEFAULT_SETTINGS.taskMaster.providers;
}

/** A stored `defaultAgent` (before #4952) becomes the only provider. */
function withLegacyProvider(raw: unknown): unknown {
  if (!isPlainObject(raw) || !isPlainObject(raw.taskMaster)) return raw;
  const { providers, defaultAgent } = raw.taskMaster;
  if (providers !== undefined || typeof defaultAgent !== "string") return raw;
  return { ...raw, taskMaster: { ...raw.taskMaster, providers: [defaultAgent] } };
}

/** Every setting with an entry in SETTING_RULES, checked against it. */
function checkPlainSettings(settings: AppSettings): AppSettings {
  const result: Record<string, unknown> = { ...settings };
  for (const path of Object.keys(SETTING_RULES) as (keyof typeof SETTING_RULES)[]) {
    const keys = path.split(".");
    const last = keys.pop()!;
    let node = result;
    let defaults = DEFAULT_SETTINGS as unknown as Record<string, unknown>;
    for (const key of keys) {
      node = node[key] = { ...(node[key] as Record<string, unknown>) };
      defaults = defaults[key] as Record<string, unknown>;
    }
    node[last] = checkSettingValue(path, node[last], defaults[last]);
  }
  return result as unknown as AppSettings;
}

// deepMerge only proves a leaf has its default's JS type, not that it is a
// usable value. Plain values are checked from the table; what is left here has
// a parser of its own or depends on another field.
export function sanitizeSettings(input: AppSettings): AppSettings {
  const settings = checkPlainSettings(input);
  const { diskCleanup, sessions, taskMaster, reviewRelay } = settings;
  const providers = sanitizeProviders(taskMaster.providers);
  return {
    ...settings,
    // Entries that fail validation are dropped (the PATCH route refuses them
    // up front, so this only cleans a hand-edited or older stored blob).
    mcpServers: parseMcpServers(settings.mcpServers).servers,
    taskBoard: { savedViews: parseSavedViews(settings.taskBoard.savedViews).views },
    externalReadRoots: sanitizeExternalReadRoots(settings.externalReadRoots),
    // A patch can only ever replace the array wholesale; drop anything that
    // isn't an allowlisted cache id so it can't be persisted, let alone acted on.
    diskCleanup: {
      ...diskCleanup,
      cacheDirs: sanitizeCacheDirIds(diskCleanup.cacheDirs),
      optIns: sanitizeOptInIds(diskCleanup.optIns),
    },
    sessions: {
      ...sessions,
      // Each half is kept as typed (bounded) so the Settings UI can be
      // filled in one field at a time; resolveGitIdentity (git-identity.ts)
      // only uses the pair once BOTH halves are usable.
      gitIdentity: {
        name: clampGitIdentityField(sessions.gitIdentity?.name),
        email: clampGitIdentityField(sessions.gitIdentity?.email),
      },
    },
    // Repaired to "unset" on every read: these end up in pairing links.
    hosts: {
      ...settings.hosts,
      publicUrl: parseBareOrigin(settings.hosts.publicUrl) ?? "",
      agentUrl: parseBareOrigin(settings.hosts.agentUrl) ?? "",
    },
    devices: {
      ...settings.devices,
      emulatorGpu: sanitizeEmulatorGpu(settings.devices.emulatorGpu),
    },
    models: sanitizeModelSettings(settings.models),
    taskMaster: {
      ...taskMaster,
      fileOverlapIgnore: sanitizeFileOverlapIgnore(
        taskMaster.fileOverlapIgnore,
        DEFAULT_SETTINGS.taskMaster.fileOverlapIgnore,
      ),
      trustedLogins: Array.isArray(taskMaster.trustedLogins)
        ? taskMaster.trustedLogins.filter(
            (l): l is string => typeof l === "string" && l.trim() !== "",
          )
        : DEFAULT_SETTINGS.taskMaster.trustedLogins,
      providers,
      // A list of one has nothing to fall back to.
      providerFallback: taskMaster.providerFallback && providers.length > 1,
    },
    reviewRelay: {
      ...reviewRelay,
      reviewerBotLogin: normalizeBotLogin(reviewRelay.reviewerBotLogin),
    },
    runway: {
      ...settings.runway,
      // An entry whose AGENT is not one Mullion knows is kept (the operator
      // may name one Mullion has not shipped yet) but never matches.
      providerMap: sanitizeProviderMap(
        settings.runway.providerMap,
        DEFAULT_SETTINGS.runway.providerMap,
      ),
    },
  };
}

/**
 * Issue #29 — the Runway provider-id → Mullion-agent map.
 *
 * The key is a plain string and the value a target string or a list of
 * them. An empty provider id or target is dropped: an empty key could match
 * every provider, and an empty target could match nothing.
 *
 * The object is built with a NULL PROTOTYPE and `Object.defineProperty`,
 * not `out[key] = value`. The provider id is operator-supplied, so a plain
 * assignment would hand a key of `__proto__` to the prototype setter. With
 * the value gated to a string that form was INERT — the `__proto__` setter
 * ignores a non-object value — but it would become a real
 * prototype-pollution hole the moment a non-string value were allowed
 * here, and it is the reason CodeQL flags the naive form. With no
 * prototype to pollute and no `[[Set]]` on the way in, a `__proto__` key
 * is just an ordinary own property that nothing looks up.
 *
 * CodeQL's `js/remote-property-injection` still fires on the
 * user-provided property NAME (it does not model the null-prototype
 * containment), so the alert is dismissed in GHAS with this containment
 * argument — the same pattern dock-config.ts's `isSymlinkPath` uses for
 * `js/path-injection`, and for the same reason: no step of this repo's
 * CodeQL workflow reads a SARIF suppression annotation (the analyze step
 * itself lives in the shared workflow this repo calls), so a
 * `// codeql[...]` comment here would not silence anything.
 */
function sanitizeProviderMap(
  value: unknown,
  fallback: Record<string, string | string[]>,
): Record<string, string | string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...fallback };
  const out: Record<string, string | string[]> = Object.create(null) as Record<
    string,
    string | string[]
  >;
  for (const [provider, targets] of Object.entries(value as Record<string, unknown>)) {
    if (typeof provider !== "string" || provider.trim() === "") continue;
    // A value is one target or a list of them (issue #2054); anything else
    // in a list is dropped, and a list left empty drops the entry.
    let clean: string | string[] | null = null;
    if (typeof targets === "string") {
      if (targets.trim() !== "") clean = targets.trim();
    } else if (Array.isArray(targets)) {
      const list = [
        ...new Set(
          targets
            .filter((t): t is string => typeof t === "string")
            .map((t) => t.trim())
            .filter((t) => t !== ""),
        ),
      ];
      if (list.length > 0) clean = list;
    }
    if (clean === null) continue;
    Object.defineProperty(out, provider.trim(), {
      value: clean,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * The reviewer's GitHub login, in the form a bot's reviews carry.
 *
 * A bot's review is authored by "<app-slug>[bot]", and the shared workflow
 * derives the same login from its `mention-trigger` input — so a value
 * without the suffix would match nothing, and the base rule it guards (only
 * the reviewer's own landed review sets the delta base) would quietly stop
 * applying. Normalising here keeps the two entry points in agreement.
 */
function normalizeBotLogin(login: string): string {
  if (login === "") return "";
  return login.endsWith("[bot]") ? login : `${login}[bot]`;
}

/**
 * `runway.providerMap` is the one settings field whose KEYS are data
 * (operator-chosen Runway provider ids), not schema. `deepMerge` only
 * carries keys the base object already has, so it would clamp the map to
 * the default's keys: an added mapping would vanish on load and a removed
 * default would come back. When the raw source carries a map, it replaces
 * the merged one wholesale and `sanitizeSettings` then cleans it (null
 * prototype, no empty entries). That is the contract of `PATCH
 * /api/settings` too, not just of the settings form: a patch carrying
 * `runway.providerMap` sets the WHOLE map, so a caller changing one entry
 * sends the others with it (that is the only way an entry can be removed).
 * A source without a map leaves the merged value alone.
 */
function withRawProviderMap(merged: AppSettings, raw: unknown): AppSettings {
  const map = (raw as { runway?: { providerMap?: unknown } } | null)?.runway?.providerMap;
  if (!isPlainObject(map)) return merged;
  return {
    ...merged,
    runway: { ...merged.runway, providerMap: map as Record<string, string | string[]> },
  };
}

/**
 * `mcpServers` is keyed by user-chosen server names, so `deepMerge` (which
 * only carries keys the base already has) would drop every entry. Like
 * `runway.providerMap`, a source carrying the map replaces it wholesale: a
 * PATCH that changes one server sends the others with it, and omitting one is
 * how it is removed. A source without the key leaves the merged value alone.
 */
function withRawMcpServers(merged: AppSettings, raw: unknown): AppSettings {
  if (!isPlainObject(raw) || !Object.prototype.hasOwnProperty.call(raw, "mcpServers")) {
    return merged;
  }
  return { ...merged, mcpServers: raw.mcpServers as AppSettings["mcpServers"] };
}

/** Deep-merges a possibly-partial/older stored blob over the current defaults. */
export function mergeSettings(stored: unknown): AppSettings {
  const raw = withLegacyProvider(
    isPlainObject(stored) && !isPlainObject(stored.models)
      ? { ...stored, models: convertModelSettings(stored) }
      : stored,
  );
  const merged = sanitizeSettings(
    withWholeModelTiers(
      withRawMcpServers(withRawProviderMap(deepMerge(DEFAULT_SETTINGS, raw), raw), raw),
      raw,
    ),
  );
  // Relay settings saved before `provider` existed were Hermes-only: keep
  // them working instead of silently switching the reviewer off.
  const legacy = (stored as { reviewRelay?: { provider?: unknown; apiUrl?: unknown } } | null)
    ?.reviewRelay;
  if (
    legacy &&
    legacy.provider === undefined &&
    typeof legacy.apiUrl === "string" &&
    legacy.apiUrl.trim()
  ) {
    merged.reviewRelay.provider = "hermes";
  }
  return merged;
}

// Singleton row id — see db/schema.ts's `settings` table doc comment.
export const SETTINGS_ROW_ID = 1;

// Shared "read the settings row and merge over defaults" used by every
// consumer (the settings route itself, project-roots resolution, the
// reconcile-interval boot read, and per-request idle-threshold lookups).
export function getStoredSettings(db: ReturnType<typeof getDb>): AppSettings {
  const [row] = db.select().from(settingsTable).where(eq(settingsTable.id, SETTINGS_ROW_ID)).all();
  if (!row) return DEFAULT_SETTINGS;
  try {
    return refreshGeneratedConventions(mergeSettings(JSON.parse(row.data)));
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function withoutAppliedSnapshot(patch: Record<string, unknown>): Record<string, unknown> {
  const sessions = patch.sessions;
  if (typeof sessions !== "object" || sessions === null) return patch;
  const { workflowConventionsAppliedText: _ignored, ...rest } = sessions as Record<string, unknown>;
  return { ...patch, sessions: rest };
}

/**
 * Conventions text that is still exactly what the wizard generated (it equals
 * `workflowConventionsAppliedText`) follows the generator: when the rules in
 * `WORKFLOW_CONVENTION_QUESTIONS` have changed since, it is re-derived from
 * the saved answers on read. Hand-edited text, and text that predates the
 * snapshot, is returned as stored.
 */
function refreshGeneratedConventions(settings: AppSettings): AppSettings {
  const { workflowConventionsText: text, workflowConventionsAppliedText: applied } =
    settings.sessions;
  if (applied === "" || text !== applied) return settings;
  const regenerated = buildWorkflowConventionsText(settings.sessions.workflowConventionAnswers);
  if (regenerated === "" || regenerated === text) return settings;
  return {
    ...settings,
    sessions: {
      ...settings.sessions,
      workflowConventionsText: regenerated,
      workflowConventionsAppliedText: regenerated,
    },
  };
}

/**
 * Applies a partial settings patch via the EXACT same deep-merge + upsert +
 * live-reconfigure sequence `PATCH /api/settings` uses (routes/settings.ts's
 * handler now just calls this) — reused by routes/bundle-sync.ts's
 * `POST /api/bundle-sync/remove` (issue #945) to flip
 * `sessions.injectMullionBundle` off as part of removal. Sharing this one
 * write path, rather than a hand-rolled second upsert, is what keeps the
 * two callers from silently drifting apart — e.g. if this function ever
 * gains another live-reconfigure call for a new setting, both callers pick
 * it up automatically.
 *
 * The explicit third `deepMerge` argument matters here specifically:
 * `previous` has already drifted from DEFAULT_SETTINGS (that's the whole
 * point of reading it), so deepMerge can't infer a field's nullability from
 * `previous` alone once it's been set once — DEFAULT_SETTINGS is the one
 * reference that never drifts. See deepMerge's own doc comment.
 */
export function applySettingsPatch(
  app: FastifyInstance,
  rawPatch: Record<string, unknown>,
): AppSettings {
  // The snapshot is the server's to write (below); a client cannot mark
  // hand-edited text as wizard output.
  const patch = withoutAppliedSnapshot(rawPatch);
  const previous = getStoredSettings(app.db);
  const next: AppSettings = sanitizeSettings(
    withWholeModelTiers(
      withRawMcpServers(
        withRawProviderMap(deepMerge(previous, patch, DEFAULT_SETTINGS), patch),
        patch,
      ),
      patch,
    ),
  );
  // A patched conventions text is "applied" only when it is exactly what the
  // answers generate (the wizard's single PATCH); anything else is a hand edit.
  const patchedSessions = patch.sessions as Record<string, unknown> | undefined;
  if (typeof patchedSessions?.workflowConventionsText === "string") {
    const generated = buildWorkflowConventionsText(next.sessions.workflowConventionAnswers);
    next.sessions.workflowConventionsAppliedText =
      generated !== "" && next.sessions.workflowConventionsText === generated ? generated : "";
  }
  const data = JSON.stringify(next);

  // Upsert the singleton row — SQLite's ON CONFLICT DO UPDATE, matching how
  // a settings row simply doesn't exist until the first write.
  app.db
    .insert(settingsTable)
    .values({ id: SETTINGS_ROW_ID, data })
    .onConflictDoUpdate({ target: settingsTable.id, set: { data, updatedAt: new Date() } })
    .run();

  // #4376 — tell open dashboards to refetch, only for a real change.
  if (!isDeepStrictEqual(JSON.parse(data), JSON.parse(JSON.stringify(previous)))) {
    broadcastTaskEvent({ taskId: 0, projectId: 0, kind: "settings", ts: Date.now() });
  }

  // Live-reconfigure the reconciler timer (see plugins/pty.ts) rather than
  // only picking up the new interval on next process restart.
  if (next.sessions.reconcileIntervalSeconds !== previous.sessions.reconcileIntervalSeconds) {
    app.reconfigureReconciler(next.sessions.reconcileIntervalSeconds);
  }
  // Live-reconfigure the git fetcher (see plugins/git-fetcher.ts) when its
  // interval changes — same immediate-effect pattern.
  if (next.sessions.gitAutoFetchIntervalSeconds !== previous.sessions.gitAutoFetchIntervalSeconds) {
    app.reconfigureGitFetcher(next.sessions.gitAutoFetchIntervalSeconds);
  }
  // Live-reconfigure the event-history retention sweep (see
  // plugins/event-store.ts) when any setting it depends on changes — runs
  // one sweep immediately against the just-persisted value rather than
  // waiting for its next fixed-cadence tick. This sweep's own onTick also
  // reconciles remote-event-subscriber.ts's per-host subscriptions (issue
  // #213 hazard 6), so an eventPersistence flip reconciles upstreams
  // through this same call. Subscriptions stay open when persistence is
  // off (#3984 — remote stop_failure events are still captured); the
  // reconcile drops a host that was removed.
  if (
    next.sessions.eventRetentionDays !== previous.sessions.eventRetentionDays ||
    next.sessions.eventRetentionPerSession !== previous.sessions.eventRetentionPerSession ||
    next.sessions.eventPersistence !== previous.sessions.eventPersistence
  ) {
    app.reconfigureEventRetention();
  }
  if (
    next.github.pollActiveSeconds !== previous.github.pollActiveSeconds ||
    next.github.pollQuietSeconds !== previous.github.pollQuietSeconds ||
    next.github.pollQuietWebhookSeconds !== previous.github.pollQuietWebhookSeconds ||
    next.github.pollStaleThresholdSeconds !== previous.github.pollStaleThresholdSeconds
  ) {
    app.githubActivityTracker?.setIntervals(toActivityIntervals(resolveGitHubPoll(next, app)));
  }
  if (next.hosts.heartbeatSeconds !== previous.hosts.heartbeatSeconds) {
    app.reconfigureHostHeartbeat?.(resolveHeartbeatSeconds(next, app));
  }
  if (next.server.logLevel !== previous.server.logLevel) {
    app.log.level = resolveLogLevel(next, app);
  }
  // Issue #1128 — fans out a re-enable to every registered agent host on
  // the injectMullionBundle false->true edge — see plugins/bundle-sync.ts's
  // reenableAgentBundles for the full reasoning (including why this does
  // NOT also resync the primary here). Checked as the false->true edge
  // specifically, not just "next is true": every other PATCH that leaves
  // injectMullionBundle unchanged at `true` (an unrelated settings field,
  // or a redundant re-write of the same value) must not re-trigger a full
  // agent-host network fan-out on every request.
  if (next.sessions.injectMullionBundle && !previous.sessions.injectMullionBundle) {
    app.reenableAgentBundles();
  }

  return next;
}
