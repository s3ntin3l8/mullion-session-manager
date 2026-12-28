// Whose PR review comments may reach a Task Master worker (task-trust.ts).
// The task-trust unit cases live in task-trust.test.ts; these pin what the
// reconciler does with the answer.
import { describe, it, expect, vi } from "vitest";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks as m,
  setupReconcilerTestLifecycle,
  getTask,
  openApp,
  setTask,
  createAutoApproveCandidate,
  mockPr,
  ciRun,
} from "../helpers/task-reconciler-harness.js";

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => h.mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
setupReconcilerTestLifecycle("task-reconciler-pr-comment-trust");

const { collectedNits } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const { DEFAULT_SETTINGS } = await import("../../src/services/settings.js");

const UNTRUSTED_TEXT = "UNTRUSTED-TEXT-MARKER";
const TRUSTED_TEXT = "TRUSTED-TEXT-MARKER";

type Kind = [author: string, authorType: string, authorAssociation: string | undefined];
const outsider: Kind = ["random-outsider", "User", "NONE"];
const maintainer: Kind = ["maintainer", "User", "OWNER"];

function comment(
  [author, authorType, authorAssociation]: Kind,
  body: string,
  reviewState = "COMMENTED",
  createdAt = "2026-08-20T10:00:00Z",
) {
  return {
    id: `t-${author}-${createdAt}`,
    isResolved: false,
    comments: [
      {
        author,
        authorType,
        authorAssociation,
        createdAt,
        path: "src/x.ts",
        line: 1,
        body,
        reviewState,
      },
    ],
  };
}

// Runs one tick on a reviewing, currently approved task whose PR carries `threads`.
async function tick(
  threads: ReturnType<typeof comment>[],
  task: Record<string, unknown> = {},
  reviewerBotLogin?: string,
  truncated = false,
) {
  m.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  m.mockResolveGitHubToken.mockResolvedValue("tok");
  m.mockGetPullRequestByNumber.mockResolvedValue(mockPr({}));
  m.mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
  m.mockResolveMullionReviewLogins.mockResolvedValue(new Set(["mullion-bot"]));
  m.mockFetchPullRequestReviewThreads.mockResolvedValue({
    viewerLogin: "mullion-bot",
    truncated,
    threads,
  });
  const app = await openApp();
  const nameReviewBot = (login: string) =>
    app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { reviewRelay: { reviewerBotLogin: login } },
    });
  if (reviewerBotLogin !== undefined) await nameReviewBot(reviewerBotLogin);
  const c = await createAutoApproveCandidate(app, { worktreePath: "/tmp", agentCommand: "claude" });
  const worker = await app.inject({
    method: "POST",
    url: "/api/sessions",
    payload: { projectId: c.projectId, command: "bash" },
  });
  await setTask(app, c.taskId, { sessionId: worker.json().id, ...task });
  m.mockReseedTaskIfSessionExited.mockReset().mockResolvedValue(true);
  try {
    await reconcileTasks(app);
  } finally {
    // The settings row outlives a test.
    if (reviewerBotLogin !== undefined) {
      await nameReviewBot(DEFAULT_SETTINGS.reviewRelay.reviewerBotLogin);
    }
  }
  const row = await getTask(app, c.taskId);
  const calls = m.mockReseedTaskIfSessionExited.mock.calls;
  return { app, row, returned: calls.length > 0, prompt: String(calls.at(-1)?.[3] ?? "") };
}

