import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  CancelTaskResultV2Schema,
  CreateTaskResultV2Schema,
  GetTaskResultV2Schema,
  UpdateTaskResultV2Schema,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import {
  MAX_SETTLED_TASKS,
  TASKS_EXTENSION,
  TASK_GET_WINDOW_MS,
  TASK_GRACE_MS,
  MAX_TASK_ID_LENGTH,
  TaskIdError,
  callToolResult,
  createTaskRunner,
  declaresTasks,
  decodeTaskId,
  encodeTaskId,
  heldTaskId,
} from "../../src/mcp/tasks.mjs";
import { stampResult } from "../../src/mcp/protocol.mjs";
import { TOOLS } from "../../src/mcp/tools.mjs";

// Issue #3641 — the MCP tasks extension for the long waits (src/mcp/tasks.mjs).
// Results are checked against the extension's own `core/v2` schemas, after
// the modern-era stamping server.mjs applies.

const TASKS_CLAIM = { clientCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } };
const SERVER_INFO = { name: "mullion", version: "0.1.0" };
const stamp = (method: string, result: Record<string, unknown>) =>
  stampResult(method, result, { serverInfo: SERVER_INFO });

type Deferred = { resolve: (v: unknown) => void; reject: (e: unknown) => void };

/** A task-eligible tool whose every call waits until the test settles it, and
 * records what it was called with. */
function heldTool(name = "wait_for_session") {
  const calls: Array<{ args: Record<string, unknown>; signal: AbortSignal }> = [];
  const pending: Deferred[] = [];
  const tool = {
    name,
    task: {
      timeoutMs: (args: { timeoutSeconds?: number; bad?: boolean }) => {
        if (args.bad) throw new Error("sessionId is required");
        return (args.timeoutSeconds ?? 900) * 1000;
      },
    },
    handler: (args: Record<string, unknown>, _client: unknown, ctx: { signal: AbortSignal }) => {
      calls.push({ args, signal: ctx.signal });
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
        ctx.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    },
  };
  return { tool, calls, pending };
}

