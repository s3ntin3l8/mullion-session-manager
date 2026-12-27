import { readFileSync } from "node:fs";
import path from "node:path";
import { isCurrentMullionGroup, resolveCodexHome, type CodexHooksFile } from "./codex.js";
import type { CodexHookTrust } from "../../shared/types.js";
export type { CodexHookTrust } from "../../shared/types.js";

// Issue #259: Codex silently skips Mullion's merged Stop/PostToolUse hooks
// until the user grants a one-time interactive `/hooks` trust decision. This
// module detects that pending state so the UI can surface it, instead of the
// user discovering it by accident (as happened before this was written).

// Issue: extend surfaced session statuses — PR #301 registered four more
// Codex events (SessionStart, SessionEnd, PermissionRequest,
// UserPromptSubmit — see hook-adapters/codex.ts) that this map never grew to
// cover, so trust detection under-reported for any of them. Same inferred,
// unverified-against-a-live-grant status as the original "stop"/
// "post_tool_use" entries above (see this file's own doc comment) — a
// straightforward PascalCase -> snake_case conversion, following the same
// convention Codex's own `hooks/src/events/*.rs` module naming uses for the
// two verified entries. Same "soft dependency, worst case under-reports"
// posture: getCodexHookTrust() below only needs ONE Mullion-owned group to
// have a trust entry to report "trusted", so a wrong guess here just means
// this one entry can't help resolve to "trusted" on its own — it doesn't
// block detection the way an over-eager guess could.
const EVENT_SNAKE: Record<string, string> = {
  Stop: "stop",
  PostToolUse: "post_tool_use",
  SessionStart: "session_start",
  SessionEnd: "session_end",
  PermissionRequest: "permission_request",
  UserPromptSubmit: "user_prompt_submit",
};

/** Escapes a string for literal use inside a RegExp source. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Reads a file, treating a missing file (ENOENT) as the expected "nothing
 * here yet" case (returns `fallback`) but warning — rather than silently
 * swallowing — on any other error (e.g. EACCES), since that's a real
 * misconfiguration this read-only probe can't recover from, not a normal
 * "not installed yet" state. Mirrors codex.ts's own ENOENT-vs-other
 * distinction in mergeCodexHooks. */
function readFileOrFallback(filePath: string, fallback: string): string {
  try {
    return readFileSync(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.warn(`[codex-trust] could not read ${filePath}, treating as unreadable:`, err);
    }
    return fallback;
  }
}

/**
 * Reports whether Codex has granted `/hooks` trust for the Mullion-owned
 * hook group(s) currently merged into the user's real `~/.codex/hooks.json`.
 *
 * Detection is read-only and dependency-free by design:
 *  - `hooks.json` tells us which group (event + index) is Mullion's own for
 *    the CURRENT command shape (`isCurrentMullionGroup`, from codex.ts) —
 *    the fixed forwarder-shim path, not a checkout-specific one, so this no
 *    longer depends on `MULLION_HOME`/`import.meta.url` resolution at all.
 *  - Codex records grants in `~/.codex/config.toml` under
 *    `[hooks.state."<hooksPath>:<event_snake>:<groupIdx>:<hookIdx>"]`, on
 *    Windows with the key as a TOML literal string (single quotes, since the
 *    path holds backslashes; observed with codex-cli 0.180.0)
 *    (verified against a live install — this format is undocumented and
 *    Codex-internal; `post_tool_use` matches an observed real trust grant,
 *    `stop` is inferred from Codex's own `hooks/src/events/stop.rs` module
 *    naming — same convention as the verified `post_tool_use.rs` — but has
 *    not been observed granted on any host checked so far). We check for
 *    that exact bracketed header as its own line (anchored, not a bare
 *    substring, so a coincidental match inside a TOML comment or another
 *    value can't false-positive) — never parse TOML, never recompute or
 *    compare the `trusted_hash` value.
 *
 *  - Reports "trusted" if ANY currently-registered Mullion group has a trust
 *    entry, not only once EVERY one does. Two reasons: first, an observed
 *    real install had a trust entry for PostToolUse but none at all for
 *    Stop despite active use, suggesting Codex's `/hooks` review may grant
 *    trust in a way that doesn't map 1:1 onto "every event separately, every
 *    time" — an `every()` check risks staying stuck on "pending" forever for
 *    a user who already completed that review. Second, this makes the
 *    (inferred, unverified) "stop" token a soft dependency: if it's ever
 *    wrong, the worst outcome is under-reporting ("trusted" while Stop
 *    hooks are still actually gated) rather than a banner that can never
 *    clear — a much better failure mode for a feature whose whole point is
 *    not nagging the user forever.
 *  - A stale hook group from a previous Mullion release — the pre-shim
 *    `forwarder.mjs` shape — is simply not "the current" group and is
 *    ignored here, same as before this module stopped depending on a live
 *    forwarder path: trust is reported only for what would actually fire
 *    today.
 */
export function getCodexHookTrust(): CodexHookTrust {
  const codexHome = resolveCodexHome();
  const hooksPath = path.join(codexHome, "hooks.json");

  const hooksJsonText = readFileOrFallback(hooksPath, "");
  if (!hooksJsonText) {
    return "not-installed";
  }
  let hooksFile: CodexHooksFile;
  try {
    hooksFile = JSON.parse(hooksJsonText) as CodexHooksFile;
  } catch {
    return "not-installed";
  }

  const stateKeys: string[] = [];
  for (const [event, snake] of Object.entries(EVENT_SNAKE)) {
    const groups = hooksFile.hooks?.[event] ?? [];
    const groupIdx = groups.findIndex((group) => isCurrentMullionGroup(group, event));
    if (groupIdx !== -1) {
      stateKeys.push(`${hooksPath}:${snake}:${groupIdx}:0`);
    }
  }

  if (stateKeys.length === 0) {
    return "not-installed";
  }

  const configText = readFileOrFallback(path.join(codexHome, "config.toml"), "");
  const anyTrusted = stateKeys.some((key) => {
    const escaped = escapeRegExp(key);
    const header = new RegExp(`^\\[hooks\\.state\\.(?:"${escaped}"|'${escaped}')\\]`, "m");
    return header.test(configText);
  });
  return anyTrusted ? "trusted" : "pending";
}
