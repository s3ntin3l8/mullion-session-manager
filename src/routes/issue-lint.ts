// POST /api/issues/lint (issue #4169) — the one implementation behind the
// route, `mullion issue lint` and the `lint_issue` MCP tool. Read-only.

import type { FastifyInstance } from "fastify";
import { lintIssue } from "../services/issue-lint.js";

const lintIssueSchema = {
  type: "object",
  required: ["title", "body"],
  properties: {
    title: { type: "string", maxLength: 1024 },
    // GitHub caps an issue body at 65536 characters.
    body: { type: "string", maxLength: 131072 },
    labels: { type: "array", items: { type: "string" }, maxItems: 100 },
    sceneNames: { type: "array", items: { type: "string" }, maxItems: 2000 },
  },
} as const;

interface LintIssueBody {
  title: string;
  body: string;
  labels?: string[];
  sceneNames?: string[];
}

export async function issueLintRoute(app: FastifyInstance) {
  app.post<{ Body: LintIssueBody }>(
    "/api/issues/lint",
    { schema: { body: lintIssueSchema } },
    async (request) => {
      const { title, body, labels = [], sceneNames } = request.body;
      return {
        findings: lintIssue(
          { title, body, labels },
          { taskLabel: app.config.MULLION_TASK_LABEL, sceneNames },
        ),
      };
    },
  );
}
