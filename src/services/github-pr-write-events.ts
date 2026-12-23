// Tells the PR poller that Mullion itself just changed something on a repo's
// pull requests or workflow runs, so a quiet repo is re-read at once instead of
// at its next slow tick. A module of its own so the request path
// (github-request.ts) needs no reference to the app or the poller.

type Listener = (owner: string, repo: string) => void;

const listeners = new Set<Listener>();

export function onGitHubPrWrite(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyGitHubPrWrite(owner: string, repo: string): void {
  for (const listener of listeners) listener(owner, repo);
}
