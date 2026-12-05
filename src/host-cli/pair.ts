import { identityStatePath, loadAgentIdentity } from "../services/agent-identity.js";
import {
  PairingError,
  redeemPairingCode,
  type PairingErrorKind,
  type RedeemPairingCodeOptions,
  type RedeemPairingCodeResult,
} from "../services/agent-pairing-redeem.js";
import { isLoopbackHostname } from "../services/browser-handoff.js";
import { ExitCode, type ExitCodeValue } from "./exit-codes.js";
import { normalizePrimaryBase, setEnvValue, type InstallLayout } from "./layout.js";
import { restartService } from "./service.js";

// Issue #2194 — `mullion-host pair`: the one implementation of the pairing step
// (deploy/install.sh calls it too). The code arrives on stdin only; the tray
// never redeems it or holds the credential itself, it hands the code over and
// the daemon owns the identity from then on.

export interface PairOptions {
  /** The primary's base URL, normalized by `normalizePrimaryBase`. */
  origin: string;
  name?: string;
  advertiseUrl?: string;
  force: boolean;
  /** deploy/install.sh restarts the service itself, after it has been written. */
  restart: boolean;
}

export type StepStatus = "start" | "ok" | "skip" | "log" | "fail";
export type Emit = (step: string, status: StepStatus, detail?: string) => void;

/**
 * The primary base URL to pair with. A bare origin (what a pairing link
 * carries: `parsePairingLink` reduces its url to the origin) given for a
 * primary the .env already names on that origin WITH a path prefix means that
 * prefixed base: the redeem and the daemon's channel both need the prefix, and
 * the link could not carry it. Anything else is the argument as given.
 */
export function effectivePrimaryBase(existing: string, base: string): string {
  const current = normalizePrimaryBase(existing);
  if (current === null || current === base) return base;
  return new URL(base).pathname === "/" && new URL(current).origin === base ? current : base;
}

export interface PairDeps {
  redeem?: (opts: RedeemPairingCodeOptions) => Promise<RedeemPairingCodeResult>;
  restart?: (service: string) => Promise<{ ok: true } | { ok: false; message: string }>;
}

const EXIT_BY_KIND: Record<PairingErrorKind, ExitCodeValue> = {
  "invalid-code": ExitCode.InvalidCode,
  "rate-limited": ExitCode.RateLimited,
  "login-gateway": ExitCode.LoginGateway,
  network: ExitCode.Network,
  "invalid-response": ExitCode.Network,
};

export interface PairOutcome {
  exitCode: ExitCodeValue;
  hostId?: string;
}

export async function runPair(
  layout: InstallLayout,
  code: string,
  opts: PairOptions,
  emit: Emit,
  deps: PairDeps = {},
): Promise<PairOutcome> {
  // Only an install that says it is a primary is refused: a fresh agent install
  // pairs before its .env and install.json exist.
  const declaredRole = layout.installJson?.role ?? layout.env.MULLION_ROLE;
  if (declaredRole === "primary") {
    emit("pair", "fail", "this install is a primary; only an agent can be paired");
    return { exitCode: ExitCode.NotAnAgent };
  }
  if (!code) {
    emit("pair", "fail", "the pairing code must be provided on the first line of stdin");
    return { exitCode: ExitCode.BadArguments };
  }

  const identityFile = identityStatePath(layout.sessionsDir);
  if (!opts.force && loadAgentIdentity(identityFile) !== null) {
    emit(
      "pair",
      "fail",
      `already paired (${identityFile} exists); pass --force to re-pair on purpose`,
    );
    return { exitCode: ExitCode.AlreadyPaired };
  }

  const base = effectivePrimaryBase(layout.env.MULLION_PRIMARY_URL ?? "", opts.origin);
  if (new URL(base).protocol === "http:" && !isLoopbackHostname(new URL(base).hostname)) {
    emit(
      "pair",
      "log",
      "WARNING: primary URL is plain http://; the pairing code and machine credential are sent unencrypted. Use https:// outside a trusted network.",
    );
  }

  emit("pair", "start", `redeeming the pairing code with ${base}`);
  let hostId: string;
  try {
    ({ hostId } = await (deps.redeem ?? redeemPairingCode)({
      primaryUrl: base,
      code,
      sessionsDir: layout.sessionsDir,
      name: opts.name,
      advertiseUrl: opts.advertiseUrl,
    }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit("pair", "fail", message);
    return {
      exitCode: err instanceof PairingError ? EXIT_BY_KIND[err.kind] : ExitCode.Unexpected,
    };
  }
  emit("pair", "ok", `paired host ${hostId}`);

  // The daemon dials MULLION_PRIMARY_URL: it must name the primary that just
  // issued the identity. A missing .env is install.sh's to write.
  if (!layout.envExists) {
    emit("env", "skip", `${layout.envFile} does not exist yet`);
  } else if (normalizePrimaryBase(layout.env.MULLION_PRIMARY_URL ?? "") === base) {
    emit("env", "skip", "MULLION_PRIMARY_URL already names this primary");
  } else {
    try {
      await setEnvValue(layout.envFile, "MULLION_PRIMARY_URL", base);
      emit("env", "ok", `set MULLION_PRIMARY_URL in ${layout.envFile}`);
    } catch (err) {
      emit("env", "fail", err instanceof Error ? err.message : String(err));
      return { exitCode: ExitCode.Unexpected, hostId };
    }
  }

  if (!opts.restart) {
    emit("restart", "skip", "--no-restart");
    return { exitCode: ExitCode.Ok, hostId };
  }
  emit("restart", "start", `restarting ${layout.service}`);
  const restarted = await (deps.restart ?? ((s: string) => restartService(s)))(layout.service);
  if (!restarted.ok) {
    emit("restart", "fail", restarted.message);
    return { exitCode: ExitCode.RestartFailed, hostId };
  }
  emit("restart", "ok", `restarted ${layout.service}`);
  return { exitCode: ExitCode.Ok, hostId };
}
