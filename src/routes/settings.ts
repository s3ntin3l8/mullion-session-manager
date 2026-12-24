import type { FastifyInstance } from "fastify";
import { readPrimaryGitIdentity } from "../services/git-identity.js";
import { resolvePairingUrl, resolvePublicUrl } from "../services/public-addresses.js";
import { applySettingsPatch, getStoredSettings } from "../services/settings.js";
import type { HostAddresses } from "../shared/api-types/settings.js";
import { isPlainObject } from "../shared/is-plain-object.js";
import { parseMcpServers } from "../shared/mcp-servers.js";
import { parseBareOrigin } from "../shared/pairing-link.js";
import { parseSavedViews } from "../shared/saved-task-views.js";
import { dispatchReviewCapHeld } from "../services/task-dispatch.js";

// The whole preferences blob is one JSON body — additionalProperties: true
// (rather than a strict per-field schema) because `mergeSettings` already
// deep-merges whatever shape a partial patch happens to have over the
// current defaults, the same "accept an opaque object, never inspect it
// structurally" pattern PATCH /api/workspaces uses for `layout`. Fastify
// still rejects a non-object body via `type: "object"`. deepMerge's
// type guard and sanitizeSettings' numeric-range clamp (both in
// services/settings.ts) are what actually keep a patch's *values* sane —
// this schema only proves the body is an object.
const patchSettingsSchema = {
  body: {
    type: "object",
    additionalProperties: true,
  },
};

// The one exception to "never inspect it": these two are handed to agents and
// put into pairing links, so a bad value is refused rather than silently
// repaired. "" clears.
function invalidAddressKey(patch: Record<string, unknown>): string | null {
  const hosts = patch.hosts;
  if (!isPlainObject(hosts)) return null;
  for (const key of ["publicUrl", "agentUrl"]) {
    if (!Object.prototype.hasOwnProperty.call(hosts, key)) continue;
    const value = hosts[key];
    if (typeof value !== "string" || (value.trim() !== "" && !parseBareOrigin(value))) return key;
  }
  return null;
}

// No *route-level* auth hook here, deliberately consistent with every other
// route in this app (projects/sessions/workspaces/groups/agents/terminal) —
// none of them self-protect individually. Two layers exist instead: the
// operator can put an authenticating reverse-proxy gateway in front (see
// deploy/README.md's Authentik forward-auth templates), and/or turn on this
// process's own optional in-process auth (issue #19,
// src/plugins/auth.ts) — a single global onRequest hook gating every
// /api/* route (this one included) at once, rather than each route wiring
// its own check. Both are opt-in; a bare deployment with neither configured
// is still wide open, by design (see that plugin's own doc comment).
export async function settingsRoute(app: FastifyInstance) {
  app.get("/api/settings", async (_request, reply) => {
    // Explicit content-type: this is a JSON API response, not an HTML
    // page — settings values (e.g. a stored session-name pattern) must
    // never be interpreted as markup by a client.
    reply.type("application/json");
    return getStoredSettings(app.db);
  });

  // The primary's own `git config --global user.name` / `user.email`, so the
  // Settings UI can prefill sessions.gitIdentity. Read-only; empty strings
  // when the primary has none configured.
  app.get("/api/settings/git-identity-default", async (_request, reply) => {
    reply.type("application/json");
    return readPrimaryGitIdentity();
  });

  // The addresses in effect, for the Settings -> Hosts placeholders. The
  // request-derived fallback depends on how this caller reached the server.
  app.get("/api/settings/addresses", async (request): Promise<HostAddresses> => {
    return {
      publicUrl: resolvePublicUrl(app),
      agentUrl: resolvePairingUrl(app, request),
    };
  });

  app.patch<{ Body: Record<string, unknown> }>(
    "/api/settings",
    { schema: patchSettingsSchema },
    async (request, reply) => {
      const invalid = invalidAddressKey(request.body);
      if (invalid) {
        return reply.badRequest(
          `hosts.${invalid} must be an http(s) origin (scheme://host[:port]) without credentials or a path`,
        );
      }
      // Unlike the sanitizer (which drops a bad entry quietly), a PATCH is
      // refused outright: it replaces the whole map, so silently dropping an
      // entry would delete a server the caller meant to keep.
      if (Object.prototype.hasOwnProperty.call(request.body, "mcpServers")) {
        const raw = request.body.mcpServers;
        // null/array/scalar would otherwise wipe the stored map unnoticed.
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          return reply.badRequest("mcpServers must be an object");
        }
        const { errors } = parseMcpServers(raw);
        if (errors.length > 0) return reply.badRequest(`mcpServers: ${errors.join("; ")}`);
      }
      // Refused, not repaired, for the same reason: the list is replaced whole.
      if (Object.prototype.hasOwnProperty.call(request.body, "taskBoard")) {
        const taskBoard = request.body.taskBoard;
        if (!isPlainObject(taskBoard)) return reply.badRequest("taskBoard must be an object");
        if (Object.prototype.hasOwnProperty.call(taskBoard, "savedViews")) {
          const { error } = parseSavedViews(taskBoard.savedViews);
          if (error) return reply.badRequest(`taskBoard.savedViews: ${error}`);
        }
      }
      // Deep-merge + upsert + live-reconfigure — see applySettingsPatch's
      // own doc comment (services/settings.ts). Shared with
      // routes/bundle-sync.ts's POST /remove (issue #945), which flips
      // sessions.injectMullionBundle off through this exact same path.
      applySettingsPatch(app, request.body);
      // #4239 — a raised or removed review limit starts the held tasks now.
      void dispatchReviewCapHeld(app).catch((err: unknown) => {
        app.log.error({ err }, "dispatch after a settings change failed");
      });

      // Explicit content-type: this is a JSON API response, not an HTML
      // page — settings values (e.g. a stored session-name pattern) must
      // never be interpreted as markup by a client.
      reply.type("application/json");
      // Re-read rather than returning applySettingsPatch's own return value
      // directly: same persisted value, but the response no longer flows
      // straight from request.body through this function's return.
      return getStoredSettings(app.db);
    },
  );
}
