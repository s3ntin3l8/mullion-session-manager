import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import path from "node:path";
import {
  LONG_WAIT_DEFAULT_SECONDS,
  SERVER_INSTRUCTIONS,
  TOOLS as INFERRED_TOOLS,
  WAIT_DEFAULT_SECONDS,
  backgroundsLongCalls,
  normalizeWaitArgs,
  serverInstructions,
  waitDefaultNote,
  toolDescription,
} from "../../src/mcp/tools.mjs";
import {
  REVIEW_WAIT_LONG_DEFAULT_SECONDS,
  REVIEW_WAIT_NEXT_NOTE,
  REVIEW_WAIT_NOTE,
} from "../../src/cli/review-protocol.mjs";

/**
 * tools.mjs is plain JS, so the registry is typed by INFERENCE: `TOOLS` is
 * a union of the individual tool objects and every tool declares its own
 * `inputSchema`, so `inputSchema.properties` is the union of all of them
 * and a property only exists on the tools that declare it. This is the
 * registry's documented contract (name / description / inputSchema /
 * handler) with the JSON-schema fields the assertions reach for.
 */
type JsonSchemaProperty = {
  type?: string;
  items?: unknown;
  enum?: unknown[];
  description?: string;
};

type ToolInputSchema = {
  type: string;
  required?: string[];
  properties: Record<string, JsonSchemaProperty>;
};

type Tool = {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  handler(args: unknown, client: unknown): Promise<string>;
};

const TOOLS = INFERRED_TOOLS as Tool[];

// The wait tools cap a timeout below the client's MCP_TOOL_TIMEOUT when this
// process's env carries one; this suite may itself run under a CLI that sets
// it, so blank it and let the tests that care pass their own env.
beforeEach(() => {
  vi.stubEnv("MCP_TOOL_TIMEOUT", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

// Issue #271 — unit tests for the `mullion mcp` tool registry against a
// fake MullionClient (real transport is covered by client.test.ts) — the
// registry shape itself (name/description/inputSchema/handler) is what
// issue #134's later tools plug into, so this also documents that contract.

function fakeClient(promoteRequestResult: unknown) {
  return { promoteRequest: vi.fn().mockResolvedValue(promoteRequestResult) };
}

describe("TOOLS registry (issue #271, #134 part 2)", () => {
  it("registers the full tool set, in order", () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      "promote_to_worktree",
      "report_status",
      "use_browser",
      "browser_action",
      "list_devices",
      "use_device",
      "device_action",
      "start_device",
      "stop_device",
      "delete_device",
      "list_sessions",
      "start_dock_session",
      "list_dock_controls",
      "get_dock_logs",
      "wait_for_dock_output",
      "switch_dock_branch",
      "spawn_child_session",
      "list_spawn_targets",
      "list_child_sessions",
      "wait_for_session",
      "wait_for_output",
      "prompt_session",
      "message_session",
      "get_message_status",
      "kill_child_session",
      "stop_dock_session",
      "get_dock_config",
      "set_dock_config",
      "get_setup_recipe",
      "set_setup_recipe",
      "get_scrollback",
      "get_session_transcript",
      "push_task_branch",
      "list_tasks",
      "get_task",
      "retry_task",
      "start_task",
      "close_task",
      "archive_task",
      "request_review",
      "review_status",
      "wait_for_review",
      "stop_review",
      "request_triage",
      "triage_status",
      "list_projects",
      "list_actions",
      "create_preview",
      "delete_preview",
      "list_previews",
      "get_project_tooling",
      "set_project_tooling",
    ]);
  });

  it("promote_to_worktree declares a JSON Schema requiring summary", () => {
    const tool = TOOLS.find((t) => t.name === "promote_to_worktree")!;
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      required: ["summary"],
      properties: { summary: expect.any(Object), suggestedBaseRef: expect.any(Object) },
    });
  });
});

describe("promote_to_worktree handler (issue #271)", () => {
  const tool = TOOLS.find((t) => t.name === "promote_to_worktree")!;

  it("calls client.promoteRequest with the given summary and suggestedBaseRef", async () => {
    const client = fakeClient({ decision: "declined" });
    await tool.handler({ summary: "start work", suggestedBaseRef: "main" }, client);
    expect(client.promoteRequest).toHaveBeenCalledWith("start work", "main");
  });

  it("treats a missing summary as an empty string rather than throwing", async () => {
    const client = fakeClient({ decision: "declined" });
    await tool.handler({}, client);
    expect(client.promoteRequest).toHaveBeenCalledWith("", undefined);
  });

  it("describes an accepted decision, including the worktree path and new session id", async () => {
    const client = fakeClient({
      decision: "accepted",
      worktreePath: "/tmp/.mullion-worktrees/foo",
      newSessionId: 7,
    });
    const text = await tool.handler({ summary: "start work" }, client);
    expect(text).toContain("Approved");
    expect(text).toContain("/tmp/.mullion-worktrees/foo");
    expect(text).toContain("session 7");
  });

  it("describes an accepted decision gracefully when worktreePath/newSessionId are absent", async () => {
    const client = fakeClient({ decision: "accepted", worktreePath: null, newSessionId: null });
    const text = await tool.handler({ summary: "start work" }, client);
    expect(text).toContain("Approved");
    expect(text).not.toContain("null");
  });

  it("describes a declined decision with its reason", async () => {
    const client = fakeClient({ decision: "declined", reason: "not now" });
    const text = await tool.handler({ summary: "start work" }, client);
    expect(text).toContain("Declined");
    expect(text).toContain("not now");
  });

  it("describes a declined decision with no reason gracefully", async () => {
    const client = fakeClient({ decision: "declined" });
    const text = await tool.handler({ summary: "start work" }, client);
    expect(text).toContain("Declined");
  });
});

