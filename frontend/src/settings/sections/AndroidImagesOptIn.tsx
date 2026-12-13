import type { AndroidImagesStatus, ProbeMeta } from "../../api/index.js";
import { formatBytes } from "../../formatBytes.js";
import { useDashboardStore } from "../../store/index.js";
import { CleanupOptionGroup, CleanupOptionRow, OptInToggle } from "./CleanupOptionRow.js";

const ID = "android-system-images";
const LABEL = "Also remove unused Android system images";

/**
 * Opt-in for the aggressive cleanup to uninstall SDK system images no AVD uses.
 * Shown when the SDK is configured and readable, or when the opt-in is already
 * saved, so a stale one can always be cleared.
 */
export function AndroidImagesOptIn({
  status,
}: {
  status: (AndroidImagesStatus & ProbeMeta) | null;
}) {
  const on = useDashboardStore((s) => s.settings.diskCleanup.optIns.includes(ID));
  if (!status?.available && !on) return null;
  const images = status?.available ? status.images : [];
  return (
    <CleanupOptionGroup title="Android">
      <CleanupOptionRow
        testId="android-images-optin"
        label="Unused system images"
        note={
          status && !status.available
            ? `Nothing will be removed: ${status.error ?? "the SDK can't be read"}`
            : status?.available && images.length === 0
              ? "Every installed system image is used by an AVD."
              : "Removed with sdkmanager; using one of these again means downloading it again. Images an AVD uses are never removed."
        }
        size={status?.available ? formatBytes(status.reclaimableBytes) : "—"}
        control={<OptInToggle id={ID} ariaLabel={LABEL} />}
        detailsLabel={`${String(images.length)} ${images.length === 1 ? "image" : "images"}`}
        details={
          images.length > 0 && (
            <ul className="storage-option-list" data-testid="android-images-list">
              {images.map((image) => (
                <li key={image.packagePath}>
                  <code>{image.packagePath}</code>
                  <span>{formatBytes(image.bytes)}</span>
                </li>
              ))}
            </ul>
          )
        }
      />
    </CleanupOptionGroup>
  );
}
