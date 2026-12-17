import { describe, it, expect } from "vitest";
import { SpawnRequestLedger } from "../../src/services/spawn-request-ledger.js";

describe("SpawnRequestLedger", () => {
  const fp = { command: "bash", initialPrompt: undefined };

  it("forgets a success after the ttl and keys by parent", async () => {
    let t = 0;
    const ledger = new SpawnRequestLedger(1000, () => t);
    let creates = 0;
    const create = async () => ({ ok: true, result: { id: ++creates } });
    await ledger.run("1", "a", fp, create);
    await ledger.run("2", "a", fp, create);
    expect(creates).toBe(2);
    t = 999;
    await ledger.run("1", "a", fp, create);
    expect(creates).toBe(2);
    t = 1001;
    await ledger.run("1", "a", fp, create);
    expect(creates).toBe(3);
  });

  it("does not remember a create that throws", async () => {
    const ledger = new SpawnRequestLedger();
    await expect(
      ledger.run("1", "a", fp, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const out = await ledger.run("1", "a", fp, async () => ({ ok: true, result: {} }));
    expect(out).toMatchObject({ kind: "reply", reply: { ok: true } });
  });
});
