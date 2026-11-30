import type { FastifyInstance } from "fastify";
import { listHosts } from "./host-registry.js";

/**
 * Issue #3535 (follows #3476, #3477) — boot-time notice when the removed
 * fleet-wide enrollment secret is still configured in the operator's
 * environment.
 *
 * MULLION_ENROLLMENT_SECRET was removed from app.config (src/plugins/env.ts)
 * along with the fleet-secret enrollment path; if an operator still has it
 * set in their environment, log once at startup so they know the path is gone
 * and what replaces it (the Add host pairing flow and automation tokens).
 */

/** What the primary logs at startup when the removed fleet enrollment secret is still set. */
export const LEGACY_ENROLLMENT_SECRET_WARNING =
  "MULLION_ENROLLMENT_SECRET is set, but fleet-secret enrollment has been removed — " +
  'use the "Add host" pairing flow or automation tokens instead.';

const emitted = new Set<string>();
let hostsNeedingRepairWarned = false;

/** The deprecation notices this process has emitted. */
export function legacyHostDeprecationNotices(): ReadonlySet<string> {
  return emitted;
}

function emitOnce(app: FastifyInstance, message: string): void {
  if (emitted.has(message)) return;
  emitted.add(message);
  app.log.warn(message);
}

/**
 * Test-only reset: the notices are module-scope state, so a test that
 * asserts on them must not depend on what an earlier test in the same file
 * already logged (the same reason test/setup.ts resets the host-registry
 * notices before every test).
 */
export function resetLegacyHostDeprecationNotices(): void {
  emitted.clear();
  hostsNeedingRepairWarned = false;
}

/**
 * Warn at startup when the removed fleet-wide enrollment secret is still
 * present in the `.env` file or process environment.
 *
 * Accepts `dotenvOverrides` from `src/app.ts` (`loadDotenvOverrides()`) and
 * falls back to `process.env.MULLION_ENROLLMENT_SECRET` (mirroring `env.ts`'s
 * merged view, since `.env` is not written into `process.env`), because the
 * key was removed from `src/plugins/env.ts` (`app.config`) in #3535.
 */
export function warnLegacyEnrollmentSecretAtBoot(
  app: FastifyInstance,
  dotenvOverrides: NodeJS.Dict<string>,
): void {
  const secret =
    dotenvOverrides.MULLION_ENROLLMENT_SECRET ?? process.env.MULLION_ENROLLMENT_SECRET ?? "";
  if (secret.trim() === "") return;
  emitOnce(app, LEGACY_ENROLLMENT_SECRET_WARNING);
}

/** What an agent logs at startup when the removed static agent token is still set. */
export const LEGACY_AGENT_TOKEN_NOTICE =
  "MULLION_AGENT_TOKEN is set, but the static agent token has been removed and is ignored — " +
  "the primary reaches this agent only over its outbound channel. Remove the line from .env; " +
  "pair the host (MULLION_AGENT_PAIRING_CODE_STDIN=1) if it has no machine identity.";

/**
 * Issue #3618 — boot-time notice when the removed static agent token is
 * still present in an agent's `.env` file or process environment. The key is
 * no longer in `src/plugins/env.ts`, so a leftover line is simply ignored;
 * this only tells the operator why. Never logs the value.
 */
export function warnLegacyAgentTokenAtBoot(
  app: FastifyInstance,
  dotenvOverrides: NodeJS.Dict<string>,
): void {
  if (app.config.MULLION_ROLE !== "agent") return;
  const token = dotenvOverrides.MULLION_AGENT_TOKEN ?? process.env.MULLION_AGENT_TOKEN ?? "";
  if (token.trim() === "") return;
  emitOnce(app, LEGACY_AGENT_TOKEN_NOTICE);
}

/** What the primary logs at startup when the removed tailnet opt-in is still set. */
export const LEGACY_ALLOW_TAILNET_HOSTS_NOTICE =
  "MULLION_ALLOW_TAILNET_HOSTS is set, but it has been removed and is ignored — " +
  "a host stores no address, so there is no host URL left to check. Remove the line from .env.";

/**
 * Issue #3619 — boot-time notice when the removed MULLION_ALLOW_TAILNET_HOSTS
 * is still present in the `.env` file or process environment. It only widened
 * the SSRF check on a host's address, which no longer exists; the key is gone
 * from `src/plugins/env.ts`, so a leftover line is ignored and this says why.
 */
export function warnLegacyAllowTailnetHostsAtBoot(
  app: FastifyInstance,
  dotenvOverrides: NodeJS.Dict<string>,
): void {
  if (app.config.MULLION_ROLE === "agent") return;
  const value =
    dotenvOverrides.MULLION_ALLOW_TAILNET_HOSTS ?? process.env.MULLION_ALLOW_TAILNET_HOSTS ?? "";
  if (value.trim() === "") return;
  emitOnce(app, LEGACY_ALLOW_TAILNET_HOSTS_NOTICE);
}

/** What the primary logs at startup when `count` hosts need re-pairing. */
export function hostsNeedingRepairWarning(count: number): string {
  return (
    `${count} host(s) have no machine identity and cannot connect; ` +
    "re-pair them in Settings → Hosts"
  );
}

/**
 * Issue #3619 (follows #3578) — boot-time notice when any host row has no
 * machine identity (`needsRepair`: an old manual-token or legacy-agent row).
 * Such a host cannot connect until it is re-paired. Logs at most one warning
 * per process, and none when nothing needs re-pair. Never logs a credential.
 */
export function warnHostsNeedingRepairAtBoot(app: FastifyInstance): void {
  if (hostsNeedingRepairWarned) return;
  const count = listHosts(app).filter((h) => h.needsRepair).length;
  if (count === 0) return;
  hostsNeedingRepairWarned = true;
  emitOnce(app, hostsNeedingRepairWarning(count));
}