describe("use_browser and browser_action handlers (Feature 3.7)", () => {
  const useBrowserTool = TOOLS.find((t) => t.name === "use_browser")!;
  const browserActionTool = TOOLS.find((t) => t.name === "browser_action")!;

  // Issue #381 (3.10) — the `download` action's enum entry and its own
  // four fields must be declared, not just the TS AgentAction union: ajv's
  // removeAdditional strips anything undeclared before a handler ever sees
  // it (same reasoning as browser-automation.ts's own agentActionSchema).
  it("declares 'download' in the action enum, with its own four fields", () => {
    expect(useBrowserTool.inputSchema.properties.action.enum).toContain("download");
    for (const field of ["timeout_ms", "contents", "max_bytes", "clear"]) {
      expect(useBrowserTool.inputSchema.properties).toHaveProperty(field);
    }
  });

  it("declares 'upload' with `files`, and `save` for download", () => {
    expect(useBrowserTool.inputSchema.properties.action.enum).toContain("upload");
    expect(useBrowserTool.inputSchema.properties.files.type).toBe("array");
    expect(useBrowserTool.inputSchema.properties.save.type).toBe("boolean");
  });

  it("download saves by default; an explicit save: false is kept", async () => {
    const browserAction = vi.fn().mockResolvedValue({ ok: true, downloads: [] });
    await useBrowserTool.handler({ action: "download" }, { browserAction });
    expect(browserAction).toHaveBeenLastCalledWith({ action: "download", save: true });
    await useBrowserTool.handler({ action: "download", save: false }, { browserAction });
    expect(browserAction).toHaveBeenLastCalledWith({ action: "download", save: false });
    await useBrowserTool.handler({ action: "snapshot" }, { browserAction });
    expect(browserAction).toHaveBeenLastCalledWith({ action: "snapshot" });
  });

  it("a refused default save falls back to a plain download and says why", async () => {
    const browserAction = vi
      .fn()
      .mockResolvedValueOnce({ error: "not running on this host" })
      .mockResolvedValueOnce({ ok: true, downloads: [] });
    const out = await useBrowserTool.handler({ action: "download" }, { browserAction });
    expect(browserAction).toHaveBeenLastCalledWith({ action: "download", save: false });
    expect(JSON.parse(out)).toMatchObject({ ok: true, saveSkipped: "not running on this host" });
    // An explicit save: true is not second-guessed.
    browserAction.mockResolvedValueOnce({ error: "refused" });
    expect(
      JSON.parse(
        await useBrowserTool.handler({ action: "download", save: true }, { browserAction }),
      ),
    ).toEqual({ error: "refused" });
  });

  it("upload resolves relative file paths against the tool's own cwd", async () => {
    const browserAction = vi.fn().mockResolvedValue({ ok: true });
    await useBrowserTool.handler(
      { action: "upload", selector: "#f", files: ["a.png", "/abs/b.png"] },
      { browserAction },
    );
    expect(browserAction).toHaveBeenCalledWith({
      action: "upload",
      selector: "#f",
      files: [path.resolve("a.png"), "/abs/b.png"],
    });
  });

  it("SERVER_INSTRUCTIONS routes project browser work to use_browser and stays short", () => {
    expect(SERVER_INSTRUCTIONS).toContain("use_browser");
    expect(SERVER_INSTRUCTIONS).toContain("Claude in Chrome");
    // Rides in context every turn — guard against quiet growth.
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(800);
  });

  it("serverInstructions is gated on MULLION_BROWSER_ENABLED=1", () => {
    expect(serverInstructions({ MULLION_BROWSER_ENABLED: "1" })).toBe(SERVER_INSTRUCTIONS);
    expect(serverInstructions({})).toBeUndefined();
    expect(serverInstructions({ MULLION_BROWSER_ENABLED: "0" })).toBeUndefined();
  });

  it("use_browser's description says when to pick it, not just what it does", () => {
    expect(useBrowserTool.description).toMatch(/default browser for the project's own app/);
  });

  it("browser_action is a spread of the exact same tool object as use_browser, aside from its name and an alias note", () => {
    expect(browserActionTool.description).toBe(
      `Alias of use_browser. ${useBrowserTool.description}`,
    );
    expect(browserActionTool.inputSchema).toBe(useBrowserTool.inputSchema);
    expect(browserActionTool.name).toBe("browser_action");
  });

  it("calls client.browserAction with the given action payload", async () => {
    const mockResult = { ok: true, url: "http://example.com" };
    const browserActionSpy = vi.fn().mockResolvedValue(mockResult);
    const client = { browserAction: browserActionSpy };

    const args = { action: "navigate", url: "http://example.com" };
    const text1 = await useBrowserTool.handler(args, client);
    expect(browserActionSpy).toHaveBeenCalledWith(args);
    expect(JSON.parse(text1)).toEqual(mockResult);

    const text2 = await browserActionTool.handler(args, client);
    expect(browserActionSpy).toHaveBeenLastCalledWith(args);
    expect(JSON.parse(text2)).toEqual(mockResult);
  });

  it("screenshot returns an image block and keeps the snapshot off the base64 channel (#2899)", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const mockResult = {
      ok: true,
      url: "http://localhost:5173",
      title: "App",
      screenshot: png,
      snapshot: [{ ref: "e1", role: "button", name: "Save" }],
    };
    const browserAction = vi.fn().mockResolvedValue(mockResult);
    const result = (await useBrowserTool.handler(
      { action: "screenshot" },
      { browserAction },
    )) as unknown as {
      content: Array<{ type: string; mimeType?: string; data?: string; text?: string }>;
    };
    expect(result.content[0]).toEqual({ type: "image", mimeType: "image/png", data: png });
    expect(result.content[1].text).toContain("1x1 CSS pixels");
    expect(result.content[1].text).toContain("image coordinates equal CSS pixels");
    expect(result.content[1].text).toContain("e1");
    expect(result.content[1].text).not.toContain(png);
    const alias = (await browserActionTool.handler(
      { action: "screenshot" },
      { browserAction },
    )) as unknown as { content: Array<{ type: string }> };
    expect(alias.content[0].type).toBe("image");
  });

  it("a screenshot error stays JSON text (#2899)", async () => {
    const mockResult = { error: "Browser feature is disabled" };
    const browserAction = vi.fn().mockResolvedValue(mockResult);
    const text = await useBrowserTool.handler({ action: "screenshot" }, { browserAction });
    expect(text).toBe(JSON.stringify(mockResult));
  });
});

