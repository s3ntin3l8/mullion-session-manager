// The delegation paragraph (each adapter's `delegationHint`): the parts every
// CLI shares. Whether a worker is told at all is the tier table's answer
// (services/task-delegation.ts).

/**
 * The alias Claude Code's Task tool accepts as its per-call `model`. The tool's
 * parameter is an enum of exactly `sonnet | opus | haiku | fable` — a full id
 * or a `[1m]` variant is rejected — so the model is mapped to its family alias.
 * `opusplan` is `sonnet`: workers are never in plan mode. `null` for a name
 * outside those four families.
 */
export function claudeTaskModelAlias(model: string): "haiku" | "sonnet" | "opus" | "fable" | null {
  const m = model.trim().toLowerCase();
  if (m.startsWith("opusplan")) return "sonnet";
  const family = (["haiku", "sonnet", "opus", "fable"] as const).find((name) => m.includes(name));
  return family ?? (m.includes("mythos") ? "fable" : null);
}

/** The paragraph every adapter's `delegationHint` shares, around the CLI's own
 * sentence on how to choose a subagent's model. */
export function delegationText(how: string): string {
  return (
    "A subagent adds its own cost to this task, so delegate only parts that are independent and sizeable " +
    "(mechanical edits across many files, a broad search) and do small or sequential work yourself. " +
    `${how} ` +
    "Brief a subagent with the goal, the files and what is ruled out — it sees nothing else. Keep the " +
    "parts that need your own judgement for yourself. A delegated part may run in its own workspace or " +
    "fork, so whatever you delegate has to land on this branch — you remain responsible for the final " +
    "commit here."
  );
}
