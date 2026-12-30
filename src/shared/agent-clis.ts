// The agent CLIs Mullion has a hook adapter for: the one list that ids, names
// and model flags derive from, in both workspaces. What only one consumer needs
// (hooks, logos, skill folders) stays with that consumer.

export interface AgentCli {
  /** The adapter's name; also the id in skills, bundle sync and the forwarder. */
  id: string;
  /** The binary: the `KNOWN_AGENTS` entry that settings and tasks store. */
  bin: string;
  label: string;
  /** The CLI's alias for `--model`, when it has one. */
  modelShortFlag?: string;
  /** The npm package the CLI's own install docs name. Absent: no known latest version. */
  npmPackage?: string;
}

export const AGENT_CLIS = [
  {
    id: "claude-code",
    bin: "claude",
    label: "Claude Code",
    npmPackage: "@anthropic-ai/claude-code",
  },
  { id: "codex", bin: "codex", label: "Codex", modelShortFlag: "-m", npmPackage: "@openai/codex" },
  { id: "opencode", bin: "opencode", label: "opencode", npmPackage: "@opencode/cli" },
  { id: "agy", bin: "agy", label: "Antigravity" },
  {
    id: "mcode",
    bin: "mcode",
    label: "MiniMax Code",
    modelShortFlag: "-m",
    npmPackage: "@minimax-ai/code",
  },
  { id: "grok", bin: "grok", label: "Grok Build", modelShortFlag: "-m" },
] as const satisfies readonly AgentCli[];

export type AgentCliId = (typeof AGENT_CLIS)[number]["id"];

/** The CLIs whose model goes on the command line. opencode reads its own from
 * its config, and stores its settings in a shape of its own. */
export type ModelFlagCli = Exclude<AgentCliId, "opencode">;

export const AGENT_CLI_IDS: readonly AgentCliId[] = AGENT_CLIS.map((cli) => cli.id);

export function agentCli(id: AgentCliId | undefined): AgentCli | undefined {
  return AGENT_CLIS.find((cli) => cli.id === id);
}

/** Does the command name its program by path (`/opt/x/claude`)? A host's CLI
 * list says what is on its PATH, so it says nothing about such a program. */
export function commandHasPath(command: string): boolean {
  return /^\s*\S*\//.test(command);
}

/** npm package per binary. `pi` has no hook adapter, so it is not in the table above. */
export const NPM_PACKAGES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    AGENT_CLIS.flatMap((cli: AgentCli) => (cli.npmPackage ? [[cli.bin, cli.npmPackage]] : [])),
  ),
  pi: "@earendil-works/pi-coding-agent",
};

/** The settings section that holds a CLI's models. */
export function modelSettingsKey(cli: ModelFlagCli) {
  return cli === "claude-code" ? "claudeCode" : cli;
}
