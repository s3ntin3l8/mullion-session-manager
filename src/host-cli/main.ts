import path from "node:path";
import { PAIRING_CODE_PATTERN } from "../shared/pairing-link.js";
import { ExitCode } from "./exit-codes.js";
import { defaultHome, isInstalled, loadLayout, normalizePrimaryBase } from "./layout.js";
import type { ConfigureDeps, EffectiveConfig } from "./configure.js";
import type { PairDeps, StepStatus } from "./pair.js";
import type { StatusDeps } from "./status.js";
import type { UpdateDeps } from "./update.js";
import type { RefreshDeps } from "./wrapper.js";

// Issue #2194 — `mullion-host`, the machine-level CLI (dist/cli/host.mjs). It
// works without a session: no MULLION_* session environment, no control
// socket. It finds the install from its own location (or --home) and is what
// the desktop tray drives. Every JSON output carries `schemaVersion`.

const USAGE = `Usage: mullion-host <command> [--home DIR] [options]

Commands:
  status [--json]                 Show this machine's Mullion install.
  pair <primary-url>   [--name N] [--advertise-url URL] [--force] [--no-restart] [--json]
                                  Pair this agent; the code is read from the first line of stdin.
  update [--json]                 Start updating to the version 'status' reports.
  agent configure [--primary-url URL] [--name N] [--projects-roots DIRS] [--force] [--no-restart] [--json]
                                  Change this agent's connection settings and restart it.
  wrapper refresh [--json]        macOS: replace an outdated Mullion Server.app launcher
                                  and restart the job.

See deploy/README.md, "Machine-level commands (mullion-host)".
`;

export interface MainIo {
  stdin?: AsyncIterable<Buffer | string>;
  stdout: Pick<NodeJS.WritableStream, "write">;
  stderr: Pick<NodeJS.WritableStream, "write">;
}

export interface MainDeps {
  home?: string | null;
  status?: Partial<StatusDeps>;
  pair?: PairDeps;
  update?: Partial<UpdateDeps>;
  configure?: ConfigureDeps;
  wrapper?: RefreshDeps;
  platform?: NodeJS.Platform;
}

class UsageError extends Error {}

interface ParsedArgs {
  command: string;
  positionals: string[];
  json: boolean;
  force: boolean;
  noRestart: boolean;
  home?: string;
  name?: string;
  advertiseUrl?: string;
  primaryUrl?: string;
  projectsRoots?: string;
}

const VALUE_FLAGS = new Set([
  "--home",
  "--name",
  "--advertise-url",
  "--primary-url",
  "--projects-roots",
]);
const BOOL_FLAGS = new Set(["--json", "--force", "--no-restart"]);

/**
 * An argument is never echoed back: a pairing code pasted on the command line
 * must not be repeated into a terminal log or a tray's error report.
 */
function looksLikeCode(arg: string): boolean {
  return PAIRING_CODE_PATTERN.test(arg.trim()) || /[0-9a-f]{64}/i.test(arg);
}

export function parseArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") throw new UsageError("");
  if (!/^[a-z]{1,16}$/.test(command)) {
    // Never echoed: it may be a pasted pairing code.
    throw new UsageError(
      looksLikeCode(command)
        ? "a pairing code is read from stdin, never from the command line — the argument was refused (and not echoed)"
        : "unknown command",
    );
  }
  const parsed: ParsedArgs = {
    command,
    positionals: [],
    json: false,
    force: false,
    noRestart: false,
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (looksLikeCode(arg)) {
      throw new UsageError(
        "a pairing code is read from stdin, never from the command line — the argument was refused (and not echoed)",
      );
    }
    if (BOOL_FLAGS.has(arg)) {
      if (arg === "--json") parsed.json = true;
      if (arg === "--force") parsed.force = true;
      if (arg === "--no-restart") parsed.noRestart = true;
    } else if (VALUE_FLAGS.has(arg)) {
      const value = rest[i + 1];
      if (value === undefined) throw new UsageError(`${arg} needs a value`);
      if (looksLikeCode(value)) {
        throw new UsageError(
          "a pairing code is read from stdin, never from the command line — the argument was refused (and not echoed)",
        );
      }
      i++;
      if (arg === "--home") parsed.home = value;
      if (arg === "--name") parsed.name = value;
      if (arg === "--advertise-url") parsed.advertiseUrl = value;
      if (arg === "--primary-url") parsed.primaryUrl = value;
      // Repeatable; the .env holds one comma-separated list.
      if (arg === "--projects-roots") {
        parsed.projectsRoots =
          parsed.projectsRoots === undefined ? value : `${parsed.projectsRoots},${value}`;
      }
    } else if (arg.startsWith("-")) {
      const name = arg.split("=", 1)[0]!;
      throw new UsageError(
        /^--[a-z][a-z-]{0,30}$/.test(name) ? `unknown option ${name}` : "unknown option",
      );
    } else {
      parsed.positionals.push(arg);
    }
  }
  return parsed;
}

