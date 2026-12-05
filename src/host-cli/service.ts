import { execFile } from "node:child_process";

// Issue #2194 — restarting the install's own service, the way deploy/install.sh
// and docs name it: a launchd job on macOS, a systemd --user unit on Linux, a
// per-user scheduled task on Windows. The argument lists carry only the
// service name — never a credential or code.

export type CommandRunner = (
  file: string,
  args: string[],
) => Promise<{ code: number; output: string }>;

const RESTART_TIMEOUT_MS = 30_000;

export const runCommand: CommandRunner = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: RESTART_TIMEOUT_MS, windowsHide: true },
      (err, stdout, stderr) => {
        const output = `${stdout ?? ""}${stderr ?? ""}`.trim();
        if (!err) return resolve({ code: 0, output });
        const code = typeof err.code === "number" ? err.code : 1;
        resolve({ code, output: output || err.message });
      },
    );
  });

// A task name or unit name is interpolated into a PowerShell command line, so
// it is shape-checked first rather than quoted.
const SERVICE_NAME_RE = /^[A-Za-z0-9_.@-]{1,128}$/;

export function restartCommand(
  service: string,
  platform: NodeJS.Platform,
  uid: number | null,
): { file: string; args: string[] } {
  if (!SERVICE_NAME_RE.test(service)) {
    throw new Error(`refusing to restart a service with an unexpected name: ${service}`);
  }
  if (platform === "darwin") {
    if (uid === null) throw new Error("cannot determine this user's uid for launchd");
    return { file: "launchctl", args: ["kickstart", "-k", `gui/${uid}/${service}`] };
  }
  if (platform === "win32") {
    return {
      file: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Stop-ScheduledTask -TaskName '${service}'; Start-ScheduledTask -TaskName '${service}'`,
      ],
    };
  }
  return { file: "systemctl", args: ["--user", "restart", service] };
}

export async function restartService(
  service: string,
  opts: { platform?: NodeJS.Platform; uid?: number | null; run?: CommandRunner } = {},
): Promise<{ ok: true } | { ok: false; message: string }> {
  const platform = opts.platform ?? process.platform;
  const uid =
    opts.uid !== undefined
      ? opts.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : null;
  let cmd: { file: string; args: string[] };
  try {
    cmd = restartCommand(service, platform, uid);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  const result = await (opts.run ?? runCommand)(cmd.file, cmd.args);
  if (result.code === 0) return { ok: true };
  return {
    ok: false,
    message: `${cmd.file} exited ${result.code}${result.output ? `: ${result.output}` : ""}`,
  };
}
