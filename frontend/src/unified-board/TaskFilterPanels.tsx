import { useId, useState } from "react";
import type { ReactNode } from "react";
import { SearchInput, Segmented } from "../ui/primitives.js";
import type { FacetsSetting } from "./taskFilters.js";

// The contents of the board's project picker and Display menu (#2840), and the checkbox
// row they share with the filter sections (TaskFilterSections.tsx). Each is rendered inside a FilterPopover on desktop and inline
// inside the filter sheet on phone, so one component serves both.

export function CheckItem({
  checked,
  onChange,
  children,
  count,
  description,
}: {
  checked: boolean;
  onChange: () => void;
  children: ReactNode;
  count?: ReactNode;
  /** The row's tooltip and the checkbox's accessible description. */
  description?: string;
}) {
  const descriptionId = useId();
  return (
    <label className="task-pop-item" title={description}>
      <input
        type="checkbox"
        checked={checked}
        onChange={onChange}
        aria-describedby={description ? descriptionId : undefined}
      />
      <span className="task-pop-item-label">{children}</span>
      {count !== undefined && (
        <>
          {" "}
          <span className="task-pop-n">{count}</span>
        </>
      )}
      {description && (
        <span id={descriptionId} hidden>
          {description}
        </span>
      )}
    </label>
  );
}

export function ProjectPickerPanel({
  projects,
  selected,
  counts,
  recent,
  onToggle,
  onClear,
  follow,
}: {
  projects: Array<{ id: number; name: string }>;
  selected: number[];
  counts: Map<number, number>;
  /** Most recently picked first. */
  recent: number[];
  onToggle: (id: number) => void;
  onClear: () => void;
  /** The "follow" option (#2858, #2864 for phone); omitted when there is no followed
   * project to offer. */
  follow?: {
    label: string;
    checked: boolean;
    projectName: string | null;
    onChange: (next: boolean) => void;
  };
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const shown = projects.filter((p) => p.name.toLowerCase().includes(needle));
  // A Recent group only earns its place once the list is long enough to scroll.
  const recentProjects =
    needle === "" && projects.length > 8
      ? recent.flatMap((id) => projects.filter((p) => p.id === id))
      : [];
  const row = (p: { id: number; name: string }) => (
    <CheckItem
      key={p.id}
      checked={selected.includes(p.id)}
      onChange={() => onToggle(p.id)}
      count={counts.get(p.id) ?? 0}
    >
      {p.name}
    </CheckItem>
  );
  return (
    <>
      <SearchInput
        small
        className="task-pop-search"
        placeholder={`Search ${projects.length} projects`}
        aria-label="Search projects"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {recentProjects.length > 0 && (
        <>
          <div className="task-pop-h">Recent</div>
          {recentProjects.map(row)}
        </>
      )}
      <div className="task-pop-h">{recentProjects.length > 0 ? "All projects" : "Projects"}</div>
      {shown.length === 0 ? (
        <div className="task-pop-empty">No project matches.</div>
      ) : (
        shown.map(row)
      )}
      {selected.length > 0 && (
        <button type="button" className="tasks-panel-filter-clear" onClick={onClear}>
          Show every project
        </button>
      )}
      {follow && (
        <CheckItem checked={follow.checked} onChange={() => follow.onChange(!follow.checked)}>
          {follow.projectName ? `${follow.label} (${follow.projectName})` : follow.label}
        </CheckItem>
      )}
    </>
  );
}

export function DisplayMenuPanel({
  hideDone,
  hideDoneSuppressed = false,
  onToggleHideDone,
  showArchived,
  onToggleShowArchived,
  facets,
  onFacets,
  showFacets = true,
  extra,
  clearDone,
}: {
  hideDone: boolean;
  /** The setting is on but not applied: the Awaiting merge view needs Done visible. */
  hideDoneSuppressed?: boolean;
  onToggleHideDone: () => void;
  showArchived: boolean;
  onToggleShowArchived: () => void;
  facets: FacetsSetting;
  onFacets: (next: FacetsSetting) => void;
  /** The facets panel setting is meaningless on phone, which never shows the panel. */
  showFacets?: boolean;
  /** More Display entries (group by, card density: #2841) slot in here. */
  extra?: ReactNode;
  clearDone: ReactNode;
}) {
  return (
    <>
      <div className="task-pop-h">Columns</div>
      <CheckItem checked={hideDone} onChange={onToggleHideDone}>
        Hide Done &amp; Failed
        {hideDone && hideDoneSuppressed && (
          <span className="task-pop-note"> (not applied in the Awaiting merge view)</span>
        )}
      </CheckItem>
      <CheckItem checked={showArchived} onChange={onToggleShowArchived}>
        Show archived
      </CheckItem>
      {extra}
      {showFacets && (
        <>
          <div className="task-pop-h">Facets panel</div>
          <Segmented<FacetsSetting>
            ariaLabel="Facets panel"
            value={facets}
            onChange={onFacets}
            options={[
              { value: "off", label: "Off" },
              { value: "on", label: "On" },
              { value: "auto", label: "Auto" },
            ]}
          />
        </>
      )}
      <div className="task-pop-h">Maintenance</div>
      <div className="task-pop-clear">{clearDone}</div>
    </>
  );
}
