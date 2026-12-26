import { useDashboardStore } from "../store/index.js";
import { checkoutKey } from "../lib/checkoutSharing.js";

/**
 * The key of the checkout a diff belongs to (lib/checkoutSharing.ts): that
 * session's, the project's on `hostId`, or the project's default when both are
 * null/undefined.
 * Null when the project or session is not in the store, so a surface that
 * cannot say which checkout it shows offers no comments rather than guessing.
 */
export function useCheckoutKey(
  projectId: number | undefined,
  sessionId: number | null | undefined,
  hostId?: string,
): string | null {
  return useDashboardStore((s) => {
    const project =
      projectId === undefined ? undefined : s.projects.find((p) => p.id === projectId);
    if (!project) return null;
    if (sessionId == null) {
      if (hostId === undefined || hostId === project.hostId) return checkoutKey(null, project);
      const cwd = project.hostCwds?.[hostId];
      return cwd ? checkoutKey(null, { id: project.id, cwd, hostId }) : null;
    }
    const session = s.sessions.find((x) => x.id === sessionId);
    return session ? checkoutKey(session, project) : null;
  });
}