export async function readFirstLine(stdin: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    if (chunks.some((c) => c.includes(0x0a))) break;
  }
  return (Buffer.concat(chunks).toString("utf8").split(/\r?\n/, 1)[0] ?? "").trim();
}

function jsonLine(io: MainIo, obj: Record<string, unknown>): void {
  io.stdout.write(`${JSON.stringify({ schemaVersion: 1, ...obj })}\n`);
}

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

export async function main(argv: string[], io: MainIo, deps: MainDeps = {}): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    if (err.message) io.stderr.write(`mullion-host: ${err.message}\n`);
    io.stderr.write(USAGE);
    return err.message ? ExitCode.BadArguments : ExitCode.Ok;
  }
  const home = args.home
    ? path.resolve(args.home)
    : deps.home !== undefined
      ? deps.home
      : defaultHome();
  const platform = deps.platform ?? process.platform;

  if (args.command === "status") {
    if (args.positionals.length > 0) return usage(io, "status takes no arguments");
    const { collectStatus, formatStatus } = await import("./status.js");
    const checkLatest =
      deps.status?.checkLatest ?? (await import("./github.js")).latestReleaseCheck(home);
    const status = await collectStatus(home, { ...deps.status, checkLatest, platform });
    io.stdout.write(args.json ? `${JSON.stringify(status)}\n` : formatStatus(status));
    return ExitCode.Ok;
  }

  if (args.command === "pair") return runPairCommand(args, home, io, deps, platform);
  if (args.command === "update") return runUpdateCommand(args, home, io, deps, platform);
  if (args.command === "agent") {
    if (args.positionals[0] !== "configure" || args.positionals.length !== 1) {
      return usage(io, "the agent command is: agent configure [options]");
    }
    if (args.advertiseUrl !== undefined) {
      return usage(io, "agent configure does not take --advertise-url");
    }
    return runConfigureCommand(args, home, io, deps, platform);
  }
  if (args.command === "wrapper") {
    if (args.positionals[0] !== "refresh" || args.positionals.length !== 1) {
      return usage(io, "the wrapper command is: wrapper refresh [--json]");
    }
    return runWrapperRefreshCommand(args, home, io, deps, platform);
  }
  return usage(io, `unknown command ${args.command}`);
}

function usage(io: MainIo, message: string): number {
  io.stderr.write(`mullion-host: ${message}\n${USAGE}`);
  return ExitCode.BadArguments;
}

async function runPairCommand(
  args: ParsedArgs,
  home: string | null,
  io: MainIo,
  deps: MainDeps,
  platform: NodeJS.Platform,
): Promise<number> {
  if (args.positionals.length !== 1) {
    return usage(io, "pair takes exactly one argument, the primary's URL");
  }
  // A failure's detail goes to stderr BARE, as the last line, and no usage
  // text follows it: install.sh reports the last unindented stderr line as
  // "error: pairing failed: <reason>" (issue #3854), so that line must be the
  // reason itself.
  const emit = (step: string, status: StepStatus, detail?: string): void => {
    if (args.json) jsonLine(io, { step, status, ...(detail ? { detail } : {}) });
    else if (!detail) return;
    else if (status === "fail") io.stderr.write(`${detail}\n`);
    else (status === "log" ? io.stderr : io.stdout).write(`==> ${detail}\n`);
  };
  const finish = (exitCode: number, extra: Record<string, unknown> = {}): number => {
    if (args.json)
      jsonLine(io, { step: "done", status: exitCode === 0 ? "ok" : "fail", exitCode, ...extra });
    return exitCode;
  };
  const origin = normalizePrimaryBase(args.positionals[0]!);
  if (origin === null) {
    emit(
      "pair",
      "fail",
      "the primary must be an http(s) URL (scheme://host[:port][/path]) with no credentials, query or fragment",
    );
    return finish(ExitCode.BadArguments);
  }
  if (!isInstalled(home)) {
    emit("pair", "fail", "Mullion is not installed here");
    return finish(ExitCode.NotInstalled);
  }
  const code = await readFirstLine(io.stdin ?? process.stdin);
  const { runPair } = await import("./pair.js");
  const outcome = await runPair(
    loadLayout(home, platform),
    code,
    {
      origin,
      name: args.name,
      advertiseUrl: args.advertiseUrl,
      force: args.force,
      restart: !args.noRestart,
    },
    emit,
    deps.pair,
  );
  return finish(outcome.exitCode, outcome.hostId ? { hostId: outcome.hostId } : {});
}

