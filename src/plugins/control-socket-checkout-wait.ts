import type { FastifyInstance } from "fastify";
import { getHostRow } from "../services/host-registry.js";
import {
  CONTROL_SOCKET_VIA_HEADER,
  CONTROL_SOCKET_VIA_TOKEN,
} from "../services/internal-request.js";
import { buildAuthHeaders, injectAndShape } from "./control-socket-core.js";
import type { ReplyPayload } from "./control-socket-core.js";

/** The longest a create waits for a clone job on a new host (the dashboard
 * launcher waits 15 minutes; an agent's tool call should give up sooner). */
export const CHECKOUT_WAIT_MAX_MS = 10 * 60_000;
const POLL_FIRST_MS = 2_000;
export const POLL_MAX_MS = 15_000;

/** Time source; replaced in tests so a 10-minute deadline needs no real wait. */
export const checkoutWaitClock = {
  now: (): number => Date.now(),
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

function hostLabel(app: FastifyInstance, hostId: string): string {
  const name = getHostRow(app, hostId)?.name;
  return name ? `${name} (${hostId})` : hostId;
}

function preparingBody(reply: ReplyPayload): { projectId: number; hostId: string } | undefined {
  if (!reply.ok || reply.status !== 202) return undefined;
  const body = (reply.result as { preparingCheckout?: { projectId?: unknown; hostId?: unknown } })
    ?.preparingCheckout;
  return typeof body?.projectId === "number" && typeof body.hostId === "string"
    ? { projectId: body.projectId, hostId: body.hostId }
    : undefined;
}

/**
 * POST /api/sessions answers 202 `{preparingCheckout}` and creates nothing when
 * placement picked a host the project is not cloned on yet. The dashboard
 * launcher waits for the clone and re-submits; an agent caller (the MCP tool,
 * the CLI) would otherwise get the 202 body, read it as "started", and wait on
 * a session that never exists. This does the launcher's job for them: poll the
 * materialize job with a backoff, re-submit the same create (same body, so the
 * same requestId), and return the created session with a note saying the wait
 * happened. A failed job or the deadline is an error, never the 202 body.
 */
export async function createWhenCheckoutReady(
  app: FastifyInstance,
  create: () => Promise<ReplyPayload>,
): Promise<ReplyPayload> {
  const startedAt = checkoutWaitClock.now();
  const deadline = startedAt + CHECKOUT_WAIT_MAX_MS;
  let preparedOn: string | undefined;
  for (;;) {
    const reply = await create();
    const preparing = preparingBody(reply);
    if (preparing === undefined) {
      if (preparedOn === undefined || !reply.ok) return reply;
      const seconds = Math.round((checkoutWaitClock.now() - startedAt) / 1000);
      const note = `prepared a checkout on ${preparedOn} first (took ${seconds}s)`;
      const result = reply.result;
      return {
        ...reply,
        result:
          typeof result === "object" && result !== null && !Array.isArray(result)
            ? { ...result, note }
            : result,
      };
    }
    const { projectId, hostId } = preparing;
    const host = hostLabel(app, hostId);
    preparedOn = host;
    let delay = POLL_FIRST_MS;
    for (;;) {
      if (checkoutWaitClock.now() >= deadline) {
        return {
          ok: false,
          status: 504,
          error:
            `the checkout on ${host} is still being prepared; retry the same call ` +
            "(with the same requestId, if you set one) once it has finished",
        };
      }
      await checkoutWaitClock.sleep(delay);
      delay = Math.min(delay * 2, POLL_MAX_MS);
      const status = await injectAndShape(app, {
        method: "GET",
        url: `/api/projects/${projectId}/host-checkouts/${encodeURIComponent(hostId)}/materialize`,
        headers: {
          ...buildAuthHeaders(app),
          [CONTROL_SOCKET_VIA_HEADER]: CONTROL_SOCKET_VIA_TOKEN,
        },
      });
      if (!status.ok) return status;
      const job = status.result as { state?: string; detail?: string };
      if (job.state === "failed") {
        return {
          ok: false,
          status: 502,
          error: `could not prepare a checkout on ${host}: ${job.detail ?? "the clone failed"}`,
        };
      }
      // "idle" = the job was forgotten (a restart): re-submitting restarts it.
      if (job.state === "done" || job.state === "idle") break;
    }
  }
}
