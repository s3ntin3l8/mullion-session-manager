import type { SubagentTranscriptEntry } from "../api/sessions.js";

const SPEAKER = { user: "You", assistant: "Agent" } as const;

/** The copy sheet's Conversation view (#4383) as plain text: "You" or "Agent"
 * on its own line before what each said, a tool entry as the one-line summary
 * the server already made of it, and a blank line between entries. */
export function formatConversation(entries: SubagentTranscriptEntry[]): string {
  return entries
    .map((entry) => {
      if (entry.role === "tool") {
        return entry.truncated ? `${entry.text} (shortened)` : entry.text;
      }
      const block = `${SPEAKER[entry.role]}\n${entry.text}`;
      return entry.truncated ? `${block}\n(shortened)` : block;
    })
    .join("\n\n");
}
