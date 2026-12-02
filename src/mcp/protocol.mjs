// The two MCP protocol eras this server speaks, and the rules that choose
// between them (issue #3640; the decision and the wire transcripts are in
// docs/mcp-protocol.md).
//
//   legacy  2025-11-25 (and 2025-06-18): a stateful `initialize` handshake.
//   modern  2026-07-28: no handshake; every request carries its protocol
//           version, client info and capabilities in `_meta`, every result
//           carries `resultType`, and the server never writes a request to
//           stdout (a question for the human rides an `input_required`
//           result the client answers on a retry: "MRTR").
//
// On stdio the era is chosen per PROCESS, from the opening exchange, because
// each CLI spawns its own server and talks to it for the process's lifetime:
//
//   initialize                                  -> legacy for the whole process
//   a request with no 2026-07-28 claim          -> legacy (a client that skipped
//                                                  `initialize`, as before)
//   a request with a valid 2026-07-28 claim     -> modern
//   server/discover, then initialize            -> legacy (the client's probe
//                                                  fallback, so a probe is a
//                                                  "probe" state, not a pin)
//   initialize after a modern pin               -> -32022 {supported, requested}
//   a claim for any other version               -> -32022, and pins nothing
//
// Notifications never pin an era. This module has no I/O: server.mjs is the
// wiring (and is exercised only as a subprocess, which the coverage gate
// cannot see), so everything with a branch in it lives here.

import crypto from "node:crypto";
import { TASKS_EXTENSION } from "./tasks.mjs";

export const MODERN_VERSION = "2026-07-28";
/** Versions answered through `initialize`, newest first. Codex asks for the
 * older one. */
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18"];

const META = "io.modelcontextprotocol/";
export const META_VERSION = `${META}protocolVersion`;
export const META_CLIENT_INFO = `${META}clientInfo`;
export const META_CLIENT_CAPABILITIES = `${META}clientCapabilities`;
export const META_SERVER_INFO = `${META}serverInfo`;

/** The JSON-RPC code for a protocol version the server does not serve. */
export const UNSUPPORTED_VERSION = -32022;
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;

/** Whether this process may answer the 2026-07-28 era at all. On by default.
 * `MULLION_MCP_PROTOCOL=legacy` in the server's own environment turns it off:
 * `server/discover` is then unknown, exactly as before #3640, so a probing
 * client falls back to `initialize`. It is the one place a per-host gate
 * would go if a CLI turns out not to work on the modern era. Nothing sets it
 * for a launched session: the adapters' MCP environment carries only the
 * variables they name.
 * @param {NodeJS.ProcessEnv | undefined} env */
export function modernEnabled(env) {
  return env?.MULLION_MCP_PROTOCOL !== "legacy";
}

/** The 2026-07-28 claim in a request's `_meta`, or undefined when it makes
 * none. Only a string version counts as a claim.
 * @param {unknown} params
 * @returns {{ version: string, clientInfo?: unknown, clientCapabilities?: unknown } | undefined} */
export function readClaim(params) {
  const meta = /** @type {Record<string, unknown> | undefined} */ (
    /** @type {{ _meta?: unknown } | undefined} */ (params)?._meta
  );
  const version = meta?.[META_VERSION];
  if (typeof version !== "string") return undefined;
  return {
    version,
    clientInfo: meta?.[META_CLIENT_INFO],
    clientCapabilities: meta?.[META_CLIENT_CAPABILITIES],
  };
}

/** The version `initialize` answers: the one the client asked for when this
 * server speaks it, otherwise the newest legacy one.
 * @param {unknown} requested */
export function negotiateLegacyVersion(requested) {
  return typeof requested === "string" && LEGACY_VERSIONS.includes(requested)
    ? requested
    : LEGACY_VERSIONS[0];
}

/** @param {number} code @param {string} message @param {unknown} [data] */
function rpcError(code, message, data) {
  return { code, message, ...(data !== undefined ? { data } : {}) };
}

/** @param {unknown} requested @param {string[]} supported */
function unsupportedVersion(requested, supported) {
  return rpcError(UNSUPPORTED_VERSION, `Unsupported protocol version: ${String(requested)}`, {
    supported,
    requested,
  });
}

/**
 * Decides, for each request, which era's rules answer it, and remembers the
 * era the first request pinned.
 *
 * `classify` returns what to do with ONE message:
 *   { kind: "legacy" }                      serve it under 2025-11-25 rules
 *   { kind: "modern", claim }               serve it under 2026-07-28 rules
 *   { kind: "discover", claim }             answer server/discover
 *   { kind: "reject", error }               answer with this JSON-RPC error
 *
 * @param {{ modernEnabled?: boolean }} [options]
 */
