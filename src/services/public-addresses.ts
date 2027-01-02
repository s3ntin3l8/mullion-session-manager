import type { FastifyInstance, FastifyRequest } from "fastify";
import type { HostAddresses } from "../shared/api-types/settings.js";
import { requestScheme } from "./request-scheme.js";
import { getStoredSettings } from "./settings.js";

// The two addresses an operator can set in Settings -> Hosts. Read from the
// database on every call, so a saved change applies without a restart. A
// stored value has already passed parseBareOrigin (settings.ts's sanitizer).

export function requestBaseUrl(request: FastifyRequest): string {
  return `${requestScheme(request)}://${request.headers.host}`;
}

/** Where people open the dashboard, or null when it is not set. */
export function resolvePublicUrl(app: FastifyInstance): HostAddresses["publicUrl"] {
  const stored = getStoredSettings(app.db).hosts.publicUrl;
  return stored ? { value: stored, source: "setting" } : { value: null, source: null };
}

/**
 * What a host pairing link tells a host to connect to: the setting, else the
 * dashboard's address, else the request's scheme and Host.
 */
export function resolvePairingUrl(
  app: FastifyInstance,
  request: FastifyRequest,
): HostAddresses["agentUrl"] {
  const { agentUrl, publicUrl } = getStoredSettings(app.db).hosts;
  if (agentUrl) return { value: agentUrl, source: "setting" };
  if (publicUrl) return { value: publicUrl, source: "publicUrl" };
  return { value: requestBaseUrl(request), source: "request" };
}
