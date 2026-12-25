import type { StateCreator } from "zustand";
import { api } from "../../api/index.js";
import { setGlobalRateLimitMax } from "../../api/client.js";
import { connectTasksStream } from "../../tasksClient.js";
import { watchSettings } from "../settingsSync.js";
import { resolveTaskMaster } from "../../taskConfig.js";
import { describeError } from "../../lib/describeError.js";
import { askAboutPrerequisites, askPrompt } from "../../claimPrerequisites.js";
import type { DashboardState, TasksSlice } from "../types.js";

// Dedups overlapping refreshTasks() calls (same shape as
// gitStatusesRefreshInFlight in slices/git.ts). taskMasterEnv (the six
// deploy-time MULLION_TASK_* values) IS server-restart-only, so it's
// fetched via GET /api/server-info once and cached in state rather than on
// every refreshTasks tick. taskMasterEnabled itself, however, is no longer
// restart-only as of the Task Master Settings UI follow-up — it's derived
// fresh from settings.taskMaster (which can change at any time via
// updateSettings) combined with this cached env, recomputed in slices/ui.ts's
// applySettings rather than only here. A failed first env fetch just
// retries on the next call (taskMasterEnvLoaded stays false).
// clearTaskMasterEnvCacheForTests below resets it between test cases — same
// precedent as agent-detect.ts's clearAgentsCacheForTests.
let tasksRefreshInFlight: Promise<void> | null = null;
// Independent review, PR #477 — a plain "return the in-flight promise"
// dedup (refreshGitStatuses's own shape) is wrong for refreshTasks
// specifically: every task mutation (createTask/updateTask/...) calls
// refreshTasks() *after* its own write lands, precisely to pick that write
// up. If a refresh was already in flight when the mutation's PATCH/POST
// resolved, that in-flight GET was very likely issued *before* the write —
// deduping onto it silently drops the mutation's own result, visible for
// up to a full TASKS_REFRESH_EVERY_N_TICKS tick (~60s). Set when a call
// arrives while one is already running; the running call's own loop
// re-fetches once more before resolving, so every caller's returned
// promise reflects state at least as fresh as when IT was called.
let tasksRefreshQueued = false;
let taskMasterEnvLoaded = false;

export function clearTaskMasterEnvCacheForTests(): void {
  taskMasterEnvLoaded = false;
}

