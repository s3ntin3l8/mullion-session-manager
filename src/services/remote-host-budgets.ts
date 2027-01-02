/**
 * Request budgets shared by more than one RemoteHostClient facet (#4328).
 */

/** A write the agent does in memory or on one local file, with no subprocess:
 * the only wait is a busy agent's event loop, well past the 5 s read default. */
export const AGENT_QUICK_WRITE_TIMEOUT_MS = 15_000;

/** A write the agent does on its filesystem with no limit of its own (a
 * recursive delete, `git add -A` after a bulk write, a bundle reinstall). */
export const AGENT_FILESYSTEM_WRITE_TIMEOUT_MS = 60_000;

/** The limit of a CLI's install or update command on its host (cli-change.ts). */
export const CLI_CHANGE_TIMEOUT_MS = 10 * 60_000;
