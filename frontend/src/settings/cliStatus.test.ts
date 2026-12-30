import { describe, it, expect } from "vitest";
import type { Agent, Host } from "../api/index.js";
import { cliNote, cliStatus, cliSummary } from "./cliStatus.js";

const entry = (over: Partial<Agent> = {}): Agent => ({
  id: "agent:codex",
  title: "codex",
  command: "codex",
  kind: "agent",
  available: true,
  path: "/usr/bin/codex",
  emits: [],
  ...over,
});

const host = (clis: Agent[] | null, over: Partial<Host> = {}) =>
  ({ id: "h", name: "h", clis, latestCliVersions: {}, ...over }) as Host;

const statusOf = (h: Host, fleet: Host[] = [h]) => cliStatus(h, "codex", fleet);
const published = { latestCliVersions: { codex: "2.0.0" } };
const gone = { available: false, path: null };

describe("cliStatus", () => {
  it.each([
    ["an unknown list", host(null), "Not reported"],
    ["a list without the CLI", host([]), "Not reported"],
    [
      "a blocked CLI, before anything else",
      host([entry({ ...gone, blocked: { path: "C:\\x\\codex.CMD", reason: "windows-script" } })]),
      "Can't launch: sessions run in Git Bash, which can't start a .cmd file by the name codex",
    ],
    ["a failed probe", host([entry({ ...gone, probeError: "timeout" })]), "Couldn't check"],
    ["a missing CLI", host([entry(gone)]), "Not installed"],
    [
      "an older version",
      host([entry({ version: "1.0.0" })], published),
      "Update available (2.0.0)",
    ],
    ["no version", host([entry()], published), "Latest version unknown"],
    ["no published version", host([entry({ version: "1.0.0" })]), "Latest version unknown"],
    ["the published version", host([entry({ version: "2.0.0" })], published), "Up to date"],
    ["a shell", host([entry({ kind: "shell" })]), "Installed"],
  ])("names %s", (_, h, text) => {
    expect(statusOf(h).text).toBe(text);
  });

  it("says so when only another host has the newer version", () => {
    const mine = host([entry({ version: "1.0.0" })]);
    const other = host(null, { agentVersions: { codex: "1.1.0" } });
    expect(statusOf(mine, [mine, other]).text).toBe("Update available (1.1.0, on another host)");
  });

  it("keeps the trust and version notes next to the status", () => {
    expect(cliNote(entry({ hookTrust: "pending" }))?.badge).toBe("trust pending");
    expect(cliNote(entry({ versionWarning: "too old" }))).toEqual({
      badge: "update needed",
      text: "too old",
    });
    expect(cliNote(entry({ hookTrust: "trusted" }))).toBeNull();
  });
});

describe("cliSummary", () => {
  const up = statusOf(host([entry({ version: "2.0.0" })], published));
  const behind = statusOf(host([entry({ version: "1.0.0" })], published));
  const absent = statusOf(host([entry(gone)]));
  const unknown = statusOf(host(null));
  const unversioned = statusOf(host([entry()]));
  const untrusted = statusOf(host([entry({ version: "2.0.0", hookTrust: "pending" })], published));
  const text = (...statuses: (typeof up)[]) => {
    const { problems, rest } = cliSummary(statuses);
    return [problems, rest].filter(Boolean).join(" | ");
  };

  it.each([
    ["Up to date on all 2 hosts", [up, up]],
    ["Update available on 1 | installed on 2 of 3", [behind, up, absent]],
    ["Trust pending on 1 | installed on 2 of 2", [untrusted, up]],
    ["Installed on 1 of 2 · latest version unknown", [unversioned, absent]],
    ["Installed on 1 of 1 · not reported by 1", [up, unknown]],
    ["Not installed on any host", [absent, absent]],
    ["Not reported by any host", [unknown, unknown]],
    ["Not reported", [unknown]],
    ["Update available | installed", [behind]],
    ["Not installed", [absent]],
  ])("says %s", (expected, statuses) => {
    expect(text(...statuses)).toBe(expected);
  });
});
