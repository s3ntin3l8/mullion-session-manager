import { readFileSync } from "node:fs";
import path from "node:path";
import { isCurrentMullionGroup, resolveCodexHome, type CodexHooksFile } from "./codex.js";
import type { CodexHookTrust } from "../../shared/types.js";
export type { CodexHookTrust } from "../../shared/types.js";

// Issue #259: Codex silently skips Mullion's merged Stop/PostToolUse hooks
// until the user grants a one-time interactive `/hooks` trust decision. This
// module detects that pending state so the UI can surface it, instead of the
// user discovering it by accident (as happened before this was written).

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
 * `Stop` hook group currently merged into the user's real `~/.codex/hooks.json`.
 *
 * Detection is read-only and dependency-free by design:
 *  - `hooks.json` tells us which `Stop` group (by index) is Mullion's own for
 *    the CURRENT command shape (`isCurrentMullionGroup`, from codex.ts) —
 *    the fixed forwarder-shim path, not a checkout-specific one, so this no
 *    longer depends on `MULLION_HOME`/`import.meta.url` resolution at all.
 *  - Codex records grants in `~/.codex/config.toml` under
 *    `[hooks.state."<hooksPath>:<event_snake>:<groupIdx>:<hookIdx>"]`, on
 *    Windows with the key as a TOML literal string (single quotes, since the
 *    path holds backslashes; observed with codex-cli 0.180.0)
 *    (this format is undocumented and Codex-internal; both `post_tool_use`
 *    and `stop` match observed real trust grants). We check for
 *    that exact bracketed header as its own line (anchored, not a bare
 *    substring, so a coincidental match inside a TOML comment or another
 *    value can't false-positive) — never parse TOML, never recompute or
 *    compare the `trusted_hash` value.
 *
 *  - Only the `Stop` group counts: it is the hook that reports the end of a
 *    turn, so an approval for another group must not hide a missing one. A
 *    missing approval for any other group does not make the answer "pending".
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

  const groups = hooksFile.hooks?.Stop ?? [];
  const groupIdx = groups.findIndex((group) => isCurrentMullionGroup(group, "Stop"));
  if (groupIdx === -1) {
    return "not-installed";
  }

  const configText = readFileOrFallback(path.join(codexHome, "config.toml"), "");
  const escaped = escapeRegExp(`${hooksPath}:stop:${groupIdx}:0`);
  const header = new RegExp(`^\\[hooks\\.state\\.(?:"${escaped}"|'${escaped}')\\]`, "m");
  return header.test(configText) ? "trusted" : "pending";
}
