import { describe, expect, it } from "vitest";
import {
  addressHandoffRefusal,
  HANDOFF_LOOPBACK,
  isLoopbackAddress,
  previewResetPatch,
} from "./browserHandoff.js";

// #3373 — the same loopback vectors the server's isLoopbackHostname is tested
// against (test/services/browser-handoff.test.ts), so the two copies of the
// predicate cannot drift apart.
// import.meta.glob rather than node:fs (browser-only tsconfig).
const files = import.meta.glob("../../../test/fixtures/loopback-hosts.json", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;
const vectors = JSON.parse(Object.values(files)[0]!) as {
  loopback: string[];
  notLoopback: string[];
};

describe("isLoopbackAddress", () => {
  it.each(vectors.loopback)("treats %s as loopback", (url) => {
    expect(isLoopbackAddress(url)).toBe(true);
  });
  it.each(vectors.notLoopback)("does not treat %s as loopback", (url) => {
    expect(isLoopbackAddress(url)).toBe(false);
  });
});

describe("addressHandoffRefusal", () => {
  it("refuses a root-qualified localhost. address", () => {
    expect(addressHandoffRefusal("http://localhost.:5173/")).toBe(HANDOFF_LOOPBACK);
  });
});

// #3373 — what onOpenBrowser resets in a pane ⇄ retargeted (the ⇄ flow that
// uses it is in BrowserShell.handoff.test.tsx).
it("previewResetPatch leaves a pane that shows its own target alone", () => {
  expect(previewResetPatch({ projectId: 1 }, { projectId: 1 })).toBeNull();
  expect(
    previewResetPatch({ projectId: 1, previewSlug: "s" }, { projectId: 1, previewSlug: "s" }),
  ).toBeNull();
  expect(previewResetPatch(undefined, { projectId: 1 })).toBeNull();
  expect(previewResetPatch({ projectId: 1, previewPath: "/a" }, { projectId: 1 })).toMatchObject({
    previewPath: undefined,
    kind: undefined,
  });
});
