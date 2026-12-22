import { githubRequest } from "./github-request.js";

/** What closing-aware callers need from an issue: its numeric id (the
 * dependency API takes that, not the number), whether it is open, and how it was
 * closed (`completed` vs `not_planned`/`duplicate`). */
export interface IssueClosure {
  id: number;
  state: "open" | "closed";
  /** GitHub's `state_reason`; null while open (and for an older closed issue). */
  stateReason: string | null;
  isPullRequest: boolean;
}

/** One request answering "does this issue exist, is it open, and how did it close". */
export async function getIssueClosure(
  token: string,
  owner: string,
  repo: string,
  issueNumber: number,
): Promise<IssueClosure> {
  const r = await githubRequest<{
    id: number;
    state: "open" | "closed";
    state_reason?: string | null;
    pull_request?: unknown;
  }>(token, owner, repo, "GET", `/issues/${issueNumber}`);
  return {
    id: r.id,
    state: r.state,
    stateReason: r.state_reason ?? null,
    isPullRequest: r.pull_request != null,
  };
}

/** Marks `issueNumber` as blocked by the issue with numeric id `blockerIssueId`. */
export async function addIssueBlockedBy(
  token: string,
  owner: string,
  repo: string,
  issueNumber: number,
  blockerIssueId: number,
): Promise<void> {
  await githubRequest(
    token,
    owner,
    repo,
    "POST",
    `/issues/${issueNumber}/dependencies/blocked_by`,
    {
      issue_id: blockerIssueId,
    },
  );
}
