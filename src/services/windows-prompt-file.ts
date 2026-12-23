// Issue #4258 — on Windows the initial prompt cannot travel inside the
// `bash.exe -lc "<command>"` string: Git Bash cuts that argument off at about
// 8,190 characters, so a long prompt ends mid-quote, bash exits 2, and the
// agent never starts. The prompt goes into a per-session file instead, and the
// command reads it back with `"$(cat …)"`, which bash expands after it has read
// its own command line. (`$(…)` drops trailing newlines; nothing else changes.)

import { writeFileSync } from "node:fs";
import path from "node:path";
import { shellQuote } from "./hook-adapters/shared.js";

/** The longest `-c` string Git Bash runs whole. */
export const GIT_BASH_COMMAND_LIMIT = 8189;
/** The longest command line Windows lets a process be started with. */
export const WINDOWS_COMMAND_LINE_LIMIT = 32767;
// Room in that line for the agent's full executable path, which replaces the
// short name the command spells.
const EXECUTABLE_PATH_RESERVE = 512;

/** Git Bash rewrites an argument starting with `/` into a Windows path, so a
 * prompt such as `/review …` would reach the agent as `C:/Program Files/…`.
 * This exempts arguments starting with that one word (bare, or in agy's
 * `-i=` form); everything else is still converted, here and in the agent's own
 * commands, which inherit the variable. */
function slashPromptExemption(prompt: string | undefined): string {
  const word = /^\/[^\s;]*/.exec(prompt ?? "")?.[0];
  return word ? `MSYS2_ARG_CONV_EXCL=${shellQuote(`${word};-i=${word}`)} ` : "";
}

export function sessionPromptPath(sessionsDir: string, id: string): string {
  return path.join(sessionsDir, `${id}.prompt.txt`);
}

/** The command `buildCommand` composes around an adapter's initial-prompt
 * arguments, with the prompt read from the session's prompt file instead of
 * spelled out. Every adapter quotes its prompt with `shellQuote`, which is what
 * gets swapped. Throws when the result still cannot start, so the session
 * reports why rather than exiting at once. */
export function windowsPromptCommand(opts: {
  sessionsDir: string;
  id: string;
  command: string;
  initialPromptArgs: string | null;
  prompt: string | undefined;
}): string {
  const { command, initialPromptArgs, prompt, sessionsDir, id } = opts;
  let args = initialPromptArgs;
  if (args && prompt) {
    const file = sessionPromptPath(sessionsDir, id);
    writeFileSync(file, prompt, { mode: 0o600 });
    // Git Bash reads `C:/…`; a backslash path would work only by luck.
    const read = `"$(cat ${shellQuote(file.replace(/\\/g, "/"))})"`;
    args = args.replace(shellQuote(prompt), () => read);
  }
  const composed = args ? `${slashPromptExemption(prompt)}${command} ${args}`.trimEnd() : command;
  if (composed.length > GIT_BASH_COMMAND_LIMIT) {
    throw new Error(
      `launch command is ${composed.length} characters; Git Bash on Windows truncates past ` +
        `${GIT_BASH_COMMAND_LIMIT}`,
    );
  }
  if (prompt && initialPromptArgs) {
    // What the agent is started with once bash has expanded the file: every
    // quote and backslash in the prompt can cost an escaping character.
    const expanded =
      composed.length +
      prompt.length +
      (prompt.match(/["\\]/g)?.length ?? 0) +
      EXECUTABLE_PATH_RESERVE;
    if (expanded > WINDOWS_COMMAND_LINE_LIMIT) {
      throw new Error(
        `initial prompt is too long for Windows: the agent's command line would be about ` +
          `${expanded} characters, over the ${WINDOWS_COMMAND_LINE_LIMIT} limit`,
      );
    }
  }
  return composed;
}
