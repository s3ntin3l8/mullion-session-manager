// The timer behind the automatic CLI updates and the check after a sign-in.

import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { autoUpdateClis } from "../services/cli-auto-update.js";
import { recheckEndedSignIns } from "../services/cli-sign-in.js";

export const CLI_AUTOMATION_INTERVAL_MS = 15_000;

export async function cliAutomationTick(app: FastifyInstance, now = Date.now()): Promise<void> {
  await Promise.all([recheckEndedSignIns(app), autoUpdateClis(app, now)]);
}

export const cliAutomationPlugin = fp(async (app: FastifyInstance) => {
  if (app.config.MULLION_ROLE !== "primary") return;
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  app.addHook("onReady", () => {
    timer = setInterval(() => {
      if (running) return;
      running = true;
      cliAutomationTick(app)
        .catch((err) => app.log.warn({ err }, "cli automation tick threw"))
        .finally(() => {
          running = false;
        });
    }, CLI_AUTOMATION_INTERVAL_MS);
    timer.unref();
  });
  app.addHook("onClose", () => clearInterval(timer));
});
