// Issue #4988 — keeping an agent host's stored settings (host-settings.ts) and
// the host itself the same. It runs whenever the host's status is read, which
// every connect does, and when a person changes a value. Callers check that the
// host supports "host-settings".

import { isDeepStrictEqual } from "node:util";
import type { FastifyInstance } from "fastify";
import type { HostSettingsState, HostValues } from "../shared/types.js";
import { getHostRow, isHostApproved } from "./host-registry.js";
import { readHostSettings, reportedValues, writeHostSettings } from "./host-settings.js";
import { perHostQueue } from "./per-host-queue.js";
import type { AgentConfig } from "./remote-host-client-types.js";
import { getRemoteHostClient } from "./remote-host-client.js";
import { HostAwaitingApprovalError, HostUnreachableError } from "./remote-host-errors.js";

const KEYS = ["browserEnabled", "emulatorGpu", "projectsRoots"] as const;
const pick = (values: HostValues, wanted: (key: (typeof KEYS)[number]) => boolean): HostValues =>
  Object.fromEntries(KEYS.filter(wanted).map((key) => [key, values[key]]));

type Refused = NonNullable<HostSettingsState["refused"]>;

const queue = perHostQueue();

/**
 * Takes over what the host reports where nothing is stored, sends it what it
 * does not have yet, and stores the part of `change` it accepted. Answers with
 * what it refused.
 */
async function exchange(
  app: FastifyInstance,
  hostId: string,
  change: HostValues,
  justRead?: AgentConfig,
): Promise<Refused> {
  const tracker = app.hostAgentTracker;
  const epoch = tracker?.epoch(hostId);
  // After every answer: the host may have been revoked or paired anew meanwhile.
  const assertTrusted = () => {
    const row = getHostRow(app, hostId);
    const paired = row && isHostApproved(row) && row.machineCredentialEnc !== null;
    if (!paired || tracker?.epoch(hostId) !== epoch) throw new HostAwaitingApprovalError(hostId);
  };
  assertTrusted();
  const client = getRemoteHostClient(app, hostId).config;
  // Only while it is still what the tracker holds: a change or a new identity
  // since then replaces or drops it.
  const current = justRead !== undefined && tracker?.get(hostId)?.config === justRead;
  let config = current ? justRead : await client.read();
  assertTrusted();
  const has = reportedValues(config);
  const stored = readHostSettings(app, hostId);
  const taken = pick(has, (key) => stored[key] === undefined && has[key] !== undefined);
  if (Object.keys(taken).length > 0) writeHostSettings(app, hostId, taken);

  const wanted: HostValues = { ...stored, ...change };
  const send = pick(wanted, (key) => {
    if (change[key] !== undefined) return true;
    if (key === "projectsRoots" && config.projectsRootsLocked) return false;
    return wanted[key] !== undefined && !isDeepStrictEqual(wanted[key], has[key]);
  });
  const settingsRefused: Refused = {};
  if (Object.keys(send).length > 0) {
    const answer = await client.setHostSettings(send);
    assertTrusted();
    config = answer.config;
    for (const key of KEYS) {
      const result = answer.results[key];
      if (result && !result.applied) settingsRefused[key] = result.error;
    }
    // The roots as the host resolved them, so they compare equal next time. A
    // locked host only takes its own list, and then nothing stays stored.
    const roots = config.projectsRootsLocked ? undefined : config.projectsRoots;
    const applied = pick(
      { ...send, projectsRoots: roots },
      (key) => answer.results[key]?.applied === true,
    );
    if (Object.keys(applied).length > 0) writeHostSettings(app, hostId, applied);
  }
  const { projectsRoots } = config;
  tracker?.patch(hostId, { config, projectsRoots, settingsRefused });
  return settingsRefused;
}

/** Brings a host up to date, from the configuration a status read just recorded
 * if given. Never rejects: the next status read tries again. */
export async function syncHostSettings(
  app: FastifyInstance,
  hostId: string,
  justRead?: AgentConfig,
): Promise<void> {
  try {
    const before = app.hostAgentTracker?.get(hostId)?.settingsRefused;
    const refused = await queue(app, hostId, () => exchange(app, hostId, {}, justRead));
    if (Object.keys(refused).length > 0 && !isDeepStrictEqual(refused, before)) {
      app.log.warn({ hostId, refused }, "host refused some of its stored settings");
    }
  } catch (err) {
    app.log.debug({ err, hostId }, "could not bring the host's settings up to date");
  }
}

/** A person's change. Stored for a host that cannot be reached; what the host
 * refuses is answered and not stored. Rejects when the host answers an error. */
export function changeHostSettings(
  app: FastifyInstance,
  hostId: string,
  change: HostValues,
): Promise<Refused> {
  return queue(app, hostId, async () => {
    try {
      return await exchange(app, hostId, change);
    } catch (err) {
      if (!(err instanceof HostUnreachableError)) throw err;
      writeHostSettings(app, hostId, change);
      app.hostAgentTracker?.patch(hostId, { settingsRefused: {} });
      return {};
    }
  });
}
