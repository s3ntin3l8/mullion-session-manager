import { describe, it, expect } from "vitest";
import type { Agent, Host } from "../api/index.js";
import { agentState, cliNote, cliStatus } from "./cliStatus.js";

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
    ["an unknown list", host(null), "Not checked yet"],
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
    [
      "signing in and an update, sign-in first",
      host([entry({ version: "1.0.0", signIn: "signed-out" })], published),
      "Not signed in · Update available (2.0.0)",
    ],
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

describe("agentState", () => {
  const up = host([entry({ version: "2.0.0" })], published);
  const behind = host([entry({ version: "1.0.0" })], published);
  const absent = host([entry(gone)]);
  const unknown = host(null);
  const untrusted = host([entry({ version: "2.0.0", hookTrust: "pending" })], published);
  const asleep = { ...behind, health: "offline" } as Host;

  const out = host([entry({ version: "1.0.0", signIn: "signed-out" })], published);
  const current = { ...up, id: "current" };
  const job = (action: "install" | "update") => ({
    codex: { job: { action, state: "failed" }, blocked: null },
  });
  const jobs = (h: string, action: "install" | "update" = "update") =>
    ({ [h]: job(action) }) as unknown as Parameters<typeof agentState>[2];

  it.each<[string, string, Host[], Parameters<typeof agentState>[2]?]>([
    ["Up to date", "ok", [up, up]],
    ["Update on 1 host", "warn", [up, behind, absent]],
    ["Update available", "warn", [behind]],
    ["Trust pending on 1 host", "warn", [untrusted, up]],
    ["Missing on 2 hosts", "dim", [absent, up, absent]],
    ["Not installed", "dim", [absent, absent]],
    ["Not checked on 1 host", "dim", [up, unknown, absent]],
    ["Not checked yet", "dim", [unknown]],
    ["Not checked yet", "dim", []],
    // What an offline host said last is not its state now.
    ["Up to date", "ok", [up, asleep]],
    ["Missing on 1 host", "dim", [absent, up, asleep]],
    ["Not signed in", "warn", [out]],
    ["Not signed in on 1 host", "warn", [out, { ...behind, id: "b" }]],
    // A failure ranks above both, and above a missing CLI.
    ["Update failed", "warn", [out], jobs("h")],
    ["Install failed on 1 host", "warn", [{ ...absent, id: "a" }, out], jobs("a", "install")],
    // It no longer matters once the host is up to date, or while it is offline.
    ["Up to date", "ok", [current], jobs("current")],
    ["Offline", "dim", [asleep], jobs("h")],
  ])("says %s (%s)", (text, tone, hosts, failed) => {
    expect(agentState(hosts, "codex", failed)).toMatchObject({ text, tone });
  });

  it("gives each host its own line, in order, an offline one with its last answer", () => {
    const { lines } = agentState([asleep, { ...unknown, health: "offline" }, up], "codex");
    expect(lines.map((l) => l.status.text)).toEqual([
      "Offline. Last check: Update available (2.0.0)",
      "Offline. Not checked yet",
      "Up to date",
    ]);
  });
});