describe("PR review comment trust", () => {
  it.each(["COMMENTED", "APPROVED"])(
    "ignores an unverified author's %s comment: no round, no carried approval, no cursor",
    async (state) => {
      const { row, returned } = await tick([comment(outsider, UNTRUSTED_TEXT, state)]);
      expect(returned).toBe(false);
      expect(row.autoReturnRounds).toBe(0);
      expect(row.lastPrReviewCommentAt).toBeNull();
      expect(row.approvalCarriedAt).toBeNull();
      expect(row.lastAutoReturnReason).toBeNull();
    },
  );

  it("starts no round and keeps the cursor when not every comment was read", async () => {
    const { row, returned } = await tick([comment(maintainer, TRUSTED_TEXT)], {}, undefined, true);
    expect(returned).toBe(false);
    expect(row.lastPrReviewCommentAt).toBeNull();
    expect(row.needsHumanReason).toBe("review-comments-incomplete");
  });

  it("treats a comment with no association as unverified", async () => {
    const { returned } = await tick([comment(["someone", "User", undefined], UNTRUSTED_TEXT)]);
    expect(returned).toBe(false);
  });

  it("does not announce the round cap for an unverified author's comment", async () => {
    const { row } = await tick([comment(outsider, UNTRUSTED_TEXT)], { autoReturnRounds: 1000 });
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
    expect(row.needsHumanReason).toBeNull();
  });

  it("returns only the trusted comments, and leaves the cursor at the newest of them", async () => {
    const { row, prompt } = await tick([
      comment(maintainer, TRUSTED_TEXT, "APPROVED"),
      comment(outsider, UNTRUSTED_TEXT, "COMMENTED", "2026-08-21T10:00:00Z"),
    ]);
    // Every trusted comment is an approval, so this stays a suggestions round.
    expect(row.lastAutoReturnReason).toBe("suggestions");
    expect(prompt).toContain(TRUSTED_TEXT);
    expect(prompt).not.toContain(UNTRUSTED_TEXT);
    expect(row.lastPrReviewCommentAt?.toISOString()).toBe("2026-08-20T10:00:00.000Z");
  });

  const approving = (bodies: string[]) =>
    bodies.map((body, i) => comment(maintainer, body, "APPROVED", `2026-08-20T10:0${i}:00Z`));
  const suggestions = ["[suggestion · test] cover x", "[suggestion] rename x"];

  it("collects suggestion comments from an approving review and starts no round", async () => {
    const { app, row, returned } = await tick(approving(suggestions));
    expect(returned).toBe(false);
    expect(row.lastAutoReturnReason).toBeNull();
    expect(row.lastPrReviewCommentAt?.toISOString()).toBe("2026-08-20T10:01:00.000Z");
    expect(row.reviewFindings).toContain("2 suggestion(s) collected");
    expect(
      app.db.select().from(collectedNits).where(eq(collectedNits.taskId, row.id)).all(),
    ).toMatchObject(
      ["test", "other"].map((kind, i) => ({ file: "src/x.ts", kind, text: suggestions[i] })),
    );
  });

  it("sends the task back when one comment of that review is untagged", async () => {
    const { app, returned, prompt, row } = await tick(approving([...suggestions, TRUSTED_TEXT]));
    expect(returned).toBe(true);
    expect(prompt).toContain(TRUSTED_TEXT);
    expect(
      app.db.select().from(collectedNits).where(eq(collectedNits.taskId, row.id)).all(),
    ).toEqual([]);
  });

  it.each<[string, Kind]>([
    ["the configured review bot", ["s3ntin3l8-hermes", "Bot", "CONTRIBUTOR"]],
    ["code scanning", ["github-advanced-security", "Bot", "NONE"]],
  ])("trusts %s by default", async (_name, kind) => {
    const { prompt } = await tick([comment(kind, TRUSTED_TEXT)]);
    expect(prompt).toContain(TRUSTED_TEXT);
  });

  it.each(["s3ntin3l8-hermes", "github-advanced-security"])(
    "does not let a user account pass as the bot %s",
    async (login) => {
      const { returned } = await tick([comment([login, "User", "NONE"], UNTRUSTED_TEXT)]);
      expect(returned).toBe(false);
    },
  );

  it("tells the worker when a returned thread had comments withheld", async () => {
    const thread = comment(outsider, UNTRUSTED_TEXT);
    thread.comments.push(...comment(maintainer, TRUSTED_TEXT).comments);
    const { prompt } = await tick([thread]);
    expect(prompt).toContain(TRUSTED_TEXT);
    expect(prompt).not.toContain(UNTRUSTED_TEXT);
    expect(prompt).toContain("which are withheld");
  });

  it.each([
    [undefined, false],
    ["other-reviewer", true],
  ])("trusts the review bot the settings name (%s)", async (reviewerBotLogin, expected) => {
    const bot: Kind = ["other-reviewer", "Bot", "NONE"];
    const { returned } = await tick([comment(bot, TRUSTED_TEXT)], {}, reviewerBotLogin);
    expect(returned).toBe(expected);
  });

  it("says so too when the withheld comment is older than the cursor", async () => {
    const thread = comment(outsider, UNTRUSTED_TEXT);
    thread.comments.push(
      ...comment(maintainer, TRUSTED_TEXT, "COMMENTED", "2026-08-22T10:00:00Z").comments,
    );
    const { prompt } = await tick([thread], {
      lastPrReviewCommentAt: new Date("2026-08-21T00:00:00Z"),
    });
    expect(prompt).toContain("which are withheld");
    expect(prompt).not.toContain(UNTRUSTED_TEXT);
  });

  it("does not count Mullion's own post in a thread as withheld", async () => {
    const thread = comment(["mullion-bot", "Bot", "NONE"], "own finding");
    thread.comments.push(...comment(maintainer, TRUSTED_TEXT).comments);
    const { prompt } = await tick([thread]);
    expect(prompt).toContain(TRUSTED_TEXT);
    expect(prompt).not.toContain("which are withheld");
  });
});
