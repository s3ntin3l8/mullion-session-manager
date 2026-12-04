// The MCP tools for projects, their actions, previews and agent tooling. Split
// out of tools.mjs (issue #3689); the registry (TOOLS) stays there.

const listProjects = {
  name: "list_projects",
  description:
    "List registered Mullion projects. Requires full scope (MULLION_AUTH_TOKEN) — 403s from " +
    "inside a normal agent session when authentication is enabled (unrestricted if it's " +
    "disabled entirely).",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, client) {
    const result = await client.listProjects();
    return JSON.stringify(result);
  },
};

const listActions = {
  name: "list_actions",
  description:
    "List a project's launcher actions and dock controls. Omit projectId to use the calling " +
    "session's own project (works from inside a normal agent session).",
  inputSchema: {
    type: "object",
    properties: {
      projectId: {
        type: "string",
        description: "The project id to query. Defaults to the calling session's own project.",
      },
    },
  },
  async handler(args, client) {
    const result = await client.listActions(args?.projectId);
    return JSON.stringify(result);
  },
};

const createPreview = {
  name: "create_preview",
  description:
    "Create a browser preview for a project's dev server, or for an arbitrary external URL. " +
    "Exactly one of projectId or url is required. Requires full scope (MULLION_AUTH_TOKEN) — " +
    "403s from inside a normal agent session when authentication is enabled (unrestricted if " +
    "it's disabled entirely).",
  inputSchema: {
    type: "object",
    properties: {
      projectId: {
        type: "string",
        description: "Create a preview for this project's dev server. Mutually exclusive with url.",
      },
      url: {
        type: "string",
        description: "Create a preview for this external URL. Mutually exclusive with projectId.",
      },
    },
  },
  async handler(args, client) {
    // The projectId/url mutual-exclusivity rule is enforced by
    // client.createPreview itself (client.mjs) — not re-checked here, so
    // there's exactly one place that rule can drift from.
    const projectId = typeof args?.projectId === "string" ? args.projectId : undefined;
    const url = typeof args?.url === "string" ? args.url : undefined;
    const result = await client.createPreview({ projectId, url });
    return JSON.stringify(result);
  },
};

const deletePreview = {
  name: "delete_preview",
  description:
    "Delete a browser preview by slug. Requires full scope (MULLION_AUTH_TOKEN) — 403s from " +
    "inside a normal agent session when authentication is enabled (unrestricted if it's " +
    "disabled entirely).",
  inputSchema: {
    type: "object",
    required: ["slug"],
    properties: {
      slug: { type: "string", description: "The preview slug to delete." },
    },
  },
  async handler(args, client) {
    const result = await client.deletePreview(args?.slug);
    return JSON.stringify(result);
  },
};

const listPreviews = {
  name: "list_previews",
  description:
    "List all registered Mullion browser previews. Requires full scope (MULLION_AUTH_TOKEN) — " +
    "403s from inside a normal agent session when authentication is enabled (unrestricted if " +
    "it's disabled entirely).",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, client) {
    return JSON.stringify(await client.listPreviews());
  },
};

const getProjectTooling = {
  name: "get_project_tooling",
  description:
    "Get a project's Mullion tooling configuration (briefing, skill, reviewer agent). " +
    "Omit projectId to use the calling session's own project (works from inside a normal " +
    "agent session).",
  inputSchema: {
    type: "object",
    properties: {
      projectId: {
        type: "string",
        description: "The project id. Defaults to the calling session's own project.",
      },
    },
  },
  async handler(args, client) {
    const result = await client.getProjectTooling(args?.projectId);
    return JSON.stringify(result);
  },
};

const setProjectTooling = {
  name: "set_project_tooling",
  description:
    "Set a project's Mullion tooling configuration. Only provided fields are updated " +
    "(partial update). Requires full scope (MULLION_AUTH_TOKEN) — 403s from inside a " +
    "normal agent session when authentication is enabled. On a partial-failure upsert " +
    "(any supplied field's PUT returns ok:false, e.g. an oversized briefing or a skill " +
    "that fails frontmatter validation), this tool surfaces a generic tool-level error — " +
    "per-field diagnostics are not exposed through this tool. If a partial-failure caller " +
    "needs to know which field rejected and why, use the CLI instead: " +
    "`mullion project tooling <id> --briefing ... --skill ...` prints the full reply, " +
    "including the per-field ok/status/error for any field that failed.",
  inputSchema: {
    type: "object",
    required: ["projectId"],
    properties: {
      projectId: { type: "string", description: "The project id." },
      briefing: {
        type: "string",
        description: "The project briefing text. Omit to leave unchanged.",
      },
      skill: {
        type: "string",
        description:
          "The project skill content (YAML frontmatter + body). Omit to leave unchanged.",
      },
      reviewerAgent: {
        type: "string",
        description:
          "The project reviewer subagent content (YAML frontmatter + body). Omit to leave unchanged.",
      },
    },
  },
  async handler(args, client) {
    const result = await client.setProjectTooling({
      projectId: args?.projectId,
      briefing: args?.briefing,
      skill: args?.skill,
      reviewerAgent: args?.reviewerAgent,
    });
    return JSON.stringify(result);
  },
};

export {
  listProjects,
  listActions,
  createPreview,
  deletePreview,
  listPreviews,
  getProjectTooling,
  setProjectTooling,
};
