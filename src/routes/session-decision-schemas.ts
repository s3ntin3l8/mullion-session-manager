// Body schemas of the session's decision endpoints: the review gate and the
// dev-server offer (sessions.ts).

export interface ReviewGateBody {
  decision: "approved" | "denied";
  reason?: string;
  /** Issue: correlate concurrent permission gates — which gate to resolve;
   * omitted resolves the oldest still-pending one (see reviewGateSchema's
   * own comment). */
  gateId?: string;
}

// Issue #178 — the minimal review gate's one write endpoint: delivers a
// human's Approve/Deny decision (NotificationBell.tsx) to whichever open
// hook connection is currently blocked waiting for one.
export const reviewGateSchema = {
  body: {
    type: "object",
    required: ["decision"],
    additionalProperties: false,
    properties: {
      decision: { type: "string", enum: ["approved", "denied"] },
      reason: { type: "string" },
      // Issue: correlate concurrent permission gates — optional, not
      // required: a session can now have more than one gate waiting at
      // once (NotificationBell.tsx's GateActions passes its own gate's
      // id), but omitting it stays a valid request that resolves the
      // OLDEST still-pending gate — the same behavior the pre-correlation,
      // one-gate-per-session contract always had.
      gateId: { type: "string" },
    },
  },
};

// Issue #404 — accept/dismiss a plain session's detected dev-server offer.
// `port` is required and validated against the session's own live
// pendingDevServerPort (never trusted as-is) — see PtyManager.
// acceptDevServerPort/dismissDevServerPort's doc comments.
export interface DevServerActionBody {
  port: string;
}

export const devServerActionSchema = {
  body: {
    type: "object",
    required: ["port"],
    additionalProperties: false,
    properties: {
      // Mirrors dev-server-detect.ts's DEV_SERVER_BANNER_LINE capture group
      // (1-5 digits) — parseDevServerPort never returns anything else, so a
      // value outside this shape could never actually be
      // session.pendingDevServerPort and would just 409 either way; this
      // just rejects it before that round trip.
      port: { type: "string", pattern: "^\\d{1,5}$" },
    },
  },
};
