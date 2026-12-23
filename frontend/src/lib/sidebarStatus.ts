// Sidebar.tsx's "dot-class" family plus the file-change summarizer,
// extracted as PR 27 phase 1 (Wave 5, .claude/plans/can-we-do-a-warm-cocke.md)
// — all genuinely pure (no hooks, no component state, no side effects).
// Grouped together (rather than split further) because they're the same
// small-status-vocabulary character the plan's own PR 27 entry calls "dot-
// class" helpers: git dirty/clean/conflict, PR CI success/failure/pending,
// subagent live/finished, and the file-change action → dot/letter mapping
// that summarizeFileChanges' output feeds. `subagentDotClass`/
// `isSubagentLive`/`backgroundTaskLetter`/`fileChangeLetter` sit outside the
// plan's own (stale) line-range citation for this cluster, but are the same
// character of helper and were included here rather than splitting the
// dot-class family across two homes.
import type {
  GitHubCiStatus,
  GitStatus,
  NotificationEvent,
  RunwayAgentQuota,
  SubagentInfo,
} from "../api/index.js";
import { legacyDotClass, statusTone } from "./statusTone.js";

// Same clean/dirty/conflict/none taxonomy as ProjectHeader's own inline
// gitStatus handling in Sidebar.tsx — that call site stays inline rather
// than routed through this function (matches git-refs.ts's own "small
// guards get duplicated, not shared" precedent elsewhere in this codebase).
// This is SessionRow's own use, for row 3's dirty dot (`.project-git-dot`).
export function sessionGitDotClass(status: GitStatus): "clean" | "dirty" | "conflict" {
  if (status.hasConflicts) return "conflict";
  return status.isClean ? "clean" : "dirty";
}

// "success/failure/in_progress/null -> good/bad/pending/none", decided by the
// shared statusTone() (lib/statusTone.ts) and only spelled the legacy way here.
export function sessionPrDotClass(status: GitHubCiStatus): "good" | "bad" | "pending" | "none" {
  return legacyDotClass(statusTone({ ci: status }));
}

// Live (still running) vs finished — the only two states a SubagentInfo can
// be in (see pty-manager.ts's recordSubagentStart/Stop); reused for both the
// chip's dot color and its age label ("running Xm ago" vs "finished Xm ago").
export function isSubagentLive(subagent: SubagentInfo): boolean {
  return subagent.endedAt === null;
}

export function subagentDotClass(subagent: SubagentInfo): "good" | "pending" | "none" {
  if (isSubagentLive(subagent)) return "pending";
  return subagent.endReason === "interrupted" ? "none" : "good";
}

export interface PartitionedSubagents {
  live: SubagentInfo[];
  finished: SubagentInfo[];
  // The newest finished entry's endedAt, or null when nothing has finished
  // yet — feeds the "N done · last <age>" summary chip's age label.
  lastFinishedAt: number | null;
}

// Sidebar now-line — splits a session's `subagents` (pty-manager.ts's
// insertion-order list, oldest first, capped at 50 and never pruned except by
// that cap) into the always-visible live chips and a `finished` list a
// summary chip reveals on demand, newest first. Both lists are freshly
// sorted rather than trusting insertion order, since a live entry can finish
// between polls without the array itself being reordered.
export function partitionSubagents(subagents: SubagentInfo[]): PartitionedSubagents {
  const live: SubagentInfo[] = [];
  const finished: SubagentInfo[] = [];
  for (const subagent of subagents) {
    (isSubagentLive(subagent) ? live : finished).push(subagent);
  }
  live.sort((a, b) => b.startedAt - a.startedAt);
  finished.sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
  const lastFinishedAt =
    finished.length > 0 ? (finished[0].endedAt ?? finished[0].startedAt) : null;
  return { live, finished, lastFinishedAt };
}

// Issue #428 — the first letter of a background task's `type` (e.g.
// "shell"/"subagent"/"mcp"), same one-glyph-badge convention as
// fileChangeLetter below. Falls back to "?" for an empty/malformed type —
// hook-protocol.ts's validateBackgroundTasksField only requires each element
// to be a non-null object, not that `type` itself is a non-empty string.
export function backgroundTaskLetter(type: string): string {
  return typeof type === "string" && type.length > 0 ? type[0].toUpperCase() : "?";
}

export interface FileChangeSummary {
  path: string;
  action: "modify" | "create" | "delete";
  count: number;
  lastSeq: number;
}

