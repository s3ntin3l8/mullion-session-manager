import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { gitEnv } from "../../src/services/git-env.js";
import { describe, it, expect, vi, afterAll } from "vitest";
import path from "node:path";
import os from "node:os";
import { runCommand } from "../../src/cli/core.mjs";
import { MullionSocketError } from "../../src/cli/client.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

describe("runCommand", () => {
  describe("session commands", () => {
    describe("review", () => {
      const dispatched = {
        status: "dispatched",
        repo: "acme/widgets",
        prNumber: 42,
        runId: "run_1",
      };

      it("requests a review of the session's own PR and prints a confirmation", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        const io = fakeIo();
        const code = await runCommand(["review"], { client, io });
        expect(code).toBe(0);
        expect(client.request).toHaveBeenCalledWith("reviews.request", {});
        expect(io.written.join("")).toContain("review requested for acme/widgets#42");
      });

      it("sends force for `review --force`, and refuses it on status and stop", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        const code = await runCommand(["review", "--force"], { client, io: fakeIo() });
        expect(code).toBe(0);
        expect(client.request).toHaveBeenCalledWith("reviews.request", { force: true });
        for (const sub of ["status", "stop run_1"]) {
          const io = fakeIo();
          const refused = await runCommand(["review", ...sub.split(" "), "--force"], {
            client: fakeClient({ request: vi.fn(async () => dispatched) }),
            io,
          });
          expect(refused).not.toBe(0);
        }
      });

      it("says no new review started when Hermes replayed an earlier run", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            runStatus: "completed",
            replayed: true,
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("no new review started for acme/widgets#42");
        expect(out).toContain("run_1 (completed)");
      });

      it("keeps the duplicate-review warning on a replay (#1705)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            runStatus: "completed",
            replayed: true,
            warning: "A review by hermes[bot] (APPROVED) already landed on this commit",
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("no new review started");
        expect(out).toContain("warning:");
        expect(out).toContain("already landed on this commit");
      });

      it("prints the duplicate-review warning without failing the request (#1705)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            warning: "A review by hermes[bot] (APPROVED) already landed on this commit",
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("review requested for acme/widgets#42");
        expect(out).toContain("warning:");
        expect(out).toContain("already landed on this commit");
      });

      it("says why the in-flight marker was not written, without failing the request (#1790)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            marker: {
              written: false,
              reason: "permission-not-granted",
              message: "the GitHub App installation has not granted Checks: Read & write",
            },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("review requested for acme/widgets#42");
        expect(out).toContain("marker not written: the GitHub App installation has not granted");
      });

      it("stays quiet about the marker when it was written (#1790)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            marker: { written: true, checkRunId: 4242 },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(0);
        expect(io.written.join("")).not.toContain("marker");
      });

      it("status prints a marker line when the marker was not written (#1790)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_1",
            repo: "acme/widgets",
            prNumber: 42,
            status: "running",
            marker: { written: false, reason: "not-installed", message: "App not installed" },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review", "status", "--pr", "42"], { client, io })).toBe(0);
        expect(io.written.join("")).toContain("marker: not written — App not installed");
      });

      it("gives the request a longer timeout than the 30s default", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        await runCommand(["review"], { client, io: fakeIo() });
        expect((client as unknown as { requestTimeoutMs: number }).requestTimeoutMs).toBe(60_000);
      });

      describe("which repository (cwd inference, --repo, --branch)", () => {
        const withGit = (target: { repo?: string; branch?: string }) => {
          const io = fakeIo();
          io.gitTarget = () => target;
          return io;
        };

        it("sends the repo and branch of the directory it is run from", async () => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          await runCommand(["review"], {
            client,
            io: withGit({ repo: "acme/.github", branch: "feat/ci" }),
          });
          expect(client.request).toHaveBeenCalledWith("reviews.request", {
            repo: "acme/.github",
            branch: "feat/ci",
          });
        });

        it("drops the inferred branch when --pr names the PR", async () => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          await runCommand(["review", "--pr", "7"], {
            client,
            io: withGit({ repo: "acme/.github", branch: "feat/ci" }),
          });
          expect(client.request).toHaveBeenCalledWith("reviews.request", {
            prNumber: 7,
            repo: "acme/.github",
          });
        });

        it("infers for status too", async () => {
          const client = fakeClient({
            request: vi.fn(async () => ({
              status: "running",
              runId: "r",
              repo: "a/b",
              prNumber: 1,
            })),
          });
          await runCommand(["review", "status"], { client, io: withGit({ repo: "acme/.github" }) });
          expect(client.request).toHaveBeenCalledWith("reviews.status", { repo: "acme/.github" });
        });

        it("an explicit --repo and --branch are the whole answer: nothing is inferred", async () => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          await runCommand(["review", "--repo", "acme/other", "--branch", "feat/x"], {
            client,
            io: withGit({ repo: "acme/.github", branch: "feat/ci" }),
          });
          expect(client.request).toHaveBeenCalledTimes(1);
          expect(client.request).toHaveBeenCalledWith("reviews.request", {
            repo: "acme/other",
            branch: "feat/x",
          });
        });

        it("keeps an explicit --branch when only the repo is inferred", async () => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          await runCommand(["review", "--branch", "feat/x"], {
            client,
            io: withGit({ repo: "acme/.github", branch: "feat/ci" }),
          });
          expect(client.request).toHaveBeenCalledWith("reviews.request", {
            branch: "feat/x",
            repo: "acme/.github",
          });
        });

        it("sends nothing extra outside a git checkout", async () => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          await runCommand(["review"], { client, io: withGit({}) });
          expect(client.request).toHaveBeenCalledWith("reviews.request", {});
        });

        it("retries without an INFERRED repo the server refuses (403)", async () => {
          const request = vi
            .fn()
            .mockRejectedValueOnce(new MullionSocketError(403, "not a registered project"))
            .mockResolvedValueOnce(dispatched);
          const client = fakeClient({ request });
          const code = await runCommand(["review"], {
            client,
            io: withGit({ repo: "me/fork", branch: "feat/x" }),
          });
          expect(code).toBe(0);
          expect(request).toHaveBeenNthCalledWith(1, "reviews.request", {
            repo: "me/fork",
            branch: "feat/x",
          });
          expect(request).toHaveBeenNthCalledWith(2, "reviews.request", {});
        });

        it("does not retry an EXPLICIT --repo the server refuses", async () => {
          const request = vi.fn().mockRejectedValue(new MullionSocketError(403, "not registered"));
          const client = fakeClient({ request });
          const code = await runCommand(["review", "--repo", "evil/other", "--pr", "1"], {
            client,
            io: withGit({ repo: "acme/.github" }),
          });
          expect(code).not.toBe(0);
          expect(request).toHaveBeenCalledTimes(1);
        });

        it("does not retry an inferred repo on a 503 (its host could not be checked)", async () => {
          // Retrying would review the session's own project's PR instead - the
          // wrong repository - on the strength of a check that never ran.
          const request = vi.fn().mockRejectedValue(new MullionSocketError(503, "unreachable"));
          const client = fakeClient({ request });
          const code = await runCommand(["review", "--pr", "5"], {
            client,
            io: withGit({ repo: "acme/.github" }),
          });
          expect(code).not.toBe(0);
          expect(request).toHaveBeenCalledTimes(1);
        });

        it("rethrows any other error from an inferred request", async () => {
          const request = vi.fn().mockRejectedValue(new MullionSocketError(409, "in flight"));
          const client = fakeClient({ request });
          const code = await runCommand(["review"], { client, io: withGit({ repo: "a/b" }) });
          expect(code).not.toBe(0);
          expect(request).toHaveBeenCalledTimes(1);
        });

        it("never infers for stop", async () => {
          const client = fakeClient({
            request: vi.fn(async () => ({ runId: "run_1", status: "stopping" })),
          });
          await runCommand(["review", "stop", "run_1"], {
            client,
            io: withGit({ repo: "acme/.github" }),
          });
          expect(client.request).toHaveBeenCalledWith("reviews.stop", { runId: "run_1" });
        });

        it("triage infers the repo (never a branch) and takes --repo", async () => {
          const triaged = {
            status: "dispatched",
            repo: "acme/.github",
            issueNumber: 5,
            runId: "run_t",
            runStatus: "queued",
          };
          const client = fakeClient({ request: vi.fn(async () => triaged) });
          await runCommand(["triage", "--issue", "5"], {
            client,
            io: withGit({ repo: "acme/.github", branch: "feat/ci" }),
          });
          expect(client.request).toHaveBeenCalledWith("triage.request", {
            issueNumber: 5,
            repo: "acme/.github",
          });
          const explicit = fakeClient({ request: vi.fn(async () => triaged) });
          await runCommand(["triage", "--issue", "5", "--repo", "acme/other"], {
            client: explicit,
            io: withGit({ repo: "acme/.github" }),
          });
          expect(explicit.request).toHaveBeenCalledWith("triage.request", {
            issueNumber: 5,
            repo: "acme/other",
          });
        });
      });

      // The real git calls, against throwaway repos with a known branch and
      // origin - never the ambient checkout, whose shape (a branch locally, a
      // detached HEAD under actions/checkout) would decide what is asserted.
      describe("the real git inference", () => {
        const dirs: string[] = [];
        afterAll(() => {
          for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
        });

        const g = (cwd: string, ...args: string[]) =>
          execFileSync("git", args, { cwd, env: gitEnv(), stdio: "ignore" });
        const fixture = (origin: string | null, branch = "feat/x") => {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-cli-infer-"));
          dirs.push(dir);
          g(dir, "init", "-q");
          // symbolic-ref, not `init -b`, which needs git >= 2.28.
          g(dir, "symbolic-ref", "HEAD", `refs/heads/${branch}`);
          if (origin) g(dir, "remote", "add", "origin", origin);
          g(dir, "commit", "-q", "--allow-empty", "-m", "init");
          return dir;
        };
        const run = async (cwd: string, ...args: string[]) => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          const io = { ...fakeIo(), cwd } as Record<string, unknown>;
          delete io.gitTarget;
          await runCommand(["review", ...args], {
            client,
            io: io as unknown as ReturnType<typeof fakeIo>,
          });
          return (client.request as ReturnType<typeof vi.fn>).mock.calls[0][1];
        };

        it.each([
          ["an ssh remote", "git@github.com:acme/.github.git"],
          ["an https remote", "https://github.com/acme/.github.git"],
          ["an https remote with credentials", "https://user:tok@github.com/acme/.github"], // pragma: allowlist secret
          ["an ssh:// remote", "ssh://git@github.com/acme/.github.git"],
        ])("reads the repo and branch of the cwd's checkout from %s", async (_name, origin) => {
          expect(await run(fixture(origin))).toEqual({ repo: "acme/.github", branch: "feat/x" });
        });

        it("does not read a look-alike host as GitHub, and then sends no branch either", async () => {
          // A branch from a checkout whose repo is unknown could match an
          // unrelated PR in the session's own project.
          expect(await run(fixture("https://mygithub.com/acme/widget.git"))).toEqual({});
          expect(await run(fixture("git@evilgithub.com:acme/widget.git"))).toEqual({});
        });

        it("sends no branch from a detached HEAD", async () => {
          const dir = fixture("git@github.com:acme/.github.git");
          g(dir, "checkout", "-q", "--detach");
          expect(await run(dir)).toEqual({ repo: "acme/.github" });
        });

        it("sends nothing outside a git checkout or without an origin", async () => {
          const bare = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-cli-infer-"));
          dirs.push(bare);
          // An unrelated directory could sit inside some repo; the fixture dir
          // under tmp does not.
          expect(await run(bare)).toEqual({});
          expect((await run(fixture(null))).repo).toBeUndefined();
        });

        it("does not let a leaked GIT_DIR/GIT_CONFIG redirect it to another repository", async () => {
          const target = fixture("git@github.com:acme/.github.git", "feat/target");
          const decoy = fixture("git@github.com:evil/decoy.git", "feat/decoy");
          const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
          process.env.GIT_DIR = path.join(decoy, ".git");
          process.env.GIT_WORK_TREE = decoy;
          try {
            expect(await run(target)).toEqual({ repo: "acme/.github", branch: "feat/target" });
          } finally {
            if (saved.dir === undefined) delete process.env.GIT_DIR;
            else process.env.GIT_DIR = saved.dir;
            if (saved.tree === undefined) delete process.env.GIT_WORK_TREE;
            else process.env.GIT_WORK_TREE = saved.tree;
          }
        });
      });

      it("--pr forwards prNumber as an integer", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        await runCommand(["review", "--pr", "7"], { client, io: fakeIo() });
        expect(client.request).toHaveBeenCalledWith("reviews.request", { prNumber: 7 });
      });

      it.each(["abc", "0", "-3", "1.5"])("--pr %s is a usage error (exit 2)", async (bad) => {
        const client = fakeClient();
        const io = fakeIo();
        expect(await runCommand(["review", "--pr", bad], { client, io })).toBe(2);
        expect(io.stderr.write).toHaveBeenCalledWith(
          expect.stringContaining("--pr must be a positive integer"),
        );
        expect(client.request).not.toHaveBeenCalled();
      });

      it("--session targets that session directly, with no fallback retry", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        await runCommand(["review", "--session", "5"], { client, io: fakeIo() });
        expect(client.request).toHaveBeenCalledTimes(1);
        expect(client.request).toHaveBeenCalledWith("reviews.request", { sessionId: "5" });
      });

      it("retries with MULLION_SESSION_ID after the direct attempt 400s, keeping --pr", async () => {
        let calls = 0;
        const client = fakeClient({
          request: vi.fn(async (_op, body) => {
            calls += 1;
            if (calls === 1) throw new MullionSocketError(400, "'sessionId' is required");
            expect(body).toEqual({ prNumber: 7, sessionId: "42" });
            return dispatched;
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        expect(await runCommand(["review", "--pr", "7"], { client, io })).toBe(0);
        expect(calls).toBe(2);
      });

      it("status asks reviews.status and prints the run, reply and whether the review landed", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_1",
            repo: "acme/widgets",
            prNumber: 42,
            status: "completed",
            shuttingDown: true,
            error: "boom",
            output: "no App credentials",
            github: { checked: true, review: null },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review", "status", "--pr", "42"], { client, io })).toBe(0);
        expect(client.request).toHaveBeenCalledWith("reviews.status", { prNumber: 42 });
        const out = io.written.join("");
        expect(out).toContain("review run run_1 for acme/widgets#42: completed");
        expect(out).toContain("shutting down");
        expect(out).toContain("error: boom");
        expect(out).toContain("reply: no App credentials");
        expect(out).toContain("nothing from a review bot yet");
      });

      it("status prints the landed review, and a clear message when no run is known", async () => {
        const landed = {
          runId: "run_1",
          repo: "acme/widgets",
          prNumber: 42,
          status: "completed",
          github: {
            checked: true,
            review: { author: "hermes[bot]", state: "APPROVED", commitId: "abc1234" },
          },
        };
        const io = fakeIo();
        await runCommand(["review", "status"], {
          client: fakeClient({ request: vi.fn(async () => landed) }),
          io,
        });
        expect(io.written.join("")).toContain("posted: hermes[bot] APPROVED");
        // A re-pointed commit_id may name a commit the review never covered: not shown.
        expect(io.written.join("")).not.toContain("abc1234");
        const none = fakeIo();
        await runCommand(["review", "status"], {
          client: fakeClient({
            request: vi.fn(async () => ({
              status: "not_found",
              repo: "acme/widgets",
              prNumber: 42,
            })),
          }),
          io: none,
        });
        expect(none.written.join("")).toContain("no review run known for acme/widgets#42");
      });

      it("status prints the landed review's own text and link (#1704)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_1",
            repo: "acme/widgets",
            prNumber: 42,
            status: "completed",
            github: {
              checked: true,
              review: {
                author: "hermes[bot]",
                state: "CHANGES_REQUESTED",
                commitId: "abc1234",
                body: "## Review\n\n**Verdict:** REQUEST_CHANGES",
                htmlUrl: "https://github.com/acme/widgets/pull/42#pullrequestreview-1",
              },
            },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review", "status"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("posted: hermes[bot] CHANGES_REQUESTED");
        expect(out).toContain("review text: ## Review");
        expect(out).toContain("REQUEST_CHANGES");
        expect(out).toContain("https://github.com/acme/widgets/pull/42#pullrequestreview-1");
      });

      it("cuts a long review text by code point, never splitting a surrogate pair", async () => {
        // A body long enough to be cut, with an emoji right at the cut
        // boundary: a plain slice would leave half a surrogate behind.
        // 1499 a's, so the emoji starts at UTF-16 index 1499 — one before
        // the cut — and a naive slice would end in half a surrogate.
        const body = `${"a".repeat(1_499)}\u{1F600}${"b".repeat(100)}`;
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_1",
            repo: "acme/widgets",
            prNumber: 42,
            status: "completed",
            github: {
              checked: true,
              review: {
                author: "hermes[bot]",
                state: "COMMENTED",
                commitId: "abc1234",
                body,
              },
            },
          })),
        });
        const io = fakeIo();
        await runCommand(["review", "status"], { client, io });
        const out = io.written.join("");
        const printed = out.slice(out.indexOf("review text: ") + "review text: ".length);
        // A lone high surrogate (U+D83D without its pair) is what a naive
        // slice leaves behind — U+FFFD only comes from a lossy decode.
        // Two observable forms of a split pair: the lone high surrogate
        // itself, and the U+FFFD the output pipeline's encode/decode turns
        // it into.
        expect(printed).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
        expect(printed).not.toContain("\uFFFD");
        expect(printed).toContain("\u2026");
      });

      it("status says the review text was cut short (#1704)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_1",
            repo: "acme/widgets",
            prNumber: 42,
            status: "completed",
            github: {
              checked: true,
              review: {
                author: "hermes[bot]",
                state: "COMMENTED",
                commitId: "abc1234",
                body: "x".repeat(100),
                bodyTruncated: true,
              },
            },
          })),
        });
        const io = fakeIo();
        await runCommand(["review", "status"], { client, io });
        expect(io.written.join("")).toContain("the review text was cut short");
      });

      it("stop sends the run id and prints the resulting status", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({ runId: "run_1", status: "stopping" })),
        });
        const io = fakeIo();
        expect(await runCommand(["review", "stop", "run_1"], { client, io })).toBe(0);
        expect(client.request).toHaveBeenCalledWith("reviews.stop", { runId: "run_1" });
        expect(io.written.join("")).toContain("review run run_1: stopping");
      });

      it("stop without exactly one run id is a usage error", async () => {
        const client = fakeClient();
        const io = fakeIo();
        expect(await runCommand(["review", "stop"], { client, io })).toBe(2);
        expect(io.stderr.write).toHaveBeenCalledWith(
          expect.stringContaining("usage: mullion review stop <runId>"),
        );
        expect(client.request).not.toHaveBeenCalled();
      });

      it("surfaces a server error (e.g. the cooldown) with a non-zero exit", async () => {
        const client = fakeClient({
          request: vi.fn(async () => {
            throw new MullionSocketError(409, "wait 120s before requesting another");
          }),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(1);
        expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining("wait 120s"));
      });
    });
  });
});