export const createTasksSlice: StateCreator<DashboardState, [], [], TasksSlice> = (set, get) => {
  // #488 — debounces a burst of task-transition events (e.g. several tasks
  // reconciling on the same reconciler tick) into a single refreshTasks()
  // call, rather than one refetch per event.
  let tasksEventRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const TASKS_EVENT_REFRESH_DEBOUNCE_MS = 250;

  return {
    tasks: [],
    taskMasterEnabled: false,
    taskMasterEnv: null,
    tasksLoaded: false,
    tasksError: null,

    // Phase 6 Task Master (6.5/#218) — hardened to refreshGitStatuses's own
    // pattern (in-flight dedup, swallow-and-keep-prior-state on failure).
    // Unlike the Phase 2.5 thin slice, GET /api/tasks is always fetched —
    // 6.9's local board works regardless of taskMasterEnabled — and
    // server-info's taskMasterEnv is only fetched once per page load (see
    // taskMasterEnvLoaded's own doc comment above) rather than on every
    // tick, since it's genuinely restart-only. taskMasterEnabled itself is
    // NOT restart-only anymore (Settings UI follow-up) — it's recomputed
    // here against the settings already in state, and independently
    // recomputed by slices/ui.ts's applySettings whenever settings change.
    refreshTasks: () => {
      if (tasksRefreshInFlight) {
        // See tasksRefreshQueued's own doc comment above — this makes the
        // running call loop once more instead of just deduping onto a fetch
        // that may already be stale relative to this call.
        tasksRefreshQueued = true;
        return tasksRefreshInFlight;
      }

      const fetchOnce = async () => {
        if (!taskMasterEnvLoaded) {
          try {
            const info = await api.getServerInfo();
            set({
              taskMasterEnv: info.taskMasterEnv,
              taskMasterEnabled: resolveTaskMaster(get().settings.taskMaster, info.taskMasterEnv)
                .enabled,
            });
            // Issue #1006 — this is the one page-load call site that
            // already fetches server-info, so it doubles as the place the
            // client's global 429 gate learns the app-wide rate-limit
            // ceiling it needs to recognize a global-bucket 429.
            setGlobalRateLimitMax(info.rateLimit.max);
            taskMasterEnvLoaded = true;
          } catch (err) {
            console.warn("[tasks] failed to load taskMasterEnv", err);
          }
        }
        try {
          const tasks = await api.listTasks();
          set({ tasks, tasksLoaded: true, tasksError: null });
        } catch (err) {
          console.warn("[tasks] refreshTasks failed", err);
          // Swallow — keep the last-known-good list rather than blanking it
          // to [] on a transient failure (same posture as refreshGitStatuses).
          // tasksLoaded still flips to true here, on the FIRST ATTEMPT
          // rather than the first success — deliberately different from
          // sessionsLoaded above, which only flips on success. Gating
          // UnifiedBoard.tsx's "No tasks yet." empty state on this flag
          // means a dead backend has to fall through to that empty state
          // (same as an empty task list would) rather than being stuck on a
          // permanent loading skeleton with no success and no error ever
          // reaching the UI.
          //
          // The failure itself IS recorded, though — before this, a failed
          // fetch rendered as "No tasks yet." and invited the user to
          // create a task, which is actively misleading when the real
          // cause is that the list could not be loaded (audit finding 15).
          // UnifiedBoard.tsx reads this to say what actually happened.
          set({
            tasksLoaded: true,
            tasksError: describeError(err, "Could not load tasks."),
          });
        }
      };

      const run = async () => {
        do {
          tasksRefreshQueued = false;
          await fetchOnce();
        } while (tasksRefreshQueued);
      };

      tasksRefreshInFlight = run().finally(() => {
        tasksRefreshInFlight = null;
      });
      return tasksRefreshInFlight;
    },

    createTask: async (projectId, title, body, opts) => {
      const task = await api.createTask(projectId, title, body, opts);
      void get().refreshTasks();
      return task;
    },

    updateTask: async (id, patch, undo) => {
      const task = await (undo ? api.updateTask(id, patch, undo) : api.updateTask(id, patch));
      void get().refreshTasks();
      return task;
    },

    deleteTask: async (id, opts) => {
      const result = await api.deleteTask(id, opts);
      void get().refreshTasks();
      // The task is gone, but part of an Abandon's cleanup may or may not have
      // run: say so where it will be seen after the panel closes.
      if (result?.outcomeUnknown?.length) {
        get().pushToast({ message: result.message, kind: "error" });
      }
    },

    archiveTask: async (id) => {
      const task = await api.archiveTask(id);
      void get().refreshTasks();
      return task;
    },

    unarchiveTask: async (id) => {
      const task = await api.unarchiveTask(id);
      void get().refreshTasks();
      return task;
    },

    clearDoneTasks: async (opts) => {
      const result = await api.clearDoneTasks(opts);
      void get().refreshTasks();
      return result;
    },

    claimPrompt: null,

    askBatchPrerequisites: (count, list, loadError) =>
      askPrompt({ get, set }, { task: null, batch: count, list, loadError }),

    claimTask: async (id, opts) => {
      // #4218 — a blocked task asks about its prerequisites first. Every claim
      // comes through here, so no entry point can skip the question.
      let prerequisiteTaskIds: number[] = [];
      const ready = get().tasks.find((t) => t.id === id && t.status === "ready");
      if (ready?.blockedState === "blocked" || ready?.blockedState === "unresolved") {
        const answer = await askAboutPrerequisites({ get, set }, ready);
        if (answer === null) return null;
        prerequisiteTaskIds = answer;
      }
      const task = await api
        .claimTask(id, prerequisiteTaskIds.length ? { ...opts, prerequisiteTaskIds } : opts)
        .catch((err: unknown) => {
          // Some prerequisites may be queued already.
          if (prerequisiteTaskIds.length) void get().refreshTasks();
          throw err;
        });
      // Task-claim queueing (rate-limit-storm fix) — claim now only queues;
      // no session exists yet to open, so refreshSessions() here is a no-op
      // in the common case (kept anyway — harmless, and covers the rare
      // case dispatch already ran by the time this response lands). Still
      // best-effort (Hermes review, PR #281 — same reasoning as before): a
      // transient refresh failure must not surface as "claim failed" when
      // the queue write already succeeded.
      void Promise.all([get().refreshSessions(), get().refreshTasks()]).catch(() => {});
      if (task.queueNotice) get().pushToast({ kind: "info", message: task.queueNotice });
      return task;
    },

    placeTask: async (id, target, undo) => {
      const { notice } = await (undo ? api.placeTask(id, target, undo) : api.placeTask(id, target));
      await get().refreshTasks();
      return notice;
    },
    setDoNext: async (id, on, undo) => {
      if (!on) await api.removeDoNext(id);
      else await (undo ? api.markDoNext(id, undo) : api.markDoNext(id));
      await get().refreshTasks();
    },
    unclaimTask: async (id, undo) => {
      const task = await (undo ? api.unclaimTask(id, undo) : api.unclaimTask(id));
      void get().refreshTasks();
      // Said here so the drag and both buttons all say it.
      const { taskMasterEnabled, settings, projects, pushToast } = get();
      const projectOff = projects.find((p) => p.id === task.projectId)?.autoClaim === false;
      if (taskMasterEnabled && settings.taskMaster?.autoClaimPaused !== true && !projectOff) {
        pushToast({
          kind: "info",
          message: "Auto-claim can queue this again. Move it to Backlog to keep it out.",
        });
      }
      return task;
    },

    approveTask: async (id, opts) => {
      const task = await api.approveTask(id, opts);
      void get().refreshTasks();
      return task;
    },

    mergeTask: async (id, opts) => {
      const task = await api.mergeTask(id, opts);
      void get().refreshTasks();
      return task;
    },

    approveWorkflowChange: async (id, sha) => {
      await api.approveWorkflowChange(id, sha);
      void get().refreshTasks();
    },

    dismissWorkflowChange: async (id) => {
      await api.dismissWorkflowChange(id);
      void get().refreshTasks();
    },

    adoptRemoteHead: async (id) => {
      const task = await api.adoptRemoteHead(id);
      void get().refreshTasks();
      return task;
    },

    rejectTask: async (id, feedback) => {
      const task = await api.rejectTask(id, feedback);
      // A reject can re-seed a fresh session in the same worktree
      // (routes/tasks.ts's reseedIfSessionExited) — refresh sessions too so
      // the task detail's embedded timeline picks up the new session id.
      void Promise.all([get().refreshSessions(), get().refreshTasks()]).catch(() => {});
      return task;
    },

    retryTask: async (id, opts) => {
      const task = await api.retryTask(id, opts);
      // The retry is queued (a session spawns when a slot frees), so only the
      // task list changes now; the stream's dispatch event refreshes sessions.
      void get().refreshTasks();
      return task;
    },

    startFreshTask: async (id) => {
      const task = await api.startFreshTask(id);
      // The task is re-queued as a new claim (a session spawns when a slot
      // frees), so only the task list changes now.
      void get().refreshTasks();
      return task;
    },

    approveProposal: async (id, seen) => {
      const task = await api.approveProposal(id, seen);
      void get().refreshTasks();
      return task;
    },

    dismissProposal: async (id) => {
      const task = await api.dismissProposal(id);
      void get().refreshTasks();
      return task;
    },

    giveUpTask: async (id, reason) => {
      const task = await api.giveUpTask(id, reason);
      void get().refreshTasks();
      return task;
    },

    reReviewTask: async (id) => {
      const task = await api.reReviewTask(id);
      // Kills the stale review session and spawns a fresh one server-side
      // (same reasoning as claimTask/retryTask/rejectTask's own dual
      // refresh above) — the sessions list needs to pick that up too, not
      // just the task's own status/verdict fields.
      void Promise.all([get().refreshSessions(), get().refreshTasks()]).catch(() => {});
      return task;
    },

    rerunFailedJobsTask: async (id) => {
      await api.rerunFailedJobsTask(id);
      void get().refreshTasks();
    },

    startTasksStream: () => {
      // Debounced refetch, not payload-driven patching — refreshTasks()
      // already has queue-once-more semantics (tasksRefreshQueued, above)
      // that make a refetch safe to call from here without a second dedup
      // mechanism. The 60s poll (SessionsSlice's startLiveRefresh) stays as
      // the fallback for whenever this channel is disconnected or
      // reconnecting.
      const onFrame = (kind: string) => {
        // #4376 — the settings changed; the tasks did not.
        if (kind === "settings") {
          settings.changed();
          return;
        }
        // #2245 — a setup-recipe status change lives on the session row.
        if (kind === "setup") void get().refreshSessions();
        // #3592 — a project's settings changed (an agent set its setup recipe).
        if (kind === "project") void get().refreshProjects();
        if (tasksEventRefreshTimer) clearTimeout(tasksEventRefreshTimer);
        tasksEventRefreshTimer = setTimeout(() => {
          tasksEventRefreshTimer = null;
          void get().refreshTasks();
        }, TASKS_EVENT_REFRESH_DEBOUNCE_MS);
      };
      const handle = connectTasksStream(onFrame, {
        onDrop: () => settings.dropped(),
        onReopen: () => settings.reopened(),
      });
      const settings = watchSettings(() => void get().refetchSettings(), handle);
      return () => {
        settings.dispose();
        handle.close();
        if (tasksEventRefreshTimer) {
          clearTimeout(tasksEventRefreshTimer);
          tasksEventRefreshTimer = null;
        }
      };
    },
  };
};
