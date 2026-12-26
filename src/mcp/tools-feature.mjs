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

export { stopFeatureTask, finishFeatureTask };
