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
  /** The npm package the CLI's own install docs name. */
  npmPackage?: string;
  /** What the host that owns the CLI runs, in its login shell, without sudo. */
  install: CliInstall;
  update: string;
  /** What a person types in a terminal to sign in. */
  signIn: string;
  /** How to ask for the sign-in state. Absent, or an answer neither pattern
   * matches: unknown, never "signed out". */
  signInState?: { args: string; signedIn: RegExp; signedOut: RegExp };
  /** Why an update is refused while a session of the CLI is open. Absent: an
   * open session was seen to keep working through an update, on Linux
   * (docs/multi-host.md, "Installing and updating a CLI"). */
  openSessionRisk?: string;
  /** The open sessions that carry the risk on Linux. Absent: all of them. */
  linuxRisk?: "in-turn" | "shared-server";
}

interface CliInstall {
  posix: string;
  win32: string;
}

/** npm 12 runs a package's install scripts only when they are allowed by name. */
function fromNpm(pkg: string, scripts = pkg): CliInstall {
  const command = `npm install --global ${pkg}@latest --allow-scripts=${scripts}`;
  return { posix: command, win32: command };
}

function fromScript(url: string): CliInstall {
  return {
    posix: `bash -o pipefail -c 'curl -fsSL ${url}.sh | bash'`,
    win32: `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command 'irm ${url}.ps1 | iex'`,
  };
}

const MCODE_INSTALL = fromNpm("@minimax-ai/code", "@minimax-ai/code,better-sqlite3");

export const AGENT_CLIS = [
  {
    id: "claude-code",
    bin: "claude",
    label: "Claude Code",
    npmPackage: "@anthropic-ai/claude-code",
    install: fromNpm("@anthropic-ai/claude-code"),
    update: "claude update",
    signIn: "claude auth login",
    signInState: {
      args: "auth status",
      signedIn: /"loggedIn":\s*true/,
      signedOut: /"loggedIn":\s*false/,
    },
  },
  {
    id: "codex",
    bin: "codex",
    label: "Codex",
    modelShortFlag: "-m",
    npmPackage: "@openai/codex",
    install: fromNpm("@openai/codex"),
    update: "codex update",
    signIn: "codex login --device-auth",
    signInState: { args: "login status", signedIn: /^Logged in/m, signedOut: /^Not logged in/m },
    openSessionRisk: "the update may restart the background server that open sessions use",
    linuxRisk: "in-turn",
  },
  {
    id: "opencode",
    bin: "opencode",
    label: "opencode",
    npmPackage: "@opencode/cli",
    install: fromNpm("@opencode/cli"),
    update: "opencode upgrade",
    signIn: "opencode auth login",
    signInState: {
      args: "auth list",
      signedIn: /\s(stored|environment)\s*$/m,
      signedOut: /^No authenticated integrations/m,
    },
    openSessionRisk: "the first launch after an update interrupts what open sessions are doing",
    linuxRisk: "shared-server",
  },
  {
    id: "agy",
    bin: "agy",
    label: "Antigravity",
    install: fromScript("https://antigravity.google/cli/install"),
    update: "agy update",
    signIn: "agy login --no-browser",
    signInState: { args: "login --status", signedIn: /^Signed in/m, signedOut: /not signed in/ },
    openSessionRisk: "it is not known whether open sessions keep working through an update",
  },
  {
    id: "mcode",
    bin: "mcode",
    label: "MiniMax Code",
    modelShortFlag: "-m",
    npmPackage: "@minimax-ai/code",
    install: MCODE_INSTALL,
    // `mcode update` asks for confirmation and does nothing without a terminal.
    // npm would add a second copy beside one that did not come from npm.
    update:
      "bash -c 'npm ls --global --depth=0 @minimax-ai/code >/dev/null 2>&1 || " +
      '{ echo "Error: not installed with npm; run mcode update in a terminal"; exit 1; }; ' +
      `${MCODE_INSTALL.posix}'`,
    signIn: "mcode login",
    openSessionRisk: "open sessions fail after an update until they are restarted",
  },
  {
    id: "grok",
    bin: "grok",
    label: "Grok Build",
    modelShortFlag: "-m",
    install: fromScript("https://x.ai/cli/unified/install"),
    update: "grok update",
    signIn: "grok login --device-auth",
    signInState: { args: "whoami", signedIn: /^Logged in/m, signedOut: /^Not logged in/m },
  },
] as const satisfies readonly AgentCli[];

/** Pi has no hook adapter, so it is not in `AGENT_CLIS`. `pi auth check` needs
 * the name of a provider, so its sign-in state is unknown. */
const PI: AgentCli = {
  id: "pi",
  bin: "pi",
  label: "Pi",
  npmPackage: "@earendil-works/pi-coding-agent",
  install: fromNpm("@earendil-works/pi-coding-agent"),
  update: "pi update",
  signIn: "pi",
  openSessionRisk: "open sessions fail after an update until they are restarted",
};

/** Every CLI Mullion detects, installs and updates. */
export const MANAGED_CLIS: readonly AgentCli[] = [...AGENT_CLIS, PI];

/** What the sign-in session runs: `env` keeps the hook adapters, and the flags
 * they add, off a subcommand. */
export const signInSessionCommand = (cli: AgentCli) => `env ${cli.signIn}`;

export function managedCli(bin: string): AgentCli | undefined {
  return MANAGED_CLIS.find((cli) => cli.bin === bin);
}

/** The name that picks Hermes (the external reviewer, #2369) as a review
 * agent, wherever a review agent is named. It is not a CLI, so it is never in
 * `MANAGED_CLIS`: that list drives CLI detection and host placement. */
export const HERMES_REVIEW_AGENT = "hermes";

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

/** The settings section that holds a CLI's models. */
export function modelSettingsKey(cli: ModelFlagCli) {
  return cli === "claude-code" ? "claudeCode" : cli;
}
