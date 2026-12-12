// The pure half of task-trust.ts: whose GitHub text is trusted. No app, DB or
// GitHub imports, so a prompt formatter can use it (pr-handoff.ts).

/** The login code scanning comments under; GraphQL gives it without `[bot]`. */
export const CODE_SCANNING_AUTHOR = "github-advanced-security";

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
