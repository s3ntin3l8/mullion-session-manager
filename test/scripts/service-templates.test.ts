// deploy/mullion.service and deploy/mullion-agent.service — the server must
// keep CPU/IO priority over the sessions it hosts and carry a memory limit.

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const deployDir = path.resolve(import.meta.dirname, "../../deploy");

/** The non-comment lines of the unit's [Service] section. */
function serviceSection(file: string): string[] {
  const lines = fs.readFileSync(path.join(deployDir, file), "utf8").split("\n");
  const out: string[] = [];
  let inService = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inService = line === "[Service]";
      continue;
    }
    if (inService && line && !line.startsWith("#")) out.push(line);
  }
  return out;
}

describe.each(["mullion.service", "mullion-agent.service"])("deploy/%s", (file) => {
  it("sets CPU/IO priority and a memory limit in [Service]", () => {
    const service = serviceSection(file);
    expect(service).toContain("CPUWeight=1000");
    expect(service).toContain("IOWeight=1000");
    expect(service).toContain("MemoryMax=8G");
  });

  it("still restarts on failure, so an OOM kill brings the server back", () => {
    expect(serviceSection(file)).toContain("Restart=on-failure");
  });
});