export function createEraTracker({ modernEnabled: modern = true } = {}) {
  /** @type {undefined | "probe" | "legacy" | "modern"} */
  let era;

  /** @param {{ method?: string, params?: any }} message */
  function classify(message) {
    const { method, params } = message;
    if (method === "initialize") {
      if (era === "modern") {
        return {
          kind: "reject",
          error: unsupportedVersion(params?.protocolVersion, [MODERN_VERSION]),
        };
      }
      era = "legacy";
      return { kind: "legacy" };
    }
    if (era === "legacy") return { kind: "legacy" };

    const claim = readClaim(params);
    if (!modern) {
      // Legacy only. A probe is an unknown method (the client falls back); any
      // other request that claims 2026-07-28 before `initialize` must not be
      // served under legacy rules, because a strict client would then be
      // handed a result with no `resultType`.
      if (claim && method !== "server/discover") {
        return { kind: "reject", error: unsupportedVersion(claim.version, LEGACY_VERSIONS) };
      }
      if (method === "server/discover") {
        return {
          kind: "reject",
          error: rpcError(METHOD_NOT_FOUND, `Method not found: ${method}`),
        };
      }
      era = "legacy";
      return { kind: "legacy" };
    }

    if (era === "modern" && !claim) {
      return {
        kind: "reject",
        error: rpcError(INVALID_PARAMS, `Missing _meta["${META_VERSION}"]`),
      };
    }
    if (!claim) {
      if (method === "server/discover") {
        return {
          kind: "reject",
          error: rpcError(INVALID_PARAMS, `Missing _meta["${META_VERSION}"]`),
        };
      }
      era = "legacy";
      return { kind: "legacy" };
    }
    if (claim.version !== MODERN_VERSION) {
      return { kind: "reject", error: unsupportedVersion(claim.version, [MODERN_VERSION]) };
    }
    if (method === "server/discover") {
      era ??= "probe";
      return { kind: "discover", claim };
    }
    era = "modern";
    return { kind: "modern", claim };
  }

  return {
    classify,
    get era() {
      return era;
    },
  };
}

/** What `server/discover` answers.
 * @param {{ serverInfo: object, instructions?: string }} options */
export function discoverResult({ serverInfo, instructions }) {
  return stampResult(
    "server/discover",
    {
      supportedVersions: [MODERN_VERSION],
      // The tasks extension (tasks.mjs): the long waits answer a client that
      // declares it with a task to poll instead of a call held open.
      capabilities: { tools: {}, extensions: { [TASKS_EXTENSION]: {} } },
      ...(instructions ? { instructions } : {}),
    },
    { serverInfo },
  );
}

/** The methods whose complete results carry caching hints. `tools/list` is the
 * only one this server has besides `server/discover`; opencode rejects the
 * whole server when a list result lacks them. The values are the ones SDK v2
 * emits: a result that is immediately stale, for this caller only. */
const CACHEABLE = new Set(["server/discover", "tools/list"]);

/** Dresses a result for the modern era: `resultType`, the server's identity,
 * and the caching hints where the method has them. A result that already has
 * a `resultType` (an `input_required`) keeps it and gets no hints, which the
 * spec reserves for `complete` results.
 * @param {string} method
 * @param {Record<string, unknown>} result
 * @param {{ serverInfo: object }} options */
export function stampResult(method, result, { serverInfo }) {
  const resultType = result.resultType ?? "complete";
  const ownMeta = result._meta !== null && typeof result._meta === "object" ? result._meta : {};
  return {
    ...result,
    resultType,
    ...(resultType === "complete" && CACHEABLE.has(method)
      ? { ttlMs: 0, cacheScope: "private" }
      : {}),
    _meta: {
      ...ownMeta,
      [META_SERVER_INFO]: serverInfo,
    },
  };
}

// --- input_required (multi round-trip requests) ---------------------------

/** How long a question this process asked stays answerable. */
export const INPUT_STATE_TTL_MS = 10 * 60_000;

/** Thrown from a tool handler on the modern era to end the call with an
 * `input_required` result instead of a tool result. The client answers the
 * questions and retries the whole `tools/call`, so the handler runs again
 * from the top: anything before the question must be free of side effects. */
