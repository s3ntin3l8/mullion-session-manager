import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openLogDestination } from "../../src/services/log-destination.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-logdest-"));
  dirs.push(d);
  return d;
}

describe("openLogDestination", () => {
  it("returns undefined (log to stdout) when no file is configured", async () => {
    expect(await openLogDestination(undefined)).toBeUndefined();
    expect(await openLogDestination("  ")).toBeUndefined();
  });

  it("returns a destination that appends to the file, creating its directory", async () => {
    const file = path.join(tmp(), "logs", "m.log");
    const dest = await openLogDestination(file);
    expect(dest).toBeDefined();
    dest!.write("hello\n");
    expect(fs.readFileSync(file, "utf8")).toBe("hello\n");
  });

  it("falls back to stdout when the log directory cannot be created", async () => {
    const blocker = path.join(tmp(), "file");
    fs.writeFileSync(blocker, "x");
    expect(await openLogDestination(path.join(blocker, "sub", "m.log"))).toBeUndefined();
  });

  it("falls back to stdout when the rotating-log module is missing", async () => {
    const missing = new URL("file:///nonexistent/rotating-log.mjs");
    expect(await openLogDestination(path.join(tmp(), "m.log"), missing)).toBeUndefined();
  });
});

describe("buildApp log wiring", () => {
  it("routes pino output to MULLION_LOG_FILE and not stdout", async () => {
    const { buildApp } = await import("../../src/app.js");
    const file = path.join(tmp(), "logs", "svc.log");
    const prev = process.env.MULLION_LOG_FILE;
    process.env.MULLION_LOG_FILE = file;
    const out = vi.spyOn(process.stdout, "write");
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      app = await buildApp();
      app.log.info("wiring-marker-line");
      expect(fs.readFileSync(file, "utf8")).toContain("wiring-marker-line");
      expect(out.mock.calls.some((c) => String(c[0]).includes("wiring-marker-line"))).toBe(false);
    } finally {
      out.mockRestore();
      if (prev === undefined) delete process.env.MULLION_LOG_FILE;
      else process.env.MULLION_LOG_FILE = prev;
      await app?.close();
    }
  });
});
