import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import type * as SessionShell from "../../src/services/session-shell.js";
import { shellQuote } from "../../src/services/hook-adapters/shared.js";
import { getAdapterInitialPromptArgs } from "../../src/services/hook-adapters/index.js";
import { cleanupSessionFiles } from "../../src/services/session-files-cleanup.js";
import { sessionPromptPath, windowsPromptCommand } from "../../src/services/windows-prompt-file.js";
import { buildLaunchPlan } from "../../src/services/launch-plan.js";
import { baseSession } from "./launch-plan-fixture.js";

// The launch plan asks for Git Bash on `win32`, which this host does not have.
vi.mock("../../src/services/session-shell.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionShell>()),
  sessionShell: () => "bash",
}));

const PROMPT = `it's "quoted" \`ticks\` $HOME $(false); a & b | c\n`.repeat(400);
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "windows-prompt-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("windowsPromptCommand", () => {
  it.each(["claude", "codex", "agy", "opencode", "mcode"])(
    "keeps %s's prompt out of the command",
    (agent) => {
      const command = windowsPromptCommand({
        sessionsDir: dir,
        id: "7",
        command: agent,
        initialPromptArgs: getAdapterInitialPromptArgs(agent, PROMPT),
        prompt: PROMPT,
      });
      expect(command.length).toBeLessThan(500);
      expect(command).toContain("7.prompt.txt");
      expect(command).not.toContain("quoted");
    },
  );

  it("hands the agent the prompt unchanged apart from the trailing newline", () => {
    const command = windowsPromptCommand({
      sessionsDir: dir,
      id: "7",
      command: "printf %s",
      initialPromptArgs: shellQuote(PROMPT),
      prompt: PROMPT,
    });
    const received = execFileSync("sh", ["-c", command], { encoding: "utf8" });
    expect(received).toBe(PROMPT.trimEnd());
  });

  it("keeps Git Bash from rewriting a prompt that starts with a slash", () => {
    const compose = (prompt: string) =>
      windowsPromptCommand({
        sessionsDir: dir,
        id: "7",
        command: "claude",
        initialPromptArgs: `-- ${shellQuote(prompt)}`,
        prompt,
      });
    expect(compose("/review this")).toMatch(
      /^MSYS2_ARG_CONV_EXCL='\/review;-i=\/review' claude -- /,
    );
    expect(compose("look at /usr/bin")).toMatch(/^claude -- /);
  });

  it("refuses a command Git Bash would truncate", () => {
    const opts = { sessionsDir: dir, id: "7", initialPromptArgs: null, prompt: undefined };
    expect(windowsPromptCommand({ ...opts, command: "x".repeat(8189) })).toHaveLength(8189);
    expect(() => windowsPromptCommand({ ...opts, command: "x".repeat(8190) })).toThrow(
      /8190 characters/,
    );
  });

  it("refuses a prompt Windows cannot put on a command line", () => {
    const prompt = "x".repeat(33000);
    expect(() =>
      windowsPromptCommand({
        sessionsDir: dir,
        id: "7",
        command: "claude",
        initialPromptArgs: shellQuote(prompt),
        prompt,
      }),
    ).toThrow(/too long for Windows/);
  });
});

describe("buildLaunchPlan's initial prompt", () => {
  const session = () =>
    baseSession({
      command: "claude",
      initialPrompt: PROMPT,
      sessionsDir: dir,
      socketPath: path.join(dir, "42.sock"),
    });

  it("goes through the prompt file on Windows, and leaves with the session", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const command = buildLaunchPlan(session()).argv.at(-1)!;
    expect(command).toContain("42.prompt.txt");
    expect(command).not.toContain("quoted");
    expect(fs.readFileSync(sessionPromptPath(dir, "42"), "utf8")).toBe(PROMPT);

    await cleanupSessionFiles(dir, "42");
    expect(fs.existsSync(sessionPromptPath(dir, "42"))).toBe(false);
  });

  it("stays on the command line elsewhere", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const command = buildLaunchPlan(session()).argv.at(-1)!;
    expect(command).toContain(`-- ${shellQuote(PROMPT)}`);
    expect(fs.existsSync(sessionPromptPath(dir, "42"))).toBe(false);
  });
});
