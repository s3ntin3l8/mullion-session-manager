// A project row's fields between the API and the database: some columns hold
// JSON text where the API speaks objects and lists.
import {
  PROJECT_SETTING_ENTRIES,
  type ProjectSettingName,
  type ProjectSettingsPatch,
} from "../shared/project-settings.js";
import { parseProjectIdList, serializeProjectIdList } from "./cross-project.js";
import { parseProjectGitIdentity } from "./git-identity.js";
import { parseHostCwdsMeta } from "./host-cwds-meta.js";
import { parseHostCwds, parsePlacementConstraints } from "./placement.js";
import { parsePreProvision } from "./pre-provision.js";
import type { ProjectRow } from "./project-store.js";

// A table entry without a column fails to compile here.
type SettingColumns = Partial<Pick<ProjectRow, ProjectSettingName>>;

/** The columns a request's simple settings write. One it leaves out is not in
 * the result, so the column keeps its value. */
export function projectSettingColumns(body: ProjectSettingsPatch): SettingColumns {
  const columns: Record<string, unknown> = {};
  for (const [name, spec] of PROJECT_SETTING_ENTRIES) {
    const value = body[name];
    if (value === undefined) continue;
    if (spec.type === "projects") columns[name] = serializeProjectIdList(value as number[] | null);
    else if (spec.trim) columns[name] = (value as string | null)?.trim() || null;
    // A nullable choice stores its default as null.
    else if (spec.values && spec.unset && value === spec.default) columns[name] = null;
    else columns[name] = value;
  }
  return columns;
}

/** A project row the way the API returns it. */
export function projectRowOut(row: ProjectRow) {
  const lists = Object.fromEntries(
    PROJECT_SETTING_ENTRIES.filter(([, spec]) => spec.type === "projects").map(([name]) => [
      name,
      parseProjectIdList(row[name] as string | null),
    ]),
  );
  return {
    ...row,
    hostCwds: { ...parseHostCwds(row.hostCwds) },
    // Issue #2090 — which entries were auto-detected, which hosts the operator declined.
    hostCwdsMeta: parseHostCwdsMeta(row.hostCwdsMeta),
    placementConstraints: parsePlacementConstraints(row.placementConstraints),
    preProvision: parsePreProvision(row.preProvision),
    gitIdentity: parseProjectGitIdentity(row.gitIdentity) ?? null,
    ...lists,
  };
}
