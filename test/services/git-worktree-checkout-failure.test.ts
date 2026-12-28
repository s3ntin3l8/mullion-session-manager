import { describe, it, expect, vi, beforeEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import {
  checkoutBranchWorktree,
  createWorktree,
  gitStderrTail,
  isCheckoutFailure,
  resumeTaskWorktree,
} from "../../src/services/git-worktree.js";
import { git, createRepo } from "../helpers/git-worktree-fixture.js";
import { checkoutFailureDetail } from "../../src/services/dock-branch-checkout.js";

const requestViaChannelMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/agent-channel-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, requestViaChannel: requestViaChannelMock };
});

const { RemoteHostClient } = await import("../../src/services/remote-host-client.js");

// Issue #3620 — a checkout or worktree git refuses reports git's own reason
// (the tail of its stderr) and the command, on every host, instead of a bare
// null that every caller turned into "Failed to create worktree".

describe("gitStderrTail", () => {
  it.each<[string, Parameters<typeof gitStderrTail>, string]>([
    [
      "keeps the last lines, where git prints its fatal reason",
      ["hint: one\nhint: two\n\nPreparing worktree\nfatal: invalid reference: x\n"],
      "hint: two\nPreparing worktree\nfatal: invalid reference: x",
    ],
    [
      "caps from the end, so the reason survives a long message",
      [`${"a".repeat(500)}\nfatal: no`, 3, 20],
      `${"a".repeat(10)}\nfatal: no`,
    ],
    ["is empty when git printed nothing", ["\n  \n"], ""],
  ])("%s", (_name, args, expected) => {
    expect(gitStderrTail(...args)).toBe(expected);
  });

  it("drops carriage-return progress and keeps the errors", () => {
    const progress = Array.from({ length: 40 }, (_, i) => `Updating files:  ${i}% (${i}/40)`);
    const stderr =
      `Preparing worktree (new branch 'x')\n${progress.join("\r")}\r` +
      "error: unable to create file a/b: Filename too long\n" +
      "Updating files: 100% (40/40)\rUpdating files: 100% (40/40), done.\n" +
      "fatal: Could not reset index file to revision 'HEAD'.\r\n";
    expect(gitStderrTail(stderr)).toBe(
      "Preparing worktree (new branch 'x')\n" +
        "error: unable to create file a/b: Filename too long\n" +
        "fatal: Could not reset index file to revision 'HEAD'.",
    );
  });
});

describe("git's reason from a failed checkout or create", () => {
  let repo: string;

  beforeEach(() => {
    repo = createRepo();
  });

  // Issue #3762 — the three entry points share safe-path.ts's guard, which
  // scans the RAW path: a ".." segment is refused, and says so, even when it
  // resolves back to this very repo (the old normalize-first shape accepted it).
  it("refuses a cwd with a raw '..' segment at every entry point that takes one", async () => {
    fs.mkdirSync(path.join(repo, "sub"));
    git(repo, ["branch", "mullion/task-1-x"]);
    const dotted = `${repo}/sub/..`;
    const created = await createWorktree({ cwd: dotted, baseRef: "main", seed: "s1" });
    expect(created).toMatchObject({ created: false, reason: "invalid-cwd" });
    expect(created.detail).toMatch(/no '\.\.' segments/);
    const checkout = await checkoutBranchWorktree(dotted, "main");
    expect(isCheckoutFailure(checkout) && checkout.detail).toMatch(/no '\.\.' segments/);
    expect(await resumeTaskWorktree(dotted, "mullion/task-1-x")).toBeNull();
    // The plain path resumes, so the ".." is what refused it.
    expect(await resumeTaskWorktree(repo, "mullion/task-1-x")).not.toBeNull();
    // A caller-supplied baseDir gets the same guard and the same reason.
    const badBase = await createWorktree({
      cwd: repo,
      baseRef: "main",
      seed: "s1",
      baseDir: `${repo}/sub/..`,
    });
    expect(badBase).toMatchObject({ created: false, reason: "invalid-base-dir" });
    expect(badBase.detail).toMatch(/no '\.\.' segments/);
  });

  it("checkoutBranchWorktree: a branch the clone does not have", async () => {
    const result = await checkoutBranchWorktree(repo, "feat-tasks-mode");
    if (!isCheckoutFailure(result)) throw new Error("expected a failure");
    expect(result.detail).toMatch(/invalid reference: feat-tasks-mode/);
    expect(result.command).toMatch(
      /^git (-c core\.longpaths=true )?worktree add --detach .*dock-preview-.* feat-tasks-mode$/,
    );
  });

  it("createWorktree: the command beside git's reason", async () => {
    const result = await createWorktree({ cwd: repo, baseRef: "no-such-ref", seed: "s1" });
    expect(result).toMatchObject({
      created: false,
      reason: "no-such-ref",
      detail: expect.stringMatching(/invalid reference: no-such-ref/),
      command: expect.stringMatching(
        /^git (-c core\.longpaths=true )?worktree add --no-track -b mullion\/s1 .* no-such-ref$/,
      ),
    });
  });
});

describe("checkoutFailureDetail", () => {
  const failure = { failed: true as const, detail: "fatal: bad", command: "git x" };

  it("names a ref the host lacks and could not fetch, then git's reason", () => {
    expect(checkoutFailureDetail("b", "macbook", true, failure)).toBe(
      "b is not in macbook's clone and could not be fetched from origin — fatal: bad",
    );
    expect(checkoutFailureDetail("b", "macbook", true, null)).toBe(
      "b is not in macbook's clone and could not be fetched from origin",
    );
  });

  it("says when an older host sent no reason", () => {
    expect(checkoutFailureDetail("b", "macbook", false, null)).toBe(
      "could not check out b on macbook (the host did not report git's reason)",
    );
  });
});

describe("RemoteHostClient checkout", () => {
  beforeEach(() => {
    requestViaChannelMock.mockReset();
  });

  it("passes git's reason through when the agent sends one", async () => {
    const failure = { failed: true, detail: "fatal: invalid reference: x", command: "git x" };
    requestViaChannelMock.mockResolvedValue(failure);
    const client = new RemoteHostClient({
      hostId: "h1",
      resolveTransport: () => ({
        kind: "channel",
        channel: { carriedOperations: ["channel-requests", "channel-streams"] } as never,
      }),
    });
    await expect(client.git.checkoutBranchWorktree("/x/y", "x")).resolves.toEqual(failure);
  });
});
