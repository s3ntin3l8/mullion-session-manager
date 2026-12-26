import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/index.js";
import { targetParam, type CheckoutTarget } from "../api/target.js";
import type { CloneHealth, GitBranchesResult, RepairOutcome, RepairPlan } from "../api/types.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";

export type BranchDataState =
  | { kind: "loading" }
  /** Durably nothing to show: not a repo, or a host that answers 204. */
  | { kind: "none" }
  /** A request failure. On a remote project that is the host being unreachable. */
  | { kind: "error"; message: string }
  | { kind: "ready"; data: GitBranchesResult };

/**
 * Branches (with the merge-state enrichment) and worktrees for the Source
 * Control view's chosen checkout. A failed read is reported, never rendered as
 * an empty list, and an answer for another checkout is never shown.
 */
export function useBranchData(
  projectId: number,
  target?: CheckoutTarget,
  enabled = true,
): BranchDataState & { reload: () => void } {
  const refreshTrigger = useDashboardStore((s) => s.gitRefreshTrigger);
  const [tick, setTick] = useState(0);
  const [result, setResult] = useState<{ key: string; state: BranchDataState } | null>(null);
  const key = `${projectId}:${targetParam(target)}`;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    api
      .getProjectGitBranches(projectId, true, target)
      .then((r) => {
        if (!cancelled) {
          setResult({ key, state: r ? { kind: "ready", data: r } : { kind: "none" } });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setResult({
            key,
            state: { kind: "error", message: describeError(err, "Could not load branches.") },
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, target, key, enabled, refreshTrigger, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const state: BranchDataState = result?.key === key ? result.state : { kind: "loading" };
  return { ...state, reload };
}

/** What a mutation needs to do afterwards: re-read refs everywhere. */
export function refreshGitEverywhere(projectId: number): void {
  void useDashboardStore.getState().refreshGitRefs([projectId]);
  useDashboardStore.getState().bumpGitRefreshTrigger();
}

interface HealthFields {
  checking: boolean;
  health: CloneHealth | null;
  healthError: string | null;
  repairPlan: RepairPlan | null;
  repairOutcome: RepairOutcome | null;
  repairError: string | null;
  repairing: boolean;
}

const EMPTY_HEALTH: HealthFields = {
  checking: false,
  health: null,
  healthError: null,
  repairPlan: null,
  repairOutcome: null,
  repairError: null,
  repairing: false,
};

export interface CloneHealthState {
  checking: boolean;
  health: CloneHealth | null;
  healthError: string | null;
  repairPlan: RepairPlan | null;
  repairOutcome: RepairOutcome | null;
  repairError: string | null;
  repairing: boolean;
  /** One line: what the repair WOULD do. */
  planText: string;
  /** One line: what the repair DID. */
  outcomeText: string;
  check: () => Promise<void>;
  repair: () => Promise<void>;
}

/**
 * The clone health check and the confirmed repair, ported from Source Control
 * (#1851, #1896). The check is read-only; the plan is read on a damaged
 * result so the user sees what the repair would do BEFORE arming it.
 */
export function useCloneHealth(
  projectId: number,
  onRepaired: () => void,
  target?: CheckoutTarget,
): CloneHealthState {
  const checkProjectGitHealth = useDashboardStore((s) => s.checkProjectGitHealth);
  const planProjectGitRepair = useDashboardStore((s) => s.planProjectGitRepair);
  const repairProjectGitRepair = useDashboardStore((s) => s.repairProjectGitRepair);
  // Tagged with the checkout it was produced for: a check or repair started on
  // one settles later, and must not paint its verdict on another.
  const key = `${projectId}:${targetParam(target)}`;
  const [state, setState] = useState<HealthFields & { key: string }>({ key, ...EMPTY_HEALTH });
  const { checking, health, healthError, repairPlan, repairOutcome, repairError, repairing } =
    state.key === key ? state : EMPTY_HEALTH;

  // The checkout on screen NOW. A write for any other one is dropped, never
  // adopted: adopting would replace the current verdict with a stale one.
  const currentRef = useRef(key);
  useEffect(() => {
    currentRef.current = key;
  }, [key]);

  const patch = useCallback((forKey: string, fields: Partial<HealthFields>) => {
    if (forKey !== currentRef.current) return;
    setState((prev) => ({
      ...(prev.key === forKey ? prev : { key: forKey, ...EMPTY_HEALTH }),
      ...fields,
    }));
  }, []);

  const check = useCallback(async () => {
    patch(key, { ...EMPTY_HEALTH, checking: true });
    try {
      const result = await checkProjectGitHealth(projectId, target);
      patch(key, { health: result });
      if (!result.healthy && result.gitDir !== null && !result.timedOut) {
        try {
          patch(key, { repairPlan: await planProjectGitRepair(projectId, target) });
        } catch (err) {
          patch(key, {
            repairError: describeError(err, "the repair plan could not be computed"),
          });
        }
      }
    } catch (err) {
      patch(key, { healthError: describeError(err, "the health check failed") });
    } finally {
      patch(key, { checking: false });
    }
  }, [projectId, key, target, checkProjectGitHealth, planProjectGitRepair, patch]);

  const repair = useCallback(async () => {
    patch(key, { repairing: true, repairError: null });
    try {
      const outcome = await repairProjectGitRepair(projectId, target);
      // The outcome replaces the pre-repair banner.
      patch(key, { repairOutcome: outcome, repairPlan: null, health: null });
      onRepaired();
    } catch (err) {
      patch(key, { repairError: describeError(err, "the repair failed") });
    } finally {
      patch(key, { repairing: false });
    }
  }, [projectId, key, target, repairProjectGitRepair, onRepaired, patch]);

  const planText = useMemo(() => {
    if (!repairPlan) return "";
    const parts: string[] = [];
    parts.push(
      repairPlan.actionable
        ? `quarantine ${repairPlan.quarantine.length} damaged object(s)`
        : "quarantine nothing — there is no damaged object to move aside, so the fetch is what helps this clone",
    );
    if (repairPlan.willFetch) parts.push("fetch from origin");
    if (repairPlan.indexesToRebuild.length > 0) {
      parts.push(`rebuild ${repairPlan.indexesToRebuild.length} index(es)`);
    }
    if (repairPlan.indexesToSkip.length > 0) {
      parts.push(
        `leave ${repairPlan.indexesToSkip.length} index(es) alone (the staged content is not in the working tree)`,
      );
    }
    return parts.join(", ");
  }, [repairPlan]);

  const outcomeText = useMemo(() => {
    if (!repairOutcome) return "";
    const parts: string[] = [];
    if (repairOutcome.quarantined.length > 0) {
      parts.push(
        `${repairOutcome.quarantined.length} damaged object(s) moved into ${repairOutcome.quarantine}`,
      );
    }
    if (repairOutcome.refsRestored) parts.push("refs restored from origin");
    if (repairOutcome.indexesRebuilt.length > 0) {
      parts.push(`${repairOutcome.indexesRebuilt.length} index(es) rebuilt`);
    }
    if (repairOutcome.recovered.length > 0) {
      parts.push(`${repairOutcome.recovered.length} object(s) read fine again`);
    }
    if (repairOutcome.unrecovered.length > 0) {
      parts.push(
        `${repairOutcome.unrecovered.length} object(s) could not be recovered — restore them from the remote`,
      );
    }
    return parts.join("; ");
  }, [repairOutcome]);

  return {
    checking,
    health,
    healthError,
    repairPlan,
    repairOutcome,
    repairError,
    repairing,
    planText,
    outcomeText,
    check,
    repair,
  };
}

/** Clone-health dot for the header: unknown until a check has run. */
export function healthDot(h: CloneHealthState): "success" | "warn" | "danger" | undefined {
  if (h.healthError) return "warn";
  if (h.repairOutcome) return h.repairOutcome.whole ? "success" : "danger";
  if (!h.health) return undefined;
  if (h.health.healthy) return "success";
  if (h.health.gitDir === null || h.health.timedOut) return "warn";
  return "danger";
}
