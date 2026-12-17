// `mullion models` — issue #3977. The lists describe the primary host's CLIs.

import { extractFlags } from "./core-flags.mjs";

export async function runModels(client, args) {
  const { flags } = extractFlags(args, { agent: "string" });
  const body = {};
  if (flags.agent !== undefined) body.agent = flags.agent;
  const result = await client.request("models.list", body);
  return { json: result };
}
