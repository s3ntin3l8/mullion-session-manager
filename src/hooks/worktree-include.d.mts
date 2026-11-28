// Types for worktree-include.mjs, which stays plain ESM (the WorktreeCreate
// hook imports it from dist/hooks and cannot import TypeScript). Declared here
// so the backend (src/services/worktree-include.ts), the hook and the
// `make wt` script share the one implementation instead of keeping copies.
export const WORKTREE_INCLUDE_FILE: string;

export interface WorktreeIncludeEntry {
  from: string;
  to: string;
  rel: string;
}

export function readWorktreeInclude(root: string): string[];

export function resolveWorktreeIncludeEntry(
  root: string,
  dest: string,
  rel: string,
): WorktreeIncludeEntry | null;

export function copyWorktreeInclude(root: string, dest: string): string[];

export function copyWorktreeIncludeAsync(root: string, dest: string): Promise<string[]>;
