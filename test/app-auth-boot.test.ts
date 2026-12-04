import { describe, it, expect, afterEach, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { clearAgentIdentity, seedAgentIdentity } from "./helpers/internal-routes.js";

// src/app.ts's auth-related boot invariants (issues #19, #30, #383, #603,
// #1310 and the trusted-gateway logout URL): each case below either refuses
// to boot with a message naming the misconfiguration, or boots cleanly.
// These used to live in test/plugins/auth.test.ts, but none of them reaches
// src/plugins/auth.ts's hook — the checks are buildApp's own.
//
// Every case states its environment relative to test/setup.ts's defaults
// (no in-process auth, MULLION_TRUST_GATEWAY=true); vi.stubEnv restores the
// previous values after each case, so no case depends on another's leftovers.

const TOKEN = "test-auth-token-0123456789";
const SECRET = "test-session-secret-0123456789"; // pragma: allowlist secret
const OIDC = {
  MULLION_OIDC_ISSUER: "https://idp.test",
  MULLION_OIDC_CLIENT_ID: "test-oidc-client-id",
  MULLION_OIDC_CLIENT_SECRET: "test-oidc-client-secret", // pragma: allowlist secret
  MULLION_OIDC_REDIRECT_URI: "https://mullion.test/api/auth/oidc/callback",
};
const TOKEN_AUTH = { MULLION_AUTH_TOKEN: TOKEN, MULLION_SESSION_SECRET: SECRET };
const OIDC_AUTH = { ...OIDC, MULLION_SESSION_SECRET: SECRET };
const NO_TRUST = { MULLION_TRUST_GATEWAY: undefined };
/** Boots as an execution agent, with the machine identity an agent needs. */
const AGENT = { MULLION_ROLE: "agent" };

type Env = Record<string, string | undefined>;

afterEach(() => {
  vi.unstubAllEnvs();
  clearAgentIdentity();
});

/** Applies `env` on top of test/setup.ts's defaults, then calls buildApp. */
function build(env: Env) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  if (env.MULLION_ROLE === "agent") seedAgentIdentity();
  return buildApp();
}

/** One table per issue: `refuses` is the expected error, `null` = boots fine. */
function bootCases(name: string, cases: [title: string, env: Env, refuses: RegExp | null][]) {
  describe(name, () => {
    it.each(cases)("%s", async (_title, env, refuses) => {
      if (refuses) {
        await expect(build(env)).rejects.toThrow(refuses);
      } else {
        const app = await build(env);
        await app.close();
      }
    });
  });
}

bootCases("auth enabled (MULLION_AUTH_TOKEN set)", [
  [
    "refuses to boot if MULLION_SESSION_SECRET is missing — an unsigned session cookie would be forgeable",
    { MULLION_AUTH_TOKEN: TOKEN },
    /MULLION_SESSION_SECRET/,
  ],
  // Before this check, a `.env` line with a trailing space
  // (MULLION_AUTH_TOKEN="   ") booted "successfully" into an inconsistent
  // state — see test/services/auth.test.ts's own AS2 suite for the runtime
  // inconsistency this boot check exists to preempt.
  [
    "refuses to boot with a whitespace-only MULLION_AUTH_TOKEN (finding AS2)",
    { ...TOKEN_AUTH, MULLION_AUTH_TOKEN: "   " },
    /MULLION_AUTH_TOKEN.*blank/,
  ],
]);

bootCases("OIDC boot invariants (issue #30)", [
  [
    "refuses to boot with OIDC fully configured but no MULLION_SESSION_SECRET",
    OIDC,
    /MULLION_SESSION_SECRET/,
  ],
  [
    "refuses to boot with only some MULLION_OIDC_* keys set, even with a session secret",
    // MULLION_OIDC_CLIENT_SECRET and MULLION_OIDC_REDIRECT_URI left unset.
    {
      MULLION_SESSION_SECRET: SECRET,
      MULLION_OIDC_ISSUER: OIDC.MULLION_OIDC_ISSUER,
      MULLION_OIDC_CLIENT_ID: OIDC.MULLION_OIDC_CLIENT_ID,
    },
    /MULLION_OIDC_/,
  ],
  ["boots fine with every MULLION_OIDC_* key and MULLION_SESSION_SECRET set", OIDC_AUTH, null],
]);

