import { execFileSync } from "node:child_process";
import { existsSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

// Windows cannot run the extensionless `gh` wrapper outside Git Bash: PowerShell
// finds it first and asks which app should open it (issue #4680). So a `gh.exe`
// is built beside it from src/hooks/windows/gh-launcher.cs, on the host that
// runs the session — releases are assembled on Linux, and no binary is
// committed. Every Windows ships the C# compiler this uses.

/** Where the .NET Framework's compiler lives, the native one first. */
export function cscCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const root = path.join(env.SystemRoot || "C:\\Windows", "Microsoft.NET");
  return ["Framework64", "FrameworkArm64", "Framework"].map((framework) =>
    path.join(root, framework, "v4.0.30319", "csc.exe"),
  );
}

function compileWithCsc(source: string, out: string): void {
  const csc = cscCandidates().find((candidate) => existsSync(candidate));
  if (!csc) throw new Error("no .NET Framework C# compiler (csc.exe) on this host");
  execFileSync(csc, ["/nologo", "/target:exe", "/optimize+", `/out:${out}`, source], {
    stdio: "pipe",
    timeout: 60_000,
    windowsHide: true,
  });
}

/** The fallback when no gh.exe can be built: still a file Windows can run, so
 * no dialog, and never the real `gh` without Mullion's rules. */
const UNAVAILABLE_CMD = [
  "@echo off",
  "echo mullion: the gh launcher could not be built on this host, see the Mullion server log. Run gh from Git Bash. 1>&2",
  "exit /b 1",
  "",
].join("\r\n");

/** Builds `<binDir>/gh.exe` when it is missing or older than its source. */
export function ensureWindowsGhLauncher(
  binDir: string,
  compile: (source: string, out: string) => void = compileWithCsc,
): void {
  const source = path.join(binDir, "..", "windows", "gh-launcher.cs");
  const exe = path.join(binDir, "gh.exe");
  const fallback = path.join(binDir, "gh.cmd");
  const temp = path.join(binDir, `gh.${process.pid}.tmp.exe`);
  try {
    if (existsSync(exe) && statSync(exe).mtimeMs >= statSync(source).mtimeMs) return;
    compile(source, temp);
    renameSync(temp, exe);
    rmSync(fallback, { force: true });
  } catch (err) {
    console.warn("[windows-gh-launcher] failed to build gh.exe:", err);
    try {
      rmSync(temp, { force: true });
      // An older gh.exe (a running one cannot be replaced) still works.
      if (!existsSync(exe)) writeFileSync(fallback, UNAVAILABLE_CMD);
    } catch (writeErr) {
      console.warn("[windows-gh-launcher] failed to write the fallback:", writeErr);
    }
  }
}
