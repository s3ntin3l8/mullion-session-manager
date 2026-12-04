import { describe, it, expect, vi } from "vitest";
import { resolveCommand, runCommand, USAGE } from "../../src/cli/core.mjs";
import { MullionSocketError } from "../../src/cli/client.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

// ---------------------------------------------------------------------------
// resolveCommand
// ---------------------------------------------------------------------------

describe("resolveCommand", () => {
  it("expands the ps/kill/logs/exec top-level aliases", () => {
    expect(resolveCommand(["ps"])).toEqual({ noun: "session", verb: "list", args: [] });
    expect(resolveCommand(["kill", "5"])).toEqual({ noun: "session", verb: "kill", args: ["5"] });
    expect(resolveCommand(["logs", "5"])).toEqual({ noun: "session", verb: "logs", args: ["5"] });
    expect(resolveCommand(["exec", "bash"])).toEqual({
      noun: "session",
      verb: "exec",
      args: ["bash"],
    });
  });

  it("resolves standalone commands (notify/mcp/config) with no verb", () => {
    expect(resolveCommand(["config"])).toEqual({ noun: "config", verb: null, args: [] });
    expect(resolveCommand(["notify", "--message", "hi"])).toEqual({
      noun: "notify",
      verb: null,
      args: ["--message", "hi"],
    });
  });

  it("resolves noun+verb commands", () => {
    expect(resolveCommand(["browser", "click", "--ref", "e1"])).toEqual({
      noun: "browser",
      verb: "click",
      args: ["--ref", "e1"],
    });
  });

  it("errors on an empty command", () => {
    expect(resolveCommand([])).toEqual({ error: expect.stringContaining("no command given") });
  });

  it("errors when a noun is given with no verb", () => {
    expect(resolveCommand(["session"])).toEqual({
      error: "'session' requires a subcommand",
    });
  });

  it("errors on an unknown top-level command", () => {
    expect(resolveCommand(["bogus"])).toEqual({ error: "unknown command: bogus" });
  });

  it("redirects invocations of the retired helper command to the tray app", () => {
    expect(resolveCommand(["helper", "pair", "payload"])).toEqual({
      error: expect.stringMatching(/Mullion Helper tray app.*releases\/latest/),
    });
  });
});

describe("runCommand", () => {
  it("prints usage and exits 0 for --help / -h / no args", async () => {
    const io = fakeIo();
    expect(await runCommand([], { client: fakeClient(), io })).toBe(0);
    expect(io.written.join("")).toContain(USAGE.slice(0, 20));
  });

  it("exits 2 with a message for an unresolvable command path", async () => {
    const io = fakeIo();
    const code = await runCommand(["bogus"], { client: fakeClient(), io });
    expect(code).toBe(2);
    expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining("unknown command"));
  });

  it("prints the tray-app migration hint for the retired helper command", async () => {
    const io = fakeIo();
    const code = await runCommand(["helper", "pair", "payload"], {
      client: fakeClient(),
      io,
    });
    expect(code).toBe(2);
    expect(io.stderr.write).toHaveBeenCalledWith(
      expect.stringMatching(/Mullion Helper tray app.*releases\/latest/),
    );
  });

  it("exits 2 for a noun with an unknown verb", async () => {
    const io = fakeIo();
    const code = await runCommand(["session", "bogus"], { client: fakeClient(), io });
    expect(code).toBe(2);
  });

  it("dispatches to the resolved handler and prints JSON result by default (pretty)", async () => {
    const client = fakeClient({ request: vi.fn(async () => [{ id: 1 }]) });
    const io = fakeIo();
    const code = await runCommand(["ps"], { client, io });
    expect(code).toBe(0);
    expect(client.request).toHaveBeenCalledWith("sessions.list", {});
    expect(JSON.parse(io.written.join(""))).toEqual([{ id: 1 }]);
  });

  it("--json prints raw JSON even for a command with custom text formatting", async () => {
    const client = fakeClient({
      request: vi.fn(async () => ({
        ok: true,
        snapshot: { tree: "tree", elements: [] },
      })),
    });
    const io = fakeIo();
    await runCommand(["browser", "click", "--ref", "e1", "--json"], { client, io });
    const printed = JSON.parse(io.written.join(""));
    expect(printed.snapshot.tree).toBe("tree");
  });

  it("--quiet suppresses stdout output on success", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["ps", "--quiet"], { client, io });
    expect(io.stdout.write).not.toHaveBeenCalled();
  });

  it("a CliUsageError from a handler exits 2 with the message on stderr", async () => {
    const io = fakeIo();
    const code = await runCommand(["browser", "click"], { client: fakeClient(), io });
    expect(code).toBe(2);
    expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining("requires --ref"));
  });

  it("a MullionSocketError from the client exits 1 with a formatted message", async () => {
    const client = fakeClient({
      request: vi.fn(async () => {
        throw new MullionSocketError(404, "no such session");
      }),
    });
    const io = fakeIo();
    const code = await runCommand(["session", "get", "999"], { client, io });
    expect(code).toBe(1);
    expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining("no such session"));
  });

  it("closes the client after every invocation, success or failure", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["ps"], { client, io });
    expect(client.close).toHaveBeenCalled();

    const failingClient = fakeClient({
      request: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    await runCommand(["ps"], { client: failingClient, io });
    expect(failingClient.close).toHaveBeenCalled();
  });

  it("--json --quiet suppresses stdout for a normal (non-screenshot) command", async () => {
    const client = fakeClient();
    const io = fakeIo();
    const code = await runCommand(["ps", "--json", "--quiet"], { client, io });
    expect(code).toBe(0);
    expect(io.written).toEqual([]);
  });
});
