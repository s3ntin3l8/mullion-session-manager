import { usePhoneBackStack } from "../hooks/usePhoneBackStack.js";
import { cancelClosePanel, confirmClosePanel, usePendingClose } from "../lib/fileDrafts.js";
import { Modal } from "./Modal.js";
import { Button } from "./sidebar/Button.js";
import { ThemedPortal } from "./ThemedPortal.js";

// Asked before closing a file pane that holds unsaved edits (requestClosePanel).
// Not window.confirm(), which blocks the whole tab.
export function DiscardDraftDialog() {
  const pending = usePendingClose();
  usePhoneBackStack(pending !== null, cancelClosePanel);
  if (!pending) return null;
  return (
    <ThemedPortal>
      <Modal
        title="Discard unsaved changes?"
        onClose={cancelClosePanel}
        footer={
          <>
            <Button size="sm" onClick={cancelClosePanel}>
              Cancel
            </Button>
            <Button size="sm" variant="danger" onClick={confirmClosePanel}>
              Discard
            </Button>
          </>
        }
      >
        This file has edits that are not saved. Closing the pane discards them.
      </Modal>
    </ThemedPortal>
  );
}
