// Issue #3996 — a subagent's own transcript, served like the session's.
//
// Claude Code's SubagentStop hook carries `agent_transcript_path`. The tracked
// subagent keeps that path SERVER-SIDE only: `publicSubagent` is the one place
// that turns a tracked entry into what a client sees (a `hasTranscript` flag, never
// the path). The path is as untrusted as the session's `transcript_path` (see
// session-transcript.ts), so reading it goes through the same root confinement; a
// subagent's file lives in the same Claude project directory as the session's own.
//
// A session can only ever reach ITS OWN registry: the route resolves the session by
// id first, and the agentId is only a key into that session's map.
import { getAdapterTranscriptFormat } from "./hook-adapters/index.js";
import {
  claudeTranscriptSource,
  readTranscriptFile,
  type TranscriptQuery,
  type TranscriptResult,
  type TranscriptSource,
} from "./session-transcript.js";
import type { SubagentInfo } from "../shared/types.js";

/** A registry entry: the public shape plus the server-side-only path. The flag is
 * derived from the path, so it is not stored (and a pre-#3996 state file needs no
 * migration). */
export type TrackedSubagent = Omit<SubagentInfo, "hasTranscript"> & {
  transcriptPath?: string;
};

/** What a client may see of a tracked subagent: never the path. */
export function publicSubagent(entry: TrackedSubagent): SubagentInfo {
  const { transcriptPath, ...rest } = entry;
  return { ...rest, hasTranscript: typeof transcriptPath === "string" && transcriptPath !== "" };
}

/** The slice of a live session this needs, so tests need no PtyManager. */
export interface SubagentTranscriptSession {
  command: string;
  /** `undefined`: no such subagent. `null`: it has no readable transcript. */
  getSubagentTranscriptSource(agentId: string): TranscriptSource | null | undefined;
}

/** Where a subagent's transcript is read from, given what the session knows. */
export function subagentTranscriptSource(
  entry: TrackedSubagent | undefined,
  claudeConfigDir: string | undefined,
  cwds: string[],
): TranscriptSource | null | undefined {
  if (entry === undefined) return undefined;
  if (!entry.transcriptPath) return null;
  return claudeTranscriptSource(entry.transcriptPath, claudeConfigDir, cwds);
}

/** Resolves a live session's subagent to its transcript and reads one page. */
export async function readSubagentTranscript(
  session: SubagentTranscriptSession | undefined,
  agentId: string,
  query: TranscriptQuery,
): Promise<TranscriptResult> {
  if (!session) return { ok: false, status: 404, error: "the session is not running" };
  // Only Claude Code reports a subagent transcript (Codex's hooks carry none).
  if (getAdapterTranscriptFormat(session.command) !== "claude-code") {
    return {
      ok: false,
      status: 501,
      error: "this agent CLI does not expose a subagent transcript (not-supported)",
    };
  }
  const source = session.getSubagentTranscriptSource(agentId);
  if (source === undefined) return { ok: false, status: 404, error: "unknown subagent" };
  if (source === null) {
    return { ok: false, status: 404, error: "this subagent has no readable transcript" };
  }
  return readTranscriptFile(source, query);
}
