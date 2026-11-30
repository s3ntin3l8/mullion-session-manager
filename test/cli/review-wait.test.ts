import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { runCommand } from "../../src/cli/core.mjs";

function fakeIo() {
  const written: Buffer[] = [];
  return {
    stdin: new EventEmitter(),
    stdout: { write: vi.fn((chunk: Buffer | string) => written.push(Buffer.from(chunk))) },
    stderr: { write: vi.fn() },
    written,
    getSize: () => ({ cols: 80, rows: 24 }),
    onResize: () => () => {},
    onInterrupt: () => {},
    setRawMode: vi.fn(),
    env: {},
    gitTarget: (): { repo?: string; branch?: string } => ({}),
  };
}

function fakeClient(overrides: Partial<{ request: unknown }> = {}) {
  return {
    tokenSource: "MULLION_AUTH_TOKEN",
    close: vi.fn(),
    request: vi.fn(async () => ({ ok: true })),
    openStream: vi.fn(),
    ...overrides,
  };
}

describe("mullion review wait", () => {
  const waitIo = (target: { repo?: string; branch?: string } = {}) => {
    const io = fakeIo();
    io.gitTarget = () => target;
    return io;
  };
  const text = (io: ReturnType<typeof fakeIo>) => io.written.join("");

  it("waits on a named run, with the checkout's PR target, stretching the socket timeout", async () => {
    const client = fakeClient({
      request: vi.fn(async () => ({
        state: "landed",
        runId: "run_1",
        verdict: "CHANGES_REQUESTED",
        author: "bot[bot]",
        body: "fix it",
        bodyTruncated: true,
        htmlUrl: "https://example.test/r",
      })),
    }) as ReturnType<typeof fakeClient> & { requestTimeoutMs?: number };
    const io = waitIo({ repo: "acme/.github", branch: "x" });
    const code = await runCommand(["review", "wait", "run_1", "--timeout", "30"], {
      client,
      io,
    });
    expect(code).toBe(0);
    // The inferred target only matters for a run the server does not track
    // (the repository's own workflow's).
    expect(client.request).toHaveBeenLastCalledWith("reviews.wait", {
      runId: "run_1",
      timeoutMs: 30_000,
      repo: "acme/.github",
      branch: "x",
    });
    expect(client.requestTimeoutMs).toBe(45_000);
    expect(text(io)).toContain("review run run_1 landed: bot[bot] CHANGES_REQUESTED");
    expect(text(io)).toContain("review text: fix it");
    expect(text(io)).toContain("cut short");
    expect(text(io)).toContain("review: https://example.test/r");
  });

  it("resolves the PR like review status when no run is named", async () => {
    const client = fakeClient({
      request: vi.fn(async () => ({
        state: "pending",
        timedOut: true,
        runId: "run_1",
        runStatus: "running",
        landedSignal: "ok",
      })),
    }) as ReturnType<typeof fakeClient> & { requestTimeoutMs?: number };
    const io = waitIo({ repo: "acme/widgets", branch: "feat/x" });
    await runCommand(["review", "wait", "--pr", "4"], { client, io });
    expect(client.request).toHaveBeenCalledWith("reviews.wait", {
      prNumber: 4,
      repo: "acme/widgets",
    });
    // Default 600s plus the slack.
    expect(client.requestTimeoutMs).toBe(615_000);
    expect(text(io)).toContain("not landed yet (running) — wait again");
  });

  it("takes --repo/--branch and --session explicitly", async () => {
    const client = fakeClient({ request: vi.fn(async () => ({ state: "not_found" })) });
    const io = waitIo();
    await runCommand(["--session", "9", "review", "wait", "--repo", "a/b", "--branch", "x"], {
      client,
      io,
    });
    expect(client.request).toHaveBeenCalledWith("reviews.wait", {
      repo: "a/b",
      branch: "x",
      sessionId: "9",
    });
    expect(text(io)).toContain("no review run is known for it");
  });

  it.each([
    [{ state: "failed", runId: "r", runStatus: "cancelled" }, "ended without a review: cancelled"],
    [{ state: "superseded", runId: "r", supersededBy: "r2" }, "replaced by a newer run, r2"],
    [{ state: "untracked", runId: "r", runStatus: "running" }, "started outside this Mullion"],
    [{ state: "untracked" }, "(unknown)"],
    [
      { state: "pending", timedOut: true, runId: "r", landedSignal: "unconfirmed" },
      "cannot see whether it landed (unconfirmed",
    ],
    [
      {
        state: "pending",
        timedOut: true,
        runId: "r",
        runStatus: "completed",
        landedSignal: "ok",
      },
      "Hermes reports the run completed, but no review has landed yet",
    ],
    [{ state: "pending", timedOut: true, landedSignal: "ok" }, "status not read yet"],
    [{ state: "landed" }, "review landed: the review bot reviewed"],
  ])("prints %o", async (result, expected) => {
    const io = waitIo();
    await runCommand(["review", "wait", "r"], {
      client: fakeClient({ request: vi.fn(async () => result) }),
      io,
    });
    expect(text(io)).toContain(expected);
  });

  it("sends a run id together with a PR target", async () => {
    const client = fakeClient({ request: vi.fn(async () => ({ state: "not_found" })) });
    await runCommand(["--session", "9", "review", "wait", "r", "--pr", "4"], {
      client,
      io: waitIo(),
    });
    expect(client.request).toHaveBeenCalledWith("reviews.wait", {
      runId: "r",
      prNumber: 4,
      sessionId: "9",
    });
  });

  it("refuses a bad --pr, a bad --timeout, or two ids", async () => {
    for (const args of [
      ["--pr", "0"],
      ["--timeout", "-1"],
      ["a", "b"],
    ]) {
      const client = fakeClient();
      const code = await runCommand(["review", "wait", ...args], { client, io: waitIo() });
      expect(code, args.join(" ")).not.toBe(0);
      expect(client.request).not.toHaveBeenCalled();
    }
  });
});
