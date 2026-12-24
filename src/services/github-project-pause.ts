// Lets a sweep over several repositories skip the ones whose GitHub credential
// is paused, before it spends a retry attempt or one of its per-pass slots on
// them. The pause itself is enforced on every request (github-fetch.ts); this
// only decides what a sweep bothers to start.

import type { FastifyInstance } from "fastify";
import {
  GitHubRateLimitError,
  githubRateLimitedUntil,
  isGitHubRateLimited,
} from "./github-fetch.js";
import { resolveGitHubToken } from "./github-integration.js";
import { resolveRepoRef } from "./host-git.js";

export async function isProjectGitHubPaused(
  app: FastifyInstance,
  project: { cwd: string; hostId: string },
  // The scope the sweep is about to use. A "write" mint can fall back to the
  // shared token where a "read" one does not, which has a different pause.
  scope: "read" | "write" = "write",
): Promise<boolean> {
  // The usual case, at no cost: nothing is paused, so nothing needs resolving.
  if (githubRateLimitedUntil() === null) return false;
  try {
    const repo = await resolveRepoRef(app, project);
    const token = repo ? await resolveGitHubToken(app, repo, scope) : null;
    return token !== null && isGitHubRateLimited(token);
  } catch (err) {
    // No token could be minted because the App itself is paused. Any other
    // failure is for the request to meet and report.
    return err instanceof GitHubRateLimitError;
  }
}
