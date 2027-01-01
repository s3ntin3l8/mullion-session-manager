// Runs the install or update command of an agent CLI (#4994) for cli-change.ts.

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { CLI_CHANGE_TIMEOUT_MS } from "./remote-host-budgets.js";
import { buildSessionEnv } from "./session-env.js";
import { sessionShellOrNull } from "./session-shell.js";
import { killRecipeTree } from "./setup-recipe.js";
import { sanitizeDiagnosticText } from "./task-failure-diagnostics.js";

const OUTPUT_TAIL_CHARS = 8_000;
const REASON_MAX_CHARS = 400;
const OUTPUT_GRACE_MS = 1_000;

/** The lines of a command's output that say what went wrong, without secrets. */
export function failureReason(output: string, code: number | null): string {
  const lines = sanitizeDiagnosticText(output)
    .replace(/:\/\/[^/\s@]+@/g, "://")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const errors = lines.filter((line) =>
    /\berr(or)?\b|not found|denied|fatal|failed|cannot|halt/i.test(line),
  );
  const said = (errors.length > 0 ? errors.slice(0, 4) : lines.slice(-3)).join(" ");
  const ended = code === null ? "The command was stopped" : `The command ended with code ${code}`;
  return `${ended}${said ? `: ${said}` : ""}`.slice(0, REASON_MAX_CHARS);
}

/** Runs `command` in the login shell a session gets; null when it ended well.
 * Without a terminal, so nothing can wait for a password. */
export function runCliCommand(
  command: string,
  timeoutMs = CLI_CHANGE_TIMEOUT_MS,
): Promise<string | null> {
  const shell = sessionShellOrNull();
  if (shell === null) return Promise.resolve("This host has no shell to run the command in");
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(shell, ["-lc", command], {
      cwd: homedir(),
      env: buildSessionEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so that the time limit ends npm's children too.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      killRecipeTree(child);
      resolve(`The command was stopped after ${Math.round(timeoutMs / 60_000)} minutes`);
    }, timeoutMs);
    const end = (reason: string | null) => {
      clearTimeout(timer);
      resolve(reason);
    };
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (text: string) => {
        output = (output + text).slice(-OUTPUT_TAIL_CHARS);
      });
    }
    child.on("error", () => end("The command could not be started"));
    const ended = (code: number | null) => end(code === 0 ? null : failureReason(output, code));
    child.on("close", ended);
    // A server the command started can keep the output open for good.
    child.on("exit", (code) => setTimeout(ended, OUTPUT_GRACE_MS, code));
  });
}
