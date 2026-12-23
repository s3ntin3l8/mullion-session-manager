// Conditional GETs for the endpoints the PR poller reads on every refresh: the
// ETag is stored with the parsed result and sent as If-None-Match, and a 304
// (which doesn't count against the rate limit) is answered from the store.

import { githubApiFetch } from "./github-fetch.js";
import { githubTokenIdentity } from "./github-token-identity.js";

export const MAX_CONDITIONAL_ENTRIES = 200;

const store = new Map<string, { etag: string; data: unknown }>();

export type ConditionalResult<T> = { ok: true; data: T } | { ok: false; status: number };

/**
 * `parse` turns a 200 body into what is stored; a later 304 returns that same
 * object, so callers must not mutate it. Entries are keyed by token identity
 * and path, so one identity is never served another's result.
 */
export async function conditionalGet<T>(
  token: string,
  path: string,
  parse: (body: unknown) => T,
): Promise<ConditionalResult<T>> {
  const key = `${githubTokenIdentity(token)} ${path}`;
  const cached = store.get(key);
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (cached) headers["If-None-Match"] = cached.etag;

  const res = await githubApiFetch(path, { headers });
  if (res.status === 304 && cached) {
    // Re-inserted so eviction drops the least recently used entry.
    store.delete(key);
    store.set(key, cached);
    return { ok: true, data: cached.data as T };
  }
  if (!res.ok) return { ok: false, status: res.status };

  const data = parse(await res.json());
  const etag = res.headers?.get("etag");
  store.delete(key);
  if (etag) {
    if (store.size >= MAX_CONDITIONAL_ENTRIES) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
    store.set(key, { etag, data });
  }
  return { ok: true, data };
}

export function getConditionalStoreSizeForTests(): number {
  return store.size;
}

export function clearConditionalStoreForTests(): void {
  store.clear();
}
