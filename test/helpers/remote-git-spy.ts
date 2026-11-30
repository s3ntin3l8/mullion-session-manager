import { vi, type Mock } from "vitest";
import * as remoteHostClientModule from "../../src/services/remote-host-client.js";
import type { RemoteHostClient } from "../../src/services/remote-host-client.js";
// The cache module itself, never spied: the façade's export is what gets
// wrapped below, so reading the real one from there could wrap a wrapper.
import { getRemoteHostClient as realGetRemoteHostClient } from "../../src/services/remote-host-client-cache.js";
import type { GitClient } from "../../src/services/remote-host-git.js";

// Issue #3625 — the git calls moved off RemoteHostClient.prototype into a
// per-instance facet (`client.git`), so a prototype spy no longer reaches
// them, and the client cache is keyed by the (possibly encapsulated) Fastify
// instance a route runs in. This gives a test the old prototype-spy
// semantics: ONE mock per method, shared by every client the code under test
// obtains through getRemoteHostClient, called with `this` bound to that
// client and calling through to the real method until the test mocks it.
// Undone by vi.restoreAllMocks() like any other spy. It wraps the façade's
// getRemoteHostClient export, so a test that wraps that export itself (to spy
// on another facet) spies on `client.git` in its own wrapper instead.

type GitMethod = keyof GitClient;
type AnyFn = (...args: unknown[]) => unknown;

const methodSpies = new Map<GitMethod, Mock<AnyFn>>();
const patched = new WeakMap<GitClient, Set<GitMethod>>();
let installed: Mock<typeof realGetRemoteHostClient> | undefined;
// The real method of the client being called, for a spy's call-through
// default; set synchronously just before the spy runs.
let callThrough: AnyFn | undefined;

function patch(client: RemoteHostClient): void {
  const facet = client.git;
  let done = patched.get(facet);
  if (!done) {
    done = new Set();
    patched.set(facet, done);
  }
  for (const method of methodSpies.keys()) {
    if (done.has(method)) continue;
    done.add(method);
    const original = facet[method] as unknown as AnyFn;
    (facet as unknown as Record<GitMethod, AnyFn>)[method] = (...args: unknown[]) => {
      // Only while the helper is installed: once vi.restoreAllMocks() (or
      // restoreRemoteGitSpies) put the real export back, a client cached
      // earlier calls its real method, not a previous test's mock.
      const spy =
        installed === remoteHostClientModule.getRemoteHostClient
          ? methodSpies.get(method)
          : undefined;
      if (!spy) return original(...args);
      callThrough = original;
      return spy.apply(client, args);
    };
  }
}

/** Spies on `client.git[method]` for every remote host client obtained after
 * this call (see this file's header). */
export function spyOnRemoteGit<K extends GitMethod>(method: K): Mock<GitClient[K]> {
  if (installed !== remoteHostClientModule.getRemoteHostClient) {
    // First use, or vi.restoreAllMocks() put the real export back.
    if (vi.isMockFunction(remoteHostClientModule.getRemoteHostClient)) {
      throw new Error("getRemoteHostClient is already wrapped: spy on client.git in that wrapper");
    }
    methodSpies.clear();
    installed = vi
      .spyOn(remoteHostClientModule, "getRemoteHostClient")
      .mockImplementation((app, hostId) => {
        const client = realGetRemoteHostClient(app, hostId);
        patch(client);
        return client;
      });
  }
  let spy = methodSpies.get(method);
  if (!spy) {
    spy = vi.fn((...args: unknown[]) => callThrough!(...args));
    methodSpies.set(method, spy);
  }
  return spy as unknown as Mock<GitClient[K]>;
}

/** Undoes every spyOnRemoteGit spy (vi.restoreAllMocks() does it too). */
export function restoreRemoteGitSpies(): void {
  installed?.mockRestore();
  installed = undefined;
  methodSpies.clear();
}
