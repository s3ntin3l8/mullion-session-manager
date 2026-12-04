// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { PrDetailView } from "./PrDetailView.js";
import { PR, stub, stubReview, summaryOf } from "./prDetailTestKit.js";
import userEvent from "@testing-library/user-event";
import { __resetGithubCacheForTests } from "../store/githubCacheReset.js";
import { jsonResponse } from "../test/jsonResponse.js";
import { useDashboardStore } from "../store/index.js";
import type { ReviewSummary } from "../api/types.js";
import { makeProject, makeSession, makeTask, makePr } from "../test/fixtures.js";

// The detail layout of epic #2922 (option B): state blocks are cards, long lists
// are rule sections, and the view root owns the shared inset. The
// status-first layout suite (epic #1965, B4) below moved here from
// PrDetailView.test.tsx (#3699).
describe("PrDetailView layout", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("boxes the description as a card and keeps Changes a rule section", async () => {
    stub(PR);
    const { container } = render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
    const description = await screen.findByRole("button", { name: /^Description/ });
    expect(container.querySelector(".pr-detail")).toHaveClass("sb-detail");
    expect(description.closest("section")).toHaveClass("sb-sec--card");
    expect(screen.getByRole("button", { name: /^Changes/ }).closest("section")).not.toHaveClass(
      "sb-sec--card",
    );
  });
});

