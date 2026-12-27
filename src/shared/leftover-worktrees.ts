// Folders left in a project's `.mullion-worktrees/` (#4682): the shapes shared
// by the host that lists and removes them, the primary and the dashboard.

/** `broken`: renamed aside by a task worktree repair. `no-git`: no `.git`
 * entry. `unreadable`: it could not be read, or its `.git` is not a linked
 * worktree of its own. */
export type LeftoverKind = "worktree" | "broken" | "no-git" | "unreadable";

export interface LeftoverFolder {
  name: string;
  /** As the owning host spells it. */
  path: string;
  /** Epoch ms, null when it could not be read. */
  modifiedAt: number | null;
  kind: LeftoverKind;
  /** Only for a worktree; null at a detached HEAD. */
  branch?: string | null;
  /** Only for a worktree: uncommitted changes or conflicts. */
  dirty?: boolean;
}

export type LeftoverRefusal =
  /** These five are lifted by `force`. */
  | "dirty"
  | "conflicts"
  | "detached"
  | "broken"
  | "unreadable"
  /** These are not. */
  | "bad-name"
  | "linked-root"
  | "other-volume"
  | "volume-check-failed"
  | "in-use"
  | "remove-failed";

export type LeftoverRemoveResult = { removed: true } | { removed: false; reason: LeftoverRefusal };

/** Why a host's folders could not be listed or one of them removed. */
export type LeftoverHostStatus = "ok" | "unreachable" | "outdated" | "error";

export interface LeftoverCheckout {
  hostId: string;
  projectId: number;
  projectName: string;
  status: LeftoverHostStatus;
  message?: string;
  folders: LeftoverFolder[];
}

export type LeftoverRemoveResponse =
  | { removed: true }
  | {
      removed: false;
      reason:
        | LeftoverRefusal
        | "owned"
        | "not-found"
        | "host-updating"
        | "unknown-outcome"
        | Exclude<LeftoverHostStatus, "ok">;
    };
