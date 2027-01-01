// The per-session environment a Mullion-hosted session injects that is NOT an
// env-schema key (the schema keys are scrubbed by test/setup.ts from
// `schema.properties`). A suite run from inside a hosted session inherits all
// of these, so test/setup.ts deletes them before any test file runs (issue
// #2112).
//
// No src/ imports on purpose: test/setup.ts imports this, and a src module that
// captures a spawn binding at load (e.g. src/services/shell-spawn.ts) would
// bind the real child_process before a test's own vi.mock applies and let real
// spawns through (1825 failures when the list was imported from session-env.ts).
// test/helpers/session-runtime-env.test.ts keeps this list in step with
// src/services/session-env.ts.
export const SESSION_RUNTIME_ENV_KEYS: readonly string[] = [
  "MULLION_HOOK_SOCKET",
  "MULLION_HOOK_TOKEN",
  "MULLION_SESSION_ID",
  "MULLION_CONTROL_UNAVAILABLE",
  "MULLION_BROWSER_ENABLED",
  "MULLION_MCP_CONFIRM",
  "MULLION_FORWARDER_PATH",
  "MULLION_FORWARDER_NODE",
  "MULLION_GH_BASH",
  "MULLION_PATH_PREPEND",
  "MULLION_HOST_MICROPHONE",
  "MULLION_WORKTREES_IN_DOT_WT",
  "MULLION_WORKERS_FILE",
  "MULLION_WORKERS_SET",
  "MULLION_WORKERS_KEEP",
  "MULLION_USER_BASH_ENV",
  "MULLION_LOG_FILE",
  "MULLION_OPENCODE_INSTRUCTIONS",
  "MULLION_OPENCODE_PROMPTS_ON",
  "OPENCODE_CONFIG_CONTENT",
];