export class InputRequired extends Error {
  /** @param {Record<string, { method: string, params: object }>} inputRequests
   * @param {string} requestState */
  constructor(inputRequests, requestState) {
    super("the call needs input from the human");
    this.name = "InputRequired";
    this.inputRequests = inputRequests;
    this.requestState = requestState;
  }
}

/** Stable JSON, so the same arguments digest the same whatever their key
 * order. @param {unknown} value @returns {string} */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = /** @type {Record<string, unknown>} */ (value);
    return `{${Object.keys(record)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// A stdio server's retries come back to the same process, so a key that dies
// with it is enough: nothing here has to survive a restart.
const PROCESS_KEY = crypto.randomBytes(32);

// Every requestState that has already carried an answer, with when it stops
// verifying anyway. One "yes" is good for one call: replaying the same retry
// (same arguments, state and answer) asks again instead of running the op a
// second time. Entries are dropped once their state would have expired.
/** @type {Map<string, number>} */
const usedStates = new Map();

/** @param {string} state @param {number} issuedAt @param {number} at */
function consumeState(state, issuedAt, at) {
  for (const [used, expiresAt] of usedStates) {
    if (expiresAt < at) usedStates.delete(used);
  }
  if (usedStates.has(state)) return false;
  usedStates.set(state, issuedAt + INPUT_STATE_TTL_MS);
  return true;
}

/** @param {string} tool @param {unknown} args @param {unknown} question
 * @param {number} issuedAt @param {string} nonce */
function stateMac(tool, args, question, issuedAt, nonce) {
  return crypto
    .createHmac("sha256", PROCESS_KEY)
    .update(`${tool}\n${canonicalJson(args)}\n${canonicalJson(question)}\n${issuedAt}\n${nonce}`)
    .digest("base64url");
}

/**
 * The answers a modern `tools/call` retry brought, and the means to ask for
 * more. A question is bound to this tool, these arguments and this exact
 * wording by an HMAC the client echoes back as `requestState` (the spec
 * treats that string as attacker-controlled): an answer only counts when the
 * state verifies, so a response cannot be moved onto a different call, and a
 * state is good for one answer, so a replayed retry asks again. A
 * missing, forged, stale or mismatched state is not an error: the question
 * is simply asked again.
 *
 * @param {{ tool: string, args: unknown, inputResponses?: unknown,
 *   requestState?: unknown, now?: () => number }} options
 */
export function createInputRound({ tool, args, inputResponses, requestState, now = Date.now }) {
  /** When the state was issued, if it verifies for this exact question, and
   * undefined otherwise.
   * @param {unknown} question */
  function verifiedIssueTime(question) {
    if (typeof requestState !== "string") return undefined;
    const [issued, nonce, mac] = requestState.split(".");
    const issuedAt = Number(issued);
    if (!Number.isFinite(issuedAt) || !nonce || typeof mac !== "string") return undefined;
    const age = now() - issuedAt;
    if (age < 0 || age > INPUT_STATE_TTL_MS) return undefined;
    const expected = Buffer.from(stateMac(tool, args, question, issuedAt, nonce));
    const given = Buffer.from(mac);
    const ok = expected.length === given.length && crypto.timingSafeEqual(expected, given);
    return ok ? issuedAt : undefined;
  }

  return {
    /** The client's answer to `id`, or undefined when there is none that
     * belongs to this exact question.
     * @param {string} id @param {unknown} question */
    answer(id, question) {
      const responses = /** @type {Record<string, unknown> | undefined} */ (inputResponses);
      if (responses === null || typeof responses !== "object") return undefined;
      const answer = responses[id];
      if (answer === undefined) return undefined;
      const issuedAt = verifiedIssueTime(question);
      if (issuedAt === undefined) return undefined;
      // A state that already carried an answer is spent: the caller asks again.
      return consumeState(/** @type {string} */ (requestState), issuedAt, now())
        ? answer
        : undefined;
    },
    /** Ends the call with the question. Never returns.
     * @param {string} id @param {{ mode: string, message: string }} question
     * @returns {never} */
    ask(id, question) {
      const issuedAt = now();
      // Each question gets its own state, even the same one asked twice in
      // the same millisecond, so spending one never spends another.
      const nonce = crypto.randomBytes(12).toString("base64url");
      throw new InputRequired(
        { [id]: { method: "elicitation/create", params: question } },
        `${issuedAt}.${nonce}.${stateMac(tool, args, question, issuedAt, nonce)}`,
      );
    },
  };
}
