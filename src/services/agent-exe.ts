import fs from "node:fs";
import path from "node:path";

/**
 * On macOS the launchd job runs the "Mullion Server.app" launcher
 * (deploy/macos/launcher.c), which starts the real node as a child and exports
 * the path it chose as MULLION_TOOL_NODE: the unresolved one (Homebrew's
 * /opt/homebrew/bin/node symlink), which keeps working after `brew upgrade` and
 * `brew cleanup`, where this process's own execPath (a versioned Cellar path)
 * does not. It wins when it names an existing file.
 *
 * On Windows the agent runs as mullion-agent.exe, a windowless, branded copy of
 * Node that deploy/windows/register-task.ps1 makes, with the Node it was made
 * from recorded beside it (mullion-agent.exe.json). This is that Node: the one
 * to hand to tooling that wants a plain console `node` (the update script,
 * `register-task.ps1 -NodePath`, the `mullion` command-line wrapper). Anything
 * else, including a Node that is not the copy, is returned as it is.
 */
export function toolNodePath(execPath: string = process.execPath): string {
  const launcherNode = process.env.MULLION_TOOL_NODE;
  if (launcherNode && isFile(launcherNode)) return launcherNode;
  if (path.win32.basename(execPath).toLowerCase() !== "mullion-agent.exe") return execPath;
  try {
    const stamp = JSON.parse(fs.readFileSync(`${execPath}.json`, "utf8")) as { source?: unknown };
    if (typeof stamp.source === "string" && fs.existsSync(stamp.source)) return stamp.source;
  } catch {
    // No (or an unreadable) stamp: fall through to the sibling Node below.
  }
  // The bootstrap's private Node sits next to the copy (runtime/node); the
  // same rule as toolNodeDir in scripts/windows-launcher.mjs.
  const sibling = path.join(path.dirname(execPath), "node", "node.exe");
  if (fs.existsSync(sibling)) return sibling;
  return execPath;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
