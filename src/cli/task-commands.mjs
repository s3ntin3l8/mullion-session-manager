/**
 * CLI handlers for `mullion task ...` (#3165, #3173, #2102).
 */

import { CliUsageError } from "./core-common.mjs";

const TASK_LIST_SPEC = { status: "string", project: "string", archived: "boolean" };
const TASK_LAUNCH_SPEC = { agent: "string", "review-agent": "string" };
const TASK_CLOSE_SPEC = { reason: "string" };
const TASK_PART_PUSH_SPEC = { title: "string" };
const TASK_STOP_SPEC = { kind: "string", note: "string" };

export function createTaskCommands({ extractFlags, requireOne, readAll, taskPushTimeoutMs }) {
  async function runTaskLaunch(client, args, op) {
    const { flags, rest } = extractFlags(args, TASK_LAUNCH_SPEC);
    const id = requireOne(rest, "task id");
    const body = { taskId: id };
    if (flags.agent !== undefined) body.agent = flags.agent;
    if (flags["review-agent"] !== undefined) body.reviewAgent = flags["review-agent"];
    const result = await client.request(op, body);
    return { json: result, text: `${result.id}\t${result.status}` };
  }

  async function runTaskArchive(client, args, op) {
    const id = requireOne(args, "task id");
    const result = await client.request(op, { taskId: id });
    const archivedLabel = result.archivedAt ? "archived" : "unarchived";
    return { json: result, text: `${result.id}\t${result.status}\t${archivedLabel}` };
  }

  return {
    async list(client, args) {
      const { flags } = extractFlags(args, TASK_LIST_SPEC);
      const body = {};
      if (flags.status !== undefined) body.status = flags.status;
      if (flags.project !== undefined) body.projectId = flags.project;
      if (flags.archived) body.archived = true;
      const result = await client.request("tasks.list", body);
      return {
        json: result,
        text: Array.isArray(result)
          ? result
              .map((t) => `${t.id}\t${t.status}\t${t.title}${t.archivedAt ? "\tarchived" : ""}`)
              .join("\n")
          : String(result),
      };
    },
    async get(client, args) {
      const id = requireOne(args, "task id");
      const result = await client.request("tasks.get", { taskId: id });
      return { json: result };
    },
    retry(client, args) {
      return runTaskLaunch(client, args, "tasks.retry");
    },
    start(client, args) {
      return runTaskLaunch(client, args, "tasks.start");
    },
    async close(client, args) {
      const { flags, rest } = extractFlags(args, TASK_CLOSE_SPEC);
      const id = requireOne(rest, "task id");
      const body = { taskId: id };
      if (flags.reason !== undefined) body.reason = flags.reason;
      const result = await client.request("tasks.close", body);
      return { json: result, text: `${result.id}\t${result.status}` };
    },
    archive(client, args) {
      return runTaskArchive(client, args, "tasks.archive");
    },
    unarchive(client, args) {
      return runTaskArchive(client, args, "tasks.unarchive");
    },
    // #2102 — a Task Master worker pushes its branch through Mullion (the gated
    // path, bot identity) instead of with its own git credentials.
    async push(client, _args, opts) {
      const body = {};
      if (opts.session !== undefined) body.sessionId = opts.session;
      // A push can take as long as the git remote (plus the lease pre-fetch).
      client.requestTimeoutMs = taskPushTimeoutMs;
      const result = await client.request("tasks.push", body);
      return { json: result, text: `pushed; pull request: ${result.prUrl}` };
    },
    // #4620 — a feature build's orchestrator says why its turn ends.
    async stop(client, args, opts) {
      const { flags } = extractFlags(args, TASK_STOP_SPEC);
      const body = {};
      if (flags.kind !== undefined) body.kind = flags.kind;
      if (flags.note !== undefined) body.note = flags.note;
      if (opts.session !== undefined) body.sessionId = opts.session;
      const result = await client.request("tasks.stop", body);
      return { json: result, text: "waiting for a person; end your turn" };
    },
    // #4621 — `task parts` lists the parts of a feature build, `task parts set`
    // stores the plan, a JSON array on stdin.
    async parts(client, args, opts, io) {
      const body = {};
      if (opts.session !== undefined) body.sessionId = opts.session;
      let op = "tasks.parts";
      if (args[0] === "set") {
        op = "tasks.parts_set";
        try {
          body.parts = JSON.parse(await readAll(io.stdin));
        } catch {
          throw new CliUsageError("task parts set reads a JSON array of parts from stdin");
        }
      } else if (args.length > 0) {
        throw new CliUsageError(`unknown task parts command: ${args[0]}`);
      }
      const result = await client.request(op, body);
      return {
        json: result,
        text: result.parts
          .map((p) => {
            const line = `${p.key}\t${p.state}\t${p.prUrl ?? p.sessionId ?? "-"}\t${p.title}`;
            return p.model ? `${line}\t${p.model}` : line;
          })
          .join("\n"),
      };
    },
    async "part-push"(client, args, opts) {
      const { flags } = extractFlags(args, TASK_PART_PUSH_SPEC);
      const body = {};
      if (flags.title !== undefined) body.title = flags.title;
      if (opts.session !== undefined) body.sessionId = opts.session;
      client.requestTimeoutMs = taskPushTimeoutMs;
      const result = await client.request("tasks.part_push", body);
      return { json: result, text: `pushed; pull request: ${result.prUrl}` };
    },
    async done(client, _args, opts) {
      const body = {};
      if (opts.session !== undefined) body.sessionId = opts.session;
      const result = await client.request("tasks.done", body);
      return { json: result, text: "recorded; end your turn" };
    },
  };
}
