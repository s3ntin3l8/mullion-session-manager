// The palette a session was started with (#1339), kept on its row for its whole
// life. terminal-query-reply.ts's per-session cache only covers the startup
// query window and expires; this is what a child spawned later inherits, and
// what a pane compares the dashboard's theme against to catch a program up.
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { sessions } from "../db/schema.js";
import { getTerminalPalette, HEX_COLOR, type TerminalPalette } from "./terminal-query-reply.js";

function parse(stored: string | null | undefined): TerminalPalette | undefined {
  if (!stored) return undefined;
  try {
    const value = JSON.parse(stored) as Partial<TerminalPalette> | null;
    const { foreground, background, cursor } = value ?? {};
    if (
      ![foreground, background, cursor].every((c) => typeof c === "string" && HEX_COLOR.test(c))
    ) {
      return undefined;
    }
    return { foreground: foreground!, background: background!, cursor: cursor! };
  } catch {
    return undefined;
  }
}

/**
 * `answer` is what the new session's startup query is answered from: the
 * request's own palette, else for a child its parent's (or the process-wide
 * one). Undefined leaves the process-wide fallback in terminal-query-reply.ts.
 * `stored` is what the row records: what the session actually started with.
 */
export function resolveStartPalette(
  app: FastifyInstance,
  requested: TerminalPalette | undefined,
  parentId: number | null,
): { answer: TerminalPalette | undefined; stored: string | null } {
  let answer = requested;
  if (!answer && parentId !== null) {
    const [parent] = app.db
      .select({ startPalette: sessions.startPalette })
      .from(sessions)
      .where(eq(sessions.id, parentId))
      .all();
    answer = parse(parent?.startPalette) ?? getTerminalPalette() ?? undefined;
  }
  const effective = answer ?? getTerminalPalette();
  return { answer, stored: effective ? JSON.stringify(effective) : null };
}

/** Dark or light, from the stored background's luminance; null when unknown. */
export function startThemeOf(stored: string | null | undefined): "dark" | "light" | null {
  const palette = parse(stored);
  if (!palette) return null;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(palette.background.slice(i, i + 2), 16));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 127 ? "light" : "dark";
}
