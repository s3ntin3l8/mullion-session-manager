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
    const { skipped, epicsSkipped } = await api.undoTaskAction(token);
    await refreshTasks();
    const left = [
      skipped > 0 && `${skipped} ${skipped === 1 ? "task" : "tasks"}`,
      epicsSkipped > 0 && "the epic's Do next mark",
    ].filter(Boolean);
    if (left.length > 0) {
      const text = `${left.join(" and ")} could not be restored: changed since.`;
      pushToast({ kind: "info", message: text[0].toUpperCase() + text.slice(1) });
    }
  } catch (err) {
    pushToast({ kind: "error", message: describeError(err) });
  }
}

export function offerUndo(token: string, message: string): void {
  useDashboardStore.getState().pushUndo(message, () => void undo(token));
}
