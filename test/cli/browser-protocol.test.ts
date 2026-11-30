import { describe, it, expect } from "vitest";
import {
  BROWSER_ACTION_BASE_TIMEOUT_MS,
  DOWNLOAD_MAX_TIMEOUT_MS,
  UPLOAD_ACTION_TIMEOUT_MS,
  browserActionTimeoutMs,
  clampDownloadTimeoutMs,
} from "../../src/cli/browser-protocol.mjs";
import { clampDownloadTimeoutMs as serverClamp } from "../../src/routes/browser-automation.js";

// The MCP client's hook-socket timer must outlast the server's own wait, or a
// download the server would still return fails client-side (it used to be a
// flat 30s against a wait of up to 120s).
describe("browserActionTimeoutMs", () => {
  it("is the base timeout for an action with no server-side wait", () => {
    expect(browserActionTimeoutMs({ action: "click" })).toBe(BROWSER_ACTION_BASE_TIMEOUT_MS);
    expect(browserActionTimeoutMs({ action: "wait", value: "#sel" })).toBe(
      BROWSER_ACTION_BASE_TIMEOUT_MS,
    );
    expect(browserActionTimeoutMs({})).toBe(BROWSER_ACTION_BASE_TIMEOUT_MS);
  });

  it("outlasts a download's clamped wait by a margin", () => {
    expect(browserActionTimeoutMs({ action: "download" })).toBe(40_000);
    expect(browserActionTimeoutMs({ action: "download", timeout_ms: 90_000 })).toBe(100_000);
    expect(browserActionTimeoutMs({ action: "download", timeout_ms: 999_999_999 })).toBe(
      DOWNLOAD_MAX_TIMEOUT_MS + 10_000,
    );
    expect(browserActionTimeoutMs({ action: "download", timeout_ms: 1_000 })).toBe(
      BROWSER_ACTION_BASE_TIMEOUT_MS,
    );
  });

  it("gives upload room for the file chooser and large files", () => {
    expect(browserActionTimeoutMs({ action: "upload" })).toBe(UPLOAD_ACTION_TIMEOUT_MS);
  });

  it("outlasts a numeric wait, bounded by the same cap", () => {
    expect(browserActionTimeoutMs({ action: "wait", value: 45_000 })).toBe(55_000);
    expect(browserActionTimeoutMs({ action: "wait", value: "60000" })).toBe(70_000);
    expect(browserActionTimeoutMs({ action: "wait", value: 10 ** 9 })).toBe(
      DOWNLOAD_MAX_TIMEOUT_MS + 10_000,
    );
  });

  it("the server clamps with the very same function", () => {
    expect(serverClamp).toBe(clampDownloadTimeoutMs);
  });
});
