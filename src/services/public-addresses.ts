import type { FastifyInstance, FastifyRequest } from "fastify";
import type { HostAddresses } from "../shared/api-types/settings.js";
import { normalizePairingOrigin } from "../shared/pairing-link.js";
import { requestScheme } from "./request-scheme.js";
import { getStoredSettings } from "./settings.js";

// The two addresses an operator can set in Settings -> Hosts. Read from the
// database on every call, so a saved change applies without a restart. A
// stored value has already passed parseBareOrigin (settings.ts's sanitizer).

function envPublicUrl(app: FastifyInstance): string | null {
  return normalizePairingOrigin(app.config.MULLION_PUBLIC_URL.trim());
}

export function requestBaseUrl(request: FastifyRequest): string {
  return `${requestScheme(request)}://${request.headers.host}`;
}

/** Where people open the dashboard: the setting, else MULLION_PUBLIC_URL. */
export function resolvePublicUrl(app: FastifyInstance): HostAddresses["publicUrl"] {
  const stored = getStoredSettings(app.db).hosts.publicUrl;
  if (stored) return { value: stored, source: "setting" };
  const env = envPublicUrl(app);
  return { value: env, source: env ? "environment" : null };
}

/**
 * What a host pairing link tells a host to connect to: the setting, else
 * MULLION_PUBLIC_URL, else the request's scheme and Host.
 */
export function resolvePairingUrl(
  app: FastifyInstance,
  request: FastifyRequest,
): HostAddresses["agentUrl"] {
  const stored = getStoredSettings(app.db).hosts.agentUrl;
  if (stored) return { value: stored, source: "setting" };
  const env = envPublicUrl(app);
  if (env) return { value: env, source: "environment" };
  return { value: requestBaseUrl(request), source: "request" };
}
