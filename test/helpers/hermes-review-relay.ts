// Shared harness for the test/services/hermes-review*.test.ts suites that
// re-open the "hermes review relay" describe: the relay's fixed endpoints and
// the fake fetch that routes each one to a per-test, overridable handler.

export const API = "http://192.168.2.6:8643";
export const PROMPT_URL = "https://raw.githubusercontent.com/acme/.github/HEAD/review.md";
export const TRIAGE_PROMPT_URL = "https://raw.githubusercontent.com/acme/.github/HEAD/triage.md";
export const PR = { owner: "acme", repo: "widgets", prNumber: 7, headSha: "abc1234" };
export const ISSUE = { kind: "issue" as const, owner: "acme", repo: "widgets", number: 7 };

export const accepted = (runId = "run_1") =>
  new Response(JSON.stringify({ run_id: runId, status: "queued" }), { status: 202 });

/** What the Hermes and GitHub endpoints do — a suite's own `let`s, read on every call. */
export interface HermesFetchHandlers {
  health: () => Promise<Response>;
  dispatch: (init: RequestInit) => Promise<Response>;
  runEndpoint: (url: string, init: RequestInit) => Promise<Response>;
  promptResponse: () => Promise<Response>;
  checkRuns: (init?: RequestInit) => Promise<Response>;
  createCheckRun: (init: RequestInit) => Promise<Response>;
}

/** Route one fetch to its handler; an unknown URL is a test bug, so it rejects. */
export function routeHermesFetch(
  url: string,
  init: RequestInit | undefined,
  h: HermesFetchHandlers,
): Promise<Response> {
  if (url === PROMPT_URL) return h.promptResponse();
  if (url === TRIAGE_PROMPT_URL) return h.promptResponse();
  if (url === `${API}/health`) return h.health();
  if (url === `${API}/v1/runs`) return h.dispatch(init ?? {});
  if (url.startsWith(`${API}/v1/runs/`)) return h.runEndpoint(url, init ?? {});
  if (url.includes("/commits/") && url.includes("/check-runs")) return h.checkRuns(init);
  if (url === "https://api.github.com/repos/acme/widgets/check-runs") {
    return h.createCheckRun(init ?? {});
  }
  return Promise.reject(new Error(`unexpected fetch ${url}`));
}