describe("session/project/preview tool handlers (issue #134 part 2)", () => {
  it("list_sessions calls client.listSessions with projectId/kind and returns JSON", async () => {
    const tool = TOOLS.find((t) => t.name === "list_sessions")!;
    const listSessions = vi.fn().mockResolvedValue([{ id: 1 }]);
    const text = await tool.handler({ projectId: "3", kind: "dock" }, { listSessions });
    expect(listSessions).toHaveBeenCalledWith({ projectId: "3", kind: "dock" });
    expect(JSON.parse(text)).toEqual([{ id: 1 }]);
  });

  it("start_dock_session calls client.startDockSession with projectId and dockControlId", async () => {
    const tool = TOOLS.find((t) => t.name === "start_dock_session")!;
    const startDockSession = vi.fn().mockResolvedValue({ id: 42 });
    const text = await tool.handler(
      { projectId: "3", dockControlId: "vite" },
      { startDockSession },
    );
    expect(startDockSession).toHaveBeenCalledWith("3", "vite", undefined, undefined);
    expect(JSON.parse(text)).toEqual({ id: 42 });
  });

  it("start_dock_session and switch_dock_branch pass the host through", async () => {
    const start = TOOLS.find((t) => t.name === "start_dock_session")!;
    const startDockSession = vi.fn().mockResolvedValue({ id: 42 });
    await start.handler({ dockControlId: "vite", host: "mac" }, { startDockSession });
    expect(startDockSession).toHaveBeenCalledWith(undefined, "vite", undefined, "mac");

    const sw = TOOLS.find((t) => t.name === "switch_dock_branch")!;
    const switchDockControl = vi.fn().mockResolvedValue({ sessionId: 7 });
    await sw.handler({ dockControlId: "vite", branch: "b", host: "mac" }, { switchDockControl });
    expect(switchDockControl).toHaveBeenCalledWith(undefined, "vite", {
      branch: "b",
      worktreePath: undefined,
      host: "mac",
    });
  });

  // Phase 5 (Track B, issue #193 5.3b).
  it("spawn_child_session calls client.spawnChildSession with the given fields", async () => {
    const tool = TOOLS.find((t) => t.name === "spawn_child_session")!;
    const spawnChildSession = vi.fn().mockResolvedValue({ id: 7, parentSessionId: 3 });
    const text = await tool.handler(
      { command: "bash", name: "child", cwd: "/tmp", kind: "terminal", skipPermissions: true },
      { spawnChildSession },
    );
    expect(spawnChildSession).toHaveBeenCalledWith({
      command: "bash",
      name: "child",
      cwd: "/tmp",
      kind: "terminal",
      skipPermissions: true,
    });
    expect(JSON.parse(text)).toEqual({ id: 7, parentSessionId: 3 });
  });

  // Issue #2110 — name another project (a coordinator's session only; the
  // server enforces that, the tool just forwards).
  it("spawn_child_session forwards `project` (#2110)", async () => {
    const tool = TOOLS.find((t) => t.name === "spawn_child_session")!;
    const spawnChildSession = vi.fn().mockResolvedValue({ id: 7 });
    await tool.handler({ command: "claude", project: "runway" }, { spawnChildSession });
    expect(spawnChildSession).toHaveBeenCalledWith(expect.objectContaining({ project: "runway" }));
  });

  it("list_spawn_targets calls client.listSpawnTargets, defaulting to the calling session (#2110)", async () => {
    const tool = TOOLS.find((t) => t.name === "list_spawn_targets")!;
    const listSpawnTargets = vi.fn().mockResolvedValue({ ok: true, result: [{ id: 2 }] });
    const text = await tool.handler({}, { listSpawnTargets });
    expect(listSpawnTargets).toHaveBeenCalledWith(undefined);
    expect(JSON.parse(text)).toEqual({ ok: true, result: [{ id: 2 }] });
    await tool.handler({ sessionId: "9" }, { listSpawnTargets });
    expect(listSpawnTargets).toHaveBeenLastCalledWith("9");
  });

  // Issue #1951 — aim the child at a host/platform, in its own worktree.
  it("spawn_child_session forwards host, platform and isolate (#1951)", async () => {
    const tool = TOOLS.find((t) => t.name === "spawn_child_session")!;
    const spawnChildSession = vi.fn().mockResolvedValue({ id: 7 });
    await tool.handler(
      { command: "claude", platform: "darwin", isolate: true },
      { spawnChildSession },
    );
    expect(spawnChildSession).toHaveBeenCalledWith(
      expect.objectContaining({ platform: "darwin", isolate: true }),
    );
    await tool.handler({ command: "claude", host: "mac-1" }, { spawnChildSession });
    expect(spawnChildSession).toHaveBeenLastCalledWith(expect.objectContaining({ host: "mac-1" }));
  });

  it("spawn_child_session forwards a valid `open` hint and rejects an invalid one (#1624)", async () => {
    const tool = TOOLS.find((t) => t.name === "spawn_child_session")!;
    const spawnChildSession = vi.fn().mockResolvedValue({ id: 7 });
    await tool.handler({ command: "bash", open: "right" }, { spawnChildSession });
    expect(spawnChildSession).toHaveBeenCalledWith(expect.objectContaining({ open: "right" }));
    await expect(
      tool.handler({ command: "bash", open: "left" }, { spawnChildSession }),
    ).rejects.toThrow(/open must be/);
  });

  // Issue #1291 — parentSessionId wasn't in this tool's schema at all
  // before this fix, so it could never reach client.spawnChildSession's
  // own (already-supported) explicit-override param.
  it("spawn_child_session forwards an explicit parentSessionId", async () => {
    const tool = TOOLS.find((t) => t.name === "spawn_child_session")!;
    const spawnChildSession = vi.fn().mockResolvedValue({ id: 7 });
    await tool.handler({ command: "bash", parentSessionId: "9" }, { spawnChildSession });
    expect(spawnChildSession).toHaveBeenCalledWith(
      expect.objectContaining({ command: "bash", parentSessionId: "9" }),
    );
  });

  // Root-cause fix for the opencode `command`-embedded-prompt trap
  // (opencode.ts's own comment on `initialPromptArgs`): before this,
  // spawn_child_session had no way to reach that delivery channel at all.
  it("spawn_child_session forwards initialPrompt", async () => {
    const tool = TOOLS.find((t) => t.name === "spawn_child_session")!;
    const spawnChildSession = vi.fn().mockResolvedValue({ id: 7 });
    await tool.handler(
      { command: "opencode", initialPrompt: "do the thing" },
      { spawnChildSession },
    );
    expect(spawnChildSession).toHaveBeenCalledWith(
      expect.objectContaining({ command: "opencode", initialPrompt: "do the thing" }),
    );
  });

  it("stop_dock_session calls client.stopDockSession with sessionId", async () => {
    const tool = TOOLS.find((t) => t.name === "stop_dock_session")!;
    const stopDockSession = vi.fn().mockResolvedValue({ ok: true });
    const text = await tool.handler({ sessionId: "9" }, { stopDockSession });
    expect(stopDockSession).toHaveBeenCalledWith("9", {
      projectId: undefined,
      dockControlId: undefined,
    });
    expect(JSON.parse(text)).toEqual({ ok: true });
  });

  it("get_scrollback defaults to the rendered screen text (issue #2112)", async () => {
    const tool = TOOLS.find((t) => t.name === "get_scrollback")!;
    const getScrollback = vi.fn().mockResolvedValue({ text: "the final answer" });
    const text = await tool.handler({}, { getScrollback });
    expect(getScrollback).toHaveBeenCalledWith(undefined, "rendered");
    expect(text).toBe("the final answer");
    await tool.handler({ sessionId: "4", mode: "rendered" }, { getScrollback });
    expect(getScrollback).toHaveBeenLastCalledWith("4", "rendered");
  });

  it("get_session_transcript forwards only the options it was given (issue #2268)", async () => {
    const tool = TOOLS.find((t) => t.name === "get_session_transcript")!;
    const page = { entries: [], nextSeq: 1999, more: false };
    const getSessionTranscript = vi.fn().mockResolvedValue(page);
    const text = await tool.handler({}, { getSessionTranscript });
    expect(getSessionTranscript).toHaveBeenCalledWith(undefined, {});
    expect(JSON.parse(text)).toEqual(page);
    await tool.handler(
      { sessionId: "9", afterSeq: 3999, limit: 10, tools: true },
      { getSessionTranscript },
    );
    expect(getSessionTranscript).toHaveBeenLastCalledWith("9", {
      afterSeq: 3999,
      limit: 10,
      tools: true,
    });
  });

  it("message_session and get_message_status call the client and validate their input (#2270)", async () => {
    const send = TOOLS.find((t) => t.name === "message_session")!;
    const status = TOOLS.find((t) => t.name === "get_message_status")!;
    const messageSession = vi.fn().mockResolvedValue({ messageId: "m-1", status: "queued" });
    const messageStatus = vi.fn().mockResolvedValue({ messageId: "m-1", status: "delivered" });
    const args = { sessionId: "9", text: "hi", ttlSeconds: 60, wait: true };
    expect(JSON.parse(await send.handler(args, { messageSession }))).toMatchObject({
      status: "queued",
    });
    expect(messageSession).toHaveBeenCalledWith(args);
    await expect(send.handler({ text: "x" }, { messageSession })).rejects.toThrow(/sessionId/);
    await expect(send.handler({ sessionId: "9", text: " " }, { messageSession })).rejects.toThrow(
      /text/,
    );
    expect(JSON.parse(await status.handler({ messageId: "m-1" }, { messageStatus }))).toMatchObject(
      {
        status: "delivered",
      },
    );
    await expect(status.handler({}, { messageStatus })).rejects.toThrow(/messageId/);
  });

  it('get_scrollback mode "raw" calls client.getScrollback and decodes the b64 result', async () => {
    const tool = TOOLS.find((t) => t.name === "get_scrollback")!;
    const getScrollback = vi
      .fn()
      .mockResolvedValue({ b64: Buffer.from("hello world").toString("base64") });
    const text = await tool.handler({ mode: "raw" }, { getScrollback });
    expect(getScrollback).toHaveBeenCalledWith(undefined);
    expect(text).toBe("hello world");
  });

  it("get_scrollback rejects an unknown mode and tolerates an empty result", async () => {
    const tool = TOOLS.find((t) => t.name === "get_scrollback")!;
    await expect(tool.handler({ mode: "pretty" }, { getScrollback: vi.fn() })).rejects.toThrow(
      /mode must be/,
    );
    const empty = vi.fn().mockResolvedValue({});
    expect(await tool.handler({}, { getScrollback: empty })).toBe("");
  });

  it("list_child_sessions calls client.listChildSessions and returns its JSON", async () => {
    const tool = TOOLS.find((t) => t.name === "list_child_sessions")!;
    const listChildSessions = vi.fn().mockResolvedValue([{ id: 7, sessionStatus: "working" }]);
    const text = await tool.handler({}, { listChildSessions });
    expect(listChildSessions).toHaveBeenCalledWith(undefined);
    await tool.handler({ sessionId: "4" }, { listChildSessions });
    expect(listChildSessions).toHaveBeenLastCalledWith("4");
    expect(JSON.parse(text)).toEqual([{ id: 7, sessionStatus: "working" }]);
  });

  it("wait_for_session defaults to a 50s timeout, forwards options, and requires a sessionId", async () => {
    const tool = TOOLS.find((t) => t.name === "wait_for_session")!;
    const waitForSession = vi.fn().mockResolvedValue({ timedOut: false, status: "finished" });
    const text = await tool.handler({ sessionId: "7" }, { waitForSession });
    expect(waitForSession).toHaveBeenCalledWith({
      sessionId: "7",
      until: undefined,
      timeoutMs: 50_000,
      afterSeq: undefined,
    });
    expect(JSON.parse(text)).toEqual({ timedOut: false, status: "finished" });
    await tool.handler(
      { sessionId: "7", until: ["finished"], timeoutSeconds: 1.5, afterSeq: 3 },
      { waitForSession },
    );
    expect(waitForSession).toHaveBeenLastCalledWith({
      sessionId: "7",
      until: ["finished"],
      timeoutMs: 1_500,
      afterSeq: 3,
    });
    await tool.handler({ sessionId: "7", timeoutSeconds: 1e12 }, { waitForSession });
    expect(waitForSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ timeoutMs: 3_600_000 }),
    );
    for (const timeoutSeconds of [0, -100, Number.NaN]) {
      await expect(
        tool.handler({ sessionId: "7", timeoutSeconds }, { waitForSession }),
      ).rejects.toThrow("timeoutSeconds must be a positive number");
    }
    for (const afterSeq of [-1, 1.5, "3", Number.NaN]) {
      await expect(tool.handler({ sessionId: "7", afterSeq }, { waitForSession })).rejects.toThrow(
        "afterSeq must be a non-negative integer",
      );
    }
    await expect(tool.handler({}, { waitForSession })).rejects.toThrow("sessionId is required");
  });

  it("prompt_session forwards the prompt; wait builds the wait object (50s default, clamped); validates input", async () => {
    const tool = TOOLS.find((t) => t.name === "prompt_session")!;
    const promptSession = vi.fn().mockResolvedValue({ delivered: true, submitted: true });
    const text = await tool.handler({ sessionId: "7", text: "go" }, { promptSession });
    expect(promptSession).toHaveBeenCalledWith({
      sessionId: "7",
      text: "go",
      submit: undefined,
      wait: undefined,
    });
    expect(JSON.parse(text)).toEqual({ delivered: true, submitted: true });

    await tool.handler({ sessionId: "7", text: "go", wait: true }, { promptSession });
    expect(promptSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ wait: { until: undefined, timeoutMs: 50_000 } }),
    );
    await tool.handler(
      { sessionId: "7", text: "go", wait: true, until: ["finished"], timeoutSeconds: 1e12 },
      { promptSession },
    );
    expect(promptSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ wait: { until: ["finished"], timeoutMs: 3_600_000 } }),
    );
    await tool.handler({ sessionId: "7", text: "draft", submit: false }, { promptSession });
    expect(promptSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ submit: false, wait: undefined }),
    );

    for (const [args, message] of [
      [{ text: "go" }, "sessionId is required"],
      [{ sessionId: "7" }, "text is required"],
      [{ sessionId: "7", text: "   " }, "text is required"],
      [{ sessionId: "7", text: "go", submit: "yes" }, "submit must be a boolean"],
      [{ sessionId: "7", text: "go", wait: "yes" }, "wait must be a boolean"],
      [{ sessionId: "7", text: "go", wait: true, submit: false }, "wait cannot be combined"],
      [{ sessionId: "7", text: "go", wait: true, timeoutSeconds: 0 }, "timeoutSeconds must be"],
    ] as const) {
      await expect(tool.handler(args, { promptSession })).rejects.toThrow(message);
    }
  });

  it("kill_child_session kills the named child and requires a sessionId", async () => {
    const tool = TOOLS.find((t) => t.name === "kill_child_session")!;
    const killChildSession = vi.fn().mockResolvedValue("");
    const text = await tool.handler({ sessionId: "7" }, { killChildSession });
    expect(killChildSession).toHaveBeenCalledWith("7");
    expect(JSON.parse(text)).toEqual({ killed: "7" });
    await expect(tool.handler({}, { killChildSession })).rejects.toThrow("sessionId is required");
    await expect(tool.handler({ sessionId: "" }, { killChildSession })).rejects.toThrow(
      "sessionId is required",
    );
  });

  it("list_projects calls client.listProjects with no arguments", async () => {
    const tool = TOOLS.find((t) => t.name === "list_projects")!;
    const listProjects = vi.fn().mockResolvedValue([{ id: 1, name: "demo" }]);
    const text = await tool.handler({}, { listProjects });
    expect(listProjects).toHaveBeenCalledWith();
    expect(JSON.parse(text)).toEqual([{ id: 1, name: "demo" }]);
  });

  it("list_actions calls client.listActions with projectId, defaulting to undefined", async () => {
    const tool = TOOLS.find((t) => t.name === "list_actions")!;
    const listActions = vi.fn().mockResolvedValue([]);
    const text = await tool.handler({}, { listActions });
    expect(listActions).toHaveBeenCalledWith(undefined);
    expect(JSON.parse(text)).toEqual([]);
  });

  describe("create_preview", () => {
    const tool = TOOLS.find((t) => t.name === "create_preview")!;

    it("calls client.createPreview with projectId when given", async () => {
      const createPreview = vi.fn().mockResolvedValue({ slug: "abc" });
      const text = await tool.handler({ projectId: "3" }, { createPreview });
      expect(createPreview).toHaveBeenCalledWith({ projectId: "3", url: undefined });
      expect(JSON.parse(text)).toEqual({ slug: "abc" });
    });

    it("calls client.createPreview with url when given", async () => {
      const createPreview = vi.fn().mockResolvedValue({ slug: "abc" });
      await tool.handler({ url: "http://example.com" }, { createPreview });
      expect(createPreview).toHaveBeenCalledWith({
        projectId: undefined,
        url: "http://example.com",
      });
    });

    // The mutual-exclusivity guard itself lives in client.createPreview, not
    // this handler (see client.mjs/client.test.ts) — so a mocked
    // createPreview here would never reproduce the real throw. This handler
    // only maps args through and lets whatever createPreview does propagate.
  });

  it("delete_preview calls client.deletePreview with slug", async () => {
    const tool = TOOLS.find((t) => t.name === "delete_preview")!;
    const deletePreview = vi.fn().mockResolvedValue({ ok: true });
    const text = await tool.handler({ slug: "abc" }, { deletePreview });
    expect(deletePreview).toHaveBeenCalledWith("abc");
    expect(JSON.parse(text)).toEqual({ ok: true });
  });

  it("list_previews calls client.listPreviews with no arguments", async () => {
    const tool = TOOLS.find((t) => t.name === "list_previews")!;
    const listPreviews = vi.fn().mockResolvedValue([{ slug: "abc" }]);
    const text = await tool.handler({}, { listPreviews });
    expect(listPreviews).toHaveBeenCalledWith();
    expect(JSON.parse(text)).toEqual([{ slug: "abc" }]);
  });

  it("push_task_branch calls client.pushTaskBranch and returns the result", async () => {
    const tool = TOOLS.find((t) => t.name === "push_task_branch")!;
    const client = {
      pushTaskBranch: vi.fn().mockResolvedValue({ ok: true, prUrl: "u", prNumber: 3 }),
    };
    const out = await tool.handler({}, client as never);
    expect(client.pushTaskBranch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(out)).toEqual({ ok: true, prUrl: "u", prNumber: 3 });
    expect(tool.description).toContain("instead of `git push`");
    expect(tool.description).toContain("operator");
  });

  it("list_tasks calls client.listTasks with status/projectId and returns JSON", async () => {
    const tool = TOOLS.find((t) => t.name === "list_tasks")!;
    const listTasks = vi.fn().mockResolvedValue([{ id: 1, status: "ready", title: "T" }]);
    const text = await tool.handler({ status: "ready", projectId: "3" }, { listTasks });
    expect(listTasks).toHaveBeenCalledWith({ status: "ready", projectId: "3" });
    expect(JSON.parse(text)).toEqual([{ id: 1, status: "ready", title: "T" }]);
  });

  it("get_task calls client.getTask with taskId and returns JSON", async () => {
    const tool = TOOLS.find((t) => t.name === "get_task")!;
    const getTask = vi.fn().mockResolvedValue({ id: 42, status: "done", title: "D" });
    const text = await tool.handler({ taskId: "42" }, { getTask });
    expect(getTask).toHaveBeenCalledWith("42");
    expect(JSON.parse(text)).toEqual({ id: 42, status: "done", title: "D" });
  });

  it("retry_task, start_task, close_task, and archive_task forward arguments to client", async () => {
    const retry = TOOLS.find((t) => t.name === "retry_task")!;
    const retryTask = vi.fn().mockResolvedValue({ id: 1, status: "ready" });
    expect(JSON.parse(await retry.handler({ taskId: "1", agent: "codex" }, { retryTask }))).toEqual(
      { id: 1, status: "ready" },
    );
    expect(retryTask).toHaveBeenCalledWith("1", { agent: "codex", reviewAgent: undefined });

    const start = TOOLS.find((t) => t.name === "start_task")!;
    const startTask = vi.fn().mockResolvedValue({ id: 2, status: "claimed" });
    expect(JSON.parse(await start.handler({ taskId: "2" }, { startTask }))).toEqual({
      id: 2,
      status: "claimed",
    });
    expect(startTask).toHaveBeenCalledWith("2", { agent: undefined, reviewAgent: undefined });

    const close = TOOLS.find((t) => t.name === "close_task")!;
    const closeTask = vi.fn().mockResolvedValue({ id: 3, status: "failed" });
    expect(
      JSON.parse(await close.handler({ taskId: "3", reason: "wontfix" }, { closeTask })),
    ).toEqual({ id: 3, status: "failed" });
    expect(closeTask).toHaveBeenCalledWith("3", { reason: "wontfix" });

    const archive = TOOLS.find((t) => t.name === "archive_task")!;
    const archiveTask = vi.fn().mockResolvedValue({ id: 4, status: "done", archivedAt: null });
    expect(
      JSON.parse(await archive.handler({ taskId: "4", unarchive: true }, { archiveTask })),
    ).toEqual({ id: 4, status: "done", archivedAt: null });
    expect(archiveTask).toHaveBeenCalledWith("4", { unarchive: true });
  });

  it("request_review passes pr_number to client.requestReview and returns the result", async () => {
    const tool = TOOLS.find((t) => t.name === "request_review")!;
    const requestReview = vi
      .fn()
      .mockResolvedValue({ status: "dispatched", repo: "a/b", prNumber: 7 });
    const text = await tool.handler({ pr_number: 7 }, { requestReview });
    expect(requestReview).toHaveBeenCalledWith(7, { repo: undefined, branch: undefined });
    expect(JSON.parse(text)).toEqual({ status: "dispatched", repo: "a/b", prNumber: 7 });
  });

  it("request_review passes force through, and documents when it is for", async () => {
    const tool = TOOLS.find((t) => t.name === "request_review")!;
    const requestReview = vi.fn().mockResolvedValue({ status: "dispatched" });
    await tool.handler({ pr_number: 7, force: true }, { requestReview });
    expect(requestReview).toHaveBeenCalledWith(7, {
      repo: undefined,
      branch: undefined,
      force: true,
    });
    expect(tool.inputSchema.properties.force).toMatchObject({ type: "boolean" });
    expect(tool.inputSchema.properties.force.description).toContain("already approved");
    // The rule an agent reads when it is about to ask.
    expect(tool.description).toContain("Once the review bot has approved");
  });

  it("request_review defaults pr_number to undefined (the server resolves the branch's PR)", async () => {
    const tool = TOOLS.find((t) => t.name === "request_review")!;
    const requestReview = vi.fn().mockResolvedValue({ status: "dispatched" });
    await tool.handler({}, { requestReview });
    expect(requestReview).toHaveBeenCalledWith(undefined, { repo: undefined, branch: undefined });
    await tool.handler(undefined, { requestReview });
    expect(requestReview).toHaveBeenLastCalledWith(undefined, {
      repo: undefined,
      branch: undefined,
    });
  });

  it("request_review and review_status forward repo and branch for a PR in another repository", async () => {
    const requestReview = vi.fn().mockResolvedValue({ status: "dispatched" });
    await TOOLS.find((t) => t.name === "request_review")!.handler(
      { pr_number: 3, repo: "acme/.github", branch: "feat/ci" },
      { requestReview },
    );
    expect(requestReview).toHaveBeenCalledWith(3, { repo: "acme/.github", branch: "feat/ci" });
    const reviewStatus = vi.fn().mockResolvedValue({ status: "running" });
    await TOOLS.find((t) => t.name === "review_status")!.handler(
      { repo: "acme/.github", branch: "feat/ci" },
      { reviewStatus },
    );
    expect(reviewStatus).toHaveBeenCalledWith(undefined, {
      repo: "acme/.github",
      branch: "feat/ci",
    });
  });

  it("request_triage and triage_status forward repo", async () => {
    const requestTriage = vi.fn().mockResolvedValue({ status: "dispatched" });
    await TOOLS.find((t) => t.name === "request_triage")!.handler(
      { issue_number: 4, repo: "acme/.github" },
      { requestTriage },
    );
    expect(requestTriage).toHaveBeenCalledWith(4, { repo: "acme/.github" });
    const triageStatus = vi.fn().mockResolvedValue({ status: "running" });
    await TOOLS.find((t) => t.name === "triage_status")!.handler(
      { issue_number: 4, repo: "acme/.github" },
      { triageStatus },
    );
    expect(triageStatus).toHaveBeenCalledWith(4, { repo: "acme/.github" });
  });

  it("the relay tools describe repo as an owner/name string, optional", () => {
    for (const name of ["request_review", "review_status", "request_triage", "triage_status"]) {
      const tool = TOOLS.find((t) => t.name === name)!;
      expect(tool.inputSchema.properties).toHaveProperty("repo.type", "string");
      expect(tool.inputSchema.required ?? []).not.toContain("repo");
    }
  });

  it("request_review inputSchema has an optional positive-integer pr_number", () => {
    const tool = TOOLS.find((t) => t.name === "request_review")!;
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      properties: { pr_number: { type: "integer", minimum: 1 } },
    });
    expect(tool.inputSchema).not.toHaveProperty("required");
  });

  it("review_status passes pr_number to client.reviewStatus and returns the result", async () => {
    const tool = TOOLS.find((t) => t.name === "review_status")!;
    const reviewStatus = vi.fn().mockResolvedValue({ status: "running", runId: "run_1" });
    const text = await tool.handler({ pr_number: 7 }, { reviewStatus });
    expect(reviewStatus).toHaveBeenCalledWith(7, { repo: undefined, branch: undefined });
    expect(JSON.parse(text)).toEqual({ status: "running", runId: "run_1" });
    await tool.handler(undefined, { reviewStatus });
    expect(reviewStatus).toHaveBeenLastCalledWith(undefined, {
      repo: undefined,
      branch: undefined,
    });
    expect(tool.inputSchema).not.toHaveProperty("required");
  });

  it("stop_review passes run_id to client.stopReview and requires it", async () => {
    const tool = TOOLS.find((t) => t.name === "stop_review")!;
    const stopReview = vi.fn().mockResolvedValue({ runId: "run_1", status: "stopping" });
    const text = await tool.handler({ run_id: "run_1" }, { stopReview });
    expect(stopReview).toHaveBeenCalledWith("run_1");
    expect(JSON.parse(text)).toEqual({ runId: "run_1", status: "stopping" });
    expect(tool.inputSchema).toMatchObject({ required: ["run_id"] });
  });

  it("request_triage passes issue_number to client.requestTriage and requires it", async () => {
    const tool = TOOLS.find((t) => t.name === "request_triage")!;
    const requestTriage = vi
      .fn()
      .mockResolvedValue({ status: "dispatched", repo: "a/b", issueNumber: 12 });
    const text = await tool.handler({ issue_number: 12 }, { requestTriage });
    expect(requestTriage).toHaveBeenCalledWith(12, { repo: undefined });
    expect(JSON.parse(text)).toEqual({ status: "dispatched", repo: "a/b", issueNumber: 12 });
    expect(tool.inputSchema).toMatchObject({
      required: ["issue_number"],
      properties: { issue_number: { type: "integer", minimum: 1 } },
    });
  });

  it("triage_status passes issue_number to client.triageStatus and requires it", async () => {
    const tool = TOOLS.find((t) => t.name === "triage_status")!;
    const triageStatus = vi.fn().mockResolvedValue({ status: "running", runId: "run_triage" });
    const text = await tool.handler({ issue_number: 12 }, { triageStatus });
    expect(triageStatus).toHaveBeenCalledWith(12, { repo: undefined });
    expect(JSON.parse(text)).toEqual({ status: "running", runId: "run_triage" });
    expect(tool.inputSchema).toMatchObject({ required: ["issue_number"] });
  });

  it("get_project_tooling calls client.getProjectTooling with the projectId", async () => {
    const tool = TOOLS.find((t) => t.name === "get_project_tooling")!;
    const getProjectTooling = vi.fn().mockResolvedValue({
      briefing: "hi",
      skill: null,
      reviewerAgent: null,
    });
    const text = await tool.handler({ projectId: "3" }, { getProjectTooling });
    expect(getProjectTooling).toHaveBeenCalledWith("3");
    expect(JSON.parse(text)).toEqual({
      briefing: "hi",
      skill: null,
      reviewerAgent: null,
    });
  });

  it("get_project_tooling defaults projectId to undefined (session-scope defaulting is the op's job)", async () => {
    const tool = TOOLS.find((t) => t.name === "get_project_tooling")!;
    const getProjectTooling = vi.fn().mockResolvedValue({
      briefing: null,
      skill: null,
      reviewerAgent: null,
    });
    const text = await tool.handler({}, { getProjectTooling });
    expect(getProjectTooling).toHaveBeenCalledWith(undefined);
    expect(JSON.parse(text)).toEqual({
      briefing: null,
      skill: null,
      reviewerAgent: null,
    });
  });

  it("get_project_tooling inputSchema is non-required with optional projectId", () => {
    const tool = TOOLS.find((t) => t.name === "get_project_tooling")!;
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      properties: { projectId: { type: "string" } },
    });
    // Not required — session scope may omit it.
    expect(tool.inputSchema.required).toBeUndefined();
  });

  it("set_project_tooling forwards all fields and returns JSON-stringified result", async () => {
    const tool = TOOLS.find((t) => t.name === "set_project_tooling")!;
    const setProjectTooling = vi.fn().mockResolvedValue({
      briefing: { ok: true, status: 200 },
    });
    const text = await tool.handler(
      { projectId: "3", briefing: "x", skill: "s", reviewerAgent: "r" },
      { setProjectTooling },
    );
    expect(setProjectTooling).toHaveBeenCalledWith({
      projectId: "3",
      briefing: "x",
      skill: "s",
      reviewerAgent: "r",
    });
    expect(JSON.parse(text)).toEqual({ briefing: { ok: true, status: 200 } });
  });

  it("set_project_tooling forwards undefined for omitted fields (matches the partial-update contract)", async () => {
    const tool = TOOLS.find((t) => t.name === "set_project_tooling")!;
    const setProjectTooling = vi.fn().mockResolvedValue({ ok: true });
    const text = await tool.handler({ projectId: "3", briefing: "x" }, { setProjectTooling });
    expect(setProjectTooling).toHaveBeenCalledWith({
      projectId: "3",
      briefing: "x",
      skill: undefined,
      reviewerAgent: undefined,
    });
    expect(JSON.parse(text)).toEqual({ ok: true });
  });

  it("set_project_tooling inputSchema requires projectId", () => {
    const tool = TOOLS.find((t) => t.name === "set_project_tooling")!;
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      required: ["projectId"],
      properties: {
        projectId: { type: "string" },
        briefing: { type: "string" },
        skill: { type: "string" },
        reviewerAgent: { type: "string" },
      },
    });
  });
});