async function runUpdateCommand(
  args: ParsedArgs,
  home: string | null,
  io: MainIo,
  deps: MainDeps,
  platform: NodeJS.Platform,
): Promise<number> {
  if (args.positionals.length > 0) return usage(io, "update takes no arguments");
  const report = (exitCode: number, fields: Record<string, unknown>): number => {
    if (args.json) {
      jsonLine(io, { status: exitCode === 0 ? "started" : "fail", exitCode, ...fields });
    } else if (exitCode === 0) {
      io.stdout.write(`==> Updating to ${String(fields.version)} (${String(fields.phase)})\n`);
    } else {
      io.stderr.write(`mullion-host: ${String(fields.error)}\n`);
    }
    return exitCode;
  };
  if (!isInstalled(home))
    return report(ExitCode.NotInstalled, { error: "Mullion is not installed here" });
  const layout = loadLayout(home, platform);
  const { runUpdate } = await import("./update.js");
  const github = await import("./github.js");
  const outcome = await runUpdate(layout, {
    checkLatest: deps.update?.checkLatest ?? github.latestReleaseCheck(home),
    releaseByTag: deps.update?.releaseByTag ?? github.releaseByTag(home),
    log: deps.update?.log ?? noopLog,
    ...(deps.update?.spawn ? { spawn: deps.update.spawn } : {}),
  });
  const { exitCode, ...fields } = outcome;
  return report(exitCode, fields);
}

async function runConfigureCommand(
  args: ParsedArgs,
  home: string | null,
  io: MainIo,
  deps: MainDeps,
  platform: NodeJS.Platform,
): Promise<number> {
  const report = (exitCode: number, fields: Record<string, unknown>): number => {
    if (args.json) {
      jsonLine(io, { status: exitCode === 0 ? "ok" : "fail", exitCode, ...fields });
      return exitCode;
    }
    if (typeof fields.error === "string") io.stderr.write(`mullion-host: ${fields.error}\n`);
    const effective = fields.effective as EffectiveConfig | null;
    if (effective) {
      const changed = fields.changed as string[];
      io.stdout.write(
        [
          changed.length > 0 ? `==> Updated ${changed.join(", ")}` : "==> No change",
          ...(fields.restarted ? ["==> Restarted the service"] : []),
          `Primary URL:    ${effective.primaryUrl ?? "(not set)"}`,
          `Name:           ${effective.name ?? "(the hostname)"}`,
          `Projects roots: ${effective.projectsRoots.join(", ") || "(none)"}${
            effective.projectsRootsSource === "override" ? " (set from the primary)" : ""
          }`,
          "",
        ].join("\n"),
      );
    }
    return exitCode;
  };
  if (!isInstalled(home)) {
    return report(ExitCode.NotInstalled, { error: "Mullion is not installed here" });
  }
  const { runConfigure } = await import("./configure.js");
  const outcome = await runConfigure(
    loadLayout(home, platform),
    {
      primaryUrl: args.primaryUrl,
      name: args.name,
      projectsRoots: args.projectsRoots,
      force: args.force,
      restart: !args.noRestart,
    },
    { platform, ...deps.configure },
  );
  const { exitCode, ...fields } = outcome;
  return report(exitCode, fields);
}

async function runWrapperRefreshCommand(
  args: ParsedArgs,
  home: string | null,
  io: MainIo,
  deps: MainDeps,
  platform: NodeJS.Platform,
): Promise<number> {
  const report = (exitCode: number, fields: Record<string, unknown>): number => {
    if (args.json) {
      jsonLine(io, { status: exitCode === 0 ? "ok" : "fail", exitCode, ...fields });
      return exitCode;
    }
    if (typeof fields.error === "string") io.stderr.write(`mullion-host: ${fields.error}\n`);
    if (fields.path) {
      io.stdout.write(
        fields.rebuilt
          ? `==> Replaced the launcher in ${String(fields.path)}. Grant "Mullion Server" Full Disk Access again: System Settings -> Privacy & Security -> Full Disk Access.\n`
          : `==> ${String(fields.path)} is up to date\n`,
      );
    }
    if (fields.restarted) io.stdout.write("==> Restarted the job\n");
    return exitCode;
  };
  const extra = [args.force, args.noRestart, args.name, args.advertiseUrl, args.primaryUrl];
  if ([...extra, args.projectsRoots].some((v) => v !== undefined && v !== false)) {
    return usage(io, "wrapper refresh takes no options other than --json");
  }
  if (platform !== "darwin") {
    return report(ExitCode.BadArguments, { error: "wrapper refresh is macOS-only" });
  }
  if (!isInstalled(home)) {
    return report(ExitCode.NotInstalled, { error: "Mullion is not installed here" });
  }
  const { refreshWrapper } = await import("./wrapper.js");
  const outcome = await refreshWrapper(loadLayout(home, platform), platform, deps.wrapper);
  const { exitCode, ...fields } = outcome;
  return report(exitCode, fields);
}
