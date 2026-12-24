// `mullion issue lint` — issue #4169. The rules run server-side
// (services/issue-lint.ts); this reads the body file and the scene names.

import { readFile } from "node:fs/promises";
import { CliUsageError } from "./core-common.mjs";
import { extractFlags } from "./core-flags.mjs";
import { readSceneNames } from "./scene-names.mjs";

const USAGE = "usage: mullion issue lint --title <t> --body-file <path> [--label <l>]...";

async function lint(client, args, _opts, io) {
  const { flags, rest } = extractFlags(args, {
    title: "string",
    "body-file": "string",
    label: "array",
  });
  if (rest.length > 0 || flags.title === undefined || flags["body-file"] === undefined) {
    throw new CliUsageError(USAGE);
  }
  let body;
  try {
    body = await readFile(flags["body-file"], "utf8");
  } catch (err) {
    throw new CliUsageError(`cannot read --body-file: ${err.message}`);
  }
  const result = await client.request("issues.lint", {
    title: flags.title,
    body,
    labels: flags.label ?? [],
    sceneNames: readSceneNames(io?.cwd),
  });
  const { findings } = result;
  return {
    json: result,
    text:
      findings.length === 0
        ? "no findings"
        : findings.map((f) => `${f.severity} [${f.rule}] ${f.message}`).join("\n"),
    exitCode: findings.some((f) => f.severity === "error") ? 1 : 0,
  };
}

export const issueCommands = { lint };
