import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../../api/index.js";
import type { DuplicateGroup, DuplicateEntry, Host } from "../../api/index.js";
import { hostDisplayName } from "../../lib/hostBadge.js";
import { useDashboardStore } from "../../store/index.js";
import { GroupHeading, ListRow, Row, SecondaryButton, StyledList } from "../../ui/primitives.js";

// Issue #2232 — projects that point at the same repo (e.g. a macbook-pinned
// project next to the original). Merging folds the newer one into the oldest:
// its tasks, sessions (running ones too), previews and other rows move over.

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function impact(d: DuplicateEntry): string {
  const c = d.counts;
  return [
    plural(c.tasks, "task") + (c.liveTasks > 0 ? ` (${c.liveTasks} live)` : ""),
    plural(c.runningSessions, "active session"),
    plural(c.previews, "preview"),
  ].join(", ");
}

// The two projects can share a name; the host is what tells them apart.
type Member = { id: number; name: string; hostId: string; cwd: string };

function memberLabel(m: Member, hosts: Host[]): string {
  return `#${m.id} · ${hostDisplayName(m.hostId, hosts)} · ${m.cwd}`;
}

export function DuplicateProjectsBanner() {
  const refreshProjects = useDashboardStore((s) => s.refreshProjects);
  const hosts = useDashboardStore((s) => s.hosts);
  // null until the first answer. The server serves a cached result on mount;
  // Check forces a fresh read.
  const [groups, setGroups] = useState<DuplicateGroup[] | null>(null);
  // True from the start: the first read is the mount effect's.
  const [checking, setChecking] = useState(true);
  const [checkError, setCheckError] = useState(false);
  // `gone`: the confirm's re-read no longer lists this pair (merged or removed
  // elsewhere), so the dialog says so and Merge is off.
  const [confirming, setConfirming] = useState<{
    group: DuplicateGroup;
    dup: DuplicateEntry;
    gone?: boolean;
  } | null>(null);
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Bumped by every list read: only the newest read's answer is applied, so a
  // read started before a merge cannot bring back the row it merged away (the
  // merge's own load(true) supersedes it), and of two overlapping reads the
  // older one loses. A failed merge bumps nothing, so a pending re-read can
  // still flag the confirm.
  const readSeq = useRef(0);

  const load = useCallback((refresh = false) => {
    const seq = ++readSeq.current;
    setChecking(true);
    setCheckError(false);
    api
      .getProjectDuplicates(refresh ? { refresh: true } : undefined)
      .then((r) => seq === readSeq.current && setGroups(r.groups))
      .catch(() => seq === readSeq.current && setCheckError(true))
      .finally(() => seq === readSeq.current && setChecking(false));
  }, []);

  useEffect(() => {
    let live = true;
    api
      .getProjectDuplicates()
      .then((r) => live && setGroups(r.groups))
      .catch(() => live && setCheckError(true))
      .finally(() => live && setChecking(false));
    return () => {
      live = false;
    };
  }, []);

  const doMerge = async () => {
    if (!confirming || confirming.gone || confirming.dup.refusal) return;
    setMerging(true);
    setError(null);
    try {
      await api.mergeProject(confirming.dup.id, confirming.group.survivor.id);
      setConfirming(null);
      // DELETE-style removal broadcasts nothing, so refetch the list ourselves.
      await refreshProjects();
      load(true);
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : "Merge failed");
    } finally {
      setMerging(false);
    }
  };

  const confirmBox = confirming && (
    <div
      role="alertdialog"
      aria-label="Confirm project merge"
      style={{
        margin: "8px 0",
        padding: 10,
        border: "1px solid var(--border)",
        borderRadius: 6,
      }}
    >
      {confirming.gone ? (
        <div style={{ fontSize: "0.8125rem" }}>
          #{confirming.dup.id} is no longer a duplicate of #{confirming.group.survivor.id}: it was
          merged or removed elsewhere. Nothing was merged here.
        </div>
      ) : confirming.dup.refusal ? (
        <div style={{ fontSize: "0.8125rem" }}>{confirming.dup.refusal.message}</div>
      ) : (
        <div style={{ fontSize: "0.8125rem" }}>
          Merge{" "}
          <strong>
            #{confirming.dup.id} {confirming.dup.name} (
            {hostDisplayName(confirming.dup.hostId, hosts)})
          </strong>{" "}
          into{" "}
          <strong>
            #{confirming.group.survivor.id} {confirming.group.survivor.name} (
            {hostDisplayName(confirming.group.survivor.hostId, hosts)})
          </strong>
          ? This moves {impact(confirming.dup)} and deletes #{confirming.dup.id} (
          {hostDisplayName(confirming.dup.hostId, hosts)}). Its path becomes an &ldquo;Also lives
          on&rdquo; checkout of #{confirming.group.survivor.id}. This cannot be undone.
        </div>
      )}
      {error && (
        <div role="alert" style={{ color: "var(--danger, #e5484d)", fontSize: "0.75rem" }}>
          {error}
        </div>
      )}
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <SecondaryButton
          onClick={() => void doMerge()}
          disabled={merging || confirming.gone || !!confirming.dup.refusal}
        >
          Merge
        </SecondaryButton>
        <SecondaryButton onClick={() => setConfirming(null)} disabled={merging}>
          Cancel
        </SecondaryButton>
      </div>
    </div>
  );

  if (groups === null || groups.length === 0) {
    // The confirm stays up when its re-read emptied the list: it says why.
    return (
      <>
        <Row
          label="Duplicate projects"
          desc="Find projects that point at the same repository, e.g. one per host, and merge them."
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            {checkError && (
              <span style={{ fontSize: "0.71875rem", color: "var(--dim)" }}>Check failed</span>
            )}
            {groups !== null && !checkError && !checking && (
              <span style={{ fontSize: "0.71875rem", color: "var(--dim)" }}>
                No duplicates found
              </span>
            )}
            <SecondaryButton onClick={() => load(true)} disabled={checking}>
              Check
            </SecondaryButton>
          </div>
        </Row>
        {confirmBox}
      </>
    );
  }

  return (
    <div data-testid="duplicate-projects">
      <GroupHeading
        title="Duplicate projects"
        desc="These projects point at the same repository. Merge a newer one into the oldest to keep one project with every host's checkout."
      />
      <StyledList>
        {groups.flatMap((g) =>
          g.duplicates.map((d) => (
            <ListRow
              key={d.id}
              title={`${memberLabel(d, hosts)} → ${memberLabel(g.survivor, hosts)}`}
              subtitle={d.refusal ? d.refusal.message : impact(d)}
              trailing={
                <SecondaryButton
                  onClick={() => {
                    setError(null);
                    setConfirming({ group: g, dup: d });
                    // The counts in the confirm are irreversible-merge input: re-read them.
                    const seq = ++readSeq.current;
                    void api
                      .getProjectDuplicates({ refresh: true })
                      .then((r) => {
                        if (seq !== readSeq.current) return;
                        // Fresh counts for every row's subtitle, not just the confirm.
                        setGroups(r.groups);
                        const group = r.groups.find((x) => x.survivor.id === g.survivor.id);
                        const dup = group?.duplicates.find((x) => x.id === d.id);
                        // Only retarget the confirm this read was for: Cancel or another row wins.
                        setConfirming((prev) =>
                          prev?.dup.id !== d.id
                            ? prev
                            : group && dup
                              ? { group, dup }
                              : { ...prev, gone: true },
                        );
                      })
                      .catch(() => undefined)
                      // This read can supersede a load that set checking.
                      .finally(() => seq === readSeq.current && setChecking(false));
                  }}
                  disabled={d.refusal !== null || merging}
                >
                  Merge into #{g.survivor.id} ({hostDisplayName(g.survivor.hostId, hosts)})
                </SecondaryButton>
              }
              stacked
            />
          )),
        )}
      </StyledList>
      {confirmBox}
    </div>
  );
}
