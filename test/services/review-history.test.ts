// The review history Mullion inlines for a new-session reviewer.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";

const gql = vi.fn();
const threads = vi.fn();
const token = vi.fn();
const botLogin = vi.fn();
vi.mock("../../src/services/github-graphql.js", () => ({ githubGraphQL: gql }));
vi.mock("../../src/services/github-review-threads.js", () => ({
  fetchPullRequestReviewThreads: threads,
}));
vi.mock("../../src/services/github-integration.js", () => ({
  resolveGitHubToken: token,
  resolveOwnBotLogin: vi.fn(async (_app, provider?: string) =>
    provider ? "mullion-reviewer[bot]" : null,
  ),
  GITHUB_REVIEWER_PROVIDER: "github-reviewer",
}));
vi.mock("../../src/services/settings.js", () => ({
  getStoredSettings: () => ({
    reviewRelay: { reviewerBotLogin: botLogin() },
    taskMaster: { trustedLogins: [] },
  }),
}));

const { loadReviewHistory, resetReviewHistoryCache, MAX_HISTORY_CHARS, HISTORY_UNAVAILABLE } =
  await import("../../src/services/review-history.js");
const { buildRelayTargetLines } = await import("../../src/services/hermes-target-lines.js");

const app = {
  config: { MULLION_TASK_TRUSTED_LOGINS: "" },
  log: { warn: vi.fn() },
} as unknown as FastifyInstance;

type Who = [login: string, type: string, association: string];
const owner: Who = ["maintainer", "User", "OWNER"];
const outsider: Who = ["random-outsider", "User", "NONE"];
const reviewBot: Who = ["review-bot", "Bot", "NONE"];
const ownApp: Who = ["mullion-reviewer", "Bot", "NONE"];

const node = ([login, type, association]: Who, body: string, createdAt = "2026-01-01") => ({
  author: { login, __typename: type },
  authorAssociation: association,
  body,
  createdAt,
  state: "COMMENTED",
});

/** Answers the reviews query with `reviews`, the comments query with `comments`. */
function answer(reviews: unknown[], comments: unknown[] = [], more = false) {
  gql.mockImplementation(async (_token: string, query: string) => {
    const field = query.includes("reviews(") ? "reviews" : "comments";
    return {
      repository: {
        pullRequest: {
          [field]: {
            pageInfo: { hasPreviousPage: more, startCursor: "c" },
            nodes: field === "reviews" ? reviews : comments,
          },
        },
      },
    };
  });
}

const load = (key = "k") => loadReviewHistory(app, "o", "r", 1, key);

beforeEach(() => {
  resetReviewHistoryCache();
  gql.mockReset();
  token.mockReset().mockResolvedValue("tok");
  botLogin.mockReset().mockReturnValue("review-bot[bot]");
  threads.mockReset().mockResolvedValue({ viewerLogin: null, threads: [], truncated: false });
});

describe("loadReviewHistory", () => {
  it("keeps trusted authors and the review bot, and counts the rest", async () => {
    answer(
      [node(reviewBot, "BOT-FINDING"), node(ownApp, "OWN-APP-FINDING")],
      [node(owner, "OWNER-NOTE"), node(outsider, "OUTSIDER-TEXT")],
    );
    threads.mockResolvedValue({
      viewerLogin: null,
      truncated: false,
      threads: [
        {
          id: "T",
          isResolved: false,
          comments: [outsider, owner].map(([author, authorType, authorAssociation]) => ({
            author,
            authorType,
            authorAssociation,
            body: `thread by ${author}`,
            createdAt: "2026-01-02",
            path: "src/x.ts",
            line: 3,
          })),
        },
      ],
    });

    const text = await load();

    expect(text).toContain("BOT-FINDING");
    expect(text).toContain("OWN-APP-FINDING");
    expect(text).toContain("OWNER-NOTE");
    expect(text).toContain("Review thread on src/x.ts:3 (unresolved)");
    expect(text).toContain("thread by maintainer");
    expect(text).not.toContain("OUTSIDER-TEXT");
    expect(text).not.toContain("thread by random-outsider");
    expect(text).toContain("2 from unverified authors omitted");
    expect(text).not.toContain("INCOMPLETE");
  });

  it("says when bot reviews may be missing because no review bot is configured", async () => {
    botLogin.mockReturnValue("");
    answer([node(reviewBot, "BOT-FINDING")]);

    const text = await load();

    expect(text).not.toContain("BOT-FINDING");
    expect(text).toContain("no review bot login is configured");
  });

  it("drops the oldest entries to stay within the size bound", async () => {
    const big = (i: number) =>
      node(owner, `entry-${i} ${"x".repeat(1900)}`, `2026-01-${String(i + 10)}`);
    answer(
      [],
      Array.from({ length: 15 }, (_, i) => big(i)),
    );

    const text = await load();

    expect(text.length).toBeLessThan(MAX_HISTORY_CHARS + 1000);
    expect(text).toContain("entry-14 ");
    expect(text).not.toContain("entry-0 ");
    expect(text).toContain("older entries left out");
  });

  it("keeps a long thread's opening comment and newest replies", async () => {
    answer([]);
    threads.mockResolvedValue({
      viewerLogin: null,
      truncated: false,
      threads: [
        {
          id: "T",
          isResolved: false,
          comments: Array.from({ length: 12 }, (_, i) => ({
            author: "maintainer",
            authorType: "User",
            authorAssociation: "OWNER",
            body: `reply-${i} ${"x".repeat(1900)}`,
            createdAt: "2026-01-02",
            path: "src/x.ts",
            line: 3,
          })),
        },
      ],
    });

    const text = await load();

    expect(text).toContain("reply-0 ");
    expect(text).toContain("reply-11 ");
    expect(text).not.toContain("reply-1 ");
    expect(text).toContain("earlier replies left out");
  });

  it("repeats an unavailable history for the same dispatch key", async () => {
    gql.mockRejectedValueOnce(new Error("boom"));
    await load("same");
    answer([], [node(owner, "later")]);

    expect(await load("same")).toBe(HISTORY_UNAVAILABLE);
  });

  it("says it is incomplete when there was more than could be read", async () => {
    answer([], [node(owner, "note")], true);

    expect(await load()).toContain("INCOMPLETE");
  });

  it.each([
    ["the read fails", () => gql.mockRejectedValue(new Error("boom"))],
    ["there is no token", () => token.mockResolvedValue(null)],
  ])("says it could not be read when %s", async (_name, arrange) => {
    arrange();

    expect(await load()).toBe(HISTORY_UNAVAILABLE);
  });

  it("repeats the same text for the same dispatch key", async () => {
    answer([], [node(owner, "first")]);
    const first = await load("same");
    answer([], [node(owner, "second")]);

    expect(await load("same")).toBe(first);
    expect(await load("other")).toContain("second");
  });
});

describe("buildRelayTargetLines history", () => {
  const range = { headSha: "head", baseSha: "base", freshSession: true };

  it("inlines the history for a new session and does not send the reviewer to gh", () => {
    const text = buildRelayTargetLines("pull_request", "o", "r", 1, { ...range, history: "HIST" });

    expect(text).toContain("do not fetch comments yourself");
    expect(text).toContain("HIST");
    expect(text).not.toContain("(gh)");
  });

  it("says so when there is no history to give", () => {
    expect(buildRelayTargetLines("pull_request", "o", "r", 1, range)).toContain(
      "could not be read",
    );
  });
});
