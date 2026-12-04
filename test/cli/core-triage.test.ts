import { describe, it, expect, vi } from "vitest";
import { runCommand } from "../../src/cli/core.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

describe("runCommand", () => {
  describe("session commands", () => {
    describe("triage (#1629)", () => {
      const dispatched = {
        status: "dispatched",
        kind: "issue",
        repo: "acme/widgets",
        issueNumber: 12,
        runId: "run_triage",
      };

      it("requests a triage of the given issue", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        const io = fakeIo();
        const code = await runCommand(["triage", "--issue", "12"], { client, io });
        expect(code).toBe(0);
        expect(client.request).toHaveBeenCalledWith("triage.request", { issueNumber: 12 });
        expect(io.written.join("")).toContain("triage requested for acme/widgets#12");
      });

      it("requires an issue number", async () => {
        const client = fakeClient();
        const io = fakeIo();
        expect(await runCommand(["triage"], { client, io })).toBe(2);
        expect(io.stderr.write).toHaveBeenCalledWith(
          expect.stringContaining("usage: mullion triage --issue <n>"),
        );
        expect(client.request).not.toHaveBeenCalled();
      });

      it.each(["abc", "0", "-3", "1.5"])("--issue %s is a usage error (exit 2)", async (bad) => {
        const client = fakeClient();
        const io = fakeIo();
        expect(await runCommand(["triage", "--issue", bad], { client, io })).toBe(2);
        expect(io.stderr.write).toHaveBeenCalledWith(
          expect.stringContaining("--issue must be a positive integer"),
        );
        expect(client.request).not.toHaveBeenCalled();
      });

      it("status asks triage.status and prints the run and the landed comment", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_triage",
            repo: "acme/widgets",
            prNumber: 12,
            status: "completed",
            github: {
              checked: true,
              comment: {
                author: "hermes[bot]",
                body: "## Triage",
                bodyTruncated: false,
                createdAt: "2026-10-20T10:00:00Z",
                htmlUrl: "https://github.com/acme/widgets/issues/12#issuecomment-1",
              },
            },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "status", "--issue", "12"], { client, io })).toBe(0);
        expect(client.request).toHaveBeenCalledWith("triage.status", { issueNumber: 12 });
        const out = io.written.join("");
        expect(out).toContain("triage run run_triage for acme/widgets#12: completed");
        expect(out).toContain("posted: hermes[bot]");
        expect(out).toContain("triage text: ## Triage");
      });

      it("stop stops the named run through the shared relay stop op", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({ runId: "run_triage", status: "stopping" })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "stop", "run_triage"], { client, io })).toBe(0);
        expect(client.request).toHaveBeenCalledWith("reviews.stop", { runId: "run_triage" });
        expect(io.written.join("")).toContain("triage run run_triage: stopping");
      });

      it("says no new triage started when Hermes replayed an earlier run", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            runStatus: "completed",
            replayed: true,
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "--issue", "12"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("no new triage started for acme/widgets#12");
        expect(out).toContain("run_triage (completed)");
      });

      it("clips a long triage text by code point, never splitting a surrogate pair", async () => {
        // 1500 code points, with an astral character right at the cut: a
        // plain slice would end in half a surrogate.
        const body = `${"a".repeat(1_499)}\u{1F600}${"b".repeat(100)}`;
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_triage",
            repo: "acme/widgets",
            prNumber: 12,
            status: "completed",
            github: {
              checked: true,
              comment: {
                author: "hermes[bot]",
                attribution: "marked",
                body,
                bodyTruncated: false,
                createdAt: "2026-10-20T10:00:00Z",
              },
            },
          })),
        });
        const io = fakeIo();
        await runCommand(["triage", "status", "--issue", "12"], { client, io });
        const out = io.written.join("");
        const printed = out.slice(out.indexOf("triage text: ") + "triage text: ".length);
        // No lone surrogate, and no U+FFFD (what the output pipeline's
        // encode/decode turns one into).
        expect(printed).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
        expect(printed).not.toContain("\uFFFD");
        expect(printed).toContain("\u2026");
      });

      it("prints the closed-issue warning", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            warning: "Issue #12 is closed",
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "--issue", "12"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("triage requested for acme/widgets#12");
        expect(out).toContain("warning: Issue #12 is closed");
      });

      it("prints the warning the route returns (e.g. a closed issue)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            warning: "Issue #12 is closed",
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "--issue", "12"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("triage requested for acme/widgets#12");
        expect(out).toContain("warning: Issue #12 is closed");
      });

      it("says when the comment was only a fallback attribution", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_triage",
            repo: "acme/widgets",
            prNumber: 12,
            status: "completed",
            github: {
              checked: true,
              comment: {
                author: "s3ntin3l8-hermes[bot]",
                attribution: "fallback",
                body: "Looks like a duplicate of #3.",
                bodyTruncated: false,
                createdAt: "2026-10-20T10:00:00Z",
              },
            },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "status", "--issue", "12"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("newest bot comment, marker missing — may not be the triage");
      });

      it("says whose comment was ignored when nothing from the reviewer bot landed (#1847)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_triage",
            repo: "acme/widgets",
            prNumber: 12,
            status: "completed",
            github: { checked: true, comment: null, ignoredAuthors: ["dependabot[bot]"] },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "status", "--issue", "12"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("posted: nothing from a triage bot yet");
        expect(out).toContain(
          "ignored a comment by dependabot[bot] — not the configured reviewer bot",
        );
      });

      it("status says when no triage run is known", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            status: "not_found",
            repo: "acme/widgets",
            prNumber: 12,
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "status", "--issue", "12"], { client, io })).toBe(0);
        expect(io.written.join("")).toContain("no triage run known for acme/widgets#12");
      });
    });
  });
});
