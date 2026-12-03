import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runCommand } from "../../src/cli/core.mjs";

describe("device screenshot", () => {
  const image = Buffer.from("png-bytes");
  const response = {
    screenshot: image.toString("base64"),
    note: "This screen is protected from capture (FLAG_SECURE)",
  };

  function harness() {
    const client = { request: vi.fn().mockResolvedValue(response) };
    const io = { stdout: { write: vi.fn() }, stderr: { write: vi.fn() } };
    return { client, io };
  }

  it("requests the capture and reports the note on stderr while writing image bytes to stdout", async () => {
    const { client, io } = harness();
    expect(await runCommand(["device", "screenshot", "5"], { client, io })).toBe(0);
    expect(client.request).toHaveBeenCalledExactlyOnceWith("device.action", {
      deviceId: "5",
      action: "screenshot",
    });
    expect(io.stdout.write).toHaveBeenCalledExactlyOnceWith(image);
    expect(io.stderr.write).toHaveBeenCalledExactlyOnceWith(`${response.note}\n`);
  });

  it("writes the image with --out", async () => {
    const directory = mkdtempSync(join(tmpdir(), "mullion-cli-dev-"));
    try {
      const path = join(directory, "screen.png");
      const harnessOptions = harness();
      expect(await runCommand(["device", "screenshot", "5", "--out", path], harnessOptions)).toBe(
        0,
      );
      expect(readFileSync(path)).toEqual(image);
      expect(harnessOptions.io.stderr.write).toHaveBeenCalledExactlyOnceWith(`${response.note}\n`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("includes the note in --json output", async () => {
    const options = harness();
    expect(await runCommand(["device", "screenshot", "5", "--json"], options)).toBe(0);
    expect(JSON.parse(options.io.stdout.write.mock.calls[0][0])).toEqual(response);
    expect(options.io.stderr.write).not.toHaveBeenCalled();
  });

  it("requires a device id", async () => {
    const options = harness();
    expect(await runCommand(["device", "screenshot"], options)).toBe(2);
    expect(options.client.request).not.toHaveBeenCalled();
  });
});
