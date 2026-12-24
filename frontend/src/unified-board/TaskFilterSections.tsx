import { useId, useRef, useState } from "react";
import { STORAGE_KEYS, readJSON, writeJSON } from "../lib/persistedState.js";
import { SearchInput } from "../ui/primitives.js";
import { ChevronDownIcon } from "../ui/icons.js";
import { CheckItem } from "./TaskFilterPanels.js";
import {
  NO_EPIC,
  NO_HOST,
  clearSearchOnEscape,
  titleValueLabel,
  waitKindLabel,
} from "./taskFilters.js";
import type { TaskFilterApi } from "./useTaskFilters.js";
import type { TaskWaitKind } from "../../../src/shared/types.js";

// The board's filter sections (#4289). The Filter menu, the facets panel and the phone's
// filter sheet all render this one component from the `useTaskFilters` result, so they
// always offer the same filters.

/** A section with more options than this is cut short and gets a search box. */
const LONG_LIST = 8;

type SectionId = "waiting" | "type" | "area" | "epic" | "agent" | "host";

interface Option {
  value: string;
  label: string;
  count: number;
  /** The row's tooltip and accessible description. */
  description?: string;
}

interface Section {
  id: SectionId;
  name: string;
  /** "areas", as in "Search areas". */
  plural: string;
  options: Option[];
  selected: string[];
  toggle: (value: string) => void;
  clear: () => void;
}

/** Most used first, the label deciding ties; `bucket` ("No epic", "Not placed yet") last. */
function byCount(options: Option[], bucket?: string): Option[] {
  return [...options].sort(
    (a, b) =>
      Number(a.value === bucket) - Number(b.value === bucket) ||
      b.count - a.count ||
      a.label.localeCompare(b.label),
  );
}

function sectionsOf(api: TaskFilterApi): Section[] {
  const { filters } = api;

  const epics: Option[] = api.epicOpts.map((o) => ({
    value: o.key,
    label: o.label,
    count: o.count,
    description: `${o.done}/${o.total} sub-issues done`,
  }));
  // A saved view can keep an epic no task has any more (#4226): listed, so the header
  // names it as gone rather than showing its key.
  for (const key of api.missing.epicKeys) {
    epics.push({ value: key, label: "Epic no longer exists", count: 0 });
  }
  if (api.noEpic > 0 || filters.epicKeys.includes(NO_EPIC)) {
    epics.push({ value: NO_EPIC, label: "No epic", count: api.noEpic });
  }
  const agents = api.agentOpts.map((o) => ({ value: o.value, label: o.value, count: o.count }));
  const hosts: Option[] = api.showHostFacet ? api.hostOpts : [];

  return (
    [
      {
        id: "waiting",
        name: "Waiting for",
        plural: "waiting reasons",
        options: api.waitOpts.map((k) => ({
          value: k.id,
          label: waitKindLabel(k.id),
          count: k.count,
        })),
        selected: filters.waitKinds,
        toggle: (v) => api.toggleWaitKind(v as TaskWaitKind),
        clear: () => api.setWaitKinds([]),
      },
      {
        id: "type",
        name: "Type",
        plural: "types",
        options: api.typeOpts,
        selected: filters.types,
        toggle: api.toggleType,
        clear: () => api.setTypes([]),
      },
      {
        id: "area",
        name: "Area",
        plural: "areas",
        options: api.areaOpts,
        selected: filters.areas,
        toggle: api.toggleArea,
        clear: () => api.setAreas([]),
      },
      {
        id: "epic",
        name: "Epic",
        plural: "epics",
        options: byCount(epics, NO_EPIC),
        selected: filters.epicKeys,
        toggle: api.toggleEpic,
        clear: () => api.setEpicKeys([]),
      },
      {
        id: "agent",
        name: "Agent",
        plural: "agents",
        // A short list keeps its alphabetical order; a long one is cut to the most used.
        options: agents.length > LONG_LIST ? byCount(agents) : agents,
        selected: filters.agents,
        toggle: api.toggleAgent,
        clear: () => api.setAgents([]),
      },
      {
        id: "host",
        name: "Host",
        plural: "hosts",
        options: hosts.length > LONG_LIST ? byCount(hosts, NO_HOST) : hosts,
        selected: filters.hosts,
        toggle: api.toggleHost,
        clear: () => api.setHosts([]),
      },
    ] satisfies Section[]
  ).filter((s) => s.options.length > 0);
}

/** What the header shows on the right: the selected values, or how many. */
function summaryOf({ options, selected }: Section): string {
  if (selected.length > 2) return `${selected.length} selected`;
  const labels = options.filter((o) => selected.includes(o.value)).map((o) => o.label);
  // A saved host that vanished is listed; anything else unlisted still shows its value.
  return (labels.length === selected.length ? labels : selected.map(titleValueLabel)).join(", ");
}

/** The open part of a section. Mounted when the section opens, so what it remembers
 * (the order, the search text, "Show all") starts over each time. */
