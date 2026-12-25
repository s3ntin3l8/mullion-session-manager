// Runs a batch for the action bar: progress, stopping, the summary, and the
// one prerequisites question of a batch claim.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Task, TaskPrerequisite, TaskPrerequisiteList } from "../api/index.js";
import { worthAsking } from "../claimPrerequisites.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";
import {
  claimSequence,
  claimSteps,
  loadPrerequisites,
  noteRequeueRisk,
  runMove,
  runPerTask,
  runSteps,
} from "./taskBatch.js";
import type { BatchControls, BatchRequest, BatchResult } from "./taskBatch.js";
import { newUndoToken, offerUndo } from "../undoAction.js";
import type { TaskSelection } from "./useTaskSelection.js";

export type BatchJob =
  | BatchRequest
  // The queue move takes every selected task; the server refuses the rest.
  | { kind: "claim" }
  | { kind: "bottom" };

// The per-task jobs that can be undone, and what their toast says happened.
const UNDOABLE: Partial<Record<BatchJob["kind"], string>> = {
  doNext: "to Do next",
  backlog: "to Backlog",
  ready: "to Ready",
};

function offerBatchUndo(token: string, outcome: BatchResult, to: string): void {
  if (outcome.done === 0) return;
  offerUndo(token, `Moved ${outcome.done} ${outcome.done === 1 ? "task" : "tasks"} ${to}`);
}

export interface BatchProgress {
  label: string;
  finished: number;
  total: number;
  stopping: boolean;
}

export function useTaskBatch(selection: TaskSelection, shown: ReadonlySet<number>) {
  const [progress, setProgress] = useState<BatchProgress | null>(null);
  const [result, setResult] = useState<BatchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stop = useRef(false);
  // The board can be left mid-run. Nothing must go on unseen, with no Stop and
  // filters nobody checks: the run ends, and a notice says how far it got.
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      stop.current = true;
    };
  }, []);
  // Read while the batch runs, when the filters may change under it.
  const shownRef = useRef(shown);
  useLayoutEffect(() => {
    shownRef.current = shown;
  }, [shown]);

  const run = async (
    label: string,
    job: BatchJob,
    targets: Task[],
    selected: Task[],
  ): Promise<void> => {
    stop.current = false;
    setResult(null);
    setError(null);
    selection.setLocked(true);
    setProgress({ label, finished: 0, total: targets.length, stopping: false });
    const controls: BatchControls = {
      stopped: () => stop.current,
      hidden: (id) => (shownRef.current.has(id) ? null : "No longer shown by the filters"),
      onProgress: (finished, total) =>
        setProgress({ label, finished, total, stopping: stop.current }),
    };
    try {
      const all = useDashboardStore.getState().tasks;
      let outcome: BatchResult;
      if (job.kind === "claim") {
        const ticked = await askPrerequisites(targets);
        if (ticked === null) return;
        const sequence = claimSequence(targets, ticked.chosen, ticked.entries);
        outcome = await runSteps(claimSteps(sequence, all, controls), 1, controls);
      } else if (job.kind === "bottom") {
        const token = newUndoToken();
        outcome = await runMove(selected, controls, token);
        offerBatchUndo(token, outcome, "to the bottom of the queue");
      } else {
        const moved = UNDOABLE[job.kind];
        const token = moved === undefined ? undefined : newUndoToken();
        outcome = await runPerTask(job, targets, all, controls, token);
        if (token !== undefined) offerBatchUndo(token, outcome, moved!);
        if (job.kind === "unclaim" && outcome.done > 0) noteRequeueRisk(targets);
      }
      setResult(outcome);
      // What failed or never ran stays selected, ready for another try; so does
      // a claim skipped for its prerequisite.
      const retry = new Set([
        ...outcome.failed.map((f) => f.taskId),
        ...outcome.notAttempted,
        ...(job.kind === "claim" ? outcome.skipped.map((s) => s.taskId) : []),
      ]);
      selection.replace(selected.map((t) => t.id).filter((id) => retry.has(id)));
      if (left.current) {
        useDashboardStore.getState().pushToast({
          kind: "info",
          message: `${label} stopped when you left the board: ${outcome.done} done, ${outcome.skipped.length} skipped, ${outcome.failed.length} failed.`,
        });
      }
      const store = useDashboardStore.getState();
      void Promise.all([store.refreshTasks(), store.refreshSessions()]).catch(() => {});
    } catch (err) {
      setError(describeError(err));
    } finally {
      setProgress(null);
      selection.setLocked(false);
    }
  };

  return {
    progress,
    result,
    error,
    run,
    requestStop: () => {
      stop.current = true;
      setProgress((p) => (p ? { ...p, stopping: true } : p));
    },
    dismiss: () => {
      setResult(null);
      setError(null);
    },
  };
}

/** Null when the human cancelled the claim. */
async function askPrerequisites(
  targets: readonly Task[],
): Promise<{ chosen: TaskPrerequisite[]; entries: TaskPrerequisite[] } | null> {
  const none = { chosen: [], entries: [] };
  if (!targets.some((t) => t.blockedState === "blocked" || t.blockedState === "unresolved")) {
    return none;
  }
  let list: TaskPrerequisiteList | null = null;
  let loadError: string | null = null;
  try {
    const loaded = await loadPrerequisites(targets.map((t) => t.id));
    list = {
      prerequisites: loaded.entries,
      truncated: loaded.truncated,
      blockersUnknown: loaded.blockersUnknown,
    };
  } catch (err) {
    loadError = describeError(err);
  }
  if (list && !worthAsking(list)) return { chosen: [], entries: list.prerequisites };
  const ids = await useDashboardStore
    .getState()
    .askBatchPrerequisites(targets.length, list, loadError);
  if (ids === null) return null;
  const entries = list?.prerequisites ?? [];
  return { chosen: entries.filter((p) => p.taskId !== null && ids.includes(p.taskId)), entries };
}
