// Claude Code has no `models` command. One copy of the alias lists, shared by
// the Settings picker and `models.list` (issue #3977).

export interface ClaudeModelOption {
  value: string;
  label?: string;
}

// `opusplan` (Opus for planning, Sonnet for execution) is a Claude Code alias
// like the others; the `[1m]` variants select the 1M-token context window.
export const CLAUDE_MODELS: ClaudeModelOption[] = [
  { value: "fable" },
  { value: "opus" },
  { value: "sonnet" },
  { value: "haiku" },
  { value: "opusplan", label: "opusplan — Opus plans, Sonnet executes" },
  { value: "fable[1m]" },
  { value: "opus[1m]" },
  { value: "sonnet[1m]" },
  { value: "opusplan[1m]" },
];

// Full model ids only. Empty = Claude Code's own default.
export const CLAUDE_SMALL_MODELS: ClaudeModelOption[] = [
  { value: "claude-haiku-5-5", label: "claude-haiku-5-5 — Haiku 5.5" },
];
