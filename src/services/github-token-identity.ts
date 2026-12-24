// Which identity a GitHub token speaks for, so a stored response can be keyed
// by it rather than by the token text: App installation tokens are renewed
// hourly, and the identity has to survive the renewal. github-app.ts registers
// the tokens it mints; any other token (PAT, OAuth) doesn't rotate that way and
// is identified by a keyed digest of itself.

import { createHmac, randomBytes } from "node:crypto";

const MAX_REGISTERED_TOKENS = 1_000;
const registered = new Map<string, string>();
const digestKey = randomBytes(32);

function digest(token: string): string {
  return createHmac("sha256", digestKey).update(token).digest("base64url");
}

export function registerGitHubTokenIdentity(token: string, identity: string): void {
  if (registered.size >= MAX_REGISTERED_TOKENS) {
    const oldest = registered.keys().next().value;
    if (oldest !== undefined) registered.delete(oldest);
  }
  registered.set(digest(token), identity);
}

export function githubTokenIdentity(token: string): string {
  const key = digest(token);
  return registered.get(key) ?? `token:${key}`;
}
