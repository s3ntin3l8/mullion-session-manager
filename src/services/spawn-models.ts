// Issue #3977 — the models an agent can pass to spawn_child_session, from the
// primary host's CLIs. A missing CLI is an `error` on that row, never a failed call.

import { CLAUDE_MODELS, CLAUDE_SMALL_MODELS } from "../shared/claude-models.js";
import { getCachedAgents, type DetectedAgent } from "./agent-detect.js";
import { listMcodeModels } from "./mcode-models.js";
import {
  listAgyModels,
  listCodexModels,
  listGrokModels,
  listOpenCodeModels,
} from "./opencode-models.js";

export interface SpawnModelRow {
  agent: string;
  models: string[];
  smallModels?: string[];
  source: "cli" | "static";
  error?: string;
}

export interface SpawnModelList {
  /** These lists describe the primary host's CLIs, not a remote agent host. */
  host: "primary";
  agents: SpawnModelRow[];
}

const NOTE_MISSING = "CLI not found on the primary host";

type Lister = () => Promise<string[]>;

/** The CLIs that can list their own models. */
export const CLI_MODEL_LISTERS: { agent: string; list: Lister }[] = [
  { agent: "opencode", list: listOpenCodeModels },
  { agent: "agy", list: listAgyModels },
  { agent: "codex", list: listCodexModels },
  { agent: "mcode", list: listMcodeModels },
  { agent: "grok", list: listGrokModels },
];

function values(options: { value: string }[]): string[] {
  return options.map((option) => option.value);
}

async function rowFor(
  agent: string,
  source: "cli" | "static",
  available: boolean | undefined,
  probeError: string | undefined,
  load: Lister,
  smallModels?: string[],
): Promise<SpawnModelRow> {
  if (available !== true) {
    return {
      agent,
      models: [],
      source,
      error: probeError ?? NOTE_MISSING,
    };
  }
  try {
    const models = await load();
    return {
      agent,
      models,
      ...(smallModels ? { smallModels } : {}),
      source,
    };
  } catch (err) {
    return {
      agent,
      models: [],
      source,
      error: err instanceof Error ? err.message : "catalog failed",
    };
  }
}

export async function listSpawnModels(
  agent?: string,
  detect: () => Promise<DetectedAgent[]> = getCachedAgents,
): Promise<SpawnModelList> {
  const detected = await detect();
  const byCommand = new Map(detected.map((entry) => [entry.command, entry]));
  const claude = byCommand.get("claude");
  const rows: SpawnModelRow[] = [
    await rowFor(
      "claude",
      "static",
      claude?.available,
      claude?.probeError,
      async () => values(CLAUDE_MODELS),
      values(CLAUDE_SMALL_MODELS),
    ),
  ];
  for (const spec of CLI_MODEL_LISTERS) {
    const found = byCommand.get(spec.agent);
    rows.push(await rowFor(spec.agent, "cli", found?.available, found?.probeError, spec.list));
  }
  const agents = agent === undefined ? rows : rows.filter((row) => row.agent === agent);
  return { host: "primary", agents };
}
