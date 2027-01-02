// Model catalogs and CLI-detection helpers shared between Settings → Agents
// (settings/sections/AgentPage.tsx) and the command palette's per-session
// model picker (issue #1424). Both sites
// use the same static lists and the same live-catalog fetch/fallback logic
// rather than two copies that could drift.
import { LOCAL_HOST_ID } from "../../../src/shared/constants.js";
import { useEffect, useState } from "react";
import { api } from "../api/index.js";
import type { ModelList } from "../api/index.js";
import { commandToBinary } from "../cliLogos.js";
import type { ModelOption } from "../settings/ModelPicker.js";
import { AGENT_CLIS, agentCli, type AgentCliId } from "../../../src/shared/agent-clis.js";
import { CLAUDE_MODELS, CLAUDE_SMALL_MODELS } from "../../../src/shared/claude-models.js";

export type { ClaudeModelOption } from "../../../src/shared/claude-models.js";
export { CLAUDE_MODELS, CLAUDE_SMALL_MODELS };
// Claude has no `models` command. These are the shared alias lists
// (src/shared/claude-models.ts); a full model id goes through Custom….

export type ModelCli = AgentCliId;

export type CatalogStatus = "loading" | "ready" | "error";

// Fallback for when `codex debug models` yields nothing (codex missing, or its
// output format changed). It's a snapshot and will age; the live catalog wins
// whenever it returns anything, and Custom… covers the rest.
export const CODEX_FALLBACK_MODELS: ModelOption[] = [
  { value: "gpt-6-astra" },
  { value: "gpt-6-sol" },
  { value: "gpt-6-luna" },
  { value: "gpt-5.6-sol" },
];

// Which model-capable CLI (if any) `command` resolves to, mirroring the
// backend's own matching (src/services/hook-adapters/index.ts's
// commandModelCli/commandIsOpencode) closely enough for a UI hint — by
// COMMAND, not launcher id or kind, so a custom `.crs/actions.json` launcher
// that happens to run `claude …` still gets the picker. Built on
// commandToBinary (cliLogos.ts), which already strips a leading path and
// trailing args the same way the backend's anchored regexes do. Unlike the
// backend, this has no shell-metacharacter guard — a false positive here
// only shows an inert control; the backend is still the one source of truth
// that decides whether a model actually applies.
export function commandModelCli(command: string): ModelCli | null {
  const binary = commandToBinary(command);
  return AGENT_CLIS.find((cli) => cli.bin === binary)?.id ?? null;
}

// True if `command` already has an explicit --model (or, for codex, mcode and
// grok, -m) flag, mirroring buildModelFlag's own skip-if-present check
// (hook-adapters/shared.ts) so the picker doesn't offer to set a flag the
// backend would silently ignore. Meaningless for opencode, which never reads
// --model out of the command line — its model always comes from
// OPENCODE_CONFIG_CONTENT — so this always returns false there.
export function commandHasModelFlag(command: string, cli: ModelCli): boolean {
  if (cli === "opencode") return false;
  // After a `--` the grok adapter adds no flag either: it would be prompt text.
  if (cli === "grok" && /(?:^|\s)--(?:\s|$)/.test(command)) return true;
  const shortFlag = agentCli(cli)?.modelShortFlag;
  const flag = shortFlag ? `(?:--model|${shortFlag})` : "--model";
  return new RegExp(`(?:^|\\s)${flag}(?:[\\s=]|$)`).test(command);
}

// Grok calls its Auto router `default`, which reads as "no choice" in a picker.
export function toModelOptions(cli: ModelCli, list: ModelList): ModelOption[] {
  const names = new Map(
    list.hosts.map(({ id, name }) => [id, id === LOCAL_HOST_ID ? "This machine" : name]),
  );
  return list.models.map(({ id, hosts }) => ({
    value: id,
    ...(cli === "grok" && id === "default" ? { label: "Auto" } : {}),
    ...(hosts.length < names.size
      ? { note: `Only on ${hosts.map((host) => names.get(host)).join(", ")}` }
      : {}),
  }));
}

const NO_MODELS: ModelList = { hosts: [], models: [] };

// One CLI's options, from `host` or from every host merged. Keyed on both, so a
// caller whose CLI changes after mount (the launcher, as the user highlights
// another one) never shows the previous list. Claude Code has no `models`
// command and never touches the network. A missing CLI answers an empty list,
// so only a genuine HTTP/network failure is "error"; the Array.isArray guard
// keeps a malformed answer from throwing inside the Settings ErrorBoundary.
export function useModelOptions(
  cli: ModelCli,
  host?: string,
): {
  options: ModelOption[];
  status: CatalogStatus;
  allowCustom: boolean;
  /** Whether any asked host listed models for this CLI. */
  listed: boolean;
} {
  const key = `${cli} ${host ?? ""}`;
  // Tagged with the key it answers; "loading" for any other is derived below.
  const [result, setResult] = useState({
    key: "",
    list: NO_MODELS,
    status: "ready" as CatalogStatus,
  });

  useEffect(() => {
    if (cli === "claude-code") return;
    let cancelled = false;
    api
      .listModels(cli, host)
      .then((list) => {
        if (cancelled) return;
        const ok = Array.isArray(list?.models) && Array.isArray(list.hosts);
        setResult({ key, list: ok ? list : NO_MODELS, status: "ready" });
      })
      .catch(() => {
        if (!cancelled) setResult({ key, list: NO_MODELS, status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [cli, host, key]);

  if (cli === "claude-code") {
    return { options: CLAUDE_MODELS, status: "ready", allowCustom: true, listed: false };
  }
  const current = result.key === key;
  const list = current ? result.list : NO_MODELS;
  const fetched = toModelOptions(cli, list);
  return {
    options: cli === "codex" && fetched.length === 0 ? CODEX_FALLBACK_MODELS : fetched,
    status: current ? result.status : "loading",
    allowCustom: cli !== "opencode",
    listed: list.hosts.length > 0,
  };
}
