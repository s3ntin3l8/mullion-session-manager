/**
 * CLI handlers for `mullion file read|write|ls` (#1570), over the `files.*`
 * control-socket ops. Paths are relative to the session's working directory;
 * at session scope the project is the caller's own (`--project` is for full
 * scope). Dotenv files (.env, .env.*) are refused at session scope. With no
 * --project on a full-scope connection (an auth-disabled host), each verb
 * retries against MULLION_SESSION_ID's own project and checkout.
 */

const PROJECT_SPEC = { project: "string" };
const WRITE_SPEC = { project: "string", create: "boolean", "expected-mtime": "number" };

export function createFileCommands({
  extractFlags,
  requireOne,
  readAll,
  requestOwnProjectFallback,
}) {
  // --project is sent as is; without it the op defaults to the own project.
  function request(client, op, flags, body, io) {
    if (flags.project !== undefined) {
      return client.request(op, { projectId: flags.project, ...body });
    }
    return requestOwnProjectFallback(client, op, body, io, (sessionId, projectId) => ({
      ...body,
      sessionId,
      projectId,
    }));
  }
  return {
    // `read <path>`: writes the content byte for byte, with no newline added
    // (--json prints the whole record instead).
    async read(client, args, opts, io) {
      const { flags, rest } = extractFlags(args, PROJECT_SPEC);
      const path = requireOne(rest, "path");
      const result = await request(client, "files.read", flags, { path }, io);
      if (opts.json) return { json: result };
      if (!opts.quiet) io.stdout.write(result.content);
      return { streamed: true };
    },
    // `write <path> [--create] [--expected-mtime <ms>]`: the content is stdin.
    async write(client, args, _opts, io) {
      const { flags, rest } = extractFlags(args, WRITE_SPEC);
      const path = requireOne(rest, "path");
      const content = await readAll(io.stdin);
      const body = { path, content };
      if (flags.create) body.create = true;
      if (flags["expected-mtime"] !== undefined) body.expectedMtimeMs = flags["expected-mtime"];
      const result = await request(client, "files.write", flags, body, io);
      return { json: result, text: `${path}\t${result.size} bytes` };
    },
    // `ls [<path>]`: one `name<TAB>kind<TAB>size` line per entry.
    async ls(client, args, _opts, io) {
      const { flags, rest } = extractFlags(args, PROJECT_SPEC);
      const body = rest[0] !== undefined ? { path: rest[0] } : {};
      const result = await request(client, "files.list", flags, body, io);
      const lines = (result.entries ?? []).map((e) => `${e.name}\t${e.kind}\t${e.size}`);
      if (result.truncated) lines.push("(truncated)");
      return { json: result, text: lines.join("\n") };
    },
  };
}
