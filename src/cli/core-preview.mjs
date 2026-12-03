// core-preview.mjs — the preview command family.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { CliUsageError, requireOne } from "./core-common.mjs";
import { extractFlags } from "./core-flags.mjs";

const previewCommands = {
  async create(client, args) {
    const { flags } = extractFlags(args, { project: "string", url: "string" });
    if (flags.project === undefined && flags.url === undefined) {
      throw new CliUsageError("one of --project or --url is required");
    }
    if (flags.project !== undefined && flags.url !== undefined) {
      throw new CliUsageError("--project and --url are mutually exclusive");
    }
    const body =
      flags.project !== undefined
        ? { kind: "project", projectId: flags.project }
        : { kind: "external", url: flags.url };
    const result = await client.request("previews.create", body);
    return { json: result };
  },
  async get(client, args) {
    const slug = requireOne(args, "slug");
    const result = await client.request("previews.get", { slug });
    return { json: result };
  },
  async delete(client, args) {
    const slug = requireOne(args, "slug");
    const result = await client.request("previews.delete", { slug });
    return { json: result };
  },
  async list(client) {
    return { json: await client.request("previews.list", {}) };
  },
};

export { previewCommands };
