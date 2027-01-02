// A settings section that is a list of things with a page for each (#4996). It
// knows nothing about what it lists: the caller brings the entries, the page
// of one, an action and what stands under the list.
import { Fragment, useEffect } from "react";
import type { ReactNode } from "react";
import { ChevronRightIcon } from "../ui/icons.js";
import { Dropdown } from "../ui/primitives.js";

/** List beside page; the page under a menu; or one of the two at a time. */
export type ListPageLayout = "columns" | "menu" | "stack";

export interface ListPageEntry {
  id: string;
  title: string;
  icon?: ReactNode;
  state: { text: string; tone: "warn" | "ok" | "dim" };
}

export type OpenPage = Pick<ListPageEntry, "id" | "title">;

/** What Settings hands such a section: the layout, and the open page it owns. */
export interface ListPageProps {
  layout: ListPageLayout;
  open: OpenPage | null;
  onOpen: (page: OpenPage | null) => void;
}

export function ListPage({
  label,
  layout,
  open,
  onOpen,
  entries,
  action,
  footer,
  children,
}: ListPageProps & {
  label: string;
  entries: readonly ListPageEntry[];
  action: ReactNode;
  footer: ReactNode;
  children: (id: string) => ReactNode;
}) {
  const stack = layout === "stack";
  const shown = entries.find((e) => e.id === open?.id) ?? (stack ? undefined : entries[0]);
  // A wide layout always shows a page, so it counts as opened: folding keeps it.
  // A link opens a page by id alone, so its title is filled in here too.
  useEffect(() => {
    if (shown?.id !== open?.id || shown?.title !== open?.title) onOpen(shown ?? null);
  }, [shown, open, onOpen]);

  // The page keeps its place in the tree in every layout, and so what is typed in it.
  return (
    <div className="list-page" data-layout={layout}>
      {(layout === "columns" || (stack && !shown)) && (
        <div className="list-page-list">
          {stack && <div className="list-page-head">{action}</div>}
          <nav aria-label={label}>
            {entries.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className="list-page-item"
                data-page={entry.id}
                aria-current={entry.id === shown?.id ? "page" : undefined}
                onClick={() => onOpen(entry)}
              >
                {entry.icon}
                <span>
                  {entry.title}
                  <small className={entry.state.tone}>{entry.state.text}</small>
                </span>
                {stack && <ChevronRightIcon size={14} />}
              </button>
            ))}
          </nav>
          {footer}
        </div>
      )}
      {shown && (
        <div className="list-page-page">
          {!stack && (
            <div className="list-page-head">
              {layout === "menu" ? (
                <Dropdown
                  ariaLabel={label}
                  value={shown.id}
                  onChange={(id) => onOpen(entries.find((e) => e.id === id) ?? null)}
                  options={entries.map((e) => ({ value: e.id, label: e.title }))}
                />
              ) : (
                <h3 className="settings-content-title">{shown.title}</h3>
              )}
              {action}
            </div>
          )}
          <Fragment key={shown.id}>{children(shown.id)}</Fragment>
          {layout === "menu" && footer}
        </div>
      )}
    </div>
  );
}
