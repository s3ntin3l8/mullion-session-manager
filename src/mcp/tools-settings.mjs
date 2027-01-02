// The MCP tools for settings, hosts and host software (issues #5062, #5088).

const tool = (name, op, description, properties, required = []) => ({
  name,
  description,
  inputSchema: { type: "object", required, properties },
  async handler(args, client) {
    const sessionId = client.ownSessionId;
    const body = sessionId === undefined ? { ...args } : { sessionId, ...args };
    return JSON.stringify(await client.controlRequest(op, body));
  },
});

const hostId = {
  type: "string",
  description: "A host id from list_hosts ('local' is the primary).",
};

export const SETTINGS_TOOLS = [
  tool(
    "get_settings",
    "settings.get",
    "Read Mullion's settings, and which of them you may change. Secrets only show whether they are set.",
    { key: { type: "string", description: "One setting, e.g. terminal.fontSize. Omit for all." } },
  ),
  tool(
    "set_setting",
    "settings.set",
    "Change one Mullion setting, for the whole install. Only the keys get_settings lists as " +
      "settable; secrets, trusted logins and agent permissions stay with the user.",
    {
      key: { type: "string", description: "The setting, e.g. terminal.fontSize." },
      value: {
        type: ["string", "number", "boolean", "array", "object"],
        description: "The new value, in the setting's own JSON type.",
      },
    },
    ["key", "value"],
  ),
  tool(
    "list_hosts",
    "hosts.list",
    "List Mullion's hosts with their agent CLIs, versions and own settings (hostSettings). " +
      "With hostId, also that host's install and update jobs and which CLIs auto-update.",
    { hostId },
  ),
  tool(
    "set_host_setting",
    "hosts.set",
    "Change one host's own setting (browserEnabled, emulatorGpu), or turn a CLI's " +
      "auto-update on or off there. A host's project folders stay with the user.",
    {
      hostId,
      key: {
        type: "string",
        description: "browserEnabled, emulatorGpu, or autoUpdate.<cli> (e.g. autoUpdate.claude).",
      },
      value: {
        type: ["boolean", "string"],
        description: "true or false; for emulatorGpu, the graphics mode.",
      },
    },
    ["hostId", "key", "value"],
  ),
  tool(
    "update_host_software",
    "hosts.change",
    "Install or update an agent CLI, or update Mullion itself, on a host. It runs in the " +
      "background: read the progress with list_hosts. Updating Mullion restarts it.",
    {
      hostId,
      software: {
        type: "string",
        description: "An agent CLI's command (e.g. claude), or mullion.",
      },
      action: { type: "string", enum: ["install", "update"] },
    },
    ["hostId", "software", "action"],
  ),
];
