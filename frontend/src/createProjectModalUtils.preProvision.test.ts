import { describe, expect, it } from "vitest";
import { preProvisionSkipReason } from "./createProjectModalUtils.js";

const flags = { allowBurst: false, hosts: [], platforms: [] };

describe("preProvisionSkipReason", () => {
  it("is null for an ordinary host", () => {
    expect(preProvisionSkipReason({ id: "a", role: "worker" }, flags)).toBeNull();
  });

  it("names a parked host, a disallowed host and a wrong platform", () => {
    expect(preProvisionSkipReason({ id: "a", drained: true }, flags)).toMatch(/parked/);
    expect(preProvisionSkipReason({ id: "a" }, { ...flags, hosts: ["b"] })).toMatch(/allowed/);
    expect(
      preProvisionSkipReason({ id: "a", platform: "linux" }, { ...flags, platforms: ["darwin"] }),
    ).toMatch(/platform/);
  });

  it("lets a burst host through when it is named in the allowed hosts", () => {
    const host = { id: "a", role: "burst" };
    expect(preProvisionSkipReason(host, flags)).toMatch(/burst/);
    expect(preProvisionSkipReason(host, { ...flags, hosts: ["a"] })).toBeNull();
  });
});
