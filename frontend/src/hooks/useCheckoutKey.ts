import { useDashboardStore } from "../store/index.js";
import { checkoutKey } from "../lib/checkoutSharing.js";

/**
 * The key of the checkout a diff belongs to (lib/checkoutSharing.ts): that
 * session's, or the project's default when `sessionId` is null/undefined.
 * Null when the project or session is not in the store, so a surface that
 * cannot say which checkout it shows offers no comments rather than guessing.
 */
export function useCheckoutKey(
  projectId: number | undefined,
  sessionId: number | null | undefined,
): string | null {
  return useDashboardStore((s) => {
    const project =
      projectId === undefined ? undefined : s.projects.find((p) => p.id === projectId);
    if (!project) return null;
    if (sessionId == null) return checkoutKey(null, project);
    const session = s.sessions.find((x) => x.id === sessionId);
    return session ? checkoutKey(session, project) : null;
  });
}
