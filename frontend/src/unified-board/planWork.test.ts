import { describe, expect, it } from "vitest";
import { planSeedPrompt } from "./planWork.js";

describe("planSeedPrompt", () => {
  const brief = "Snooze a task.\n\nUntil `tomorrow` ${x}.";
  const prompt = planSeedPrompt({ brief, taskLabel: "factory-task" });

  it("states the seven parts in order", () => {
    const parts = [
      "change no file and open no pull request",
      "`mullion-taskmaster-issues` skill",
      "`git fetch origin`",
      "list the open issues and open epics",
      "extend an existing issue",
      "before filing anything",
      "open questions. Then wait for my OK",
      "at most about ten Scope checkboxes",
      "`Manual: true`",
      "`mullion issue lint` until it is clean",
      "label `factory-task`",
      "set `blocked_by`",
      "short table of the issue numbers",
      "operator's request, verbatim",
    ];
    const at = parts.map((part) => prompt.indexOf(part));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("puts the brief last, verbatim", () => {
    expect(prompt.endsWith(`\n\n${brief}`)).toBe(true);
  });
});