describe("list_devices handler (PR #1324)", () => {
  const tool = TOOLS.find((t) => t.name === "list_devices")!;

  it("calls client.listDevices and returns JSON string", async () => {
    const listDevices = vi.fn().mockResolvedValue([{ id: 1, name: "test-device" }]);
    const result = await tool.handler({}, { listDevices });
    expect(listDevices).toHaveBeenCalled();
    expect(JSON.parse(result)).toEqual([{ id: 1, name: "test-device" }]);
  });
});

describe("use_device and device_action handlers (PR #1324)", () => {
  const useDevTool = TOOLS.find((t) => t.name === "use_device")!;
  const devActionTool = TOOLS.find((t) => t.name === "device_action")!;

  it("use_device calls client.deviceAction with deviceId and action payload", async () => {
    const deviceAction = vi.fn().mockResolvedValue({ ok: true });
    const result = await useDevTool.handler(
      { deviceId: "1", action: "tap", x: 100, y: 200 },
      { deviceAction },
    );
    expect(deviceAction).toHaveBeenCalledWith("1", { action: "tap", x: 100, y: 200 });
    expect(JSON.parse(result)).toEqual({ ok: true });
  });

  it("use_device throws if deviceId is missing", async () => {
    const deviceAction = vi.fn();
    await expect(useDevTool.handler({ action: "screenshot" }, { deviceAction })).rejects.toThrow(
      "deviceId is required",
    );
    expect(deviceAction).not.toHaveBeenCalled();
  });

  it("device_action is an alias with the same handler behavior", async () => {
    const deviceAction = vi
      .fn()
      .mockResolvedValue({ screenshot: "base64", mimeType: "image/png", width: 10, height: 20 });
    const result = (await devActionTool.handler(
      { deviceId: "2", action: "screenshot", maxWidth: 0 },
      { deviceAction },
    )) as unknown as { content: Array<{ type: string; text?: string }> };
    expect(deviceAction).toHaveBeenCalledWith("2", { action: "screenshot", maxWidth: 0 });
    expect(result.content[0]).toEqual({ type: "image", mimeType: "image/png", data: "base64" });
    expect(result.content[1].text).toContain("image coordinates equal tap/swipe pixels");
  });

  it("screenshot defaults maxWidth to 720 and rejects a reply with no image", async () => {
    const deviceAction = vi.fn().mockResolvedValue({});
    await expect(
      useDevTool.handler({ deviceId: "2", action: "screenshot" }, { deviceAction }),
    ).rejects.toThrow("no image");
    expect(deviceAction).toHaveBeenCalledWith("2", { action: "screenshot", maxWidth: 720 });
  });

  it("use_device clipboard get forwards deviceId, action, and op", async () => {
    const deviceAction = vi.fn().mockResolvedValue({ text: "copied text" });
    const result = await useDevTool.handler(
      { deviceId: "3", action: "clipboard", op: "get" },
      { deviceAction },
    );
    expect(deviceAction).toHaveBeenCalledWith("3", { action: "clipboard", op: "get" });
    expect(JSON.parse(result)).toEqual({ text: "copied text" });
  });

  it("use_device clipboard set forwards text and paste", async () => {
    const deviceAction = vi.fn().mockResolvedValue({ ok: true });
    const result = await useDevTool.handler(
      { deviceId: "3", action: "clipboard", op: "set", text: "hello", paste: true },
      { deviceAction },
    );
    expect(deviceAction).toHaveBeenCalledWith("3", {
      action: "clipboard",
      op: "set",
      text: "hello",
      paste: true,
    });
    expect(JSON.parse(result)).toEqual({ ok: true });
  });

  it("use_device's inputSchema advertises the clipboard, logs, and button actions and properties", () => {
    expect(useDevTool.inputSchema.properties.action.enum).toContain("clipboard");
    expect(useDevTool.inputSchema.properties.action.enum).toContain("logs");
    expect(useDevTool.inputSchema.properties.action.enum).toContain("logcat");
    expect(useDevTool.inputSchema.properties.action.enum).toContain("button");
    expect(useDevTool.inputSchema.properties.button.enum).toEqual(["home", "lock", "side", "siri"]);
    expect(useDevTool.inputSchema.properties.op.enum).toEqual(["get", "set"]);
    expect(useDevTool.inputSchema.properties.paste.type).toBe("boolean");
  });

  it("use_device logs aliases logcat with the same request, output, and argument validation", async () => {
    const deviceAction = vi.fn().mockResolvedValue({ logcat: "line 1\nline 2" });
    const logsResult = await useDevTool.handler(
      { deviceId: "3", action: "logs", lines: 50, filter: "MyApp" },
      { deviceAction },
    );
    expect(deviceAction).toHaveBeenCalledWith("3", {
      action: "logcat",
      lines: 50,
      filter: "MyApp",
    });
    expect(JSON.parse(logsResult)).toEqual({ logcat: "line 1\nline 2" });

    const logcatResult = await useDevTool.handler(
      { deviceId: "3", action: "logcat", lines: 50, filter: "MyApp" },
      { deviceAction },
    );
    expect(JSON.parse(logcatResult)).toEqual({ logcat: "line 1\nline 2" });

    const badClient = { deviceAction: vi.fn() };
    await expect(
      useDevTool.handler({ deviceId: "3", action: "logs", lines: "50" }, badClient),
    ).rejects.toThrow("lines must be a number");
    await expect(
      useDevTool.handler({ deviceId: "3", action: "logs", filter: 123 }, badClient),
    ).rejects.toThrow("filter must be a string");
    expect(badClient.deviceAction).not.toHaveBeenCalled();
  });

  it("use_device button validates button name and forwards home|lock|side|siri", async () => {
    const deviceAction = vi.fn().mockResolvedValue({ ok: true });
    for (const button of ["home", "lock", "side", "siri"]) {
      const res = await useDevTool.handler(
        { deviceId: "3", action: "button", button },
        { deviceAction },
      );
      expect(deviceAction).toHaveBeenLastCalledWith("3", { action: "button", button });
      expect(JSON.parse(res)).toEqual({ ok: true });
    }

    const badClient = { deviceAction: vi.fn() };
    await expect(
      useDevTool.handler({ deviceId: "3", action: "button" }, badClient),
    ).rejects.toThrow(/button is required/);
    await expect(
      useDevTool.handler({ deviceId: "3", action: "button", button: "power" }, badClient),
    ).rejects.toThrow("button must be one of: home, lock, side, siri");
    expect(badClient.deviceAction).not.toHaveBeenCalled();
  });

  it("use_device passes unsupported-action errors through verbatim without retrying", async () => {
    const errMsg = 'action "button" is not supported on android devices';
    const deviceAction = vi.fn().mockRejectedValue(new Error(errMsg));
    await expect(
      useDevTool.handler({ deviceId: "3", action: "button", button: "home" }, { deviceAction }),
    ).rejects.toThrow(errMsg);
    expect(deviceAction).toHaveBeenCalledTimes(1);
  });
});

