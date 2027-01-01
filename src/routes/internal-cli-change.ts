import type { FastifyInstance } from "fastify";
import { MANAGED_CLIS, managedCli } from "../shared/agent-clis.js";
import type { CliAction } from "../shared/types.js";
import { changeCli } from "../services/cli-change.js";
import { AGENTS_REFRESH_RATE_LIMIT } from "./internal-rate-limits.js";

export interface ChangeParams {
  cli: string;
  action: CliAction;
}

// The two ids are all a caller chooses. A request body is never read.
export const CHANGE_PARAMS = {
  cli: { type: "string", enum: MANAGED_CLIS.map((cli) => cli.bin) },
  action: { type: "string", enum: ["install", "update"] },
};

/** Issue #4994 — the agent's half, behind the internal API's credential. */
export function registerCliChangeRoute(app: FastifyInstance): void {
  app.post<{ Params: ChangeParams }>(
    "/internal/agents/:cli/:action",
    {
      ...AGENTS_REFRESH_RATE_LIMIT,
      schema: { params: { type: "object", properties: CHANGE_PARAMS } },
    },
    async (request) => changeCli(managedCli(request.params.cli)!, request.params.action),
  );
}
