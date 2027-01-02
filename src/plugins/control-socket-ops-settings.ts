/**
 * Settings, hosts and host software for agents (issues #5062, #5088). Every write
 * goes through the route the settings pages use; what an agent may change is
 * decided by services/agent-settings.ts, and for one host by `hosts.set` below.
 * Session scope is allowed.
 */
import type { OpContext, OpSpec, ReplyPayload } from "./control-socket-core.js";
import { bad, buildAuthHeaders, injectAndShape, jsonHeaders } from "./control-socket-core.js";
import { enc } from "./control-socket-support.js";
import {
  AGENT_SETTABLE,
  redactSettings,
  settingAt,
  settingValueError,
} from "../services/agent-settings.js";
import { insertSessionEvents } from "../services/event-history.js";
import { getStoredSettings } from "../services/settings.js";
import { MANAGED_CLIS } from "../shared/agent-clis.js";
import type { AppSettings, UpdateCheckResult } from "../shared/types.js";

const HOST_FIELDS = [
  "id",
  "name",
  "health",
  "platform",
  "mullionVersion",
  "clis",
  "agentVersions",
  "latestCliVersions",
  "update",
  "hostSettings",
] as const;

const get = ({ app }: OpContext, url: string) =>
  injectAndShape(app, { method: "GET", url, headers: buildAuthHeaders(app) });
const post = ({ app }: OpContext, url: string, body: unknown = {}) =>
  injectAndShape(app, {
    method: "POST",
    url,
    headers: jsonHeaders(app),
    payload: JSON.stringify(body),
  });

/** On the session's timeline: live here, only a stored row for another host's. */
function recordChange({ app, conn, body }: OpContext, key: string): void {
  // A full-scope connection (auth disabled) is not pinned: the caller names itself.
  const id = conn.sessionId ?? (body?.sessionId as string | undefined);
  app.log.info({ sessionId: id, key }, "an agent changed a setting");
  if (!id) return;
  const sessionId = Number(id);
  try {
    const live = app.pty.get(String(sessionId));
    if (live) return live.emitSettingsChange(key);
    const payload = { reason: "settings_changed", key };
    insertSessionEvents(app.db, [
      { sessionId, seq: 0, kind: "status_change", ts: Date.now(), payload },
    ]);
  } catch (err) {
    app.log.warn({ err, sessionId, key }, "could not record who changed a setting");
  }
}

async function setSetting(ctx: OpContext): Promise<ReplyPayload> {
  const { app, body } = ctx;
  const key = String(body?.key);
  if (!AGENT_SETTABLE.has(key)) {
    return bad(403, `${key} is not a setting an agent may change; ask the user`);
  }
  const invalid = settingValueError(key, body?.value);
  if (invalid) return bad(400, invalid);
  const patch = key.split(".").reduceRight<unknown>((v, part) => ({ [part]: v }), body?.value);
  const res = await injectAndShape(app, {
    method: "PATCH",
    url: "/api/settings",
    headers: jsonHeaders(app),
    payload: JSON.stringify(patch),
  });
  if (!res.ok) return res;
  recordChange(ctx, key);
  return { ...res, result: { key, value: settingAt(res.result, key) } };
}

async function listHosts(ctx: OpContext): Promise<ReplyPayload> {
  const res = await get(ctx, "/api/hosts");
  if (!res.ok) return res;
  const hosts = (res.result as Record<string, unknown>[]).map((host) =>
    Object.fromEntries(HOST_FIELDS.map((field) => [field, host[field]])),
  );
  const hostId = ctx.body?.hostId;
  if (hostId === undefined) return { ...res, result: hosts };
  const host = hosts.find((h) => h.id === hostId);
  if (!host) return bad(404, "no such host");
  const jobs = await get(ctx, `/api/hosts/${enc(String(hostId))}/agents/jobs`);
  return jobs.ok ? { ...res, result: [{ ...host, jobs: jobs.result }] } : jobs;
}