describe("start_device / stop_device / delete_device handlers (device lifecycle)", () => {
  const startTool = TOOLS.find((t) => t.name === "start_device")!;
  const stopTool = TOOLS.find((t) => t.name === "stop_device")!;
  const deleteTool = TOOLS.find((t) => t.name === "delete_device")!;

  it("start_device calls client.startDevice with deviceId and returns JSON", async () => {
    const startDevice = vi.fn().mockResolvedValue({ id: 1, status: "active" });
    const result = await startTool.handler({ deviceId: "1" }, { startDevice });
    expect(startDevice).toHaveBeenCalledWith("1");
    expect(JSON.parse(result)).toEqual({ id: 1, status: "active" });
  });

  // Documents the deliberate asymmetry: there is no client.stopDevice.
  // terminateDevice IS the stop call (it points at POST /:id/stop now, not
  // DELETE) and stop_device is the tool name — no duplicate public method
  // for the same wire operation.
  it("stop_device calls client.terminateDevice (the stop path, not a separate stopDevice)", async () => {
    const terminateDevice = vi.fn().mockResolvedValue(undefined);
    const result = await stopTool.handler({ deviceId: "1" }, { terminateDevice });
    expect(terminateDevice).toHaveBeenCalledWith("1");
    expect(result).toBe(JSON.stringify(undefined));
  });

  it("delete_device calls client.deleteDevice with deviceId", async () => {
    const deleteDevice = vi.fn().mockResolvedValue(undefined);
    const result = await deleteTool.handler({ deviceId: "1" }, { deleteDevice });
    expect(deleteDevice).toHaveBeenCalledWith("1");
    expect(result).toBe(JSON.stringify(undefined));
  });

  it.each([
    ["start_device", startTool, "startDevice"],
    ["stop_device", stopTool, "terminateDevice"],
    ["delete_device", deleteTool, "deleteDevice"],
  ])(
    "%s throws when deviceId is missing, without touching the client",
    async (_n, tool, method) => {
      const client = { [method]: vi.fn() };
      await expect(tool.handler({}, client)).rejects.toThrow("deviceId is required");
      expect(client[method as keyof typeof client]).not.toHaveBeenCalled();
    },
  );

  it("delete_device's description warns it is irreversible, and start/stop's do not", () => {
    expect(deleteTool.description).toMatch(/IRREVERSIBLY/i);
    expect(deleteTool.description).toMatch(/stop_device/);
    expect(startTool.description).not.toMatch(/IRREVERSIBLY/i);
    expect(stopTool.description).toMatch(/reversible/i);
  });
});

