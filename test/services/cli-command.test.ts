import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// Plain /bin/sh scripts with an empty home: no real CLI and no user profile.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-command-"));
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
let shell: string | null = "/bin/sh";
vi.mock("../../src/services/session-shell.js", () => ({ sessionShellOrNull: () => shell }));
vi.mock("../../src/services/session-env.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  buildSessionEnv: () => ({ PATH: process.env.PATH, HOME: home }),
}));
const { failureReason, runCliCommand } = await import("../../src/services/cli-command.js");

describe("runCliCommand", () => {
  it("answers null for a command that ends well, also when what it started lives on", async () => {
    expect(await runCliCommand("sleep 4 & echo ok")).toBeNull();
  }, 3_500);

  it("says which program is missing", async () => {
    expect(await runCliCommand("no-such-npm install")).toMatch(
      /^The command ended with code 127: .*no-such-npm.*not found/,
    );
  });

  it("ends everything the command started at the time limit", async () => {
    const mark = path.join(home, "late");
    expect(await runCliCommand(`(sleep 1; touch ${mark}) & wait`, 200)).toMatch(
      /was stopped after/,
    );
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(fs.existsSync(mark)).toBe(false);
  });

  it("says so on a host without a shell", async () => {
    shell = null;
    expect(await runCliCommand("true")).toBe("This host has no shell to run the command in");
  });
});

describe("failureReason", () => {
  it("keeps the lines that say what went wrong, short and without secrets", () => {
    const token = `ghp_${"a".repeat(36)}`;
    const reason = failureReason(
      `added 3\n\u001b[31mnpm error code EACCES\u001b[0m\nnpm error ${token}\n` +
        `npm error https://me:hunter2@registry.test/x\n${"npm error x".repeat(200)}`, // pragma: allowlist secret
      243,
    );
    expect(reason).toMatch(/^The command ended with code 243: npm error code EACCES npm error/);
    expect(reason).not.toMatch(/ghp_a|hunter2|added 3|\[31m/);
    expect(reason.length).toBeLessThanOrEqual(400);
  });
});
