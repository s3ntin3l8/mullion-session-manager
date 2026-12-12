import type { FastifyInstance } from "fastify";
import { GITHUB_REVIEWER_PROVIDER, resolveOwnBotLogin } from "./github-integration.js";
import { getStoredSettings } from "./settings.js";
import { CODE_SCANNING_AUTHOR } from "./task-merge-human.js";

// GitHub's `author_association` values that imply the author has (at least)
// been granted access to the repo by its owner. Everything else — CONTRIBUTOR,
// FIRST_TIME_CONTRIBUTOR, FIRST_TIMER, MANNEQUIN, NONE — is an outsider: on a
// public repo they can open issues and comment freely, so their text must
// never reach an unattended worker agent unvetted.
const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * Whether text authored by `login` with GitHub association `association` may
 * be ingested as a task / injected into a worker prompt. Fails closed: a
 * missing association is untrusted unless the login is allowlisted (bot
 * accounts never carry OWNER/MEMBER/COLLABORATOR, so they need the allowlist).
 * `trustedLogins` is expected pre-lowercased (see resolveTrustedLogins).
 */
export function isTrustedAuthor(
  association: string | undefined,
  login: string | null | undefined,
  trustedLogins: ReadonlySet<string>,
): boolean {
  if (association !== undefined && TRUSTED_ASSOCIATIONS.has(association)) {
    return true;
  }
  return login != null && trustedLogins.has(login.toLowerCase());
}

/** Union of MULLION_TASK_TRUSTED_LOGINS (env, comma-separated) and
 * settings.taskMaster.trustedLogins, lowercased — GitHub logins are
 * case-insensitive. Resolved fresh per call, like resolveTaskMasterConfig,
 * so a settings change applies on the next sweep/spawn without a restart. */
export function resolveTrustedLogins(app: FastifyInstance): Set<string> {
  const fromEnv = app.config.MULLION_TASK_TRUSTED_LOGINS.split(",");
  const fromSettings = getStoredSettings(app.db).taskMaster.trustedLogins;
  return new Set(
    [...fromEnv, ...fromSettings].map((l) => l.trim().toLowerCase()).filter((l) => l !== ""),
  );
}

/** The author of pull request text, as the GraphQL API describes it. */
export interface PrAuthor {
  author: string | null;
  /** The actor's GraphQL `__typename` (`User`, `Bot`, ...). */
  authorType?: string;
  authorAssociation?: string;
}

/**
 * `isTrustedAuthor` for GraphQL data. GraphQL names a bot without the `[bot]`
 * suffix, so it is added back before the allowlist is consulted: a list entry
 * `foo[bot]` matches only the bot, and `foo` only the user. Any other actor
 * type is trusted by association alone.
 */
export function isTrustedPrAuthor(c: PrAuthor, trustedLogins: ReadonlySet<string>): boolean {
  let login: string | null = null;
  if (c.author !== null && c.authorType === "User") login = c.author;
  if (c.author !== null && c.authorType === "Bot") login = `${c.author}[bot]`;
  return isTrustedAuthor(c.authorAssociation, login, trustedLogins);
}

/**
 * `resolveTrustedLogins` plus the bots Mullion already knows about, none of
 * which carries a trusted association: the configured review bot, GitHub code
 * scanning, and Mullion's own two Apps.
 */
export async function resolveTrustedPrLogins(app: FastifyInstance): Promise<Set<string>> {
  const logins = resolveTrustedLogins(app);
  // Always `<name>[bot]` or empty (settings normalizes it), so never a user.
  const reviewerBot = getStoredSettings(app.db).reviewRelay.reviewerBotLogin;
  const own = [
    await resolveOwnBotLogin(app),
    await resolveOwnBotLogin(app, GITHUB_REVIEWER_PROVIDER),
  ];
  for (const login of [reviewerBot, `${CODE_SCANNING_AUTHOR}[bot]`, ...own]) {
    if (login) logins.add(login.toLowerCase());
  }
  return logins;
}

const MAX_IGNORED_ENTRIES = 500;
const ignoredLogged = new Map<number, string>();

/**
 * Logs the comments a task's PR-comment pass ignored. An ignored comment stays
 * newer than the task's cursor, so this is reached every tick: it logs only
 * when the set changes.
 */
export function logIgnoredPrComments(
  app: FastifyInstance,
  taskId: number,
  ignored: ReadonlyArray<{ author: string | null; createdAt: string }>,
): void {
  if (ignored.length === 0) return;
  const newest = Math.max(...ignored.map((c) => new Date(c.createdAt).getTime()));
  const signature = `${ignored.length}:${newest}`;
  if (ignoredLogged.get(taskId) === signature) return;
  if (!ignoredLogged.has(taskId) && ignoredLogged.size >= MAX_IGNORED_ENTRIES) {
    const oldest = ignoredLogged.keys().next().value;
    if (oldest !== undefined) ignoredLogged.delete(oldest);
  }
  ignoredLogged.set(taskId, signature);
  app.log.warn(
    { taskId, authors: [...new Set(ignored.map((c) => c.author))] },
    "task reconcile: ignoring PR review comments from unverified authors",
  );
}