describe("report_status (issue #1623)", () => {
  const tool = TOOLS.find((t) => t.name === "report_status")!;

  it("forwards a valid state and message to the client", async () => {
    const client = { reportStatus: vi.fn().mockResolvedValue(undefined) };
    const out = await tool.handler({ state: "done", message: "shipped" }, client);
    expect(client.reportStatus).toHaveBeenCalledWith("done", "shipped");
    expect(out).toBe("status reported: done");
  });

  it("tells the caller when the message was truncated", async () => {
    const client = { reportStatus: vi.fn().mockResolvedValue(undefined) };
    const out = await tool.handler({ state: "done", message: "y".repeat(300) }, client);
    expect(out).toContain("truncated to 200");
  });

  it("rejects an unknown state without calling the client", async () => {
    const client = { reportStatus: vi.fn() };
    await expect(tool.handler({ state: "napping" }, client)).rejects.toThrow(/state must be/);
    expect(client.reportStatus).not.toHaveBeenCalled();
  });
});

describe("wait_for_output", () => {
  const tool = TOOLS.find((t) => t.name === "wait_for_output")!;

  it("forwards the match, regex, offset and a seconds->ms timeout", async () => {
    const client = { waitForOutput: vi.fn().mockResolvedValue({ matched: true }) };
    const out = await tool.handler(
      { sessionId: "9", match: "PASS", regex: true, afterOffset: 42, timeoutSeconds: 20 },
      client,
    );
    expect(client.waitForOutput).toHaveBeenCalledWith({
      sessionId: "9",
      match: "PASS",
      regex: true,
      afterOffset: 42,
      timeoutMs: 20_000,
    });
    expect(out).toBe(JSON.stringify({ matched: true }));
  });

  it("validates arguments before calling the client", async () => {
    const client = { waitForOutput: vi.fn() };
    await expect(tool.handler({ match: "x" }, client)).rejects.toThrow(/sessionId/);
    await expect(tool.handler({ sessionId: "1" }, client)).rejects.toThrow(/match/);
    await expect(tool.handler({ sessionId: "1", match: "x", regex: "y" }, client)).rejects.toThrow(
      /regex/,
    );
    await expect(
      tool.handler({ sessionId: "1", match: "x", afterOffset: -2 }, client),
    ).rejects.toThrow(/afterOffset/);
    await expect(
      tool.handler({ sessionId: "1", match: "x", afterSeq: 1.5 }, client),
    ).rejects.toThrow(/afterSeq/);
    expect(client.waitForOutput).not.toHaveBeenCalled();
  });
});

