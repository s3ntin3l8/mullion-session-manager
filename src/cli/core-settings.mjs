// `mullion settings` and `mullion hosts` (issues #5062, #5088).

import { CliUsageError } from "./core-common.mjs";

const run = async (client, op, body) => ({ json: await client.request(op, body) });

/** A value that is not JSON is taken as a plain string. */
function parseValue(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const change = (action) => (client, args) => {
  const [hostId, software] = args;
  if (!software) throw new CliUsageError(`usage: mullion hosts ${action} <hostId> <cli|mullion>`);
  return run(client, "hosts.change", { hostId, software, action });
};

export const settingsCommands = {
  get: (client, [key]) => run(client, "settings.get", key === undefined ? {} : { key }),
  set: (client, [key, value], opts, io) => {
    if (value === undefined) throw new CliUsageError("usage: mullion settings set <key> <value>");
    const sessionId = opts.session ?? io.env?.MULLION_SESSION_ID;
    return run(client, "settings.set", { key, value: parseValue(value), sessionId });
  },
};

export const hostsCommands = {
  list: (client, [hostId]) => run(client, "hosts.list", hostId === undefined ? {} : { hostId }),
  set: (client, [hostId, key, value], opts, io) => {
    if (value === undefined) {
      throw new CliUsageError("usage: mullion hosts set <hostId> <key> <value>");
    }
    const sessionId = opts.session ?? io.env?.MULLION_SESSION_ID;
    return run(client, "hosts.set", { hostId, key, value: parseValue(value), sessionId });
  },
  install: change("install"),
  update: change("update"),
};
