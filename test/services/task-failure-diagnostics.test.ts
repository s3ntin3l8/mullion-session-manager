import { describe, it, expect } from "vitest";
import {
  FAILURE_DIAGNOSTICS_COMMENT_MAX_CHARS,
  FAILURE_DIAGNOSTICS_MAX_CHARS,
  capDiagnostics,
  formatFailureDiagnostics,
  joinHostPath,
  sanitizeDiagnosticText,
  trimDiagnosticsForComment,
} from "../../src/services/task-failure-diagnostics.js";
import type { tasks } from "../../src/db/schema.js";

const task = {
  agentCommand: "agy",
  agent: null,
  model: "gemini-3.8-flash-medium",
  claimedAt: new Date(0),
} as typeof tasks.$inferSelect;

describe("task failure diagnostics", () => {
  it("strips ANSI and secrets", () => {
    const out = sanitizeDiagnosticText(
      "\u001b[1mhi\u001b[0m ghp_abcdefghijklmnopqrstuvwx Bearer abc.def",
    );
    expect(out).toBe("hi [redacted] [redacted]");
  });

  it("renders every piece, including unavailable ones", () => {
    const text = formatFailureDiagnostics(
      task,
      { scrollback: null, events: [], gitStatus: null, salvage: null },
      new Date(20 * 60_000),
    );
    expect(text).toContain("Agent: agy");
    expect(text).toContain("Model: gemini-3.8-flash-medium");
    expect(text).toContain("Runtime: 20 min");
    expect(text).toContain("Git status: unavailable");
    expect(text).toContain("Salvage commit: not attempted");
    expect(text).toContain("Session events: none recorded");
    expect(text).toContain("Terminal tail: unavailable");
  });

  it("names an uncollected git status differently from an unreachable one (#3554)", () => {
    const base = { scrollback: "", events: [], gitStatus: null, salvage: null };
    expect(
      formatFailureDiagnostics(
        task,
        { ...base, gitStatusUnavailableReason: "not-collected" },
        new Date(60_000),
      ),
    ).toContain("Git status: not collected");
    expect(
      formatFailureDiagnostics(
        task,
        { ...base, gitStatusUnavailableReason: "unreachable" },
        new Date(60_000),
      ),
    ).toContain("Git status: unavailable (worktree or host not reachable)");
  });

  it("includes the host's session env when known, skips it when not (#3156)", () => {
    const parts = { scrollback: "", events: [], gitStatus: null, salvage: null };
    const withEnv = formatFailureDiagnostics(
      task,
      {
        ...parts,
        sessionEnv: {
          shell: "/bin/zsh",
          interactiveResolve: "fallback",
          reason: "timeout",
          path: ["/usr/bin", "/bin"],
          recoveredKeys: ["ANDROID_HOME"],
        },
      },
      new Date(60_000),
    );
    expect(withEnv).toContain(
      "Host session env: interactive resolve fallback (timeout); shell /bin/zsh; PATH /usr/bin:/bin; recovered: ANDROID_HOME",
    );
    expect(formatFailureDiagnostics(task, parts, new Date(60_000))).not.toContain(
      "Host session env",
    );
    expect(
      formatFailureDiagnostics(task, { ...parts, sessionEnv: null }, new Date(60_000)),
    ).not.toContain("Host session env");
  });

  it("caps the stored text", () => {
    const text = formatFailureDiagnostics(
      task,
      {
        scrollback: "x".repeat(50_000),
        events: null,
        gitStatus: { files: [] },
        salvage: "nothing to commit",
      },
      new Date(60_000),
    );
    expect(text.length).toBeLessThanOrEqual(FAILURE_DIAGNOSTICS_MAX_CHARS);
    expect(capDiagnostics("abc", 10)).toBe("abc");
  });

  it("trims the issue-comment copy and cannot close its own code fence", () => {
    const comment = trimDiagnosticsForComment("```\n" + "y".repeat(10_000));
    expect(comment.length).toBeLessThan(FAILURE_DIAGNOSTICS_COMMENT_MAX_CHARS + 200);
    expect(comment.match(/```/g)).toHaveLength(2);
  });
});

describe("joinHostPath", () => {
  it("joins a POSIX PATH with ':' and a Windows one with ';'", () => {
    expect(joinHostPath(["/usr/bin", "/bin"])).toBe("/usr/bin:/bin");
    expect(joinHostPath(["C:\\Windows", "C:\\Git\\cmd"])).toBe("C:\\Windows;C:\\Git\\cmd");
    expect(joinHostPath([])).toBe("");
  });
});

describe("formatFailureDiagnostics — counted runtime (#4559)", () => {
  const parts = { scrollback: null, events: null, gitStatus: null, salvage: null };
  const runtime = (usedMin: number, clockMin: number) =>
    formatFailureDiagnostics(
      { claimedAt: new Date(0), budgetUsedMs: usedMin * 60_000 } as never,
      parts,
      new Date(clockMin * 60_000),
    );

  it("shows the counted time and the time the host was away when they differ", () => {
    expect(runtime(120, 215)).toContain("Runtime: 120 min (host away for another 95 min)");
  });

  it("shows one number within five minutes, or when nothing was counted", () => {
    expect(runtime(120, 125)).toContain("Runtime: 125 min\n");
    expect(runtime(0, 125)).toContain("Runtime: 125 min\n");
  });
});
