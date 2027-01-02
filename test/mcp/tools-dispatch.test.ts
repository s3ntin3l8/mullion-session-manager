import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ResponseReader,
  fakeControlSocket,
  send,
  spawnServer,
} from "../helpers/mcp-server-process.js";
import * as toolsModule from "../../src/mcp/tools.mjs";

// Issue #3689 — every tool the registry advertises, reached through the MCP
// entry point: the real server.mjs subprocess, `tools/list` then `tools/call`,
// against a fake control socket and a fake hook socket. tools.test.ts drives
// the handlers in-process; this suite proves the advertised list and the
// implementations behind it cannot drift apart — a listed tool with no row
// here, a row for a tool the server does not list, arguments the advertised
// schema would not accept, or a call that never reaches Mullion all fail.

/** Each tool's arguments (covering its schema's `required` fields), and what
 * the call must send: a control-socket op, or a hook-socket message `kind`. */
const CALLS: Record<string, { args: Record<string, unknown>; reaches: string }> = {
  promote_to_worktree: { args: { summary: "s" }, reaches: "kind:promote_request" },
  report_status: { args: { state: "done" }, reaches: "kind:progress" },
  show_html: { args: { title: "t", html: "<p>x</p>" }, reaches: "op:sessions.show_html" },
  use_browser: { args: { action: "snapshot" }, reaches: "kind:browser_action" },
  browser_action: { args: { action: "snapshot" }, reaches: "kind:browser_action" },
  list_devices: { args: {}, reaches: "op:device.list" },
  use_device: { args: { deviceId: "3", action: "logs" }, reaches: "op:device.action" },
  device_action: { args: { deviceId: "3", action: "logs" }, reaches: "op:device.action" },
  start_device: { args: { deviceId: "3" }, reaches: "op:device.start" },
  stop_device: { args: { deviceId: "3" }, reaches: "op:device.terminate" },
  delete_device: { args: { deviceId: "3" }, reaches: "op:device.delete" },
  list_sessions: { args: {}, reaches: "op:sessions.list" },
  start_dock_session: { args: { dockControlId: "dev" }, reaches: "op:docks.start" },
  list_dock_controls: { args: {}, reaches: "op:docks.list" },
  get_dock_logs: { args: { dockControlId: "dev" }, reaches: "op:docks.logs" },
  wait_for_dock_output: {
    args: { dockControlId: "dev", match: "ready" },
    reaches: "op:docks.wait_for_output",
  },
  switch_dock_branch: { args: { dockControlId: "dev" }, reaches: "op:docks.switch" },
  spawn_child_session: { args: { command: "bash" }, reaches: "op:sessions.spawn_child" },
  list_spawn_targets: { args: {}, reaches: "op:projects.spawn_targets" },
  list_spawn_models: { args: {}, reaches: "op:models.list" },
  list_child_sessions: { args: {}, reaches: "op:sessions.children" },
  wait_for_session: { args: { sessionId: "5" }, reaches: "op:sessions.wait" },
  wait_for_output: {
    args: { sessionId: "5", match: "DONE" },
    reaches: "op:sessions.wait_for_output",
  },
  prompt_session: { args: { sessionId: "5", text: "hi" }, reaches: "op:sessions.prompt" },
  message_session: { args: { sessionId: "5", text: "hi" }, reaches: "op:sessions.message" },
  get_message_status: { args: { messageId: "m1" }, reaches: "op:sessions.message_status" },
  kill_child_session: { args: { sessionId: "5" }, reaches: "op:sessions.kill" },
  interrupt_child_session: { args: { sessionId: "5" }, reaches: "op:sessions.interrupt" },
  detach_child_session: { args: { sessionId: "5" }, reaches: "op:sessions.detach_child" },
  restore_session: { args: { sessionId: "5" }, reaches: "op:sessions.restore" },
  stop_dock_session: { args: { dockControlId: "dev" }, reaches: "op:docks.stop" },
  get_dock_config: { args: {}, reaches: "op:projects.get_dock_config" },
  set_dock_config: { args: {}, reaches: "op:projects.set_dock_config" },
  get_setup_recipe: { args: {}, reaches: "op:projects.get_setup_recipe" },
  set_setup_recipe: { args: { recipe: null }, reaches: "op:projects.set_setup_recipe" },
  wait_for_setup: { args: {}, reaches: "op:projects.wait_setup" },
  read_project_file: { args: { path: "README.md" }, reaches: "op:files.read" },
  write_project_file: { args: { path: "a.txt", content: "x" }, reaches: "op:files.write" },
  list_project_files: { args: {}, reaches: "op:files.list" },
  search_project_files: { args: { query: "read" }, reaches: "op:files.search" },
  watch_pull_request: { args: { enabled: true }, reaches: "op:sessions.watch_pr" },
  get_scrollback: { args: {}, reaches: "op:sessions.scrollback" },
  get_session_transcript: { args: {}, reaches: "op:sessions.transcript" },
  push_task_branch: { args: {}, reaches: "op:tasks.push" },
  stop_feature_task: { args: { kind: "plan", note: "n" }, reaches: "op:tasks.stop" },
  finish_feature_task: { args: {}, reaches: "op:tasks.done" },
  list_feature_parts: { args: {}, reaches: "op:tasks.parts" },
  set_feature_parts: { args: { parts: [] }, reaches: "op:tasks.parts_set" },
  push_task_part: { args: { title: "feat: x" }, reaches: "op:tasks.part_push" },
  list_tasks: { args: {}, reaches: "op:tasks.list" },
  get_task: { args: { taskId: "t1" }, reaches: "op:tasks.get" },
  retry_task: { args: { taskId: "t1" }, reaches: "op:tasks.retry" },
  start_task: { args: { taskId: "t1" }, reaches: "op:tasks.start" },
  close_task: { args: { taskId: "t1" }, reaches: "op:tasks.close" },
  archive_task: { args: { taskId: "t1" }, reaches: "op:tasks.archive" },
  request_review: { args: {}, reaches: "op:reviews.request" },
  review_status: { args: {}, reaches: "op:reviews.status" },
  wait_for_review: { args: {}, reaches: "op:reviews.wait" },
  stop_review: { args: { run_id: "r1" }, reaches: "op:reviews.stop" },
  request_triage: { args: { issue_number: 7 }, reaches: "op:triage.request" },
  triage_status: { args: { issue_number: 7 }, reaches: "op:triage.status" },
  list_projects: { args: {}, reaches: "op:projects.list" },
  list_actions: { args: {}, reaches: "op:projects.actions" },
  create_preview: { args: { url: "http://localhost:5173" }, reaches: "op:previews.create" },
  delete_preview: { args: { slug: "p" }, reaches: "op:previews.delete" },
  list_previews: { args: {}, reaches: "op:previews.list" },
  get_project_tooling: { args: {}, reaches: "op:projects.get_tooling" },
  set_project_tooling: { args: { projectId: "1" }, reaches: "op:projects.set_tooling" },
  lint_issue: { args: { title: "t", body: "b" }, reaches: "op:issues.lint" },
  get_settings: { args: {}, reaches: "op:settings.get" },
  set_setting: { args: { key: "theme", value: "light" }, reaches: "op:settings.set" },
  list_hosts: { args: {}, reaches: "op:hosts.list" },
  set_host_setting: {
    args: { hostId: "local", key: "browserEnabled", value: false },
    reaches: "op:hosts.set",
  },
  update_host_software: {
    args: { hostId: "local", software: "claude", action: "update" },
    reaches: "op:hosts.change",
  },
};