describe("PrDetailView", () => {
  afterEach(() => vi.unstubAllGlobals());

  describe("status-first layout (epic #1965, B4)", () => {
    const latest = (over: Partial<ReviewSummary["latest"][number]> = {}) => ({
      author: "hermes[bot]",
      isBot: true,
      state: "COMMENTED",
      body: "Looks right overall.",
      submittedAt: "2026-01-02T00:00:00Z",
      reviewedSha: "abc1234",
      stale: false,
      ...over,
    });

    it("puts the PR's own open-on-GitHub icon in the header", async () => {
      stub(PR);
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const link = await screen.findByRole("link", { name: "Open PR #12 on GitHub" });
      expect(link).toHaveAttribute("href", "https://github.com/a/b/pull/12");
    });

    it("pins the latest review under Status, marks it pinned above in the timeline", async () => {
      stub({
        ...PR,
        reviews: [
          {
            author: "hermes[bot]",
            state: "COMMENTED",
            bodyHtml: "<p>Looks right overall.</p>",
            createdAt: "2026-01-02T00:00:00Z",
          },
        ],
        reviewSummary: summaryOf({ unresolvedThreads: 2, latest: [latest()] }),
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const pin = await screen.findByRole("region", { name: "Latest review by hermes[bot]" });
      expect(pin).toHaveTextContent("Looks right overall.");
      expect(pin).toHaveTextContent("Commented");
      expect(pin).toHaveTextContent("2 unresolved");
      expect(pin.textContent).not.toMatch(/stale/);
      // Not repeated as a full card in the conversation.
      expect(screen.getByText("pinned above")).toBeInTheDocument();
      expect(screen.getAllByText("Looks right overall.")).toHaveLength(1);
    });

    it("marks a review stale once the head moved past the commit it reviewed", async () => {
      stub({
        ...PR,
        commits: [
          { oid: "abc1234ffff", headline: "a", author: null, committedDate: "t" },
          { oid: "def", headline: "b", author: null, committedDate: "t" },
          { oid: "ghi", headline: "c", author: null, committedDate: "t" },
        ],
        reviewSummary: summaryOf({ latest: [latest({ stale: true })] }),
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const pin = await screen.findByRole("region", { name: /Latest review/ });
      expect(pin).toHaveTextContent("stale · on abc1234, head +2");
    });

    it("says stale without a distance when the reviewed commit is unknown", async () => {
      stub({
        ...PR,
        reviewSummary: summaryOf({ latest: [latest({ stale: true, reviewedSha: "" })] }),
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const pin = await screen.findByRole("region", { name: /Latest review/ });
      expect(pin).toHaveTextContent("stale");
      expect(pin.textContent).not.toMatch(/head \+/);
    });

    it("renders the pinned review's Markdown as prose when its timeline review has HTML", async () => {
      stub({
        ...PR,
        reviews: [
          {
            author: "hermes[bot]",
            state: "COMMENTED",
            bodyHtml: "<h2>Review</h2><p><strong>Verdict:</strong> APPROVE</p>",
            createdAt: "2026-01-02T00:00:00Z",
          },
        ],
        reviewSummary: summaryOf({
          latest: [latest({ body: "## Review\n**Verdict:** APPROVE" })],
        }),
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const pin = await screen.findByRole("region", { name: /Latest review/ });
      expect(pin.querySelector(".pr-pin-body h2")).toHaveTextContent("Review");
      expect(pin.querySelector(".pr-pin-body strong")).toHaveTextContent("Verdict:");
      expect(pin).not.toHaveTextContent("## Review");
    });

    it("clamps rendered review HTML and offers Read more", async () => {
      stub({
        ...PR,
        reviews: [
          {
            author: "hermes[bot]",
            state: "COMMENTED",
            bodyHtml: "<p>short html</p>",
            createdAt: "2026-01-02T00:00:00Z",
          },
        ],
        reviewSummary: summaryOf({ latest: [latest({ body: "short html" })] }),
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const pin = await screen.findByRole("region", { name: /Latest review/ });
      expect(pin.querySelector(".pr-pin-body--html.pr-pin-body--clamp")).not.toBeNull();
      await userEvent.click(within(pin).getByRole("button", { name: "Read more" }));
      expect(pin.querySelector(".pr-pin-body--html.pr-pin-body--clamp")).toBeNull();
    });

    it("keeps the pinned body when the timeline review is an older round by the same author", async () => {
      stub({
        ...PR,
        reviews: [
          {
            author: "hermes[bot]",
            state: "COMMENTED",
            bodyHtml: "<p>OLD round</p>",
            createdAt: "2025-12-01T00:00:00Z",
          },
        ],
        reviewSummary: summaryOf({ latest: [latest({ body: "NEW round" })] }),
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const pin = await screen.findByRole("region", { name: /Latest review/ });
      expect(pin.querySelector(".pr-pin-body")).toHaveTextContent("NEW round");
      expect(pin).not.toHaveTextContent("OLD round");
      // The older round is not the pinned review, so it is not marked as such.
      expect(screen.queryByText("pinned above")).toBeNull();
    });

    it("falls back to the plain body when no timeline review matches the pinned one", async () => {
      stub({
        ...PR,
        reviews: [],
        reviewSummary: summaryOf({ latest: [latest({ body: "plain text body" })] }),
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const pin = await screen.findByRole("region", { name: /Latest review/ });
      expect(pin.querySelector(".pr-pin-body")).toHaveTextContent("plain text body");
      expect(pin.querySelector(".pr-pin-body h2")).toBeNull();
    });

    it("clamps a long review body and expands it", async () => {
      const body = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
      stub({ ...PR, reviewSummary: summaryOf({ latest: [latest({ body })] }) });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const pin = await screen.findByRole("region", { name: /Latest review/ });
      expect(pin.querySelector(".pr-pin-body--clamp")).not.toBeNull();
      await userEvent.click(within(pin).getByRole("button", { name: "Read more" }));
      expect(pin.querySelector(".pr-pin-body--clamp")).toBeNull();
      await userEvent.click(within(pin).getByRole("button", { name: "Show less" }));
      expect(pin.querySelector(".pr-pin-body--clamp")).not.toBeNull();
    });

    it("pins the relay's landed review when the summary carries none yet", async () => {
      vi.stubGlobal(
        "fetch",
        stubReview({
          state: "landed",
          verdict: "CHANGES_REQUESTED",
          author: "hermes[bot]",
          body: "Please fix the retry loop.",
        }),
      );
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const pin = await screen.findByRole("region", { name: "Latest review by hermes[bot]" });
      expect(pin).toHaveTextContent("Changes requested");
      expect(pin).toHaveTextContent("Please fix the retry loop.");
    });

    it("re-reviews and hands off from the pinned card", async () => {
      stub({ ...PR, reviewSummary: summaryOf({ latest: [latest()] }) }, (url) =>
        url.endsWith("/re-review")
          ? jsonResponse(200, { status: "dispatched", runId: "r", replayed: false })
          : null,
      );
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const pin = await screen.findByRole("region", { name: /Latest review/ });
      await userEvent.click(within(pin).getByRole("button", { name: "Re-review" }));
      expect(await screen.findByText("Re-review requested")).toBeInTheDocument();
      expect(within(pin).getByRole("button", { name: "Hand off comments" })).toBeInTheDocument();
    });

    it("stops a running relay review from the pinned card and the Mullion card", async () => {
      const stopped = vi.fn();
      stub({ ...PR, reviewSummary: summaryOf({ latest: [latest()] }) }, (url, init) => {
        if (url.endsWith("/api/reviews/run_9/stop") && init?.method === "POST") {
          stopped();
          return jsonResponse(200, { runId: "run_9", status: "stopped" });
        }
        return null;
      });
      useDashboardStore.setState({
        prsByProject: {
          1: {
            prs: [
              makePr({
                number: 12,
                title: "Add thing",
                htmlUrl: "u",
                author: "me",
                headSha: "abc",
                headBranch: "feat-thing",
                baseBranch: "main",
                ciStatus: "success",
                actionsRuns: [],
                relayReview: { state: "requested", runId: "run_9", status: "running" },
              }),
            ],
            prSummary: { total: 1, pass: 1, fail: 0, pending: 0, unknown: 0 },
          },
        },
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const mullion = await screen.findByRole("region", { name: "Mullion" });
      expect(mullion).toHaveTextContent("review run · running");
      expect(within(mullion).getByRole("button", { name: "Stop" })).toBeInTheDocument();
      const pin = screen.getByRole("region", { name: /Latest review/ });
      await userEvent.click(within(pin).getByRole("button", { name: "Stop review" }));
      await waitFor(() => expect(stopped).toHaveBeenCalled());
      expect(await screen.findByText("Review stopped")).toBeInTheDocument();
      useDashboardStore.setState({ prsByProject: {} });
    });

    it("starts the PR's preview from the Mullion card, and re-asks for a known one (#2018)", async () => {
      const fetchMock = stub(PR, (url, init) =>
        /\/github\/prs\/12\/preview$/.test(url) && init?.method === "POST"
          ? jsonResponse(201, { slug: "pr12", branch: "feat-thing" })
          : null,
      );
      useDashboardStore.setState({
        projects: [makeProject({ id: 1 })],
        previews: [],
        openPreviewRequest: null,
      });
      const { unmount } = render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const mullion = await screen.findByRole("region", { name: "Mullion" });
      await userEvent.click(within(mullion).getByRole("button", { name: "Preview PR" }));
      await waitFor(() =>
        expect(useDashboardStore.getState().openPreviewRequest).toMatchObject({
          projectId: 1,
          slug: "pr12",
          branch: "feat-thing",
        }),
      );
      unmount();

      // Known: the label says so, and the (idempotent) route is still asked,
      // so a preview whose session died is restarted.
      fetchMock.mockClear();
      useDashboardStore.setState({
        openPreviewRequest: null,
        previews: [
          {
            slug: "pr12",
            kind: "project",
            projectId: 1,
            externalUrl: null,
            createdAt: "",
            branch: "feat-thing",
            upstreamPort: 4000,
          },
        ],
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const card = await screen.findByRole("region", { name: "Mullion" });
      await userEvent.click(within(card).getByRole("button", { name: "Open preview" }));
      await waitFor(() =>
        expect(useDashboardStore.getState().openPreviewRequest).toMatchObject({ slug: "pr12" }),
      );
      expect(
        fetchMock.mock.calls.some(([u, i]) => /\/preview$/.test(String(u)) && i?.method === "POST"),
      ).toBe(true);
      useDashboardStore.setState({ previews: [], openPreviewRequest: null });
    });

    it("offers Open existing session when a session already works the PR", async () => {
      stub(PR);
      const requestOpenSession = vi.fn();
      useDashboardStore.setState({
        requestOpenSession,
        projects: [makeProject({ id: 1 })],
        sessions: [
          makeSession({ id: 31, projectId: 1, name: "thing worker", liveBranch: "feat-thing" }),
        ],
        tasks: [makeTask({ id: 5, projectId: 1, branchName: "feat-thing", status: "in_progress" })],
        prsByProject: {
          1: {
            prs: [
              makePr({
                number: 12,
                title: "Add thing",
                htmlUrl: "u",
                author: "me",
                headSha: "abc",
                headBranch: "feat-thing",
                baseBranch: "main",
                ciStatus: "success",
                actionsRuns: [],
              }),
            ],
            prSummary: { total: 1, pass: 1, fail: 0, pending: 0, unknown: 0 },
          },
        },
        events: {
          31: [
            {
              seq: 1,
              sessionId: 31,
              kind: "pr_ci_failed",
              ts: Date.now() - 60_000,
              payload: { number: 12, title: "Add thing" },
            },
            {
              seq: 2,
              sessionId: 31,
              kind: "pr_ci_failed",
              ts: Date.now(),
              payload: { number: 99, title: "Other PR" },
            },
          ],
        } as never,
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const btn = await screen.findByRole("button", { name: "Open existing session" });
      expect(screen.queryByRole("button", { name: "Open session" })).toBeNull();
      // The Mullion card: session pill, the PR's own recent events only; the task
      // is the status strip above it.
      const mullion = screen.getByRole("region", { name: "Mullion" });
      expect(within(mullion).getByRole("button", { name: /thing worker/ })).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Task" })).toHaveTextContent(/in progress/i);
      const events = within(mullion).getByRole("list", { name: "Recent PR events" });
      expect(events).toHaveTextContent("#12: CI failed");
      expect(events).not.toHaveTextContent("#99");
      await userEvent.click(btn);
      expect(requestOpenSession).toHaveBeenCalledWith(31);
      useDashboardStore.setState({
        projects: [],
        sessions: [],
        tasks: [],
        prsByProject: {},
        events: {},
      });
    });

    describe("Request re-review on a task PR", () => {
      const seed = (task: Parameters<typeof makeTask>[0]) =>
        useDashboardStore.setState({
          projects: [makeProject({ id: 1 })],
          tasks: [makeTask({ id: 5, projectId: 1, branchName: "feat-thing", ...task })],
          prsByProject: {
            1: {
              prs: [
                makePr({
                  number: 12,
                  title: "Add thing",
                  htmlUrl: "u",
                  author: "me",
                  headSha: "abc",
                  headBranch: "feat-thing",
                  baseBranch: "main",
                  ciStatus: "success",
                  actionsRuns: [],
                }),
              ],
              prSummary: { total: 1, pass: 1, fail: 0, pending: 0, unknown: 0 },
            },
          },
        });
      afterEach(() => useDashboardStore.setState({ projects: [], tasks: [], prsByProject: {} }));

      it("re-arms the task's own reviewer when the task is eligible", async () => {
        const hermes = vi.fn();
        const fn = vi.fn().mockResolvedValue({});
        stub({ ...PR, prPhase: "reviewed" }, (url) => {
          if (url.endsWith("/re-review")) hermes();
          return null;
        });
        seed({
          status: "reviewing",
          lastReviewVerdict: "inconclusive",
          reviewSessionId: 9,
          reviewFindingsIngestedSessionId: 9,
        });
        useDashboardStore.setState({ reReviewTask: fn });
        render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
        await userEvent.click(await screen.findByRole("button", { name: "Request re-review" }));
        expect(await screen.findByText("Task #5 re-review requested")).toBeInTheDocument();
        expect(fn).toHaveBeenCalledWith(5);
        expect(hermes).not.toHaveBeenCalled();
      });

      it("disables the step with a reason when the task is not eligible, keeping Hermes explicit", async () => {
        const hermes = vi.fn();
        const fn = vi.fn();
        stub({ ...PR, prPhase: "reviewed" }, (url) => {
          if (url.endsWith("/re-review")) {
            hermes();
            return jsonResponse(200, { status: "dispatched", runId: "r", replayed: false });
          }
          return null;
        });
        seed({ status: "reviewing", lastReviewVerdict: "clean", reviewSessionId: 9 });
        useDashboardStore.setState({ reReviewTask: fn });
        render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
        expect(
          await screen.findByRole("button", {
            name: "Task Master's reviewer is handling this PR",
          }),
        ).toBeDisabled();
        await userEvent.click(
          screen.getByRole("button", { name: "Request Hermes review (on demand)" }),
        );
        expect(await screen.findByText("Re-review requested")).toBeInTheDocument();
        expect(hermes).toHaveBeenCalledTimes(1);
        expect(fn).not.toHaveBeenCalled();
      });

      it("keeps the Hermes request for a PR with no linked task", async () => {
        const hermes = vi.fn();
        stub({ ...PR, prPhase: "reviewed" }, (url) => {
          if (url.endsWith("/re-review")) {
            hermes();
            return jsonResponse(200, { status: "dispatched", runId: "r", replayed: false });
          }
          return null;
        });
        render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
        await userEvent.click(await screen.findByRole("button", { name: "Request re-review" }));
        expect(await screen.findByText("Re-review requested")).toBeInTheDocument();
        expect(hermes).toHaveBeenCalledTimes(1);
      });
    });

    // #2019 — a linked session held at Mullion's review gate: badge plus
    // Approve/Deny in the Mullion card, through POST /api/sessions/:id/review-gate.
    describe("review gate", () => {
      const gatedState = (refreshSessions = vi.fn().mockResolvedValue(undefined)) => ({
        refreshSessions,
        projects: [makeProject({ id: 1 })],
        sessions: [
          makeSession({
            id: 31,
            projectId: 1,
            name: "thing worker",
            liveBranch: "feat-thing",
            sessionStatus: "awaiting_review_gate" as const,
            gatePrompt: "Push to origin?",
          }),
        ],
        prsByProject: {
          1: {
            prs: [
              makePr({
                number: 12,
                title: "Add thing",
                htmlUrl: "u",
                author: "me",
                headSha: "abc",
                headBranch: "feat-thing",
                baseBranch: "main",
                ciStatus: "success" as const,
                actionsRuns: [],
              }),
            ],
            prSummary: { total: 1, pass: 1, fail: 0, pending: 0, unknown: 0 },
          },
        },
      });
      const gateCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
        fetchMock.mock.calls.filter(([url]) => String(url).includes("/review-gate"));
      afterEach(() => useDashboardStore.setState({ projects: [], sessions: [], prsByProject: {} }));

      it("badges the card and approves the gate", async () => {
        const fetchMock = stub(PR, (url) =>
          url.includes("/review-gate") ? new Response(null, { status: 204 }) : null,
        );
        const refreshSessions = vi.fn().mockResolvedValue(undefined);
        useDashboardStore.setState(gatedState(refreshSessions));
        render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
        const mullion = await screen.findByRole("region", { name: "Mullion" });
        expect(within(mullion).getByText("review gate").title).toContain(
          "thing worker: Push to origin?",
        );
        await userEvent.click(within(mullion).getByRole("button", { name: "Approve" }));
        await waitFor(() => expect(refreshSessions).toHaveBeenCalled());
        const [[url, init]] = gateCalls(fetchMock);
        expect(String(url)).toContain("/api/sessions/31/review-gate");
        expect(JSON.parse(String(init?.body))).toMatchObject({ decision: "approved" });
        expect(within(mullion).queryByRole("alert")).toBeNull();
      });

      it("treats a 409 (nothing pending any more) as a refresh, not an error", async () => {
        const fetchMock = stub(PR, (url) =>
          url.includes("/review-gate") ? jsonResponse(409, { message: "No pending gate" }) : null,
        );
        const refreshSessions = vi.fn().mockResolvedValue(undefined);
        useDashboardStore.setState(gatedState(refreshSessions));
        render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
        const mullion = await screen.findByRole("region", { name: "Mullion" });
        await userEvent.click(within(mullion).getByRole("button", { name: "Deny" }));
        await waitFor(() => expect(refreshSessions).toHaveBeenCalled());
        expect(JSON.parse(String(gateCalls(fetchMock)[0][1]?.body))).toMatchObject({
          decision: "denied",
        });
        expect(within(mullion).queryByRole("alert")).toBeNull();
      });

      it("shows any other failure", async () => {
        stub(PR, (url) =>
          url.includes("/review-gate") ? jsonResponse(500, { message: "boom" }) : null,
        );
        useDashboardStore.setState(gatedState());
        render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
        const mullion = await screen.findByRole("region", { name: "Mullion" });
        await userEvent.click(within(mullion).getByRole("button", { name: "Approve" }));
        expect(await within(mullion).findByRole("alert")).toHaveTextContent("boom");
      });
    });

    it("shows nothing-linked copy when no session, task or run is linked", async () => {
      stub(PR);
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      expect(
        await screen.findByText(/No session, task or review run linked yet/),
      ).toBeInTheDocument();
    });

    it("lists non-Actions checks under Other checks in the Checks row", async () => {
      stub(
        {
          ...PR,
          prPhase: "ci_failing",
          otherChecks: [
            { name: "codecov/patch", state: "failure", url: "https://c/x", source: "status" },
            { name: "lint-bot", state: "success", url: null, source: "check_run" },
          ],
          checksTruncated: true,
        },
        (url) => (url.endsWith("/jobs") ? jsonResponse(200, []) : null),
      );
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      expect(await screen.findByText("1 failing")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: /Checks/ }));
      const drill = screen.getByRole("region", { name: "Checks" });
      expect(within(drill).getByText("Other checks")).toBeInTheDocument();
      expect(within(drill).getByRole("link", { name: /codecov\/patch/ })).toHaveAttribute(
        "href",
        "https://c/x",
      );
      expect(within(drill).getByText("lint-bot")).toBeInTheDocument();
      expect(within(drill).getByText("More checks exist than are shown")).toBeInTheDocument();
    });

    it("offers the fix for what blocks the merge as the action bar's one labelled button", async () => {
      stub({ ...PR, prPhase: "ci_failing" }, (url) =>
        url.endsWith("/jobs") ? jsonResponse(200, []) : null,
      );
      const { unmount } = render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      await userEvent.click(await screen.findByRole("button", { name: "Show failing checks" }));
      expect(screen.getByRole("region", { name: "Checks" })).toBeInTheDocument();
      unmount();
      __resetGithubCacheForTests();

      stub({ ...PR, prPhase: "review_pending" });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      expect(await screen.findByRole("button", { name: "Request re-review" })).toBeEnabled();
    });

    it("names open conversations as the next step and opens them", async () => {
      const thread = (id: string) => ({
        id,
        isResolved: false,
        isOutdated: false,
        path: "a.ts",
        line: 3,
        comments: [{ author: "bob", bodyHtml: "<p>fix</p>", createdAt: PR.createdAt }],
      });
      stub({ ...PR, prPhase: "threads_unresolved", threads: [thread("t1"), thread("t2")] });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const btn = await screen.findByRole("button", { name: "Resolve 2 conversations" });
      expect(btn).toBeEnabled();
      await userEvent.click(btn);
      expect(screen.getByRole("button", { name: /Conversation/ })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
    });

    it("keeps the branch line in the header however the view scrolls", async () => {
      // The header sits in the drawer's fixed row (or stays whole inline), so
      // there is no scroll-driven collapse and no observer behind the view.
      const observe = vi.fn();
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          observe = observe;
          disconnect() {}
        },
      );
      try {
        stub(PR);
        const { container } = render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
        expect(await screen.findByText(`${PR.baseBranch} ← ${PR.headBranch}`)).toBeInTheDocument();
        expect(observe).not.toHaveBeenCalled();
        expect(container.querySelector(".pr-top-sentinel")).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("keeps resolved threads folded until asked, with the chevron saying so", async () => {
      stub({
        ...PR,
        threads: [
          {
            id: "t1",
            isResolved: true,
            isOutdated: false,
            path: "a.ts",
            line: 3,
            comments: [{ author: "bob", bodyHtml: "<p>old note</p>", createdAt: PR.createdAt }],
          },
        ],
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const toggle = await screen.findByRole("button", { name: /Resolved threads \(1\)/ });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByText("old note")).toBeNull();
      await userEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("old note")).toBeInTheDocument();
    });

    it("lists a comment-only reviewer in the Reviews drilldown, not 'No reviewers'", async () => {
      stub({
        ...PR,
        reviewDecision: null,
        reviewers: [],
        reviewSummary: summaryOf({ commented: ["hermes-bot"] }),
      });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      await userEvent.click(await screen.findByRole("button", { name: /Reviews/ }));
      const drill = screen.getByRole("region", { name: "Reviews" });
      expect(within(drill).getByText("hermes-bot")).toBeInTheDocument();
      expect(within(drill).queryByText("No reviewers")).toBeNull();
    });

    // #1672 — reply / resolve / comment / review from the drill-in.
    it("replies to a thread and shows the reply before the refetch catches up", async () => {
      __resetGithubCacheForTests();
      const fn = stub({ ...PR, writeIdentity: { kind: "user", login: "reviewer" } }, (url) =>
        url.includes("/threads/T1/reply")
          ? jsonResponse(200, {
              author: "me",
              bodyHtml: "<p>done now</p>",
              createdAt: "2026-02-01T00:00:00Z",
              htmlUrl: "https://github.com/a/b/pull/12#r1",
            })
          : null,
      );
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      await screen.findByText("guard null");
      await userEvent.click(screen.getAllByRole("button", { name: "Reply" })[0]);
      expect(screen.getByText("Posts as @reviewer")).toBeInTheDocument();
      const box = screen.getByRole("textbox", { name: "Reply" });
      await userEvent.type(box, "done now");
      await userEvent.click(
        within(box.closest(".gh-composer") as HTMLElement).getByRole("button", { name: "Reply" }),
      );
      // The stub keeps answering with the PR as it was; the reply still shows.
      expect(await screen.findByText("done now")).toBeInTheDocument();
      const call = fn.mock.calls.find(([u]) => String(u).includes("/threads/T1/reply"))!;
      expect(call[1]?.method).toBe("POST");
      expect(JSON.parse(String(call[1]?.body))).toEqual({ body: "done now" });
    });

    it("shows a reply once when the refetch already carries it", async () => {
      __resetGithubCacheForTests();
      const reply = {
        author: "me",
        bodyHtml: "<p>done now</p>",
        createdAt: "2026-02-01T00:00:00Z",
      };
      let posted = false;
      const withReply = {
        ...PR,
        threads: [
          { ...PR.threads[0], comments: [...PR.threads[0].comments, reply] },
          PR.threads[1],
        ],
      };
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url.includes("/threads/T1/reply")) {
            posted = true;
            return Promise.resolve(jsonResponse(200, { ...reply, htmlUrl: "u" }));
          }
          return Promise.resolve(jsonResponse(200, posted ? withReply : PR));
        }),
      );
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      await screen.findByText("guard null");
      await userEvent.click(screen.getAllByRole("button", { name: "Reply" })[0]);
      const box = screen.getByRole("textbox", { name: "Reply" });
      await userEvent.type(box, "done now");
      await userEvent.click(
        within(box.closest(".gh-composer") as HTMLElement).getByRole("button", { name: "Reply" }),
      );
      await screen.findByText("done now");
      await waitFor(() => expect(screen.getAllByText("done now")).toHaveLength(1));
    });

    it("resolves a thread, moving it under Resolved threads", async () => {
      __resetGithubCacheForTests();
      const fn = stub(PR, (url) =>
        url.includes("/threads/T1/resolve") ? jsonResponse(200, { resolved: true }) : null,
      );
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      await screen.findByText("Unresolved threads (1)");
      await userEvent.click(screen.getByRole("button", { name: "Resolve" }));
      expect(await screen.findByText("Resolved threads (2)")).toBeInTheDocument();
      expect(screen.queryByText(/Unresolved threads/)).toBeNull();
      expect(fn.mock.calls.some(([u]) => String(u).includes("/threads/T1/resolve"))).toBe(true);
    });

    it("offers no verdict on your own PR, or when the App is the identity", async () => {
      __resetGithubCacheForTests();
      stub({ ...PR, author: "me", writeIdentity: { kind: "user", login: "me" } });
      const { unmount } = render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      await userEvent.click(await screen.findByRole("button", { name: "Comment or review" }));
      expect(screen.getByText("Posts as @me")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
      unmount();

      __resetGithubCacheForTests();
      stub({ ...PR, writeIdentity: { kind: "app", login: "mullion-session-manager" } });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      await userEvent.click(await screen.findByRole("button", { name: "Comment or review" }));
      expect(screen.getByText(/Posts as @mullion-session-manager/)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    });

    it("comments on the PR and submits a review pinned to the head sha", async () => {
      __resetGithubCacheForTests();
      const fn = stub({ ...PR, writeIdentity: { kind: "user", login: "reviewer" } }, (url) =>
        url.endsWith("/issues/12/comments") || url.endsWith("/prs/12/reviews")
          ? jsonResponse(200, { id: 1, htmlUrl: "https://github.com/a/b/pull/12#c1" })
          : null,
      );
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      const toggle = await screen.findByRole("button", { name: "Comment or review" });
      // Nothing is on screen until the action bar's icon asks for it.
      expect(screen.queryByRole("textbox", { name: "Comment or review" })).toBeNull();
      await userEvent.click(toggle);
      await userEvent.type(screen.getByRole("textbox", { name: "Comment or review" }), "thanks");
      await userEvent.click(screen.getByRole("button", { name: "Comment" }));
      expect(await screen.findByText("Comment posted")).toBeInTheDocument();
      const comment = fn.mock.calls.find(([u]) => String(u).endsWith("/issues/12/comments"))!;
      expect(JSON.parse(String(comment[1]?.body))).toEqual({ body: "thanks" });
      // Posting closes the composer.
      expect(screen.queryByRole("textbox", { name: "Comment or review" })).toBeNull();

      await userEvent.click(screen.getByRole("button", { name: "Comment or review" }));
      await userEvent.click(screen.getByRole("button", { name: "Approve" }));
      expect(await screen.findByText("Review submitted")).toBeInTheDocument();
      const posted = fn.mock.calls.find(([u]) => String(u).endsWith("/prs/12/reviews"))!;
      expect(JSON.parse(String(posted[1]?.body))).toEqual({
        event: "APPROVE",
        body: "",
        headSha: "abc",
      });
    });

    it("offers a comment but no review verdicts on a closed PR", async () => {
      __resetGithubCacheForTests();
      stub({ ...PR, state: "MERGED" });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      await userEvent.click(await screen.findByRole("button", { name: "Comment or review" }));
      expect(screen.getByRole("textbox", { name: "Comment or review" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Request changes" })).toBeNull();
    });

    it("says reviews and conversation are unavailable on a partial detail", async () => {
      stub({ ...PR, partial: true });
      render(<PrDetailView projectId={1} number={12} onBack={vi.fn()} />);
      expect(await screen.findByText(/unavailable right now/)).toBeInTheDocument();
    });
  });
});
