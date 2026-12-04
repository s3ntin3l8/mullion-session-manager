/**
 * CLI handlers for `mullion file read|write|ls` (#1570), over the `files.*`
 * control-socket ops. Paths are relative to the session's working directory;
 * at session scope the project is the caller's own (`--project` is for full
 * scope). Dotenv files (.env, .env.*) are refused at session scope.
 */

const PROJECT_SPEC = { project: "string" };
const WRITE_SPEC = { project: "string", create: "boolean", "expected-mtime": "number" };

function withProject(flags, body) {
  return flags.project !== undefined ? { projectId: flags.project, ...body } : body;
}

export function createFileCommands({ extractFlags, requireOne, readAll }) {
  return {
    // `read <path>`: writes the content byte for byte, with no newline added
    // (--json prints the whole record instead).
    async read(client, args, opts, io) {
      const { flags, rest } = extractFlags(args, PROJECT_SPEC);
      const path = requireOne(rest, "path");
      const result = await client.request("files.read", withProject(flags, { path }));
      if (opts.json) return { json: result };
      if (!opts.quiet) io.stdout.write(result.content);
      return { streamed: true };
    },
    // `write <path> [--create] [--expected-mtime <ms>]`: the content is stdin.
    async write(client, args, _opts, io) {
      const { flags, rest } = extractFlags(args, WRITE_SPEC);
      const path = requireOne(rest, "path");
      const content = await readAll(io.stdin);
      const body = withProject(flags, { path, content });
      if (flags.create) body.create = true;
      if (flags["expected-mtime"] !== undefined) body.expectedMtimeMs = flags["expected-mtime"];
      const result = await client.request("files.write", body);
      return { json: result, text: `${path}\t${result.size} bytes` };
    },
    // `ls [<path>]`: one `name<TAB>kind<TAB>size` line per entry.
    async ls(client, args) {
      const { flags, rest } = extractFlags(args, PROJECT_SPEC);
      const body = withProject(flags, rest[0] !== undefined ? { path: rest[0] } : {});
      const result = await client.request("files.list", body);
      const lines = (result.entries ?? []).map((e) => `${e.name}\t${e.kind}\t${e.size}`);
      if (result.truncated) lines.push("(truncated)");
      return { json: result, text: lines.join("\n") };
    },
  };
}
