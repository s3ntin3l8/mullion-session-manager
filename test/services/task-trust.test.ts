import { describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  isTrustedAuthor,
  isTrustedPrAuthor,
  logIgnoredPrComments,
} from "../../src/services/task-trust.js";

const none = new Set<string>();

describe("isTrustedAuthor", () => {
  it.each(["OWNER", "MEMBER", "COLLABORATOR"])("trusts association %s", (a) => {
    expect(isTrustedAuthor(a, "someone", none)).toBe(true);
  });

  it.each(["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN"])(
    "does not trust association %s",
    (a) => {
      expect(isTrustedAuthor(a, "someone", none)).toBe(false);
    },
  );

  it("matches GitHub's uppercase association exactly (no case folding)", () => {
    expect(isTrustedAuthor("owner", "someone", none)).toBe(false);
  });

  it("fails closed on a missing association", () => {
    expect(isTrustedAuthor(undefined, "someone", none)).toBe(false);
    expect(isTrustedAuthor(undefined, null, none)).toBe(false);
  });

  it("trusts an allowlisted login case-insensitively, regardless of association", () => {
    const allow = new Set(["hermes-bot"]);
    expect(isTrustedAuthor("NONE", "Hermes-Bot", allow)).toBe(true);
    expect(isTrustedAuthor(undefined, "hermes-bot", allow)).toBe(true);
    expect(isTrustedAuthor("NONE", "other", allow)).toBe(false);
  });
});

describe("isTrustedPrAuthor", () => {
  const allow = new Set(["helper[bot]", "friend"]);
  const trusted = (author: string | null, authorType?: string, authorAssociation = "NONE") =>
    isTrustedPrAuthor({ author, authorType, authorAssociation }, allow);

  it("matches a bot only against a [bot] entry, and a user only against a bare one", () => {
    expect(trusted("helper", "Bot")).toBe(true);
    expect(trusted("helper", "User")).toBe(false);
    expect(trusted("friend", "User")).toBe(true);
    expect(trusted("friend", "Bot")).toBe(false);
  });

  it("matches no list entry for another or an unknown actor type", () => {
    expect(trusted("friend", "Organization")).toBe(false);
    expect(trusted("friend", undefined)).toBe(false);
    expect(trusted(null, "User")).toBe(false);
  });

  it("trusts a repo association whatever the actor type", () => {
    expect(trusted("anyone", undefined, "COLLABORATOR")).toBe(true);
  });
});

describe("logIgnoredPrComments", () => {
  it("logs once per set of ignored comments", () => {
    const warn = vi.fn();
    const app = { log: { warn } } as unknown as FastifyInstance;
    const first = { author: "rando", createdAt: "2026-01-01T00:00:00Z" };
    const second = { author: "rando", createdAt: "2026-01-02T00:00:00Z" };
    logIgnoredPrComments(app, 1, []);
    logIgnoredPrComments(app, 1, [first]);
    logIgnoredPrComments(app, 1, [first]);
    logIgnoredPrComments(app, 1, [first, second]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toEqual({ taskId: 1, authors: ["rando"] });
  });
});