bootCases("MULLION_TRUST_GATEWAY boot invariant (issue #603)", [
  [
    "refuses to boot with no in-process auth and MULLION_TRUST_GATEWAY unset — test/setup.ts forces this true for every other test in the suite",
    NO_TRUST,
    /MULLION_TRUST_GATEWAY/,
  ],
  [
    "boots with MULLION_TRUST_GATEWAY=true and no in-process auth",
    { MULLION_TRUST_GATEWAY: "true" },
    null,
  ],
  [
    "does not require MULLION_TRUST_GATEWAY when MULLION_AUTH_TOKEN is configured",
    { ...NO_TRUST, ...TOKEN_AUTH },
    null,
  ],
  [
    "does not require MULLION_TRUST_GATEWAY when OIDC is fully configured",
    { ...NO_TRUST, ...OIDC_AUTH },
    null,
  ],
  [
    "does not apply to the agent role — an agent's trust boundary is its outbound channel, not this flag",
    { ...NO_TRUST, ...AGENT },
    null,
  ],
]);

const PREVIEW_AUTH = { PREVIEW_AUTH_REQUIRED: "true" };
bootCases("PREVIEW_AUTH_REQUIRED boot invariant (issue #383)", [
  // MULLION_AUTH_TOKEN and MULLION_OIDC_* both left unset — authPlugin's own
  // onRequest gate installs no hook at all in that combination (see its
  // early return), so PREVIEW_AUTH_REQUIRED alone would otherwise let anyone
  // reach POST /api/previews/:slug/token uncredentialed.
  [
    "refuses to boot with PREVIEW_AUTH_REQUIRED set but no in-process auth configured at all — the bootstrap-token mint route would otherwise be reachable with no credential",
    { ...PREVIEW_AUTH, MULLION_SESSION_SECRET: SECRET },
    /MULLION_AUTH_TOKEN|MULLION_OIDC_/,
  ],
  [
    "refuses to boot with PREVIEW_AUTH_REQUIRED set, auth enabled, but no MULLION_SESSION_SECRET",
    { ...PREVIEW_AUTH, MULLION_AUTH_TOKEN: TOKEN },
    /MULLION_SESSION_SECRET/,
  ],
  [
    "boots fine with PREVIEW_AUTH_REQUIRED, MULLION_AUTH_TOKEN, and MULLION_SESSION_SECRET all set",
    { ...PREVIEW_AUTH, ...TOKEN_AUTH },
    null,
  ],
  // The boot check is isAuthEnabled(config) — token OR OIDC — not
  // MULLION_AUTH_TOKEN specifically; this pins the OIDC-only side of that OR
  // so a future regression narrowing the check to token-only wouldn't
  // silently start refusing to boot for OIDC-only operators.
  [
    "boots fine with PREVIEW_AUTH_REQUIRED and full OIDC configured, MULLION_AUTH_TOKEN left unset (security review, PR #427)",
    { ...PREVIEW_AUTH, ...OIDC_AUTH },
    null,
  ],
  [
    "does not refuse to boot as an agent even with PREVIEW_AUTH_REQUIRED set and nothing else configured — the flag only applies to the primary role",
    { ...PREVIEW_AUTH, ...AGENT },
    null,
  ],
]);

const dashboardUrl = (url: string) => ({ PREVIEW_AUTH_DASHBOARD_URL: url });
const NOT_ABSOLUTE = /PREVIEW_AUTH_DASHBOARD_URL must be an absolute/;
bootCases("PREVIEW_AUTH_DASHBOARD_URL boot invariant (issue #1310)", [
  [
    "boots fine with PREVIEW_AUTH_DASHBOARD_URL unset — this flag has never been required",
    {},
    null,
  ],
  ["boots fine with an absolute http(s) URL", dashboardUrl("https://mullion.example.com/"), null],
  [
    "refuses to boot with a root-relative path — that can't resolve to anything from a preview subdomain's own origin",
    dashboardUrl("/"),
    NOT_ABSOLUTE,
  ],
  ["refuses to boot with an unparsable value", dashboardUrl("not a url"), NOT_ABSOLUTE],
  [
    "refuses to boot with a non-http(s) scheme",
    dashboardUrl("ftp://mullion.example.com/"),
    NOT_ABSOLUTE,
  ],
  [
    "does not refuse to boot as an agent even with a bad PREVIEW_AUTH_DASHBOARD_URL — the check only applies to the primary role",
    { ...dashboardUrl("not a url"), ...AGENT },
    null,
  ],
]);

const logoutUrl = (url: string) => ({ MULLION_GATEWAY_LOGOUT_URL: url });
bootCases("trusted gateway account details", [
  ...["sign_out", "//evil.example/sign_out", "javascript:alert(1)"].map(
    (url): [string, Env, RegExp] => [
      `rejects invalid gateway logout URL ${url}`,
      logoutUrl(url),
      /MULLION_GATEWAY_LOGOUT_URL/,
    ],
  ),
  [
    "requires gateway trust when a gateway logout URL is configured",
    { ...TOKEN_AUTH, ...logoutUrl("/sign_out"), MULLION_TRUST_GATEWAY: "false" },
    /requires MULLION_TRUST_GATEWAY/,
  ],
]);
