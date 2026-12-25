// #4490 — Undo after a board action. The action sends one token with all of its
// requests, the server records what they changed under it, and the toast's Undo
// asks for that to be put back.
import { api } from "./api/index.js";
import { describeError } from "./lib/describeError.js";
import { useDashboardStore } from "./store/index.js";

/** Not `crypto.randomUUID`: a plain-HTTP LAN page has none. */
export const newUndoToken = (): string =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12).padEnd(10, "0")}`;

async function undo(token: string): Promise<void> {
  const { pushToast, refreshTasks } = useDashboardStore.getState();
  try {
    const { skipped } = await api.undoTaskAction(token);
    await refreshTasks();
    if (skipped > 0) {
      pushToast({
        kind: "info",
        message: `${skipped} ${skipped === 1 ? "task" : "tasks"} could not be restored: changed since.`,
      });
    }
  } catch (err) {
    pushToast({ kind: "error", message: describeError(err) });
  }
}

export function offerUndo(token: string, message: string): void {
  useDashboardStore.getState().pushUndo(message, () => void undo(token));
}
