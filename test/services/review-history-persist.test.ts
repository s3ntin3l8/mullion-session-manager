// A repeat under one idempotency key must send the same Hermes body after the
// in-memory history map is gone (#4004).
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { ensureDb, closeDb } from "../../src/db/client.js";
import { integrations } from "../../src/db/schema.js";
import { EncryptionService } from "../../src/services/encryption.js";
import { resetGitHubRateLimitForTests } from "../../src/services/github-fetch.js";
import { GITHUB_PROVIDER } from "../../src/services/github-integration.js";
import { clearHermesKey, setHermesKey } from "../../src/services/hermes-integration.js";
import { dispatchTaskReview } from "../../src/services/hermes-task-review.js";
import { resetReviewHistoryCache } from "../../src/services/review-history.js";
import { applySettingsPatch } from "../../src/services/settings.js";

const API = "http://192.168.2.6:8643";

describe("sent review history survives a cleared cache", () => {
  let app: FastifyInstance;

  beforeAll(() => {
    const db = ensureDb();
    app = {
      db,
      encryption: new EncryptionService({ key: "" }),
      log: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn(), level: "info" },
      config: { MULLION_TASK_TRUSTED_LOGINS: "" },
    } as unknown as FastifyInstance;
    app.db
      .insert(integrations)
      .values({
        provider: GITHUB_PROVIDER,
        authTokenEnc: app.encryption.encryptString("gh-token"),
        tokenType: "pat",
        login: "maintainer",
        connectedAt: new Date(),
      })
      .run();
  });

  afterAll(() => {
    closeDb();
  });

  beforeEach(() => {
    resetReviewHistoryCache();
    resetGitHubRateLimitForTests();
    applySettingsPatch(app, {
      reviewRelay: { provider: "none", apiUrl: API, model: "", modelProvider: "" },
    });
    setHermesKey(app, "sekret-key"); // pragma: allowlist secret
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearHermesKey(app);
  });

  it("sends the same request body after the cache is cleared and the PR comments change", async () => {
    let comment = "FIRST-COMMENT-ALPHA";
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u === `${API}/health`) return new Response("ok", { status: 200 });
      if (u === `${API}/v1/runs`) {
        return new Response(JSON.stringify({ run_id: "run_1", status: "queued" }), { status: 202 });
      }
      if (u === "https://api.github.com/graphql") {
        const { query } = JSON.parse(String(init?.body)) as { query: string };
        return new Response(JSON.stringify({ data: graphqlData(query, comment) }), {
          status: 200,
        });
      }
      throw new Error(`unexpected fetch ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const round = {
      taskId: 5,
      round: 2,
      rearms: 0,
      enteredAt: 51,
      target: { owner: "Acme", repo: "Widgets", prNumber: 7, headSha: "h1", baseSha: "b0" },
      prompt: "P",
    };
    await dispatchTaskReview(app, round);
    const first = runBodies(fetchMock);
    expect(first).toHaveLength(1);
    expect(first[0].body).toContain("FIRST-COMMENT-ALPHA");

    resetReviewHistoryCache();
    comment = "SECOND-COMMENT-BETA";
    await dispatchTaskReview(app, round);
    const second = runBodies(fetchMock);
    expect(second).toHaveLength(2);
    expect(second[1].body).toBe(first[0].body);
    expect(second[1].key).toBe(first[0].key);
    expect(second[1].body).not.toContain("SECOND-COMMENT-BETA");

    await dispatchTaskReview(app, { ...round, enteredAt: 52 });
    const third = runBodies(fetchMock);
    expect(third[2].key).not.toBe(first[0].key);
    expect(third[2].body).toContain("SECOND-COMMENT-BETA");
    expect(third[2].body).not.toBe(first[0].body);
  });
});

function runBodies(fetchMock: ReturnType<typeof vi.fn>): { body: string; key: string }[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith("/v1/runs"))
    .map(([, init]) => {
      const request = init as RequestInit;
      const headers = request.headers as Record<string, string>;
      return { body: String(request.body), key: headers["Idempotency-Key"] };
    });
}

function graphqlData(query: string, comment: string): unknown {
  if (query.includes("reviewThreads")) {
    return {
      viewer: { login: "maintainer" },
      repository: {
        pullRequest: {
          reviewThreads: {
            totalCount: 0,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          },
        },
      },
    };
  }
  const field = query.includes("reviews(") ? "reviews" : "comments";
  const nodes =
    field === "comments"
      ? [
          {
            author: { login: "maintainer", __typename: "User" },
            authorAssociation: "OWNER",
            body: comment,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ]
      : [];
  return {
    repository: {
      pullRequest: {
        [field]: {
          pageInfo: { hasPreviousPage: false, startCursor: null },
          nodes,
        },
      },
    },
  };
}