async function changeSoftware(ctx: OpContext): Promise<ReplyPayload> {
  const hostId = String(ctx.body?.hostId);
  const software = String(ctx.body?.software);
  const action = String(ctx.body?.action);
  // "." and ".." would rewrite the URL's path.
  if (hostId === "." || hostId === "..") return bad(404, "no such host");
  if (action !== "install" && action !== "update") {
    return bad(400, "action must be install or update");
  }
  if (software !== "mullion") {
    if (!MANAGED_CLIS.some((cli) => cli.bin === software)) {
      const names = MANAGED_CLIS.map((cli) => cli.bin).join(", ");
      return bad(400, `software must be mullion or one of ${names}`);
    }
    return post(ctx, `/api/hosts/${enc(hostId)}/agents/${software}/${action}`);
  }
  if (action !== "update")
    return bad(400, "Mullion can only be updated; pairing a host is the user's");
  if (hostId !== "local") return post(ctx, `/api/hosts/${enc(hostId)}/update/apply`);
  const check = await get(ctx, "/api/updates/check");
  if (!check.ok) return check;
  const { updateAvailable, latestVersion, assetUrl, checksumUrl } =
    check.result as UpdateCheckResult;
  if (!updateAvailable || !assetUrl || !checksumUrl) {
    return bad(400, "no update with a downloadable release is available");
  }
  return post(ctx, "/api/updates/apply", { version: latestVersion, assetUrl, checksumUrl });
}

/** One host's own setting, or one CLI's auto-update on it. */
async function setHostSetting(ctx: OpContext): Promise<ReplyPayload> {
  const { app, body } = ctx;
  const hostId = String(body?.hostId);
  const key = String(body?.key);
  const value = body?.value;
  if (hostId === "." || hostId === "..") return bad(404, "no such host");
  const cli = MANAGED_CLIS.find(({ bin }) => key === `autoUpdate.${bin}`)?.bin;
  // `projectsRoots` would widen which folders an agent can reach.
  if (!cli && key !== "browserEnabled" && key !== "emulatorGpu") {
    return bad(403, `${key} is not a host setting an agent may change; ask the user`);
  }
  // Checked here: the routes' schemas turn null and "true" into booleans.
  const type = key === "emulatorGpu" ? "string" : "boolean";
  if (typeof value !== type) return bad(400, `${key} takes a ${type}`);
  const url = `/api/hosts/${enc(hostId)}`;
  const res = await injectAndShape(app, {
    method: "PUT",
    url: cli ? `${url}/agents/${cli}/auto-update` : `${url}/settings`,
    headers: jsonHeaders(app),
    payload: JSON.stringify(cli ? { on: value } : { [key]: value }),
  });
  if (!res.ok) return res;
  // A remote host may refuse a value: the route then stores nothing.
  const refused = (res.result as { refused?: Record<string, string> } | undefined)?.refused?.[key];
  if (refused) return bad(409, refused);
  recordChange(ctx, `hosts.${hostId}.${key}`);
  return { ...res, status: 200, result: { hostId, key, value } };
}

const op = (run: (ctx: OpContext) => Promise<ReplyPayload> | ReplyPayload): OpSpec => ({
  scopes: ["full", "session"],
  handler: async (ctx) => ctx.reply(await run(ctx)),
});

export const settingsOps: Record<string, OpSpec> = {
  "settings.get": op(({ app, body }) => {
    const settings = redactSettings(getStoredSettings(app.db) as AppSettings);
    const key = body?.key;
    if (key === undefined) {
      return { ok: true, status: 200, result: { settings, settable: [...AGENT_SETTABLE] } };
    }
    const value = settingAt(settings, String(key));
    if (value === undefined) return bad(404, `no setting ${String(key)}`);
    return { ok: true, status: 200, result: { key, value } };
  }),
  "settings.set": op(setSetting),
  "hosts.list": op(listHosts),
  "hosts.change": op(changeSoftware),
  "hosts.set": op(setHostSetting),
};
