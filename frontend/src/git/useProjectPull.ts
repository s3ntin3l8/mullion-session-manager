import { create } from "zustand";
import { LOCAL_HOST_ID } from "../api/index.js";
import type { GitStatus, Host, Project } from "../api/index.js";
import { gitPullState, pullProject } from "../sidebar/projectActions.js";
import { useDashboardStore } from "../store/index.js";
import { hostPullBlocker, requestPull, useHostPull } from "./useHostPull.js";

// The one Git pull of a project, for the sidebar's project menu and the
// launcher's (#4519): its own checkout and every checkout in `hostCwds`.
//
// State lives here rather than in either menu: a sidebar header unmounts when
// it scrolls out of the virtualized list and the launcher closes, and neither
// may lose a result or allow a second pull of a host that is still running.

/** How long the lines stay once every host has succeeded. */
export const PULL_LINES_LINGER_MS = 5_000;

export interface PullLine {
  hostId: string;
  cwd: string;
  name: string;
  status: "pulling" | "ok" | "problem";
  message: string;
  branch?: string;
}

interface PullState {
  /** The latest pull of a project with several checkouts, one line per host. */
  lines: Record<number, PullLine[] | undefined>;
  /** Projects with one checkout whose pull is running. */
  single: Record<number, boolean | undefined>;
}

const usePullState = create<PullState>(() => ({ lines: {}, single: {} }));
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const NO_LINES: PullLine[] = [];

export function resetProjectPulls(): void {
  timers.forEach(clearTimeout);
  timers.clear();
  usePullState.setState({ lines: {}, single: {} });
}

function setLines(projectId: number, next: PullLine[] | undefined): void {
  clearTimeout(timers.get(projectId));
  timers.delete(projectId);
  usePullState.setState((s) => ({ lines: { ...s.lines, [projectId]: next } }));
  if (next?.length && next.every((l) => l.status === "ok")) {
    timers.set(
      projectId,
      setTimeout(() => setLines(projectId, undefined), PULL_LINES_LINGER_MS),
    );
  }
}

interface Checkout {
  hostId: string;
  cwd: string;
  name: string;
  unavailable: string | null;
}

const isFor = (checkouts: Checkout[]) => (line: PullLine) =>
  checkouts.some((c) => c.hostId === line.hostId && c.cwd === line.cwd);

function startLine({ hostId, cwd, name, unavailable }: Checkout): PullLine {
  return unavailable
    ? { hostId, cwd, name, status: "problem", message: unavailable }
    : { hostId, cwd, name, status: "pulling", message: "Pulling…" };
}

/** Sends one host's request, writes its answer into its line and returns it. */
async function runLine(project: Project, line: PullLine): Promise<PullLine> {
  const { ok, message, branch } = await requestPull(
    project.id,
    line.hostId === project.hostId ? undefined : line.hostId,
    true,
  );
  const answered: PullLine = { ...line, status: ok ? "ok" : "problem", message, branch };
  const current = usePullState.getState().lines[project.id];
  // A line that was replaced or dismissed meanwhile is not written back.
  if (current?.includes(line)) {
    setLines(
      project.id,
      current.map((l) => (l === line ? answered : l)),
    );
  }
  return answered;
}

async function refreshGit(projectId: number): Promise<void> {
  const store = useDashboardStore.getState();
  store.bumpGitRefreshTrigger();
  await Promise.all([store.refreshGitStatuses(), store.refreshGitRefs([projectId])]);
}

export interface PullOutcome {
  multi: boolean;
  /** What to tell the user, or null when every checkout succeeded. */
  error: string | null;
}

