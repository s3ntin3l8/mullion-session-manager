// The child's final message on a `sessions.wait` result (issue #3970): a parent
// that waited for a child's turn to end gets the answer in the same reply
// instead of a second transcript read. Kept out of control-socket-support.ts
// (near the file-size limit) and pure, so the cap is unit-testable.

/** Largest `lastAssistantMessage` a wait result carries, in UTF-8 bytes. */
export const WAIT_FINAL_MESSAGE_MAX_BYTES = 8 * 1024;

export interface FinalMessageFields {
  lastAssistantMessage: string;
  /** True when the message was cut to WAIT_FINAL_MESSAGE_MAX_BYTES. */
  truncated: boolean;
}

/** Truncates to the byte cap without splitting a UTF-8 character. */
export function truncateFinalMessage(message: string): FinalMessageFields {
  const buf = Buffer.from(message, "utf8");
  if (buf.length <= WAIT_FINAL_MESSAGE_MAX_BYTES) {
    return { lastAssistantMessage: message, truncated: false };
  }
  let end = WAIT_FINAL_MESSAGE_MAX_BYTES;
  // Back off any continuation bytes (0b10xxxxxx) so the cut lands on a boundary.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return { lastAssistantMessage: buf.subarray(0, end).toString("utf8"), truncated: true };
}

/** The fields to add to a wait result: only when the session is done or gone
 * and a non-empty message exists (`lastAssistantMessage` is cleared when a new
 * turn starts, so it is never an earlier turn's text). */
export function finalMessageFields(
  severity: string,
  message: string | null | undefined,
): FinalMessageFields | Record<string, never> {
  if ((severity !== "done" && severity !== "gone") || !message) return {};
  return truncateFinalMessage(message);
}
