// The MCP tools a feature build's orchestrator ends its turn with (#4620).

const stopFeatureTask = {
  name: "stop_feature_task",
  description:
    "For the worker session of a Task Master feature build only: stop and wait for a person, " +
    "then end your turn. Use kind `plan` for a plan to approve, `preview` when there is " +
    "something to look at, `question` for a decision you cannot make. The person's answer is " +
    "typed into this session.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["plan", "preview", "question"] },
      note: { type: "string", description: "What the person should look at or decide." },
    },
    required: ["kind", "note"],
  },
  async handler(args, client) {
    return JSON.stringify(await client.stopFeatureTask(args?.kind, args?.note));
  },
};

const finishFeatureTask = {
  name: "finish_feature_task",
  description:
    "For the worker session of a Task Master feature build only: declare the feature finished, " +
    "then end your turn so it goes to review. Refused while a child session is still in a turn " +
    "or the worktree has uncommitted changes. Call it again after each later round of fixes.",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, client) {
    return JSON.stringify(await client.finishFeatureTask());
  },
};

const listFeatureParts = {
  name: "list_feature_parts",
  description:
    "For the worker session of a Task Master feature build only: the parts of its plan, with " +
    "state (planned, working, review, merged, dropped), child session, branch and pull request.",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, client) {
    return JSON.stringify(await client.featureParts());
  },
};

const setFeatureParts = {
  name: "set_feature_parts",
  description:
    "For the worker session of a Task Master feature build only: store the plan. Pass every " +
    "part; parts are matched by key, and one that has started keeps its state. A part you " +
    "leave out is dropped if it has not started. Then spawn a child per part with " +
    "spawn_child_session's 'part'.",
  inputSchema: {
    type: "object",
    properties: {
      parts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            key: { type: "string", description: "Short unique name, e.g. 'api'." },
            title: { type: "string" },
            issueNumber: { type: "integer", description: "The sub-issue it builds, if any." },
            model: {
              type: "string",
              description:
                "max, high, medium, low or an exact model name. Empty: the Tasks step's tier. " +
                "A sub-issue's Model: line wins.",
            },
            dropped: { type: "boolean", description: "Give this part up." },
          },
          required: ["key", "title"],
        },
      },
    },
    required: ["parts"],
  },
  async handler(args, client) {
    return JSON.stringify(await client.featureParts(args?.parts ?? null));
  },
};

const pushTaskPart = {
  name: "push_task_part",
  description:
    "For a child session that builds a part of a Task Master feature build: push its committed " +
    "branch through Mullion and open the part's pull request into the feature branch, or update " +
    "the open one. Commit first; call it again after more commits. A plain `git push` is refused.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "The pull request's title (Conventional Commits)." },
    },
    required: ["title"],
  },
  async handler(args, client) {
    return JSON.stringify(await client.pushTaskPart(args?.title));
  },
};

export { stopFeatureTask, finishFeatureTask, listFeatureParts, setFeatureParts, pushTaskPart };
