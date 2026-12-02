import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../src/app.js";
import { setDotenvPathForTests } from "../src/plugins/env.js";
import {
  LEGACY_AGENT_TOKEN_NOTICE,
  legacyHostDeprecationNotices,
  resetLegacyHostDeprecationNotices,
} from "../src/services/legacy-host-deprecation.js";
import { buildTestApp } from "./helpers/app.js";
import { clearAgentIdentity, seedAgentIdentity } from "./helpers/internal-routes.js";

// Multi-host support (issue #26) role branch — see src/app.ts and
// src/plugins/env.ts: the role flag, the fail-closed boot check, and the
// DB-less agent plugin/route split.
describe("buildApp role branch (issue #26)", () => {
  afterEach(async () => {
    delete process.env.MULLION_ROLE;
    delete process.env.MULLION_AGENT_TOKEN;
    clearAgentIdentity();
  });

  it("defaults to primary and keeps every existing route registered", async () => {
    const app = await buildTestApp();
    expect(app.config.MULLION_ROLE).toBe("primary");
    expect(app.hasDecorator("db")).toBe(true);
    expect(app.hasDecorator("pty")).toBe(true);

    const res = await app.inject({ method: "GET", url: "/api/projects" });
    expect(res.statusCode).toBe(200);
  });

  it("refuses to boot as agent with no machine identity, naming the pairing route", async () => {
    process.env.MULLION_ROLE = "agent";
    await expect(buildApp()).rejects.toThrow(/MULLION_AGENT_PAIRING_CODE_STDIN=1/);
  });

  // Issue #3618 — the static token is no longer a credential.
  it("refuses to boot as agent with only MULLION_AGENT_TOKEN and no identity", async () => {
    process.env.MULLION_ROLE = "agent";
    process.env.MULLION_AGENT_TOKEN = "test-token";
    await expect(buildApp()).rejects.toThrow(
      /stored agent-identity\.json[\s\S]*MULLION_AGENT_PAIRING_FORCE=1/,
    );
  });

  it("boots as a DB-less agent with a stored identity, skipping DB-backed routes", async () => {
    process.env.MULLION_ROLE = "agent";
    seedAgentIdentity();

    const app = await buildTestApp();
    expect(app.config.MULLION_ROLE).toBe("agent");
    // No app.db/app.encryption — dbPlugin is never registered for an agent.
    expect(app.hasDecorator("db")).toBe(false);
    expect(app.hasDecorator("encryption")).toBe(false);
    // ptyPlugin still registers — an agent's whole job is running PtyManager
    // locally — but its reconciler (DB-only) never arms; reconfigureReconciler
    // is only decorated on the primary path.
    expect(app.hasDecorator("pty")).toBe(true);
    expect(app.hasDecorator("reconfigureReconciler")).toBe(false);

    // Every DB-backed product route is unregistered on an agent — /health is
    // the one route that survives (it doesn't need the DB), the rest 404.
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    const projects = await app.inject({ method: "GET", url: "/api/projects" });
    expect(projects.statusCode).toBe(404);
    const terminal = await app.inject({ method: "GET", url: "/ws/terminal?sessionId=1" });
    expect(terminal.statusCode).toBe(404);
  });
});

// Issue #3618 — a leftover MULLION_AGENT_TOKEN line in an existing .env is
// ignored, with one startup notice.
describe("a leftover MULLION_AGENT_TOKEN on an agent (issue #3618)", () => {
  let dir: string;

  beforeEach(() => {
    resetLegacyHostDeprecationNotices();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "leftover-agent-token-"));
    process.env.MULLION_ROLE = "agent";
    seedAgentIdentity();
  });

  afterEach(() => {
    setDotenvPathForTests(null);
    delete process.env.MULLION_ROLE;
    delete process.env.MULLION_AGENT_TOKEN;
    clearAgentIdentity();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function bootAndCountNotices(): Promise<number> {
    const lines: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((
      chunk: string | Uint8Array,
      ...rest: unknown[]
    ) => {
      lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);
    try {
      const app = await buildApp();
      await app.close();
    } finally {
      spy.mockRestore();
    }
    return lines.filter((line) => line.includes("MULLION_AGENT_TOKEN is set")).length;
  }

  it("boots with the line in .env and logs the notice once, without the value", async () => {
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, "MULLION_AGENT_TOKEN=leftover-static-token\n"); // pragma: allowlist secret
    setDotenvPathForTests(envPath);
    expect(await bootAndCountNotices()).toBe(1);
    expect([...legacyHostDeprecationNotices()]).toEqual([LEGACY_AGENT_TOKEN_NOTICE]);
    expect(LEGACY_AGENT_TOKEN_NOTICE).not.toContain("leftover-static-token");
  });

  it("logs nothing when the line is empty", async () => {
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, "MULLION_AGENT_TOKEN=\n");
    setDotenvPathForTests(envPath);
    expect(await bootAndCountNotices()).toBe(0);
  });

  // The logger's level is read at construction — before loggingPlugin
  // registers at src/app.ts:362 — so the deprecation notice above, logged in
  // that window, is what shows which level the boot actually started at. A
  // LOG_LEVEL set in .env must govern it: env.ts loads .env itself
  // (dotenv: false) and never writes it into process.env, so reading
  // process.env alone would have started the boot at "info" whatever .env
  // said.
  it("logs at the LOG_LEVEL set in .env, not the one in the process environment", async () => {
    const envPath = path.join(dir, ".env");
    const prior = process.env.LOG_LEVEL;
    delete process.env.LOG_LEVEL;
    try {
      // The positive control: the same .env WITHOUT LOG_LEVEL logs the notice.
      fs.writeFileSync(envPath, "MULLION_AGENT_TOKEN=leftover-static-token\n"); // pragma: allowlist secret
      setDotenvPathForTests(envPath);
      expect(await bootAndCountNotices()).toBe(1);

      // The same file plus LOG_LEVEL=error suppresses the warn the notice
      // emits — the boot's logger level came from .env this time.
      resetLegacyHostDeprecationNotices();
      fs.writeFileSync(envPath, "MULLION_AGENT_TOKEN=leftover-static-token\nLOG_LEVEL=error\n"); // pragma: allowlist secret
      expect(await bootAndCountNotices()).toBe(0);
    } finally {
      if (prior !== undefined) {
        process.env.LOG_LEVEL = prior;
      }
    }
  });

  it("also notices a leftover in the process environment", async () => {
    process.env.MULLION_AGENT_TOKEN = "leftover-from-env";
    expect(await bootAndCountNotices()).toBe(1);
  });

  it("never notices on the primary role", async () => {
    delete process.env.MULLION_ROLE;
    clearAgentIdentity();
    process.env.MULLION_AGENT_TOKEN = "leftover-from-env";
    const app = await buildTestApp();
    await app.close();
    expect([...legacyHostDeprecationNotices()]).toEqual([]);
  });
});