type ListedTool = { name: string; inputSchema: { required?: string[] } };
type CallResult = { content: Array<{ type: string; text?: string }>; isError?: boolean };

/** A fake hook socket: records each message's `kind` (the token handshake
 * carries none) and answers it. */
async function fakeHookSocket() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-hook-"));
  const sock = path.join(dir, "h.sock");
  const kinds: string[] = [];
  const srv = net.createServer((c) => {
    let buf = "";
    c.on("error", () => {});
    c.on("data", (d) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (typeof msg.kind !== "string") continue;
        kinds.push(msg.kind);
        c.write(`${JSON.stringify({ ok: true, decision: "declined" })}\n`);
      }
    });
  });
  await new Promise<void>((r) => srv.listen(sock, r));
  return {
    sock,
    kinds,
    close() {
      srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("every advertised tool, through the MCP entry point (issue #3689)", () => {
  let child: ChildProcessWithoutNullStreams;
  let reader: ResponseReader;
  let control: Awaited<ReturnType<typeof fakeControlSocket>>;
  let hook: Awaited<ReturnType<typeof fakeHookSocket>>;
  let listed: ListedTool[];
  let nextId = 1;

  async function rpc(method: string, params?: unknown) {
    const id = nextId++;
    send(child, { jsonrpc: "2.0", id, method, params });
    return (await reader.waitForId(id)).result;
  }

  beforeAll(async () => {
    control = await fakeControlSocket();
    hook = await fakeHookSocket();
    child = spawnServer({
      MULLION_SOCKET_PATH: control.sock,
      MULLION_HOOK_SOCKET: hook.sock,
      MULLION_HOOK_TOKEN: "t",
    });
    reader = new ResponseReader(child);
    listed = ((await rpc("tools/list")) as { tools: ListedTool[] }).tools;
  });

  afterAll(() => {
    child?.kill();
    control?.close();
    hook?.close();
  });

  it("keeps tools.mjs's public surface: the registry plus what it exported before the split", () => {
    expect(Object.keys(toolsModule).sort()).toEqual([
      "LONG_WAIT_DEFAULT_SECONDS",
      "SERVER_INSTRUCTIONS",
      "TOOLS",
      "WAIT_DEFAULT_SECONDS",
      "backgroundsLongCalls",
      "normalizeWaitArgs",
      "serverInstructions",
      "toolDescription",
      "waitDefaultNote",
    ]);
  });

  it("has a call for exactly the tools the server lists", () => {
    expect(Object.keys(CALLS).sort()).toEqual(listed.map((t) => t.name).sort());
  });

  it("dispatches each listed tool to its implementation, with arguments its schema accepts", async () => {
    for (const tool of listed) {
      const { args, reaches } = CALLS[tool.name];
      for (const field of tool.inputSchema.required ?? []) expect(args).toHaveProperty(field);
      const ops = control.ops.length;
      const kinds = hook.kinds.length;
      const result = (await rpc("tools/call", { name: tool.name, arguments: args })) as CallResult;
      // report_status does not wait for a reply: the server can answer the
      // call before this process has read the message off the hook socket.
      if (reaches.startsWith("kind:")) {
        await vi.waitFor(() => expect(hook.kinds.length).toBeGreaterThan(kinds));
      }
      const sent = [
        ...control.ops.slice(ops).map((o) => `op:${o}`),
        ...hook.kinds.slice(kinds).map((k) => `kind:${k}`),
      ];
      expect({ tool: tool.name, isError: result.isError, sent }).toEqual({
        tool: tool.name,
        isError: false,
        sent: [reaches],
      });
    }
  }, 60_000);
});
