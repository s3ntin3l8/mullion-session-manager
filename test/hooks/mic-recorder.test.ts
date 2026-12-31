// The shell half of the mic-bin recorder (#1117), run for real against a stub
// Node: only a recording call may reach Mullion.
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const binDir = fileURLToPath(new URL("../../src/hooks/mic-bin/", import.meta.url));
let dir: string | null = null;

afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = null;
});

/** Runs one recorder call; `started` is what it asked Node to run, if anything. */
function run(name: string, call: string) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mic-recorder-"));
  const log = path.join(dir, "started");
  const node = path.join(dir, "node-stub");
  fs.writeFileSync(node, `#!/bin/sh\necho "$1" > "$STARTED_LOG"\n`, { mode: 0o755 });
  const result = spawnSync("sh", [`${binDir}${name}`, ...call.split(" ")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, MULLION_FORWARDER_NODE: node, STARTED_LOG: log },
  });
  const started = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim() : null;
  return { ...result, started };
}

const PROBE = "-f S16_LE -r 16000 -c 1 -t raw /dev/null";

describe("mic-bin recorder", () => {
  it.each([
    ["arecord", "--version", "version"],
    ["pw-record", "--help", "--raw"],
    ["arecord", PROBE, ""],
  ])("%s %s succeeds without contacting Mullion", (name, call, output) => {
    const result = run(name, call);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(output);
    expect(result.started).toBeNull();
  });

  it.each([
    ["arecord", "-f S16_LE -r 16000 -c 1 -t raw -q -"],
    ["pw-record", "--rate=16000 --channels=1 --format=s16 --raw -"],
    ["arecord", "--rate=16000 --channels=1 --format=s16 --raw -"],
  ])("%s %s starts the recorder", (name, call) => {
    expect(run(name, call).started).toMatch(/microphone-recorder\.mjs$/);
  });

  it("refuses any other call, naming the setting", () => {
    const result = run("arecord", "-d 1 out.wav");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("terminal.voice.hostMicrophone");
    expect(result.started).toBeNull();
  });
});
