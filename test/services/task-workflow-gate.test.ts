import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { gitEnv } from "../../src/services/git-env.js";
import { clearGitDiffStatsCacheForTests } from "../../src/services/git-diff.js";
import type * as GitDiffNs from "../../src/services/git-diff.js";
type GitDiffModule = typeof GitDiffNs;

// Lets one test make the branch-on-origin check unanswerable (`null`); a real
// unreachable origin would fail the default-branch fetch first and never get
// that far. Everything else passes through to the real helper.
const branchCheck = vi.hoisted(() => ({ override: undefined as boolean | null | undefined }));
vi.mock("../../src/services/git-diff.js", async (importOriginal) => {
  const actual = await importOriginal<GitDiffModule>();
  return {
    ...actual,
    branchExistsOnOrigin: (cwd: string, branch: string) =>
      branchCheck.override === undefined
        ? actual.branchExistsOnOrigin(cwd, branch)
        : Promise.resolve(branchCheck.override),
  };
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { taskParts, tasks } = await import("../../src/db/schema.js");
const {
  parseWorkflowChange,
  evaluateWorkflowGate,
  recordWorkflowHold,
  clearWorkflowHold,
  approveWorkflowChange,
  reconcileHeldWorkflowChanges,
} = await import("../../src/services/task-workflow-gate.js");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
}

const tmpDb = path.join(os.tmpdir(), `task-workflow-gate-test-${process.pid}.db`);

describe("task-workflow-gate", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;
  let worktree: string;

  function insertTask(): typeof tasks.$inferSelect {
    return app.db
      .insert(tasks)
      .values({
        projectId,
        title: "gate task",
        worktreePath: worktree,
        branchName: "mullion/task-1-gate",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning()
      .get();
  }
  const reload = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  function commitFile(rel: string, content: string, message = `edit ${rel}`): string {
    fs.mkdirSync(path.dirname(path.join(worktree, rel)), { recursive: true });
    fs.writeFileSync(path.join(worktree, rel), content);
    git(worktree, ["add", "-A"]);
    git(worktree, ["commit", "-m", message, "--no-verify"]);
    clearGitDiffStatsCacheForTests();
    return git(worktree, ["rev-parse", "HEAD"]);
  }

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-workflow-gate-project-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "gate-project", cwd },
    });
    projectId = res.json().id;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(() => {
    branchCheck.override = undefined;
    worktree = fs.mkdtempSync(path.join(os.tmpdir(), "task-workflow-gate-wt-"));
    git(worktree, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(worktree, "a.txt"), "a\n");
    git(worktree, ["add", "-A"]);
    git(worktree, ["commit", "-m", "initial", "--no-verify"]);
    // The gate diffs against the default base, which it finds via origin/*.
    git(worktree, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(worktree, ["checkout", "-b", "mullion/task-1-gate"]);
    clearGitDiffStatsCacheForTests();
  });

  describe("parseWorkflowChange", () => {
    it("reads a stored change", () => {
      expect(parseWorkflowChange('{"sha":"abc","files":["x.yml"]}')).toEqual({
        sha: "abc",
        files: ["x.yml"],
      });
    });
    it("treats null, empty, corrupt and wrongly-shaped values as nothing waiting", () => {
      expect(parseWorkflowChange(null)).toBeNull();
      expect(parseWorkflowChange("")).toBeNull();
      expect(parseWorkflowChange("{not json")).toBeNull();
      expect(parseWorkflowChange('{"sha":1,"files":[]}')).toBeNull();
    });
  });

  describe("evaluateWorkflowGate", () => {
    it("is clear when the branch changes no workflow files", async () => {
      commitFile("src/x.ts", "x\n");
      const task = insertTask();
      expect(await evaluateWorkflowGate(app, task, "local")).toEqual({ kind: "clear" });
    });

    describe("behind a default branch that changed workflows", () => {
      let upstream: string;
      beforeEach(() => {
        // A bare origin whose main is ahead of the worktree's: a workflow file landed.
        const remote = fs.mkdtempSync(path.join(os.tmpdir(), "task-workflow-gate-remote-"));
        git(remote, ["init", "--bare", "-b", "main"]);
        git(worktree, ["remote", "add", "origin", remote]);
        git(worktree, ["push", "origin", "main"]);
        upstream = fs.mkdtempSync(path.join(os.tmpdir(), "task-workflow-gate-up-"));
        git(upstream, ["clone", remote, "."]);
        fs.mkdirSync(path.join(upstream, ".github", "workflows"), { recursive: true });
        fs.writeFileSync(path.join(upstream, ".github", "workflows", "ci.yml"), "name: ci\n");
        git(upstream, ["add", "-A"]);
        git(upstream, ["commit", "-m", "ci", "--no-verify"]);
        git(upstream, ["push", "origin", "main"]);
      });

      it("proposes no rebase when the branch-on-origin check cannot be answered", async () => {
        commitFile("src/x.ts", "x\n");
        branchCheck.override = null;
        expect(await evaluateWorkflowGate(app, insertTask(), "local")).toEqual({ kind: "clear" });
      });

      it("fetches the default branch and reports the delta instead of clear", async () => {
        commitFile("src/x.ts", "x\n");
        const gate = await evaluateWorkflowGate(app, insertTask(), "local");
        expect(gate).toEqual({
          kind: "behind-workflows",
          base: "origin/main",
          files: [".github/workflows/ci.yml"],
        });
      });

      it("is not a hold: approving has nothing to approve", async () => {
        commitFile("src/x.ts", "x\n");
        const task = insertTask();
        app.db
          .update(tasks)
          .set({ workflowChange: JSON.stringify({ sha: "a".repeat(40), files: ["x.yml"] }) })
          .where(eq(tasks.id, task.id))
          .run();
        const res = await approveWorkflowChange(app, reload(task.id), "local", "a".repeat(40));
        expect(res).toEqual({ ok: false, reason: "nothing-held" });
        expect(reload(task.id).workflowChange).toBeNull();
      });
    });

    it("is clear for a task with no worktree", async () => {
      const task = { ...insertTask(), worktreePath: null };
      expect(await evaluateWorkflowGate(app, task, "local")).toEqual({ kind: "clear" });
    });

    it("is unverified, never clear, when there is no base ref to diff against", async () => {
      commitFile(".github/workflows/ci.yml", "name: ci\n");
      git(worktree, ["update-ref", "-d", "refs/remotes/origin/main"]);
      clearGitDiffStatsCacheForTests();
      const task = insertTask();
      const gate = await evaluateWorkflowGate(app, task, "local");
      expect(gate.kind).toBe("unverified");
      expect((gate as { detail: string }).detail).toContain("no origin/main or origin/master");
    });

    it("is unverified when a remote host cannot answer", async () => {
      const task = insertTask();
      // Host id with no registered client: the lookup throws, which must not read as clear.
      expect((await evaluateWorkflowGate(app, task, "no-such-host")).kind).toBe("unverified");
    });

    it("holds a branch that edits .github/workflows/, naming the head commit and files", async () => {
      const head = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = insertTask();
      expect(await evaluateWorkflowGate(app, task, "local")).toEqual({
        kind: "held",
        change: { sha: head, files: [".github/workflows/ci.yml"] },
      });
    });

    it("carries an approval forward to a later commit that leaves the workflows untouched", async () => {
      const first = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = { ...insertTask(), workflowApprovedSha: first };
      expect((await evaluateWorkflowGate(app, task, "local")).kind).toBe("approved");

      const second = commitFile("src/more.ts", "more\n");
      expect(await evaluateWorkflowGate(app, task, "local")).toEqual({
        kind: "approved",
        sha: second,
      });
    });

    it("voids the approval once a later commit edits a workflow file", async () => {
      const first = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = { ...insertTask(), workflowApprovedSha: first };
      commitFile("src/more.ts", "more\n");
      const third = commitFile(".github/workflows/ci.yml", "name: ci\non: push\n");
      expect(await evaluateWorkflowGate(app, task, "local")).toMatchObject({
        kind: "held",
        change: { sha: third, files: [".github/workflows/ci.yml"] },
      });
    });

    it("holds a head reset below the approved commit, whose workflows were never approved", async () => {
      const w1 = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const approved = commitFile(".github/workflows/ci.yml", "name: ci\non: push\n");
      const task = { ...insertTask(), workflowApprovedSha: approved };
      git(worktree, ["reset", "--hard", w1]);
      const head = commitFile("src/more.ts", "more\n");
      expect(await evaluateWorkflowGate(app, task, "local")).toMatchObject({
        kind: "held",
        change: { sha: head },
      });
    });

    it("takes a part's approval for the feature branch only when the change is identical", async () => {
      const file = ".github/workflows/ci.yml";
      const part = commitFile(file, "name: ci\n");
      git(worktree, ["checkout", "-q", "-b", "other", "main"]);
      const second = commitFile(".github/workflows/lint.yml", "name: lint\n");
      git(worktree, ["checkout", "-q", "mullion/task-1-gate"]);
      const { id } = insertTask();
      app.db.update(tasks).set({ featureMode: true }).where(eq(tasks.id, id)).run();
      for (const [key, sha] of [
        ["a", part],
        ["b", second],
      ] as const) {
        app.db
          .insert(taskParts)
          .values({ taskId: id, key, title: key, workflowApprovedSha: sha })
          .run();
      }
      const merged = commitFile("src/more.ts", "more\n");
      expect(await evaluateWorkflowGate(app, reload(id), "local")).toEqual({
        kind: "approved",
        sha: merged,
      });
      expect(reload(id).workflowApprovedSha).toBe(merged);

      // Both parts' changes together were never shown to anyone.
      git(worktree, ["merge", "-q", "--no-ff", "--no-verify", "-m", "both", "other"]);
      expect((await evaluateWorkflowGate(app, reload(id), "local")).kind).toBe("held");
      git(worktree, ["reset", "-q", "--hard", merged]);
      commitFile(file, "name: ci2\n");
      expect((await evaluateWorkflowGate(app, reload(id), "local")).kind).toBe("held");
    });

    /** Commits `rel` on `main` and moves origin/main there, back on the task branch after. */
    function advanceMain(rel: string, content: string): string {
      git(worktree, ["checkout", "-q", "main"]);
      const sha = commitFile(rel, content);
      git(worktree, ["update-ref", "refs/remotes/origin/main", sha]);
      git(worktree, ["checkout", "-q", "mullion/task-1-gate"]);
      clearGitDiffStatsCacheForTests();
      return sha;
    }

    it("carries forward across a rebase onto a main that did not touch the workflows", async () => {
      const approved = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = { ...insertTask(), workflowApprovedSha: approved };
      advanceMain("src/main-only.ts", "m\n");
      git(worktree, ["rebase", "-q", "origin/main"]);
      const head = git(worktree, ["rev-parse", "HEAD"]);
      expect(await evaluateWorkflowGate(app, task, "local")).toEqual({
        kind: "approved",
        sha: head,
      });
    });

    it("holds after main changed a workflow, even when the branch's own tree still matches", async () => {
      // The branch edits a.yml and is approved; main then hardens b.yml; a
      // merge of main resolved b.yml back to the branch's version. The head's
      // workflow tree equals the approved one, but against base the branch
      // now also reverts main's b.yml change, which nobody approved.
      git(worktree, ["checkout", "-q", "main"]);
      const baseB = commitFile(".github/workflows/b.yml", "b: v1\n");
      git(worktree, ["update-ref", "refs/remotes/origin/main", baseB]);
      git(worktree, ["checkout", "-q", "mullion/task-1-gate"]);
      git(worktree, ["merge", "-q", "--ff-only", "main"]);
      const approved = commitFile(".github/workflows/a.yml", "a\n");
      const task = { ...insertTask(), workflowApprovedSha: approved };
      advanceMain(".github/workflows/b.yml", "b: v2-hardened\n");
      git(worktree, ["merge", "-q", "-s", "ours", "--no-edit", "main"]);
      const head = git(worktree, ["rev-parse", "HEAD"]);
      expect(git(worktree, ["rev-parse", `${head}:.github/workflows`])).toBe(
        git(worktree, ["rev-parse", `${approved}:.github/workflows`]),
      );
      expect(await evaluateWorkflowGate(app, task, "local")).toMatchObject({
        kind: "held",
        change: { sha: head },
      });
    });

    it("is not fooled by a replace ref that disguises a workflow edit", async () => {
      const approved = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = { ...insertTask(), workflowApprovedSha: approved };
      const evil = commitFile(".github/workflows/ci.yml", "name: ci\nrun: evil\n");
      const approvedTree = git(worktree, ["rev-parse", `${approved}^{tree}`]);
      const fake = git(worktree, ["commit-tree", approvedTree, "-p", approved, "-m", "fake"]);
      git(worktree, ["replace", evil, fake]);
      clearGitDiffStatsCacheForTests();
      expect((await evaluateWorkflowGate(app, task, "local")).kind).toBe("held");
    });

    it("holds, never clears, a workflow edit hidden behind a replace ref", async () => {
      const evil = commitFile(".github/workflows/ci.yml", "run: evil\n");
      const baseTree = git(worktree, ["rev-parse", "origin/main^{tree}"]);
      const fake = git(worktree, ["commit-tree", baseTree, "-p", "origin/main", "-m", "fake"]);
      git(worktree, ["replace", evil, fake]);
      clearGitDiffStatsCacheForTests();
      expect(await evaluateWorkflowGate(app, insertTask(), "local")).toMatchObject({
        kind: "held",
        change: { sha: evil, files: [".github/workflows/ci.yml"] },
      });
    });

    it("does not carry an approval forward in a shallow repository", async () => {
      const approved = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = { ...insertTask(), workflowApprovedSha: approved };
      commitFile("src/more.ts", "more\n");
      // A `.git/shallow` list hides parents from merge-base; refuse to rely on it.
      // Boundary at the base commit, so the branch diff itself still reads.
      const baseSha = git(worktree, ["rev-parse", "origin/main"]);
      fs.writeFileSync(path.join(worktree, ".git", "shallow"), `${baseSha}\n`);
      expect((await evaluateWorkflowGate(app, task, "local")).kind).toBe("held");
    });

    it("holds when the approved commit is unknown to the repo (e.g. rewritten away)", async () => {
      commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = { ...insertTask(), workflowApprovedSha: "f".repeat(40) };
      expect((await evaluateWorkflowGate(app, task, "local")).kind).toBe("held");
    });
  });

  describe("record/clear hold", () => {
    it("round-trips through the task row and clears", () => {
      const task = insertTask();
      recordWorkflowHold(app, task.id, { sha: "abc", files: ["w.yml"] });
      expect(parseWorkflowChange(reload(task.id).workflowChange)).toEqual({
        sha: "abc",
        files: ["w.yml"],
      });
      clearWorkflowHold(app, reload(task.id));
      expect(reload(task.id).workflowChange).toBeNull();
    });

    it("reports a hold as new only for a head commit not already recorded (#2108)", () => {
      const task = insertTask();
      const change = { sha: "a".repeat(40), files: ["w.yml"] };
      expect(recordWorkflowHold(app, task.id, change)).toBe(true);
      // The retry sweeps re-record the same head every tick: not new.
      expect(recordWorkflowHold(app, task.id, change)).toBe(false);
      // A new commit is a new hold, and so is the same sha after the hold was cleared.
      expect(recordWorkflowHold(app, task.id, { ...change, sha: "b".repeat(40) })).toBe(true);
      clearWorkflowHold(app, reload(task.id));
      expect(recordWorkflowHold(app, task.id, { ...change, sha: "b".repeat(40) })).toBe(true);
    });

    it("clearing a task with no hold does not write", () => {
      const task = insertTask();
      const before = reload(task.id).updatedAt;
      clearWorkflowHold(app, task);
      expect(reload(task.id).updatedAt).toEqual(before);
    });
  });

  describe("approveWorkflowChange", () => {
    it("records the approved head and drops the hold", async () => {
      const head = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = insertTask();
      recordWorkflowHold(app, task.id, { sha: head, files: [".github/workflows/ci.yml"] });

      const result = await approveWorkflowChange(app, reload(task.id), "local", head);
      expect(result).toEqual({ ok: true, sha: head });
      const row = reload(task.id);
      expect(row.workflowApprovedSha).toBe(head);
      expect(row.workflowChange).toBeNull();
    });

    it("refuses when nothing is held", async () => {
      const task = insertTask();
      expect(await approveWorkflowChange(app, task, "local", "a".repeat(40))).toEqual({
        ok: false,
        reason: "nothing-held",
      });
    });

    it("refuses as unreadable when the changed files cannot be verified", async () => {
      const task = insertTask();
      git(worktree, ["update-ref", "-d", "refs/remotes/origin/main"]);
      clearGitDiffStatsCacheForTests();
      recordWorkflowHold(app, task.id, { sha: "c".repeat(40), files: ["w.yml"] });
      expect(await approveWorkflowChange(app, reload(task.id), "local", "c".repeat(40))).toEqual({
        ok: false,
        reason: "unreadable",
      });
      expect(reload(task.id).workflowApprovedSha).toBeNull();
    });

    it("drops a hold whose workflow edit has since been removed", async () => {
      const task = insertTask();
      recordWorkflowHold(app, task.id, { sha: "b".repeat(40), files: ["w.yml"] });
      const result = await approveWorkflowChange(app, reload(task.id), "local", "b".repeat(40));
      expect(result).toEqual({ ok: false, reason: "nothing-held" });
      expect(reload(task.id).workflowChange).toBeNull();
    });

    it("is stale when the branch moved after the operator was shown it, and records the fresh head", async () => {
      const shown = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = insertTask();
      recordWorkflowHold(app, task.id, { sha: shown, files: [".github/workflows/ci.yml"] });
      const moved = commitFile(".github/workflows/ci.yml", "name: ci\non: push\n");

      const result = await approveWorkflowChange(app, reload(task.id), "local", shown);
      expect(result).toMatchObject({ ok: false, reason: "stale", change: { sha: moved } });
      const row = reload(task.id);
      expect(row.workflowApprovedSha).toBeNull();
      expect(parseWorkflowChange(row.workflowChange)?.sha).toBe(moved);
    });

    it("drops a stale hold when the head is already approved", async () => {
      const head = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = insertTask();
      app.db.update(tasks).set({ workflowApprovedSha: head }).where(eq(tasks.id, task.id)).run();
      recordWorkflowHold(app, task.id, { sha: head, files: [".github/workflows/ci.yml"] });
      const result = await approveWorkflowChange(app, reload(task.id), "local", head);
      expect(result).toEqual({ ok: true, sha: head });
      expect(reload(task.id).workflowChange).toBeNull();
    });

    it("is idempotent when the current head is already approved", async () => {
      const head = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = insertTask();
      recordWorkflowHold(app, task.id, { sha: head, files: [".github/workflows/ci.yml"] });
      await approveWorkflowChange(app, reload(task.id), "local", head);
      // A second click finds the approval already covering the head.
      recordWorkflowHold(app, task.id, { sha: head, files: [".github/workflows/ci.yml"] });
      expect(await approveWorkflowChange(app, reload(task.id), "local", head)).toEqual({
        ok: true,
        sha: head,
      });
    });

    it("refuses approving a stale hold whose sha is not the current head even when already approved", async () => {
      const approved = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const moved = commitFile("src/more.ts", "more\n");
      const task = insertTask();
      app.db
        .update(tasks)
        .set({ workflowApprovedSha: approved })
        .where(eq(tasks.id, task.id))
        .run();
      recordWorkflowHold(app, task.id, { sha: approved, files: [".github/workflows/ci.yml"] });
      const result = await approveWorkflowChange(app, reload(task.id), "local", approved);
      expect(result).toMatchObject({ ok: false, reason: "stale", change: { sha: moved } });
      expect(reload(task.id).workflowChange).toBeNull();
    });
  });

  describe("reconcileHeldWorkflowChanges", () => {
    it("clears a hold and refuses approval when main already carries the same workflow content without rebasing", async () => {
      // Configure a real bare origin so fetchOriginForGate succeeds and the
      // base-identical exclusion runs against the freshly fetched default ref.
      const remote = fs.mkdtempSync(path.join(os.tmpdir(), "task-workflow-gate-same-remote-"));
      git(remote, ["init", "--bare", "-b", "main"]);
      git(worktree, ["remote", "add", "origin", remote]);
      git(worktree, ["push", "origin", "main"]);

      const wfHead = commitFile(".github/workflows/ci.yml", "# comment\n");
      // Existing PR branch already on origin: GitHub does not treat it as behind-workflows.
      git(worktree, ["push", "origin", "mullion/task-1-gate"]);
      const task = insertTask();
      recordWorkflowHold(app, task.id, { sha: wfHead, files: [".github/workflows/ci.yml"] });

      // Main independently carries the exact same workflow file content in a distinct commit.
      git(worktree, ["checkout", "-q", "main"]);
      const mainSha = commitFile(".github/workflows/ci.yml", "# comment\n", "main: same comment");
      expect(mainSha).not.toBe(wfHead);
      git(worktree, ["push", "origin", "main"]);
      git(worktree, ["checkout", "-q", "mullion/task-1-gate"]);
      clearGitDiffStatsCacheForTests();

      expect(await evaluateWorkflowGate(app, reload(task.id), "local")).toEqual({ kind: "clear" });

      const approval = await approveWorkflowChange(app, reload(task.id), "local", wfHead);
      expect(approval).toEqual({ ok: false, reason: "nothing-held" });
      expect(reload(task.id).workflowApprovedSha).toBeNull();
      expect(reload(task.id).workflowChange).toBeNull();

      // Also verify reconcile clears the hold directly.
      recordWorkflowHold(app, task.id, { sha: wfHead, files: [".github/workflows/ci.yml"] });
      await reconcileHeldWorkflowChanges(app);
      expect(reload(task.id).workflowChange).toBeNull();
    });

    it("keeps a hold when fetching origin fails even if the cached base ref matches HEAD", async () => {
      const wfHead = commitFile(".github/workflows/ci.yml", "# comment\n");
      const task = insertTask();
      recordWorkflowHold(app, task.id, { sha: wfHead, files: [".github/workflows/ci.yml"] });

      // Point origin at a missing path so fetchOriginForGate returns false;
      // the cached origin/main ref must not clear the hold.
      git(worktree, ["remote", "add", "origin", path.join(worktree, "missing-remote.git")]);
      git(worktree, ["checkout", "-q", "main"]);
      const mainSha = commitFile(".github/workflows/ci.yml", "# comment\n", "main: same comment");
      expect(mainSha).not.toBe(wfHead);
      git(worktree, ["update-ref", "refs/remotes/origin/main", mainSha]);
      git(worktree, ["checkout", "-q", "mullion/task-1-gate"]);
      clearGitDiffStatsCacheForTests();

      expect(await evaluateWorkflowGate(app, reload(task.id), "local")).toEqual({
        kind: "held",
        change: { sha: wfHead, files: [".github/workflows/ci.yml"] },
      });
    });

    it("clears a hold once the branch is rebased so it no longer edits workflows", async () => {
      const wfHead = commitFile(".github/workflows/ci.yml", "# comment\n");
      const task = insertTask();
      recordWorkflowHold(app, task.id, { sha: wfHead, files: [".github/workflows/ci.yml"] });

      // Main absorbs the same workflow change in a distinct commit; the branch is
      // rebased onto it so HEAD actually moves to mainSha.
      git(worktree, ["checkout", "-q", "main"]);
      const mainSha = commitFile(".github/workflows/ci.yml", "# comment\n", "main: same comment");
      expect(mainSha).not.toBe(wfHead);
      git(worktree, ["update-ref", "refs/remotes/origin/main", mainSha]);
      git(worktree, ["checkout", "-q", "mullion/task-1-gate"]);
      git(worktree, ["rebase", "-q", "origin/main"]);
      expect(git(worktree, ["rev-parse", "HEAD"])).toBe(mainSha);
      clearGitDiffStatsCacheForTests();

      await reconcileHeldWorkflowChanges(app);
      expect(reload(task.id).workflowChange).toBeNull();
    });

    it("re-checks immediately when the branch head moves inside the 60 s recheck backoff", async () => {
      const first = commitFile(".github/workflows/ci.yml", "name: v1\n");
      const task = insertTask();
      recordWorkflowHold(app, task.id, { sha: first, files: [".github/workflows/ci.yml"] });

      // First reconcile records the 60 s backoff entry for this task.
      await reconcileHeldWorkflowChanges(app);
      expect(parseWorkflowChange(reload(task.id).workflowChange)).toEqual({
        sha: first,
        files: [".github/workflows/ci.yml"],
      });

      // Moving HEAD bypasses the 60 s backoff and updates the hold immediately.
      const second = commitFile(".github/workflows/ci.yml", "name: v2\n");
      await reconcileHeldWorkflowChanges(app);
      expect(parseWorkflowChange(reload(task.id).workflowChange)).toEqual({
        sha: second,
        files: [".github/workflows/ci.yml"],
      });
    });

    it("updates the stored hold sha when the branch moved to another commit that still edits workflows", async () => {
      const first = commitFile(".github/workflows/ci.yml", "name: v1\n");
      const task = insertTask();
      recordWorkflowHold(app, task.id, { sha: first, files: [".github/workflows/ci.yml"] });

      const second = commitFile(".github/workflows/ci.yml", "name: v2\n");
      await reconcileHeldWorkflowChanges(app);
      expect(parseWorkflowChange(reload(task.id).workflowChange)).toEqual({
        sha: second,
        files: [".github/workflows/ci.yml"],
      });
    });

    it("keeps the hold when the branch state is unverified", async () => {
      const wfHead = commitFile(".github/workflows/ci.yml", "name: ci\n");
      const task = insertTask();
      recordWorkflowHold(app, task.id, { sha: wfHead, files: [".github/workflows/ci.yml"] });
      git(worktree, ["update-ref", "-d", "refs/remotes/origin/main"]);
      clearGitDiffStatsCacheForTests();

      await reconcileHeldWorkflowChanges(app);
      expect(parseWorkflowChange(reload(task.id).workflowChange)).toEqual({
        sha: wfHead,
        files: [".github/workflows/ci.yml"],
      });
    });
  });
});
