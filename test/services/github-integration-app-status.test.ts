import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import type * as GithubAppModule from "../../src/services/github-app.js";

const mockGetInstallationToken = vi.hoisted(() => vi.fn());
const mockClearInstallationTokenCacheForApp = vi.hoisted(() => vi.fn());
const mockMintWorkflowWriteToken = vi.hoisted(() => vi.fn());
// Hermes review, PR #504 (round 7): keeps every OTHER real export
// (`GitHubAppError` in particular — `resolveGitHubToken`'s narrowed catch
// does `err instanceof GitHubAppError`, which needs the real class, not a
// mock-erased `undefined`) while still swapping out the two functions this
// suite drives directly.
vi.mock("../../src/services/github-app.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GithubAppModule>();
  return {
    ...actual,
    getInstallationToken: mockGetInstallationToken,
    clearInstallationTokenCacheForApp: mockClearInstallationTokenCacheForApp,
    mintWorkflowWriteToken: mockMintWorkflowWriteToken,
  };
});

import { eq } from "drizzle-orm";
import { buildApp } from "../../src/app.js";
import { integrations } from "../../src/db/schema.js";
import { GitHubAppError, computeKeyFingerprint } from "../../src/services/github-app.js";
import {
  getGitHubAppStatus,
  setPat,
  setGitHubApp,
  resolveGitHubToken,
  clearMintOutcomesForTests,
  resolveWorkflowWriteToken,
  resolveSidebarWriteIdentity,
  describeSidebarWriteIdentity,
  resetSidebarIdentityCache,
  GITHUB_PROVIDER,
  clearGitHubAppStatusCacheForTests,
} from "../../src/services/github-integration.js";
import {
  FAKE_APP_PRIVATE_KEY,
  fetchMock,
  jsonResponse,
  useGithubIntegrationSuite,
} from "../helpers/github-integration-suite.js";

// A real, disposable RSA keypair, generated per test run (never a checked-in
// PEM — see github-app.test.ts's own comment on why) — needed for
// getGitHubAppStatus's tests specifically: unlike resolveGitHubToken's own
// tests (github-integration.test.ts), getInstallationToken is mocked out entirely, but
// getGitHubAppStatus calls the REAL signAppJwt/listInstallations, which
// need a real key `crypto.sign` can actually use.
const { privateKey: REAL_APP_PRIVATE_KEY } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
});