describe("mcp/tasks.mjs (issue #3641)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("task ids", () => {
    const task = {
      tool: "wait_for_session",
      args: { sessionId: "5", afterSeq: 3 },
      createdAt: 1_796_236_807_000,
      deadline: 1_796_237_707_000,
      nonce: "AbCdEfGh",
    };
    const b64 = (v: unknown) => `mt1.${Buffer.from(JSON.stringify(v)).toString("base64url")}`;

    it("round-trips everything a rebuilt wait needs, to the second", () => {
      const id = encodeTaskId(task)!;
      expect(decodeTaskId(id)).toEqual({ held: false, ...task });
      expect(
        decodeTaskId(encodeTaskId({ ...task, createdAt: task.createdAt + 400 })!).createdAt,
      ).toBe(task.createdAt);
    });

    it("stays within the 128 characters Claude Code accepts", () => {
      const id = encodeTaskId({
        ...task,
        args: { sessionId: "12345", afterSeq: 123456, until: ["done", "blocked", "failed"] },
      });
      expect(id!.length).toBeLessThanOrEqual(MAX_TASK_ID_LENGTH);
      expect(
        encodeTaskId({
          ...task,
          tool: "wait_for_review",
          args: { run_id: "run-1234", pr_number: 3710 },
        })!.length,
      ).toBeLessThanOrEqual(MAX_TASK_ID_LENGTH);
    });

    it("has no self-describing id for arguments that would not fit", () => {
      expect(
        encodeTaskId({
          ...task,
          tool: "wait_for_review",
          args: { repo: "some-org/a-repository-name", branch: "feat/a-very-long-branch-name-here" },
        }),
      ).toBeUndefined();
      expect(decodeTaskId(heldTaskId("AbCdEfGhIjKl"))).toEqual({ held: true });
    });

    it("drops arguments that are not part of the wait", () => {
      const id = encodeTaskId({ ...task, args: { sessionId: "5", timeoutSeconds: 60 } })!;
      expect(decodeTaskId(id)).toMatchObject({ args: { sessionId: "5" } });
    });

    it.each([
      ["not a string", 42],
      ["a foreign prefix", "abc"],
      ["garbage after the prefix", "mt1.%%%"],
      ["JSON that is not an array", b64({ t: "s" })],
      ["too short an array", b64(["s", "1", "2"])],
      ["an unknown tool code", b64(["k", "1", "2", "n"])],
      ["times that are not base 36", b64(["s", "1.5", "2", "n"])],
      ["a deadline before its creation", b64(["s", "z", "1", "n"])],
      ["more arguments than the tool has", b64(["s", "1", "2", "n", "5", 1, [], "x"])],
      ["a held id with a bad nonce", "mt1h.!"],
      ["anything over 128 characters", `mt1.${"a".repeat(200)}`],
    ])("refuses %s", (_label, id) => {
      expect(() => decodeTaskId(id)).toThrow(TaskIdError);
    });
  });

  it("reads the extension off a request's declared capabilities", () => {
    expect(declaresTasks(TASKS_CLAIM)).toBe(true);
    expect(declaresTasks({ clientCapabilities: {} })).toBe(false);
    expect(declaresTasks({ clientCapabilities: { extensions: { [TASKS_EXTENSION]: true } } })).toBe(
      false,
    );
    expect(declaresTasks(undefined)).toBe(false);
  });

  it("turns a handler's return into a CallToolResult, as a blocking call does", () => {
    expect(callToolResult("hi", "t")).toEqual({
      content: [{ type: "text", text: "hi" }],
      isError: false,
    });
    expect(callToolResult({ content: [] }, "t")).toEqual({ content: [], isError: false });
    expect(() => callToolResult(5, "t")).toThrow("tool t returned neither");
  });

  it("marks exactly the long waits as task-eligible", () => {
    expect(TOOLS.filter((t) => "task" in t).map((t) => t.name)).toEqual([
      "wait_for_session",
      "wait_for_review",
    ]);
  });

  it("gives a task the tool's long default and its own validation, without a per-call cap", () => {
    const session = TOOLS.find((t) => t.name === "wait_for_session") as unknown as {
      task: { timeoutMs: (a: unknown, c: unknown) => number };
    };
    const review = TOOLS.find((t) => t.name === "wait_for_review") as unknown as typeof session;
    // Not Claude Code, and still the long default: a task holds no call open.
    expect(session.task.timeoutMs({ sessionId: "5" }, { host: "codex" })).toBe(900_000);
    expect(review.task.timeoutMs({}, { host: "codex" })).toBe(1_500_000);
    expect(session.task.timeoutMs({ sessionId: "5", timeoutSeconds: 9999 }, {})).toBe(3_600_000);
    expect(() => session.task.timeoutMs({}, {})).toThrow("sessionId is required");
    expect(() => session.task.timeoutMs({ sessionId: "5", afterSeq: -1 }, {})).toThrow("afterSeq");
    expect(() => review.task.timeoutMs({ run_id: "" }, {})).toThrow("run_id");
  });

  describe("the runner", () => {
    it("accepts only its own eligible tools, for a client that declares tasks", () => {
      const { tool } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      expect(runner.accepts(tool, TASKS_CLAIM)).toBe(true);
      expect(runner.accepts(tool, { clientCapabilities: {} })).toBe(false);
      expect(runner.accepts({ ...tool }, TASKS_CLAIM)).toBe(false);
    });

    it("answers a call that settles within the grace period directly, with no task", async () => {
      const { tool, pending } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const call = runner.call(tool, { sessionId: "5" });
      await vi.advanceTimersByTimeAsync(10);
      pending[0].resolve('{"status":"finished"}');
      await expect(call).resolves.toEqual({
        content: [{ type: "text", text: '{"status":"finished"}' }],
        isError: false,
      });
      expect(runner.liveCount).toBe(0);
    });

    it("answers a bad argument as the tool error it is, without starting a wait", async () => {
      const { tool, calls } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      await expect(runner.call(tool, { bad: true })).resolves.toEqual({
        content: [{ type: "text", text: "sessionId is required" }],
        isError: true,
      });
      expect(calls).toHaveLength(0);
    });

    it("answers a refusal inside the grace period as an error result", async () => {
      const { tool, pending } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const call = runner.call(tool, { sessionId: "5" });
      await vi.advanceTimersByTimeAsync(10);
      pending[0].reject(new Error("403 not your child"));
      await expect(call).resolves.toMatchObject({ isError: true });
    });

    it("turns a wait still running after the grace period into a task, and completes it", async () => {
      const { tool, calls, pending } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const call = runner.call(tool, { sessionId: "5", timeoutSeconds: 600 });
      await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
      const created = await call;
      expect(created).toMatchObject({
        resultType: "task",
        status: "working",
        ttlMs: null,
        pollIntervalMs: 10_000,
      });
      expect(CreateTaskResultV2Schema.safeParse(stamp("tools/call", created)).success).toBe(true);
      // ONE held call, with the task's whole timeout.
      expect(calls).toHaveLength(1);
      expect(calls[0].args).toEqual({ sessionId: "5", timeoutSeconds: 600 });

      const taskId = (created as { taskId: string }).taskId;
      const polling = runner.get(taskId);
      await vi.advanceTimersByTimeAsync(TASK_GET_WINDOW_MS);
      const working = await polling;
      expect(working).toMatchObject({ status: "working", taskId });
      expect(GetTaskResultV2Schema.safeParse(stamp("tasks/get", working)).success).toBe(true);

      // A poll waiting on the held call answers as soon as it settles.
      const finishing = runner.get(taskId);
      pending[0].resolve('{"status":"finished","timedOut":false}');
      const done = await finishing;
      expect(done).toMatchObject({
        status: "completed",
        result: {
          resultType: "complete",
          isError: false,
          content: [{ type: "text", text: '{"status":"finished","timedOut":false}' }],
        },
      });
      expect(GetTaskResultV2Schema.safeParse(stamp("tasks/get", done)).success).toBe(true);
      // The same terminal answer again, from what was kept: no second wait.
      await expect(runner.get(taskId)).resolves.toEqual(done);
      expect(calls).toHaveLength(1);
    });

    it("completes with the tool's error result when the held wait fails, and never crashes", async () => {
      const { tool, pending } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const call = runner.call(tool, { sessionId: "5" });
      await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
      const { taskId } = (await call) as { taskId: string };
      // Rejected while nobody polls: kept, not an unhandled rejection.
      pending[0].reject(new Error("session not found"));
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.liveCount).toBe(0);
      await expect(runner.get(taskId)).resolves.toMatchObject({
        status: "completed",
        result: { isError: true, content: [{ text: "session not found" }] },
      });
    });

    it("rebuilds a task it does not hold from its id alone (a restarted server)", async () => {
      const first = heldTool();
      const before = createTaskRunner({ tools: [first.tool], client: {} });
      const call = before.call(first.tool, { sessionId: "5", timeoutSeconds: 600 });
      await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
      const { taskId } = (await call) as { taskId: string };

      await vi.advanceTimersByTimeAsync(100_000);
      const second = heldTool();
      const after = createTaskRunner({ tools: [second.tool], client: {} });
      const polling = after.get(taskId);
      await vi.advanceTimersByTimeAsync(0);
      // The rebuilt wait has what is left of the deadline, the same arguments.
      expect(second.calls).toHaveLength(1);
      expect(second.calls[0].args.sessionId).toBe("5");
      // (The id keeps its times to the second, so allow one.)
      expect(
        Math.abs(Number(second.calls[0].args.timeoutSeconds) - (600 - 100 - TASK_GRACE_MS / 1000)),
      ).toBeLessThanOrEqual(1);
      await vi.advanceTimersByTimeAsync(TASK_GET_WINDOW_MS);
      await expect(polling).resolves.toMatchObject({ status: "working" });
    });

    it("still reads once, briefly, for a rebuilt task whose deadline has passed", async () => {
      const { tool, calls } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const taskId = encodeTaskId({
        tool: "wait_for_session",
        args: { sessionId: "5" },
        createdAt: Date.now() - 10_000,
        deadline: Date.now() - 5_000,
        nonce: "x",
      })!;
      void runner.get(taskId);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls[0].args.timeoutSeconds).toBe(1);
    });

    it("holds a task whose arguments do not fit an id, and fails it after a restart", async () => {
      const { tool, pending } = heldTool("wait_for_review");
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const args = { repo: "some-org/a-repository-name", branch: "feat/a-very-long-branch-name-x" };
      const call = runner.call(tool, args);
      await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
      const { taskId } = (await call) as { taskId: string };
      expect(taskId).toMatch(/^mt1h\./);
      expect(taskId.length).toBeLessThanOrEqual(MAX_TASK_ID_LENGTH);
      pending[0].resolve("landed");
      await expect(runner.get(taskId)).resolves.toMatchObject({ status: "completed" });

      const restarted = createTaskRunner({ tools: [tool], client: {} });
      const lost = await restarted.get(taskId);
      expect(lost).toMatchObject({
        status: "failed",
        error: { message: expect.stringContaining("Call the tool again") },
      });
      expect(GetTaskResultV2Schema.safeParse(stamp("tasks/get", lost)).success).toBe(true);
    });

    it("runs the real handler with the task's whole timeout, past a per-call cap", async () => {
      vi.stubEnv("MCP_TOOL_TIMEOUT", "60000");
      try {
        const tool = TOOLS.find((t) => t.name === "wait_for_session")!;
        const seen: number[] = [];
        const client = {
          waitForSession: ({ timeoutMs }: { timeoutMs: number }) => {
            seen.push(timeoutMs);
            return new Promise(() => {});
          },
        };
        const runner = createTaskRunner({ tools: TOOLS, client, host: "claude-code" });
        const call = runner.call(tool, { sessionId: "5" });
        await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
        await call;
        // Not MCP_TOOL_TIMEOUT - 5 s: a task holds no call open.
        expect(seen).toEqual([900_000]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([
      ["inside the grace period", 0],
      ["after it, with nobody polling", TASK_GRACE_MS + 10],
    ])("settles a handler that returns nothing usable %s as an error", async (_l, after) => {
      const tool = {
        name: "wait_for_session",
        task: { timeoutMs: () => 60_000 },
        handler: () => new Promise((resolve) => setTimeout(() => resolve(undefined), after)),
      };
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const call = runner.call(tool, { sessionId: "5" });
      await vi.advanceTimersByTimeAsync(TASK_GRACE_MS + 20);
      const first = (await call) as { taskId?: string; isError?: boolean };
      const result = first.taskId
        ? ((await runner.get(first.taskId)) as unknown as { result: unknown }).result
        : first;
      expect(result).toMatchObject({ isError: true });
      expect(runner.liveCount).toBe(0);
    });

    it("stops the wait, and answers nothing, when the call is cancelled in its grace period", async () => {
      const { tool, calls } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const controller = new AbortController();
      const call = runner.call(tool, { sessionId: "5" }, { signal: controller.signal });
      await vi.advanceTimersByTimeAsync(10);
      controller.abort();
      await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
      await expect(call).resolves.toBeUndefined();
      expect(calls[0].signal.aborted).toBe(true);
      expect(runner.liveCount).toBe(0);
    });

    it("answers a poll that a cancel overtook as cancelled, not as the abort's error", async () => {
      const { tool } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const call = runner.call(tool, { sessionId: "5" });
      await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
      const { taskId } = (await call) as { taskId: string };
      const polling = runner.get(taskId);
      runner.cancel(taskId);
      await expect(polling).resolves.toMatchObject({ status: "cancelled" });
    });

    it("does not rebuild past its live cap", async () => {
      const { tool } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {}, maxLive: 1 });
      const call = runner.call(tool, { sessionId: "5" });
      await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
      await call;
      const other = encodeTaskId({
        tool: "wait_for_session",
        args: { sessionId: "6" },
        createdAt: Date.now(),
        deadline: Date.now() + 60_000,
        nonce: "o",
      })!;
      await expect(runner.get(other)).resolves.toMatchObject({ status: "failed" });
    });

    it("cancels the waiting, not the work, and stays cancelled", async () => {
      const { tool, calls, pending } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const call = runner.call(tool, { sessionId: "5" });
      await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
      const created = (await call) as { taskId: string; createdAt: string };
      const { taskId } = created;

      const cancelled = runner.cancel(taskId);
      expect(CancelTaskResultV2Schema.safeParse(stamp("tasks/cancel", cancelled)).success).toBe(
        true,
      );
      // The held connection is closed (which ends the backend wait only).
      expect(calls[0].signal.aborted).toBe(true);
      expect(runner.liveCount).toBe(0);
      const after = await runner.get(taskId);
      expect(after).toMatchObject({ status: "cancelled", taskId });
      expect((after as { createdAt: string }).createdAt).toBe(created.createdAt);
      expect(GetTaskResultV2Schema.safeParse(stamp("tasks/get", after)).success).toBe(true);
      // A late outcome does not resurrect it.
      pending[0].resolve("late");
      await vi.advanceTimersByTimeAsync(0);
      await expect(runner.get(taskId)).resolves.toMatchObject({ status: "cancelled" });
    });

    it("leaves a completed task completed on a late cancel", async () => {
      const { tool, pending } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const call = runner.call(tool, { sessionId: "5" });
      await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
      const { taskId } = (await call) as { taskId: string };
      pending[0].resolve("done");
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.cancel(taskId)).toEqual({});
      await expect(runner.get(taskId)).resolves.toMatchObject({ status: "completed" });
    });

    it("acks tasks/update, and refuses ids it cannot read on every method", async () => {
      const { tool } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {} });
      const id = encodeTaskId({
        tool: "wait_for_session",
        args: {},
        createdAt: 1000,
        deadline: 2000,
        nonce: "n",
      })!;
      expect(
        UpdateTaskResultV2Schema.safeParse(stamp("tasks/update", runner.update(id))).success,
      ).toBe(true);
      expect(() => runner.update("nope")).toThrow(TaskIdError);
      expect(() => runner.cancel("nope")).toThrow(TaskIdError);
      await expect(runner.get("nope")).rejects.toThrow(TaskIdError);
    });

    it("stops taking new tasks past its live cap (the call then blocks as before)", async () => {
      const { tool } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {}, maxLive: 1 });
      const call = runner.call(tool, { sessionId: "5" });
      await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
      await call;
      expect(runner.accepts(tool, TASKS_CLAIM)).toBe(false);
    });

    it("keeps a bounded number of settled outcomes", async () => {
      const { tool, pending } = heldTool();
      const runner = createTaskRunner({ tools: [tool], client: {}, maxLive: 1000 });
      const ids: string[] = [];
      for (let i = 0; i <= MAX_SETTLED_TASKS; i++) {
        const call = runner.call(tool, { sessionId: String(i) });
        await vi.advanceTimersByTimeAsync(TASK_GRACE_MS);
        ids.push(((await call) as { taskId: string }).taskId);
        pending[i].resolve(`done ${i}`);
        await vi.advanceTimersByTimeAsync(0);
      }
      // The oldest was dropped, so its poll waits again (a rebuild)...
      const polling = runner.get(ids[0]);
      await vi.advanceTimersByTimeAsync(0);
      expect(pending).toHaveLength(MAX_SETTLED_TASKS + 2);
      pending.at(-1)!.resolve("again");
      await expect(polling).resolves.toMatchObject({ status: "completed" });
      // ...and the newest is still answered from what was kept.
      await expect(runner.get(ids.at(-1)!)).resolves.toMatchObject({
        result: { content: [{ text: `done ${MAX_SETTLED_TASKS}` }] },
      });
    });
  });
});
