import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { ensureDb, closeDb, getDb } from "../db/client.js";
import { EncryptionService } from "../services/encryption.js";
import { getStoredSettings } from "../services/settings.js";
import { upgradeStoredSettings } from "../services/settings-upgrade.js";

export const dbPlugin = fp(async (app: FastifyInstance) => {
  // Run pending migrations and open the connection at startup.
  ensureDb(app.config.DATABASE_URL, { log: app.log });

  const db = getDb(app.config.DATABASE_URL);
  // Before anything reads the settings.
  upgradeStoredSettings(db, app.log, app.config);
  // LOG_LEVEL (loggingPlugin) counted only until here.
  app.log.level = getStoredSettings(db).server.logLevel;
  const encryption = new EncryptionService({ key: app.config.DB_ENCRYPTION_KEY });

  app.decorate("db", db);
  app.decorate("encryption", encryption);

  app.addHook("onClose", () => {
    closeDb();
  });

  app.log.info({
    msg: "Database ready",
    encryption: encryption.isEnabled ? "enabled" : "disabled",
  });
});

declare module "fastify" {
  interface FastifyInstance {
    db: ReturnType<typeof getDb>;
    encryption: EncryptionService;
  }
}
