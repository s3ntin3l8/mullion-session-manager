import { ErrorText } from "../../ui/ErrorText.js";
import type { HostUpdateFailureText } from "./updateFailureText.js";

/**
 * Issue #4356 — a failed update, on its own line under the host row so a long
 * reason wraps without pushing the row's controls out of view.
 */
export function HostUpdateFailure({ failure }: { failure: HostUpdateFailureText }) {
  return (
    <div style={{ flexBasis: "100%", minWidth: 0, overflowWrap: "anywhere" }}>
      <ErrorText>
        Update failed: {failure.reason}
        {failure.command && (
          <>
            {" "}
            <code style={{ userSelect: "all" }}>{failure.command}</code>
          </>
        )}
        {failure.note && <> {failure.note}</>}
      </ErrorText>
    </div>
  );
}
