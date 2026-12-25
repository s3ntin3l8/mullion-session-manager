import { describe, it, expect, vi } from "vitest";
import crypto from "node:crypto";
import "../helpers/no-github-retry-delay.js";
import { readPrCheckRuns } from "../../src/services/pr-check-runs.js";
import { setGitHubApp } from "../../src/services/github-integration.js";
import {
  jsonResponse,
  fetchMock,
  suiteApp,
  useGithubIntegrationSuite,
} from "../helpers/github-integration-suite.js";

// Signed for real: the App token path is not mocked in this suite.
const { privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
});

describe("readPrCheckRuns", () => {
  useGithubIntegrationSuite("pr-check-runs", {
    getInstallationToken: vi.fn(),
    clearInstallationTokenCacheForApp: vi.fn(),
  });

  it("names the permission the installation really lacks after a refused mint", async () => {
    const app = await suiteApp();
    setGitHubApp(app, "123", privateKey);
    const warn = vi.spyOn(app.log, "warn");
    fetchMock.mockImplementation(async (url: unknown, init?: { method?: string }) => {
      const target = String(url);
      if (init?.method === "POST") return jsonResponse(422, {});
      if (target.includes("/check-runs")) return jsonResponse(403, {});
      if (target.endsWith("/app/installations/7")) {
        return jsonResponse(200, {
          permissions: {
            actions: "read",
            metadata: "read",
            pull_requests: "write",
            checks: "write",
          },
        });
      }
      return jsonResponse(200, [{ id: 7, account: { login: "acme" } }]);
    });

    const result = await readPrCheckRuns(
      app,
      { id: 1, projectId: 1, prNumber: 5 } as never,
      "ghs_read",
      { owner: "acme", repo: "widgets" },
      "abc123",
      "approval-gate",
    );

    expect(result.ok).toBe(false);
    const messages = warn.mock.calls.map((call) => String(call[1]));
    const unreadable = messages.find((message) => message.includes("check runs"));
    expect(unreadable).toContain("`statuses: read` and `contents: read`");
    expect(unreadable).not.toContain("checks: read");
    expect(
      warn.mock.calls.find((call) =>
        String(call[1]).includes("checks-read token unavailable"),
      )?.[0],
    ).toMatchObject({
      owner: "acme",
      repo: "widgets",
      missingPermissions: ["statuses: read", "contents: read"],
    });
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/ghs_read|PRIVATE KEY|Bearer /);
    warn.mockRestore();
  });

  it("names the grants when the missing one is unknown", async () => {
    const app = await suiteApp();
    setGitHubApp(app, "124", privateKey);
    const warn = vi.spyOn(app.log, "warn");
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).includes("/check-runs") ? jsonResponse(403, {}) : jsonResponse(200, []),
    );

    await readPrCheckRuns(
      app,
      { id: 2, projectId: 1, prNumber: 6 } as never,
      "ghs_read",
      { owner: "acme", repo: "widgets" },
      "abc123",
      "approval-gate",
    );

    expect(String(warn.mock.calls[0][1])).toContain(
      "all of `checks: read`, `statuses: read` and `contents: read`",
    );
    warn.mockRestore();
  });
});
