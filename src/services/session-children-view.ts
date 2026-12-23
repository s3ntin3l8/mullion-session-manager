// The optional filters and compact view of the control socket's
// `sessions.children` (issue #4203). A full child row is the whole REST session
// view, which is far more than an orchestrating parent needs to decide what to
// do next. Applied to the route's reply, so the filters see the DERIVED status.
import { parseWaitUntil } from "./session-wait.js";
import type { SubagentInfo } from "../shared/types.js";

const COMPACT_MESSAGE_MAX_CHARS = 280;
const DB_STATUSES = ["active", "killed", "exited"] as const;

/** The fields of a `GET /api/sessions` row the views below read. */
interface ChildRow {
  id: number;
  name: string | null;
  status: string;
  sessionStatus: string;
  sessionStatusSeverity: string;
  sessionStatusDetail: string | null;
  liveBranch: string | null;
  lastTurnEndedAt: number | null;
  subagentCount: number;
  subagents: SubagentInfo[];
  lastAssistantMessage: string | null;
  /** Set by the route on a parent's `rate_limited` rows only. */
  rateLimitResetAt?: string | null;
}

export interface ChildrenQuery {
  /** The DB status filter the route applies; `alive: true` folds into it. */
  status: unknown;
  /** Reshapes the route's rows. Undefined leaves the reply untouched. */
  shape?: (result: unknown) => unknown;
}

function compactRow(row: ChildRow) {
  // By code point, so the cut never splits a surrogate pair.
  const chars = row.lastAssistantMessage === null ? null : Array.from(row.lastAssistantMessage);
  const truncated = chars !== null && chars.length > COMPACT_MESSAGE_MAX_CHARS;
  return {
    id: row.id,
    name: row.name,
    sessionStatus: row.sessionStatus,
    sessionStatusSeverity: row.sessionStatusSeverity,
    sessionStatusDetail: row.sessionStatusDetail,
    status: row.status,
    liveBranch: row.liveBranch,
    lastTurnEndedAt: row.lastTurnEndedAt,
    subagentCount: row.subagentCount,
    subagents: row.subagents.map(({ agentId, agentType, startedAt, endedAt }) => ({
      agentId,
      agentType,
      startedAt,
      endedAt,
    })),
    lastAssistantMessage: truncated
      ? chars.slice(0, COMPACT_MESSAGE_MAX_CHARS).join("")
      : row.lastAssistantMessage,
    lastAssistantMessageTruncated: truncated,
    ...(row.rateLimitResetAt !== undefined && { rateLimitResetAt: row.rateLimitResetAt }),
  };
}

function withoutSubagentSummaries(row: ChildRow) {
  return { ...row, subagents: row.subagents.map(({ summary: _summary, ...rest }) => rest) };
}

export function parseChildrenQuery(
  body: Record<string, unknown> | undefined,
): { ok: true; query: ChildrenQuery } | { ok: false; error: string } {
  // A JSON null means "omitted", for every one of these.
  const alive = body?.alive ?? undefined;
  const view = body?.view ?? undefined;
  const includeSubagentSummaries = body?.includeSubagentSummaries ?? undefined;
  const sessionStatus = body?.sessionStatus ?? undefined;
  let status = body?.status ?? undefined;
  // Checked here: buildQueryUrl drops an array or object, which would list
  // every child instead of refusing the filter.
  if (status !== undefined && !(DB_STATUSES as readonly unknown[]).includes(status)) {
    return { ok: false, error: `'status' must be one of ${DB_STATUSES.join(", ")}` };
  }
  if (alive !== undefined && typeof alive !== "boolean") {
    return { ok: false, error: "'alive' must be a boolean" };
  }
  if (alive === true) {
    if (status !== undefined && status !== "active") {
      return { ok: false, error: "'alive' means status 'active'; drop one of the two" };
    }
    status = "active";
  }
  if (view !== undefined && view !== "compact" && view !== "full") {
    return { ok: false, error: "'view' must be 'compact' or 'full'" };
  }
  if (includeSubagentSummaries !== undefined && typeof includeSubagentSummaries !== "boolean") {
    return { ok: false, error: "'includeSubagentSummaries' must be a boolean" };
  }
  let wanted: Set<string> | undefined;
  if (sessionStatus !== undefined) {
    const parsed = parseWaitUntil(sessionStatus, "sessionStatus");
    if (!parsed.ok) return parsed;
    wanted = parsed.until;
  }

  const reshape: ((row: ChildRow) => object) | undefined =
    view === "compact"
      ? compactRow
      : includeSubagentSummaries === false
        ? withoutSubagentSummaries
        : undefined;
  if (wanted === undefined && reshape === undefined) return { ok: true, query: { status } };
  const shape = (result: unknown) => {
    let rows = result as ChildRow[];
    if (wanted !== undefined) {
      rows = rows.filter((r) => wanted.has(r.sessionStatus) || wanted.has(r.sessionStatusSeverity));
    }
    return reshape === undefined ? rows : rows.map(reshape);
  };
  return { ok: true, query: { status, shape } };
}
