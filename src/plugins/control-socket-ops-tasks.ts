/**
 * Task-push, review, and triage ops from the control-socket `OPS` table
 * (move-only slice, issue #3889). `reviews.wait` stays in control-socket-review-wait.ts.
 */
import type { OpSpec } from "./control-socket-core.js";
import { bad, json, routeOp } from "./control-socket-core.js";
import { enc, relayQuery, relayTargetFields } from "./control-socket-support.js";
import { onSession } from "./control-socket-ops-support.js";

export const relayOps: Record<string, OpSpec> = {
  // Reachable at session scope: an agent asking the Mullion server to relay a
  // Hermes review request for the PR of the repo it is working in. Pinned to
  // the caller's own session (same target-id shape as sessions.get); the repo
  // is derived server-side from that session's project (routes/
  // review-relay.ts), and the Hermes URL/key never reach the session.
  "reviews.request": routeOp(
    ["full", "session"],
    onSession((id, { body }) => ({
      method: "POST",
      url: `/api/sessions/${enc(id)}/review-request`,
      // `force` is for the request only: it overrides the approved-PR guard.
      payload: json(relayTargetFields(body, ["prNumber", "repo", "branch", "force"])),
    })),
  ),
  // #2102 — a Task Master worker pushes its branch through Mullion (gated,
  // bot identity) instead of with its own git credentials. Pinned to the
  // caller's OWN session, so a session can only push its own task; the route
  // (routes/task-push.ts) further requires that session to be a task's worker.
  // Approving a workflow change is deliberately NOT an op.
  "tasks.push": routeOp(
    ["full", "session"],
    onSession((id) => ({ method: "POST", url: `/api/sessions/${enc(id)}/task-push` })),
  ),
  // #4620 — a feature build's orchestrator says why its turn ends. Pinned to
  // the caller's own session like tasks.push; routes/task-feature.ts further
  // requires it to be a feature-mode task's worker.
  "tasks.stop": routeOp(
    ["full", "session"],
    onSession((id, { body }) => ({
      method: "POST",
      url: `/api/sessions/${enc(id)}/task-stop`,
      payload: json({ kind: body?.kind, note: body?.note }),
    })),
  ),
  "tasks.done": routeOp(
    ["full", "session"],
    onSession((id) => ({ method: "POST", url: `/api/sessions/${enc(id)}/task-done` })),
  ),
  // #4621 — the parts of a feature build. The plan is the orchestrator's; the
  // push is a child's, for the part it was spawned with. Neither names a
  // branch: routes/task-parts.ts takes both ends from the rows.
  "tasks.parts": routeOp(
    ["full", "session"],
    onSession((id) => ({ method: "GET", url: `/api/sessions/${enc(id)}/task-parts` })),
  ),
  "tasks.parts_set": routeOp(
    ["full", "session"],
    onSession((id, { body }) => ({
      method: "PUT",
      url: `/api/sessions/${enc(id)}/task-parts`,
      payload: json({ parts: body?.parts }),
    })),
  ),
  "tasks.part_push": routeOp(
    ["full", "session"],
    onSession((id, { body }) => ({
      method: "POST",
      url: `/api/sessions/${enc(id)}/task-part-push`,
      payload: json({ title: body?.title }),
    })),
  ),
  // Status of the latest review run for the caller's PR, and stopping a run the
  // caller's own session dispatched (routes/review-relay.ts enforces that).
  "reviews.status": routeOp(
    ["full", "session"],
    onSession((id, { body }) => ({
      method: "GET",
      url: `/api/sessions/${enc(id)}/review-request${relayQuery(relayTargetFields(body))}`,
    })),
  ),
  // The stop op covers every relay run — a review or a triage — because the
  // run is named, not derived from a target.
  "reviews.stop": routeOp(
    ["full", "session"],
    onSession((id, { body }) =>
      typeof body?.runId !== "string" || body.runId.length === 0
        ? bad(400, "'runId' is required")
        : {
            method: "POST",
            url: `/api/sessions/${enc(id)}/review-stop`,
            payload: json({ runId: body.runId }),
          },
    ),
  ),
  // Issue triage through the same relay (issue #1629). The repo is chosen
  // exactly as for a review (the caller's project, or a named registered
  // one); the issue number
  // always comes from the caller — there is no "current issue" to infer.
  "triage.request": routeOp(
    ["full", "session"],
    onSession((id, { body }) => {
      const issueNumber = body?.issueNumber;
      if (typeof issueNumber !== "number" || !Number.isInteger(issueNumber) || issueNumber < 1) {
        return bad(400, "'issueNumber' must be a positive integer");
      }
      return {
        method: "POST",
        url: `/api/sessions/${enc(id)}/triage-request`,
        payload: json({ issueNumber, ...relayTargetFields(body, ["repo"]) }),
      };
    }),
  ),
  "triage.status": routeOp(
    ["full", "session"],
    onSession((id, { body }) => {
      const issueNumber = body?.issueNumber;
      if (typeof issueNumber !== "number" || !Number.isInteger(issueNumber) || issueNumber < 1) {
        return bad(400, "'issueNumber' must be a positive integer");
      }
      return {
        method: "GET",
        url: `/api/sessions/${enc(id)}/triage-request${relayQuery({
          issueNumber,
          ...relayTargetFields(body, ["repo"]),
        })}`,
      };
    }),
  ),
};
