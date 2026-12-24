/**
 * The `lint_issue` MCP tool (#4169).
 */

import { readSceneNames } from "../cli/scene-names.mjs";

export const lintIssue = {
  name: "lint_issue",
  description:
    "Check a GitHub issue against the Task Master authoring rules before filing it (`gh issue " +
    "create`): the title, the task label, directive lines, the visual-expect marker (read " +
    "against this checkout's visual/scenes.json) and the Scope / acceptance criteria / Out of " +
    "scope sections. Returns {findings: [{rule, severity, message}]}; fix every `error`.",
  inputSchema: {
    type: "object",
    required: ["title", "body"],
    properties: {
      title: { type: "string", description: "The issue title." },
      body: { type: "string", description: "The issue body (markdown)." },
      labels: {
        type: "array",
        items: { type: "string" },
        description: "The labels the issue will be created with.",
      },
    },
  },
  async handler(args, client) {
    const result = await client.controlRequest("issues.lint", {
      title: args.title,
      body: args.body,
      labels: args.labels ?? [],
      sceneNames: readSceneNames(),
    });
    return JSON.stringify(result);
  },
};
