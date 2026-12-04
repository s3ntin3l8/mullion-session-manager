import {
  mapAgyEvent as mapAgyEventInferred,
  mapClaudeCodeEvent as mapClaudeCodeEventInferred,
} from "../../../src/hooks/forwarder-core.mjs";

// Shared by forwarder-core.test.ts and the forwarder-core-*.test.ts suites
// split out of it (#3704).

/**
 * forwarder-core.mjs is plain JS, so its mappers' return types are
 * inferred PER BRANCH — an array of mapped events, or null when the event
 * maps to nothing — and a mapped event's own fields are only visible on
 * the branch that declares them. These are the shapes the mappers
 * actually produce.
 */
export type MappedHookEvent = {
  kind: string;
  phase?: string;
  cwd?: string;
  title?: string;
  body?: string;
  error?: string;
  errorDetails?: string;
  errorType?: string;
  terminationReason?: string;
  fullyIdle?: boolean;
  backgroundTasks?: Array<{ id: string; type: string; status: string; description: string }>;
};

export const mapAgyEvent = mapAgyEventInferred as (
  kind: string,
  payload: Record<string, unknown>,
) => MappedHookEvent[] | null;

export const mapClaudeCodeEvent = mapClaudeCodeEventInferred as (
  kind: string,
  payload: unknown,
) => MappedHookEvent | MappedHookEvent[] | null | undefined;