function SectionBody({ section, onCleared }: { section: Section; onCleared: () => void }) {
  const { options, selected, plural } = section;
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  // The selection as the section was opened: those rows come first until it is reopened.
  const [pinned] = useState(() => new Set(selected));
  // Values touched while open stay listed, so unticking one doesn't remove its row.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  // The order the values were first seen in, so ticking one (or a count changing
  // elsewhere) doesn't move it under the pointer.
  const [seen, setSeen] = useState<string[]>(() => options.map((o) => o.value));
  const unseen = options.filter((o) => !seen.includes(o.value)).map((o) => o.value);
  if (unseen.length > 0) setSeen([...seen, ...unseen]);

  const toggle = (value: string) => {
    setTouched((prev) => new Set(prev).add(value));
    section.toggle(value);
  };

  const long = options.length > LONG_LIST;
  let ordered = options;
  if (long) {
    const byValue = new Map(options.map((o) => [o.value, o]));
    ordered = [...seen, ...unseen]
      .flatMap((v) => byValue.get(v) ?? [])
      .sort((a, b) => Number(pinned.has(b.value)) - Number(pinned.has(a.value)));
  }
  const needle = long ? query.trim().toLowerCase() : "";
  // 8 rows in all: the selected and touched ones always, the most used fill what is left.
  const kept = (o: Option) => selected.includes(o.value) || touched.has(o.value);
  let room = LONG_LIST - ordered.filter(kept).length;
  const cut = ordered.filter((o) => kept(o) || room-- > 0);
  const shown =
    needle !== ""
      ? ordered.filter((o) => o.label.toLowerCase().includes(needle))
      : long && !showAll
        ? cut
        : ordered;

  return (
    <>
      {long && (
        <SearchInput
          small
          className="task-pop-search"
          placeholder={`Search ${plural}`}
          aria-label={`Search ${plural}`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => clearSearchOnEscape(e, query, () => setQuery(""))}
        />
      )}
      {section.id === "type" ? (
        <div className="task-type-toggles">
          {shown.map((o) => (
            <button
              key={o.value}
              type="button"
              className="task-type-toggle"
              aria-pressed={selected.includes(o.value)}
              onClick={() => toggle(o.value)}
            >
              {o.label} <span className="task-pop-n">{o.count}</span>
            </button>
          ))}
        </div>
      ) : (
        shown.map((o) => (
          <CheckItem
            key={o.value}
            checked={selected.includes(o.value)}
            onChange={() => toggle(o.value)}
            count={o.count}
            description={o.description}
          >
            {o.label}
          </CheckItem>
        ))
      )}
      {shown.length === 0 && (
        <div className="task-pop-empty">No {section.name.toLowerCase()} matches.</div>
      )}
      <div className="task-filter-section-actions">
        {long && needle === "" && (showAll || cut.length < ordered.length) && (
          <button
            type="button"
            className="tasks-panel-filter-clear"
            onClick={() => setShowAll((v) => !v)}
          >
            {showAll ? "Show fewer" : `Show all ${ordered.length}`}
          </button>
        )}
        <ClearSection section={section} onCleared={onCleared} />
      </div>
    </>
  );
}

function ClearSection({ section, onCleared }: { section: Section; onCleared: () => void }) {
  if (section.selected.length === 0) return null;
  return (
    <button
      type="button"
      className="tasks-panel-filter-clear task-filter-section-clear"
      aria-label={`Clear ${section.name} filter`}
      onClick={() => {
        section.clear();
        onCleared();
      }}
    >
      Clear
    </button>
  );
}

function FilterSection({
  section,
  open,
  onToggle,
}: {
  section: Section;
  open: boolean;
  onToggle: () => void;
}) {
  const bodyId = useId();
  const headerRef = useRef<HTMLButtonElement>(null);
  const summary = summaryOf(section);
  return (
    <div className="task-filter-section">
      <button
        type="button"
        ref={headerRef}
        className="task-filter-section-btn"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={onToggle}
      >
        <ChevronDownIcon size={10} aria-hidden="true" />
        <span className="task-filter-section-name">{section.name}</span>{" "}
        {summary && <span className="task-filter-section-summary">{summary}</span>}
      </button>
      {open && (
        <div id={bodyId} role="group" aria-label={section.name}>
          {/* "Clear" removes itself: hand focus to the header, so Escape still reaches
              the menu or sheet around it. */}
          <SectionBody section={section} onCleared={() => headerRef.current?.focus()} />
        </div>
      )}
    </div>
  );
}

export function TaskFilterSections({
  api,
  multiple = false,
}: {
  api: TaskFilterApi;
  /** The facets panel: several sections can be open, and which ones is remembered per
   * browser. Otherwise (menu and sheet) one at a time, starting closed. */
  multiple?: boolean;
}) {
  const [open, setOpen] = useState<string[]>(() => {
    if (!multiple) return [];
    const raw = readJSON<unknown>(STORAGE_KEYS.taskFacetSections, []);
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  });
  const toggleSection = (id: SectionId) => {
    const next = open.includes(id) ? open.filter((s) => s !== id) : multiple ? [...open, id] : [id];
    setOpen(next);
    if (multiple) writeJSON(STORAGE_KEYS.taskFacetSections, next);
  };

  return (
    <div className="task-filter-sections">
      <CheckItem
        checked={api.filters.unblocking}
        onChange={() => api.setUnblocking(!api.filters.unblocking)}
      >
        Unblocks others
      </CheckItem>
      {sectionsOf(api).map((s) => (
        <FilterSection
          key={s.id}
          section={s}
          open={open.includes(s.id)}
          onToggle={() => toggleSection(s.id)}
        />
      ))}
    </div>
  );
}
