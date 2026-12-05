import path from "node:path";
import { setGitHubApiBase } from "../services/github-fetch.js";
import { checkForUpdate, resolveReleaseByTag } from "../services/update-checker.js";
import { readEnvFile } from "./layout.js";
import type { LatestReleaseCheck } from "./status.js";

// Issue #2194 — the GitHub lookups `mullion-host` makes, through the same
// update-checker the server uses. The API base honours the install's own
// MULLION_GITHUB_API_URL (operator config, as in plugins/github-api-base.ts).

function configureApiBase(home: string | null): void {
  if (!home) return;
  const base = readEnvFile(path.join(home, ".env")).env.MULLION_GITHUB_API_URL?.trim();
  if (base) setGitHubApiBase(base);
}

export function latestReleaseCheck(home: string | null): LatestReleaseCheck {
  configureApiBase(home);
  return (repo, currentVersion) => checkForUpdate(repo, currentVersion, true, true);
}

export function releaseByTag(home: string | null) {
  configureApiBase(home);
  return (repo: string, version: string) => resolveReleaseByTag(repo, version);
}
