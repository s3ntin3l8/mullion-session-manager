import { describe, it, expect, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ne } from "drizzle-orm";
import { buildApp } from "../../src/app.js";
import { hosts } from "../../src/db/schema.js";
import { setDotenvPathForTests } from "../../src/plugins/env.js";
import { createPairedHost, revokeMachineIdentity } from "../../src/services/host-registry.js";
import {
  hostsNeedingRepairWarning,
  LEGACY_ALLOW_TAILNET_HOSTS_NOTICE,
  LEGACY_ENROLLMENT_SECRET_WARNING,
  legacyHostDeprecationNotices,
  resetLegacyHostDeprecationNotices,
} from "../../src/services/legacy-host-deprecation.js";

async function captureLogLines(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((
    chunk: string | Uint8Array,
    ...rest: unknown[]
  ) => {
    lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write);
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

// Issue #3535 (follows #3476, #3477) — fleet-secret enrollment has been
// removed; if MULLION_ENROLLMENT_SECRET is still set in the environment, the
// primary logs a boot-time warning saying it is gone and naming what replaces
// it.
describe("the removed legacy host boot notice (issue #3535)", () => {
  afterEach(() => {
    delete process.env.MULLION_ENROLLMENT_SECRET;
    setDotenvPathForTests(null);
  });

  it("warns exactly once at startup when the removed fleet enrollment secret is set", async () => {
    process.env.MULLION_ENROLLMENT_SECRET = "fleet-secret-3535"; // pragma: allowlist secret
    const lines = await captureLogLines(async () => {
      const app = await buildApp();
      try {
        expect([...legacyHostDeprecationNotices()]).toEqual([LEGACY_ENROLLMENT_SECRET_WARNING]);
      } finally {
        await app.close();
      }
    });
    const warned = lines.filter((line) => line.includes("MULLION_ENROLLMENT_SECRET is set"));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('"level":40');
    expect(warned[0]).toContain("removed");
    expect(warned[0]).toContain("Add host");
    expect(warned[0]).toContain("automation tokens");
  });

  it("warns at startup when MULLION_ENROLLMENT_SECRET is set only in .env (not process.env)", async () => {
    delete process.env.MULLION_ENROLLMENT_SECRET;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-deprecation-dotenv-"));
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(
      envPath,
      "MULLION_ENROLLMENT_SECRET=fleet-secret-from-dotenv\n", // pragma: allowlist secret
    );
    setDotenvPathForTests(envPath);
    try {
      const lines = await captureLogLines(async () => {
        const app = await buildApp();
        try {
          expect([...legacyHostDeprecationNotices()]).toEqual([LEGACY_ENROLLMENT_SECRET_WARNING]);
        } finally {
          await app.close();
        }
      });
      const warned = lines.filter((line) => line.includes("MULLION_ENROLLMENT_SECRET is set"));
      expect(warned).toHaveLength(1);
    } finally {
      setDotenvPathForTests(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never warns when MULLION_ENROLLMENT_SECRET is not set", async () => {
    delete process.env.MULLION_ENROLLMENT_SECRET;
    const lines = await captureLogLines(async () => {
      const app = await buildApp();
      try {
        expect([...legacyHostDeprecationNotices()]).toEqual([]);
      } finally {
        await app.close();
      }
    });
    expect(lines.filter((line) => line.includes("MULLION_ENROLLMENT_SECRET"))).toHaveLength(0);
  });
});

// Issue #3619 — MULLION_ALLOW_TAILNET_HOSTS only widened the SSRF check on a
// host's address, which is gone; a leftover setting is ignored, and said so once.
describe("the removed MULLION_ALLOW_TAILNET_HOSTS boot notice (issue #3619)", () => {
  afterEach(() => {
    delete process.env.MULLION_ALLOW_TAILNET_HOSTS;
  });

  it("warns exactly once at startup when it is still set", async () => {
    process.env.MULLION_ALLOW_TAILNET_HOSTS = "true";
    const lines = await captureLogLines(async () => {
      const app = await buildApp();
      try {
        expect([...legacyHostDeprecationNotices()]).toEqual([LEGACY_ALLOW_TAILNET_HOSTS_NOTICE]);
      } finally {
        await app.close();
      }
    });
    expect(
      lines.filter((line) => line.includes("MULLION_ALLOW_TAILNET_HOSTS is set")),
    ).toHaveLength(1);
  });

  it("never warns when it is not set", async () => {
    const lines = await captureLogLines(async () => {
      const app = await buildApp();
      await app.close();
    });
    expect(lines.filter((line) => line.includes("MULLION_ALLOW_TAILNET_HOSTS"))).toHaveLength(0);
  });
});

// Issue #3619 (follows #3578) — boot-time notice when any host row has no
// machine identity and so cannot connect until it is re-paired.
describe("the needs re-pair boot notice (issue #3619)", () => {
  afterEach(async () => {
    const app = await buildApp();
    try {
      app.db.delete(hosts).where(ne(hosts.id, "local")).run();
    } finally {
      await app.close();
    }
    resetLegacyHostDeprecationNotices();
  });

  it("logs one warning per process with the count of hosts that need re-pair", async () => {
    const seedApp = await buildApp();
    try {
      seedApp.db
        .insert(hosts)
        .values([
          {
            id: crypto.randomUUID(),
            name: "legacy-box",
            origin: "enrolled",
            approvedAt: new Date(),
          },
          {
            id: crypto.randomUUID(),
            name: "manual-box",
            origin: "manual",
            approvedAt: new Date(),
          },
        ])
        .run();
      // A paired host and a revoked one are not counted.
      createPairedHost(seedApp, { hostname: "paired-box" });
      const revoked = createPairedHost(seedApp, { hostname: "revoked-box" });
      revokeMachineIdentity(seedApp, revoked.hostId);
    } finally {
      await seedApp.close();
    }

    resetLegacyHostDeprecationNotices();
    const lines = await captureLogLines(async () => {
      const app = await buildApp();
      await app.close();
      // Booting a second time in the same process must not log a second warning.
      const secondApp = await buildApp();
      await secondApp.close();
    });

    const warned = lines.filter((line) => line.includes("have no machine identity"));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('"level":40');
    expect(warned[0]).toContain(hostsNeedingRepairWarning(2));
    expect(hostsNeedingRepairWarning(2)).toBe(
      "2 host(s) have no machine identity and cannot connect; re-pair them in Settings → Hosts",
    );
  });

  it("never warns when no host needs re-pair", async () => {
    const seedApp = await buildApp();
    try {
      createPairedHost(seedApp, { hostname: "paired-box" });
    } finally {
      await seedApp.close();
    }

    resetLegacyHostDeprecationNotices();
    const lines = await captureLogLines(async () => {
      const app = await buildApp();
      try {
        expect([...legacyHostDeprecationNotices()]).toEqual([]);
      } finally {
        await app.close();
      }
    });
    expect(lines.filter((line) => line.includes("have no machine identity"))).toHaveLength(0);
  });
});