// Row 4 (issue #177) — collapses this session's raw `file_change` hook
// events (see eventDescriptions.ts's own file_change case for the payload
// shape) into one summary per path: the most recent action wins, `count`
// is how many times that path was touched recently. `events` is
// oldest-first (store.ts's addEvent), so a single forward scan naturally
// leaves the latest action/seq in place with no extra sort-then-scan step.
export function summarizeFileChanges(events: NotificationEvent[] | undefined): FileChangeSummary[] {
  if (!events) return [];
  const byPath = new Map<string, FileChangeSummary>();
  for (const event of events) {
    if (event.kind !== "file_change") continue;
    const path = typeof event.payload.path === "string" ? event.payload.path : null;
    const action = event.payload.action;
    if (!path || (action !== "modify" && action !== "create" && action !== "delete")) continue;
    const existing = byPath.get(path);
    if (existing) {
      existing.action = action;
      existing.count += 1;
      existing.lastSeq = event.seq;
    } else {
      byPath.set(path, { path, action, count: 1, lastSeq: event.seq });
    }
  }
  return Array.from(byPath.values()).sort((a, b) => b.lastSeq - a.lastSeq);
}

// Reuses the same letter+dot language as Source Control's own per-file status
// badges (create/A -> good, delete/D -> bad, modify/M -> pending) rather
// than inventing a fourth dot vocabulary for this one strip.
export function fileChangeDotClass(
  action: FileChangeSummary["action"],
): "good" | "bad" | "pending" {
  if (action === "create") return "good";
  if (action === "delete") return "bad";
  return "pending";
}

export function fileChangeLetter(action: FileChangeSummary["action"]): "A" | "D" | "M" {
  if (action === "create") return "A";
  if (action === "delete") return "D";
  return "M";
}

// Issue #29 — the Runway quota reading for ONE agent.
//
// Runway reports one entry per provider CARD, so the same agent can appear
// several times (two windows of the same provider, two models of one
// provider). The agent's reading is therefore the WORST of its entries, not
// whichever entry happens to come first: a single exhausted card puts the
// agent out of quota.
export interface RunwayQuotaSummary {
  // The provider map value that matched ("claude-code", "claude", …).
  agent: string;
  // The Runway provider id the reading came from ("anthropic", …).
  providerId: string;
  // The percentage of the quota used, when Runway reports one.
  pctUsed: number | null;
  // The provider is out of quota, or the agent is quarantined because of it.
  out: boolean;
  // The claim gate can act on this agent. False: the percentage is shown but
  // the chip must not say Mullion will refuse a task (issue #2083).
  enforceable: boolean;
}

// Issue #29 — how old a Runway reading is.
//
// The reading is a SNAPSHOT: it was taken when the server last polled
// Runway, and with polling off (or Runway unreachable) it can be hours old
// while still being the last thing known. A chip that renders "quota 12%"
// with no age reads as live, which is exactly the impression a stale
// reading must not give — so the age travels with the reading.
//
// Deliberately relative and locale-free: the absolute clock time is
// timezone-dependent and cannot be asserted on, while "4 min ago" is
// unambiguous about the thing that matters (freshness) and is stable in
// tests.
export function runwayReadingAge(fetchedAt: string, now: number = Date.now()): string {
  const at = new Date(fetchedAt).getTime();
  if (Number.isNaN(at)) return "unknown";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

export function summarizeRunwayQuota(
  agents: RunwayAgentQuota[],
  agent: string,
): RunwayQuotaSummary | null {
  const entries = agents.filter((entry) => entry.agent === agent);
  if (entries.length === 0) return null;
  const used = entries.map((entry) => entry.pctUsed).filter((pct): pct is number => pct !== null);
  // `agent` is the one key every entry here shares, so `enforceable` is the
  // same for all of them. A non-enforceable agent is never "out": the gate
  // would not act, so "quota out" would imply a refusal that never happens.
  const enforceable = entries.every((entry) => entry.enforceable);
  return {
    agent,
    providerId: entries[0].providerId,
    pctUsed: used.length === 0 ? null : Math.max(...used),
    out: enforceable && entries.some((entry) => entry.exhausted || entry.quarantined),
    enforceable,
  };
}

// Same good/pending/bad/none vocabulary the other sidebar dots use
// (sessionPrDotClass above): "pending" is a provider that is nearly out, not
// an error — only a provider that IS out (or a quarantined agent) is "bad".
export function runwayQuotaDotClass(
  summary: RunwayQuotaSummary,
): "good" | "pending" | "bad" | "none" {
  if (summary.out) return "bad";
  if (summary.pctUsed === null) return "none";
  if (summary.pctUsed >= 90) return "pending";
  return "good";
}
