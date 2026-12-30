// What the slots panel says about a host's cores for tasks (#4349): the
// resource manager's decision as the host reports it. Pure and React-free.
import type { Task } from "../api/index.js";
import type { HostResources } from "../../../src/shared/types.js";

/** One decimal at most: "14.2", "25". */
function amount(value: number): string {
  return String(Math.round(value * 10) / 10);
}

function counted(value: number, word: string): string {
  return `${amount(value)} ${word}${amount(value) === "1" ? "" : "s"}`;
}

/**
 * "Tasks use 14.2 of 25 cores (19 guaranteed, 6 borrowed)". The parentheses
 * only while something is borrowed; "may use" where no session has a reading.
 */
export function coresText(resources: HostResources): string {
  const { coresForAll, guaranteedCores } = resources;
  const readings = Object.values(resources.sessions)
    .map((s) => s.busyCores)
    .filter((busy) => busy !== null);
  const total = counted(coresForAll, "core");
  const use =
    readings.length === 0
      ? `Tasks may use ${total}`
      : `Tasks use ${amount(readings.reduce((sum, busy) => sum + busy, 0))} of ${total}`;
  const borrowed = coresForAll - guaranteedCores;
  // Also off when the amount would read "0".
  if (!(Math.round(borrowed * 10) > 0)) return use;
  return `${use} (${amount(guaranteedCores)} guaranteed, ${amount(borrowed)} borrowed)`;
}

/**
 * "9.8 of 16 cores · 16 test workers" per task id, "waiting" for one that is
 * not working. A task whose session the host does not report has no entry, nor
 * does a waiting orchestrator: the panel says that in its own words.
 */
export function taskShareTexts(
  resources: HostResources,
  tasks: readonly Task[],
): Map<number, string> {
  const texts = new Map<number, string>();
  for (const task of tasks) {
    const session =
      task.sessionId === null ? undefined : resources.sessions[String(task.sessionId)];
    if (!session) continue;
    if (!session.working) {
      if (!(task.featureMode && task.featureWorkerIdle)) texts.set(task.id, "waiting");
      continue;
    }
    const cores =
      session.busyCores === null
        ? `share ${counted(session.share, "core")}`
        : `${amount(session.busyCores)} of ${counted(session.share, "core")}`;
    texts.set(task.id, `${cores} · ${counted(session.workers, "test worker")}`);
  }
  return texts;
}