export function useProjectPull(
  project: Project | undefined,
  hosts: Host[],
  gitStatus: GitStatus | null | undefined,
) {
  const { targets } = useHostPull(project, hosts);
  const stored = usePullState((s) => (project ? s.lines[project.id] : undefined));
  const singlePulling = usePullState((s) => !!(project && s.single[project.id]));

  const multi = targets.length > 0;
  const ownHost = hosts.find((h) => h.id === project?.hostId);
  const checkouts: Checkout[] =
    project && multi
      ? [
          {
            hostId: project.hostId,
            cwd: project.cwd,
            name:
              ownHost?.name ?? (project.hostId === LOCAL_HOST_ID ? "This machine" : project.hostId),
            // This process is the local host: it needs no host row to be up.
            unavailable:
              !ownHost && project.hostId === LOCAL_HOST_ID ? null : hostPullBlocker(ownHost),
          },
          ...targets.map(({ id, cwd, name, unavailable }) => ({
            hostId: id,
            cwd,
            name,
            unavailable,
          })),
        ]
      : [];
  // Only lines for a checkout the project still has.
  const lines = stored?.filter(isFor(checkouts)) ?? NO_LINES;
  const pulling = multi ? lines.some((l) => l.status === "pulling") : singlePulling;

  const state = project ? gitPullState(project, gitStatus) : { disabled: true, title: "" };
  // With several checkouts, how far behind the others are is unknown, so any
  // reachable one enables the entry.
  const reachable = checkouts.some((c) => !c.unavailable);
  const entry = {
    label: pulling ? "Pulling…" : "Git pull",
    disabled: pulling || (multi ? !reachable : state.disabled),
    title: !multi
      ? state.title
      : !reachable
        ? checkouts.map((c) => `${c.name}: ${c.unavailable}`).join(", ")
        : `Pull the checkouts on ${checkouts.map((c) => c.name).join(", ")}`,
  };

  const pull = async (): Promise<PullOutcome | null> => {
    if (!project) return null;
    const { id } = project;
    if (!multi) {
      if (usePullState.getState().single[id]) return null;
      usePullState.setState((s) => ({ single: { ...s.single, [id]: true } }));
      try {
        return { multi, error: await pullProject(id) };
      } finally {
        usePullState.setState((s) => ({ single: { ...s.single, [id]: false } }));
      }
    }
    // Read from the store, not from this render: two quick clicks share one.
    const running = usePullState.getState().lines[id]?.filter(isFor(checkouts));
    if (running?.some((l) => l.status === "pulling")) return null;
    const run = checkouts.map(startLine);
    setLines(id, run);
    // From the answers, not the stored lines: one dismissed while another host
    // is still running is still part of this pull's summary.
    const results = await Promise.all(
      run.map((l) => (l.status === "pulling" ? runLine(project, l) : l)),
    );
    if (run.some((l) => l.status === "pulling")) await refreshGit(id);
    const problems = results.filter((l) => l.status === "problem");
    return {
      multi,
      error: problems.length
        ? `Git pull of ${project.name} — ${problems.map((l) => `${l.name}: ${l.message}`).join("; ")}`
        : null,
    };
  };

  const retry = async (hostId: string): Promise<void> => {
    const checkout = checkouts.find((c) => c.hostId === hostId);
    const current = project && usePullState.getState().lines[project.id];
    const old = current?.find((l) => l.hostId === hostId);
    if (!project || !checkout || !current || !old || old.status === "pulling") return;
    const line = startLine(checkout);
    setLines(
      project.id,
      current.map((l) => (l === old ? line : l)),
    );
    if (line.status !== "pulling") return;
    await runLine(project, line);
    await refreshGit(project.id);
  };

  const dismiss = (hostId: string): void => {
    const current = project && usePullState.getState().lines[project.id];
    if (!project || !current) return;
    setLines(
      project.id,
      current.filter((l) => l.hostId !== hostId),
    );
  };

  /** Writes a finish action's answer into its host's line. */
  const settle = (hostId: string, message: string | null): void => {
    const current = project && usePullState.getState().lines[project.id];
    if (!project || !current) return;
    setLines(
      project.id,
      current.map((l) =>
        l.hostId === hostId
          ? { ...l, status: message ? "problem" : "ok", message: message ?? "Pulled successfully." }
          : l,
      ),
    );
  };

  return { multi, entry, lines, pull, retry, dismiss, settle };
}