describe("github-integration service", () => {
  useGithubIntegrationSuite("github-integration-app-status", {
    getInstallationToken: mockGetInstallationToken,
    clearInstallationTokenCacheForApp: mockClearInstallationTokenCacheForApp,
  });

  describe("mint outcomes in the App status (#2104)", () => {
    beforeEach(() => {
      clearMintOutcomesForTests();
    });

    it("reports a denied scope that fell back to the PAT, and omits a scope that minted fine", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { login: "octocat" }));
      const app = await buildApp();
      await setPat(app, "ghp_shared");
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      // From here the only GitHub call is the status's installation count.
      fetchMock.mockResolvedValue(jsonResponse(200, [{ id: 1, account: { login: "acme" } }]));
      const repo = { owner: "acme", repo: "widgets" };

      mockGetInstallationToken.mockRejectedValueOnce(new GitHubAppError("no actions", 422));
      expect(await resolveGitHubToken(app, repo, "dispatch")).toBe("ghp_shared");
      mockGetInstallationToken.mockResolvedValueOnce({
        token: "ghs_ok",
        installationsChecked: null,
      });
      expect(await resolveGitHubToken(app, repo, "write")).toBe("ghs_ok");

      const status = await getGitHubAppStatus(app);
      expect(status.mintOutcomes).toEqual([
        expect.objectContaining({
          scope: "dispatch",
          permission: "Actions: write",
          state: "denied",
          status: 422,
          owner: "acme",
          repo: "widgets",
          fellBackToPat: true,
        }),
      ]);
      await app.close();
    });

    it("does not list an App that simply does not cover a repo (not installed, or a 404 mismatch), but does list a negative-cached refusal, and clears on a later success", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { login: "octocat" }));
      const app = await buildApp();
      await setPat(app, "ghp_shared");
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(jsonResponse(200, [{ id: 1, account: { login: "acme" } }]));
      const repo = { owner: "other", repo: "repo" };

      // Deliberately scoped App: not installed here -> a supported steady state.
      mockGetInstallationToken.mockResolvedValueOnce({ token: null, installationsChecked: 3 });
      await resolveGitHubToken(app, repo, "write");
      // A 404 installation/repo mismatch is the same thing.
      mockGetInstallationToken.mockResolvedValueOnce({
        token: null,
        installationsChecked: null,
        failureStatus: 404,
      });
      await resolveGitHubToken(app, repo, "write");
      mockGetInstallationToken.mockRejectedValueOnce(new GitHubAppError("gone", 404));
      await resolveGitHubToken(app, repo, "write");
      expect((await getGitHubAppStatus(app)).mintOutcomes).toBeUndefined();

      mockGetInstallationToken.mockResolvedValueOnce({
        token: null,
        installationsChecked: null,
        failureStatus: 403,
      });
      await resolveGitHubToken(app, repo, "write");
      expect((await getGitHubAppStatus(app)).mintOutcomes).toEqual([
        expect.objectContaining({ scope: "write", state: "denied", status: 403 }),
      ]);

      mockGetInstallationToken.mockResolvedValueOnce({
        token: "ghs_ok",
        installationsChecked: null,
      });
      await resolveGitHubToken(app, repo, "write");
      expect((await getGitHubAppStatus(app)).mintOutcomes).toBeUndefined();
      await app.close();
    });

    it("healthy mints take no slot, so they can never push a real failure out of the map", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { login: "octocat" }));
      const app = await buildApp();
      await setPat(app, "ghp_shared");
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(jsonResponse(200, [{ id: 1, account: { login: "acme" } }]));

      mockGetInstallationToken.mockRejectedValueOnce(new GitHubAppError("denied", 422));
      await resolveGitHubToken(app, { owner: "acme", repo: "broken" }, "dispatch");
      for (let i = 0; i < 250; i++) {
        mockGetInstallationToken.mockResolvedValueOnce({
          token: "ghs_ok",
          installationsChecked: null,
        });
        await resolveGitHubToken(app, { owner: "acme", repo: `healthy-${i}` }, "write");
      }

      expect((await getGitHubAppStatus(app)).mintOutcomes).toEqual([
        expect.objectContaining({ scope: "dispatch", repo: "broken", state: "denied" }),
      ]);
      await app.close();
    });

    it("calls a non-refusal mint failure an error, and does not claim a PAT fallback when there is none (#2104)", async () => {
      const app = await buildApp();
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(jsonResponse(200, [{ id: 1, account: { login: "acme" } }]));
      mockGetInstallationToken.mockRejectedValueOnce(new GitHubAppError("GitHub is down", 502));

      // No PAT configured: the operation has nothing to fall back to.
      expect(await resolveGitHubToken(app, { owner: "acme", repo: "widgets" })).toBeNull();

      expect((await getGitHubAppStatus(app)).mintOutcomes).toEqual([
        expect.objectContaining({
          scope: "write",
          state: "error",
          status: 502,
          fellBackToPat: false,
        }),
      ]);
      await app.close();
    });

    it("keeps one outcome per repo, so a success elsewhere does not hide a failure (#2104)", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { login: "octocat" }));
      const app = await buildApp();
      await setPat(app, "ghp_shared");
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(jsonResponse(200, [{ id: 1, account: { login: "acme" } }]));

      mockGetInstallationToken.mockRejectedValueOnce(new GitHubAppError("denied", 403));
      await resolveGitHubToken(app, { owner: "acme", repo: "broken" }, "write");
      mockGetInstallationToken.mockResolvedValueOnce({
        token: "ghs_ok",
        installationsChecked: null,
      });
      await resolveGitHubToken(app, { owner: "acme", repo: "fine" }, "write");

      expect((await getGitHubAppStatus(app)).mintOutcomes).toEqual([
        expect.objectContaining({ repo: "broken", state: "denied", status: 403 }),
      ]);
      await app.close();
    });

    it("records the workflows scope (no PAT fallback) when its mint is refused", async () => {
      const app = await buildApp();
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(jsonResponse(200, [{ id: 1, account: { login: "acme" } }]));
      mockMintWorkflowWriteToken.mockResolvedValueOnce({ ok: false, status: 422, detail: "nope" });

      const result = await resolveWorkflowWriteToken(app, { owner: "acme", repo: "widgets" });

      expect(result.ok).toBe(false);
      expect((await getGitHubAppStatus(app)).mintOutcomes).toEqual([
        expect.objectContaining({
          scope: "workflows",
          permission: "Workflows: write",
          status: 422,
          fellBackToPat: false,
        }),
      ]);

      mockMintWorkflowWriteToken.mockResolvedValueOnce({ ok: true, token: "ghs_wf" });
      await resolveWorkflowWriteToken(app, { owner: "acme", repo: "widgets" });
      expect((await getGitHubAppStatus(app)).mintOutcomes).toBeUndefined();
      await app.close();
    });
  });

  describe("getGitHubAppStatus (#489)", () => {
    it("reports not configured when no App is set", async () => {
      const app = await buildApp();
      const status = await getGitHubAppStatus(app);
      expect(status).toEqual({
        configured: false,
        appId: null,
        installationCount: null,
        keyFingerprint: null,
        keyRotatedAt: null,
      });
      await app.close();
    });

    it("reports the appId and a live installation count when configured", async () => {
      const app = await buildApp();
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(
        jsonResponse(200, [
          { id: 1, account: { login: "acme" } },
          { id: 2, account: { login: "widgets-inc" } },
        ]),
      );

      const status = await getGitHubAppStatus(app);

      expect(status.configured).toBe(true);
      expect(status.appId).toBe("555");
      expect(status.installationCount).toBe(2);
      await app.close();
    });

    // #514 — the key fingerprint/rotation-timestamp fields, which let an
    // operator confirm a rotation actually landed.
    it("reports the current key's fingerprint and rotation timestamp when configured", async () => {
      const app = await buildApp();
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(jsonResponse(200, [{ id: 1, account: { login: "acme" } }]));

      const status = await getGitHubAppStatus(app);

      expect(status.keyFingerprint).toBe(computeKeyFingerprint(REAL_APP_PRIVATE_KEY));
      // An ISO string, what the route's JSON always carried (#2412).
      expect(status.keyRotatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(Date.parse(status.keyRotatedAt!)).toBeCloseTo(Date.now(), -4);
      await app.close();
    });

    it("degrades keyFingerprint to null (rather than throwing) when the stored key can't be decrypted", async () => {
      process.env.DB_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64url");
      const app = await buildApp();
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      app.db
        .update(integrations)
        .set({ githubAppPrivateKeyEnc: "enc:not-valid-ciphertext" }) // pragma: allowlist secret
        .where(eq(integrations.provider, GITHUB_PROVIDER))
        .run();

      const status = await getGitHubAppStatus(app);

      expect(status.configured).toBe(true);
      expect(status.keyFingerprint).toBeNull();
      await app.close();
      delete process.env.DB_ENCRYPTION_KEY;
    });

    it("never returns the private key, only the public appId", async () => {
      const app = await buildApp();
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(jsonResponse(200, []));

      const status = await getGitHubAppStatus(app);

      expect(JSON.stringify(status)).not.toContain("PRIVATE KEY");
      await app.close();
    });

    it("reports configured with a null installation count when the live list call fails", async () => {
      const app = await buildApp();
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(jsonResponse(500, { message: "boom" }));

      const status = await getGitHubAppStatus(app);

      expect(status.configured).toBe(true);
      expect(status.appId).toBe("555");
      expect(status.installationCount).toBeNull();
      // #514 — the fingerprint is a pure function of the stored PEM, unlike
      // installationCount; a network failure fetching installations must
      // not also blank it out.
      expect(status.keyFingerprint).toBe(computeKeyFingerprint(REAL_APP_PRIVATE_KEY));
      await app.close();
    });

    it("reports configured with a null installation count when the stored key can't be used to sign", async () => {
      const app = await buildApp();
      setGitHubApp(app, "555", FAKE_APP_PRIVATE_KEY);

      const status = await getGitHubAppStatus(app);

      expect(status.configured).toBe(true);
      expect(status.appId).toBe("555");
      expect(status.installationCount).toBeNull();
      expect(status.keyFingerprint).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      await app.close();
    });

    // Hermes review, PR #512 — GET /api/integrations/github calls this on
    // every load, with no rate limit; a bare live call per request risked
    // stalling the Settings page on a slow GitHub and flickering the count
    // on a transient blip. A short cache fixes both.
    it("serves a repeat call within the cache TTL without a second live fetch", async () => {
      const app = await buildApp();
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(jsonResponse(200, [{ id: 1, account: { login: "acme" } }]));

      const first = await getGitHubAppStatus(app);
      const second = await getGitHubAppStatus(app);

      expect(first.configured).toBe(true);
      expect(first.appId).toBe("555");
      expect(first.installationCount).toBe(1);
      // #514 — the fingerprint must not flicker between a cache-miss and
      // cache-hit call: it's derived from the stored PEM directly, ahead of
      // (and independent of) the installation-count cache lookup.
      expect(first.keyFingerprint).toBe(computeKeyFingerprint(REAL_APP_PRIVATE_KEY));
      expect(second).toEqual(first);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await app.close();
    });

    it("does not cache a failed live call — the next call retries", async () => {
      const app = await buildApp();
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValueOnce(jsonResponse(500, { message: "boom" }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, [{ id: 1, account: { login: "acme" } }]));

      const first = await getGitHubAppStatus(app);
      const second = await getGitHubAppStatus(app);

      expect(first.installationCount).toBeNull();
      expect(second.installationCount).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await app.close();
    });

    it("re-fetches after re-configuring the App instead of serving the old App's cached count", async () => {
      const app = await buildApp();
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(jsonResponse(200, [{ id: 1, account: { login: "acme" } }]));
      await getGitHubAppStatus(app);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Re-PUT the SAME appId (e.g. a rotated key) — must not serve the
      // stale cached count from before the reconfigure.
      setGitHubApp(app, "555", REAL_APP_PRIVATE_KEY);
      fetchMock.mockResolvedValue(
        jsonResponse(200, [
          { id: 1, account: { login: "acme" } },
          { id: 2, account: { login: "widgets-inc" } },
        ]),
      );
      const status = await getGitHubAppStatus(app);

      expect(status.installationCount).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await app.close();
    });

    afterEach(() => {
      clearGitHubAppStatusCacheForTests();
    });
  });

  // #2049 — the identity the sidebar's own writes post as.
  describe("resolveSidebarWriteIdentity (#2049)", () => {
    const repo = { owner: "acme", repo: "widgets" };
    beforeEach(() => resetSidebarIdentityCache());

    it("is the connected account whenever there is one, even with an App installed", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { login: "octocat" }));
      const app = await buildApp();
      await setPat(app, "ghp_shared");
      setGitHubApp(app, "123", FAKE_APP_PRIVATE_KEY);
      mockGetInstallationToken.mockResolvedValue({ token: "ghs_app", installationsChecked: null });

      const id = await resolveSidebarWriteIdentity(app, repo);

      expect(id).toEqual({ token: "ghp_shared", kind: "user", login: "octocat" });
      expect(mockGetInstallationToken).not.toHaveBeenCalled();
      await app.close();
    });

    it("is the App, with its login memoised, when no account is connected", async () => {
      const app = await buildApp();
      setGitHubApp(app, "123", FAKE_APP_PRIVATE_KEY);
      mockGetInstallationToken.mockResolvedValue({ token: "ghs_app", installationsChecked: null });
      fetchMock.mockResolvedValue(
        jsonResponse(200, { data: { viewer: { login: "mullion-session-manager[bot]" } } }),
      );

      const first = await resolveSidebarWriteIdentity(app, repo);
      const second = await resolveSidebarWriteIdentity(app, repo);

      expect(first).toEqual({ token: "ghs_app", kind: "app", login: "mullion-session-manager" });
      expect(second).toEqual(first);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await app.close();
    });

    it("keeps the App as the identity, with no login, when its lookup fails", async () => {
      const app = await buildApp();
      setGitHubApp(app, "123", FAKE_APP_PRIVATE_KEY);
      mockGetInstallationToken.mockResolvedValue({ token: "ghs_app", installationsChecked: null });
      fetchMock.mockResolvedValue(jsonResponse(500, {}));

      expect(await resolveSidebarWriteIdentity(app, repo)).toEqual({
        token: "ghs_app",
        kind: "app",
        login: null,
      });
      await app.close();
    });

    it("does not memoise a failed lookup, so the next read retries", async () => {
      const app = await buildApp();
      setGitHubApp(app, "123", FAKE_APP_PRIVATE_KEY);
      mockGetInstallationToken.mockResolvedValue({ token: "ghs_app", installationsChecked: null });
      fetchMock.mockResolvedValueOnce(jsonResponse(500, {}));
      expect((await resolveSidebarWriteIdentity(app, repo))?.login).toBeNull();
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { data: { viewer: { login: "mullion-session-manager[bot]" } } }),
      );
      expect((await resolveSidebarWriteIdentity(app, repo))?.login).toBe("mullion-session-manager");
      await app.close();
    });

    it("describes the identity for a read without minting a write token", async () => {
      const app = await buildApp();
      setGitHubApp(app, "123", FAKE_APP_PRIVATE_KEY);
      mockGetInstallationToken.mockResolvedValue({ token: "ghs_app", installationsChecked: null });
      // A fresh Response per call: a body can only be read once.
      fetchMock.mockImplementation(() =>
        Promise.resolve(
          jsonResponse(200, {
            login: "octocat",
            data: { viewer: { login: "mullion-session-manager[bot]" } },
          }),
        ),
      );
      expect(await describeSidebarWriteIdentity(app, repo)).toEqual({
        kind: "app",
        login: "mullion-session-manager",
        canWrite: null,
        canPush: null,
      });
      expect(mockGetInstallationToken.mock.calls.every((c) => c[4] === "read")).toBe(true);
      await setPat(app, "ghp_x");
      expect((await describeSidebarWriteIdentity(app, repo))?.kind).toBe("user");
      await app.close();
    });

    describe("connected token write access (#2285)", () => {
      const connect = async (scopes: string | null) => {
        fetchMock.mockResolvedValue(
          jsonResponse(200, { login: "octocat" }, scopes ? { "x-oauth-scopes": scopes } : {}),
        );
        const app = await buildApp();
        await setPat(app, "ghp_x");
        return app;
      };
      const repoReply = (body: unknown, status = 200) =>
        fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(status, body)));
      const reposCalls = () =>
        fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/repos/acme/widgets"));

      it("is writable with the repo scope and push access", async () => {
        const app = await connect("repo, read:org");
        repoReply({ private: true, permissions: { push: true } });
        expect(await describeSidebarWriteIdentity(app, repo)).toEqual({
          kind: "user",
          login: "octocat",
          canWrite: true,
          canPush: true,
        });
        await app.close();
      });

      it("reads public_repo as enough for a public repo only, and no push as canPush false", async () => {
        const app = await connect("public_repo");
        repoReply({ private: false, permissions: { push: false } });
        expect(await describeSidebarWriteIdentity(app, repo)).toMatchObject({
          canWrite: true,
          canPush: false,
        });
        resetSidebarIdentityCache();
        repoReply({ private: true, permissions: { push: true } });
        expect(await describeSidebarWriteIdentity(app, repo)).toMatchObject({ canWrite: false });
        await app.close();
      });

      it("is not writable when the scopes name nothing that writes", async () => {
        const app = await connect("read:org");
        repoReply({ private: false, permissions: { push: true } });
        expect(await describeSidebarWriteIdentity(app, repo)).toMatchObject({ canWrite: false });
        await app.close();
      });

      it("leaves a fine-grained token (no scopes) unknown", async () => {
        const app = await connect(null);
        repoReply({ private: true, permissions: { push: true } });
        expect(await describeSidebarWriteIdentity(app, repo)).toMatchObject({
          canWrite: null,
          canPush: true,
        });
        await app.close();
      });

      it("is not writable when the token cannot see the repo (404)", async () => {
        const app = await connect("repo");
        repoReply({ message: "Not Found" }, 404);
        expect(await describeSidebarWriteIdentity(app, repo)).toMatchObject({
          canWrite: false,
          canPush: false,
        });
        await app.close();
      });

      it("reads a 403 as unknown (rate limit / SSO), not as no write access, and retries", async () => {
        const app = await connect("repo");
        repoReply({ message: "rate limited" }, 403);
        expect(await describeSidebarWriteIdentity(app, repo)).toMatchObject({
          canWrite: null,
          canPush: null,
        });
        repoReply({ private: true, permissions: { push: true } });
        expect(await describeSidebarWriteIdentity(app, repo)).toMatchObject({ canWrite: true });
        await app.close();
      });

      it("forgets the answer when the credential is re-saved", async () => {
        const app = await connect("read:org");
        repoReply({ private: true, permissions: { push: true } });
        expect(await describeSidebarWriteIdentity(app, repo)).toMatchObject({ canWrite: false });
        // Same account, wider scope: no ten-minute wait on the stale verdict.
        fetchMock.mockResolvedValue(
          jsonResponse(200, { login: "octocat" }, { "x-oauth-scopes": "repo" }),
        );
        await setPat(app, "ghp_wider");
        repoReply({ private: true, permissions: { push: true } });
        expect(await describeSidebarWriteIdentity(app, repo)).toMatchObject({ canWrite: true });
        await app.close();
      });

      it("memoises an answer but retries after a failure", async () => {
        const app = await connect("repo");
        repoReply({}, 500);
        expect(await describeSidebarWriteIdentity(app, repo)).toMatchObject({
          canWrite: null,
          canPush: null,
        });
        repoReply({ private: true, permissions: { push: true } });
        expect(await describeSidebarWriteIdentity(app, repo)).toMatchObject({ canWrite: true });
        const calls = reposCalls().length;
        await describeSidebarWriteIdentity(app, repo);
        expect(reposCalls()).toHaveLength(calls);
        await app.close();
      });
    });

    it("is null when nothing can write", async () => {
      const app = await buildApp();
      expect(await resolveSidebarWriteIdentity(app, repo)).toBeNull();
      expect(await describeSidebarWriteIdentity(app, repo)).toBeNull();
      await app.close();
    });
  });
});