describe("host-aware waits (Claude Code backgrounds long tool calls)", () => {
  const HOST_TOOLS = ["wait_for_session", "wait_for_output", "wait_for_dock_output"];
  type HostTool = Tool & {
    descriptionFor?: (host: string | undefined) => string;
    handler(args: unknown, client: unknown, ctx?: unknown): Promise<string>;
  };
  const tool = (name: string) => TOOLS.find((t) => t.name === name) as HostTool;

  it("normalizeWaitArgs defaults to one long wait on claude-code and 50s elsewhere", () => {
    expect(normalizeWaitArgs({}, { host: "claude-code" }, {})).toEqual({
      until: undefined,
      timeoutMs: LONG_WAIT_DEFAULT_SECONDS * 1000,
    });
    for (const host of ["codex", "opencode", "agy", undefined]) {
      expect(normalizeWaitArgs({}, { host }, {}).timeoutMs).toBe(WAIT_DEFAULT_SECONDS * 1000);
    }
    expect(normalizeWaitArgs({}, undefined, {}).timeoutMs).toBe(50_000);
    // An explicit timeout wins on every host.
    expect(normalizeWaitArgs({ timeoutSeconds: 5 }, { host: "claude-code" }, {}).timeoutMs).toBe(
      5_000,
    );
  });

  it("stays under the client's own per-call cap (MCP_TOOL_TIMEOUT) when one is set", () => {
    const env = { MCP_TOOL_TIMEOUT: "120000" };
    expect(normalizeWaitArgs({}, { host: "claude-code" }, env).timeoutMs).toBe(115_000);
    expect(normalizeWaitArgs({ timeoutSeconds: 3600 }, undefined, env).timeoutMs).toBe(115_000);
    expect(normalizeWaitArgs({ timeoutSeconds: 10 }, undefined, env).timeoutMs).toBe(10_000);
    expect(normalizeWaitArgs({}, undefined, { MCP_TOOL_TIMEOUT: "2000" }).timeoutMs).toBe(1_000);
    for (const MCP_TOOL_TIMEOUT of ["", "0", "-5", "soon"]) {
      expect(normalizeWaitArgs({}, undefined, { MCP_TOOL_TIMEOUT }).timeoutMs).toBe(50_000);
    }
  });

  it("only claude-code is treated as backgrounding long calls", () => {
    expect(backgroundsLongCalls("claude-code")).toBe(true);
    for (const host of ["codex", "opencode", "agy", "mcode", undefined]) {
      expect(backgroundsLongCalls(host)).toBe(false);
    }
  });

  it("each wait tool tells claude-code to prefer one long call, and everyone else to re-call", () => {
    for (const name of HOST_TOOLS) {
      const t = tool(name);
      expect(t.descriptionFor, name).toBeTypeOf("function");
      const long = toolDescription(t, "claude-code");
      expect(long, name).toContain(`${LONG_WAIT_DEFAULT_SECONDS}s`);
      expect(long, name).toContain("moves to the background");
      for (const host of ["codex", undefined]) {
        const short = toolDescription(t, host);
        expect(short, name).toContain(`${WAIT_DEFAULT_SECONDS}s`);
        expect(short, name).not.toContain("background");
      }
      // The host-less description is the conservative one.
      expect(t.description).toBe(toolDescription(t, undefined));
    }
    // A tool without descriptionFor keeps its plain description.
    const plain = tool("list_sessions");
    expect(toolDescription(plain, "claude-code")).toBe(plain.description);
  });

  it("states the capped default and max when the client limits a tool call", () => {
    const env = { MCP_TOOL_TIMEOUT: "120000" };
    const long = waitDefaultNote("claude-code", { env });
    expect(long).toContain("default timeout is 115s (max 115)");
    expect(long).toContain("no wait here runs past 115s");
    const short = waitDefaultNote("codex", { env });
    expect(short).toContain("default timeout is 50s");
    expect(short).toContain("no wait here runs past 115s");
    // A cap above the server's own max changes nothing.
    expect(waitDefaultNote("claude-code", { env: { MCP_TOOL_TIMEOUT: "99999999" } })).not.toContain(
      "limits a single tool call",
    );
    expect(waitDefaultNote("claude-code", { env: {} })).toContain("(max 3600)");
  });

  it("prompt_session's wait wording follows the host and points at wait_for_session", () => {
    const t = tool("prompt_session");
    const long = toolDescription(t, "claude-code");
    expect(long).toContain(`${LONG_WAIT_DEFAULT_SECONDS}s`);
    expect(long).toContain("On timedOut:true call wait_for_session to keep waiting");
    const short = toolDescription(t, "codex");
    expect(short).toContain(`${WAIT_DEFAULT_SECONDS}s`);
    expect(short).toContain("on timedOut:true call wait_for_session to keep waiting");
    expect(t.description).toBe(toolDescription(t, undefined));
  });

  it("wait handlers use the host's default and pass the call's abort signal through", async () => {
    const signal = new AbortController().signal;
    const ctx = { host: "claude-code", signal };

    const waitForSession = vi.fn().mockResolvedValue({ timedOut: true });
    await tool("wait_for_session").handler({ sessionId: "7" }, { waitForSession }, ctx);
    expect(waitForSession).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: LONG_WAIT_DEFAULT_SECONDS * 1000, signal }),
    );

    const waitForOutput = vi.fn().mockResolvedValue({ matched: false });
    await tool("wait_for_output").handler({ sessionId: "7", match: "x" }, { waitForOutput }, ctx);
    expect(waitForOutput).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: LONG_WAIT_DEFAULT_SECONDS * 1000, signal }),
    );

    const waitForDockOutput = vi.fn().mockResolvedValue({ matched: false });
    await tool("wait_for_dock_output").handler(
      { dockControlId: "d", match: "x" },
      { waitForDockOutput },
      ctx,
    );
    expect(waitForDockOutput).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: LONG_WAIT_DEFAULT_SECONDS * 1000, signal }),
    );

    const promptSession = vi.fn().mockResolvedValue({ delivered: true });
    await tool("prompt_session").handler(
      { sessionId: "7", text: "go", wait: true },
      { promptSession },
      ctx,
    );
    expect(promptSession).toHaveBeenCalledWith(
      expect.objectContaining({
        wait: { until: undefined, timeoutMs: LONG_WAIT_DEFAULT_SECONDS * 1000 },
        signal,
      }),
    );
  });
  describe("wait_for_review", () => {
    it("waits 1500s by default on claude-code and 50s elsewhere, passing the signal", async () => {
      const signal = new AbortController().signal;
      const waitForReview = vi.fn().mockResolvedValue({ state: "landed", verdict: "APPROVED" });
      const out = await tool("wait_for_review").handler(
        { run_id: "run_1" },
        { waitForReview },
        { host: "claude-code", signal },
      );
      expect(JSON.parse(out)).toEqual({ state: "landed", verdict: "APPROVED" });
      expect(waitForReview).toHaveBeenLastCalledWith({
        runId: "run_1",
        prNumber: undefined,
        repo: undefined,
        branch: undefined,
        timeoutMs: REVIEW_WAIT_LONG_DEFAULT_SECONDS * 1000,
        signal,
      });
      await tool("wait_for_review").handler(
        { pr_number: 7, repo: "acme/widgets", branch: "b" },
        { waitForReview },
        { host: "codex" },
      );
      expect(waitForReview).toHaveBeenLastCalledWith(
        expect.objectContaining({
          runId: undefined,
          prNumber: 7,
          repo: "acme/widgets",
          branch: "b",
          timeoutMs: WAIT_DEFAULT_SECONDS * 1000,
        }),
      );
    });

    it("stays under the client's per-call cap, which its description says it may", async () => {
      vi.stubEnv("MCP_TOOL_TIMEOUT", "120000");
      const waitForReview = vi.fn().mockResolvedValue({ state: "pending" });
      await tool("wait_for_review").handler({}, { waitForReview }, { host: "claude-code" });
      expect(waitForReview).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 115_000 }));
      expect(toolDescription(tool("wait_for_review"), "claude-code")).toContain("MCP_TOOL_TIMEOUT");
    });

    it("rejects an empty run_id locally", async () => {
      const waitForReview = vi.fn();
      await expect(
        tool("wait_for_review").handler({ run_id: "" }, { waitForReview }, {}),
      ).rejects.toThrow(/run_id/);
      expect(waitForReview).not.toHaveBeenCalled();
    });

    it("describes its long default on claude-code and the re-call rule elsewhere", () => {
      const t = tool("wait_for_review");
      const long = toolDescription(t, "claude-code");
      expect(long).toContain(`${REVIEW_WAIT_LONG_DEFAULT_SECONDS}s`);
      expect(long).toContain(REVIEW_WAIT_NOTE);
      const short = toolDescription(t, "codex");
      expect(short).toContain(`${WAIT_DEFAULT_SECONDS}s`);
      expect(short).not.toContain("background");
    });

    it("request_review points claude-code at wait_for_review, others at review_status", () => {
      const t = tool("request_review");
      expect(toolDescription(t, "claude-code")).toContain(REVIEW_WAIT_NEXT_NOTE);
      for (const host of ["codex", undefined]) {
        const d = toolDescription(t, host);
        expect(d).not.toContain("wait_for_review");
        expect(d).toContain("check review_status once");
      }
      expect(t.description).toBe(toolDescription(t, undefined));
    });
  });
});
