// Every simple project setting, described once (#4981): the request schema, the
// API types, what the server stores and what the edit form sends derive from
// this table. A new setting needs its column (src/db/schema.ts, which says what
// the setting does), an entry here and a row in the UI; removing one is the
// reverse. `name`, `cwd`, `hostCwds`, `placementConstraints`, `preProvision`
// and `gitIdentity` have shapes of their own and stay hand-written. No
// Node-only imports: the frontend bundles this file.

import { HERMES_REVIEW_AGENT, MANAGED_CLIS } from "./agent-clis.js";
import { PLACEMENT_MODES } from "./constants.js";

interface ProjectSettingSpec {
  /** `projects`: a list of project ids; an empty one is stored as null. */
  type: "boolean" | "string" | "integer" | "projects";
  values?: readonly string[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  /** What null means: follow the global setting, or this setting's own
   * default. Absent: there is no null (ajv reads it as false for a boolean). */
  unset?: "global" | "default";
  /** What an unset value reads as. A nullable choice stores it as null. */
  default?: boolean | string;
  /** Surrounding blanks are dropped; nothing left is stored as null. */
  trim?: true;
  /** Checked by `strictSettingProblem`: ajv would turn `true` into 1. */
  strict?: true;
  /** Accepted when the project is created, too. */
  onCreate?: true;
  /** `listed` needs a project in this list; `what` names it in the form. */
  listed?: { list: string; what: string };
}

export const ACCEPTS_CHILDREN_FROM = ["any", "listed", "none"] as const;
const AGENTS: readonly string[] = MANAGED_CLIS.map((cli) => cli.bin);

const ON_OFF = { type: "boolean", unset: "default", default: false } as const;
const GLOBAL_ON_OFF = { type: "boolean", unset: "global" } as const;
const PROJECT_LIST = { type: "projects", unset: "default" } as const;

export const PROJECT_SETTINGS = {
  // "pinned": every session runs on the project's own host. "auto": a host is
  // chosen per session.
  placement: { type: "string", values: PLACEMENT_MODES, default: "pinned", onCreate: true },
  // A bare port or a full URL; the route checks it.
  devServerUrl: { type: "string", minLength: 1, unset: "default" },
  // A shell command run in a fresh worktree or clone.
  setupRecipe: { type: "string", maxLength: 4096, trim: true, unset: "default" },
  autoFetch: GLOBAL_ON_OFF,
  defaultAgent: { type: "string", values: AGENTS, unset: "global" },
  defaultReviewAgent: {
    type: "string",
    values: [...AGENTS, HERMES_REVIEW_AGENT],
    unset: "global",
  },
  mergeOnApprove: ON_OFF,
  autoApprove: ON_OFF,
  pushTaskBranchOnFailure: { type: "boolean", default: false },
  // 0 means unlimited.
  maxAutoReturnRounds: { type: "integer", minimum: 0, unset: "global" },
  autoClaim: { type: "boolean", unset: "default", default: true },
  // Null means no limit.
  maxConcurrentTasks: { type: "integer", minimum: 1, unset: "default", strict: true },
  priority: {
    type: "string",
    values: ["high", "normal", "low"],
    unset: "default",
    default: "normal",
  },
  conventionalCommitTitles: ON_OFF,
  autoTagRelease: ON_OFF,
  // A coordinator project: its sessions may start children in other projects,
  // in every one or only in those listed.
  allowCrossProjectSpawn: ON_OFF,
  crossProjectTargets: PROJECT_LIST,
  // Whether other projects' coordinators may start children here, or message a
  // session that runs here.
  acceptsChildrenFrom: {
    type: "string",
    values: ACCEPTS_CHILDREN_FROM,
    unset: "default",
    default: "any",
    listed: { list: "acceptsChildrenFromList", what: "children" },
  },
  acceptsChildrenFromList: PROJECT_LIST,
  acceptsMessagesFrom: {
    type: "string",
    values: ACCEPTS_CHILDREN_FROM,
    unset: "default",
    default: "none",
    listed: { list: "acceptsMessagesFromList", what: "messages" },
  },
  acceptsMessagesFromList: PROJECT_LIST,
  injectAgentGuide: GLOBAL_ON_OFF,
  injectProjectBriefing: GLOBAL_ON_OFF,
  injectWorkflowConventions: GLOBAL_ON_OFF,
  // Not a second spelling of the one above: it only stops the delivery per
  // session, because the committed AGENTS.md already carries the text.
  suppressConventionsInjectionAfterScaffold: ON_OFF,
} as const satisfies Record<string, ProjectSettingSpec>;

type Settings = typeof PROJECT_SETTINGS;
export type ProjectSettingName = keyof Settings;

type ValueOf<S extends ProjectSettingSpec> = S["type"] extends "boolean"
  ? boolean
  : S["type"] extends "integer"
    ? number
    : S["type"] extends "projects"
      ? number[]
      : S extends { values: readonly (infer V)[] }
        ? V
        : string;

/** Project settings by name. In a patch, one that is left out stays unchanged. */
export type ProjectSettingsPatch = {
  [K in ProjectSettingName]?:
    ValueOf<Settings[K]> | (Settings[K] extends { unset: string } ? null : never);
};

/** The table for a loop. */
export const PROJECT_SETTING_ENTRIES = Object.entries(PROJECT_SETTINGS) as [
  ProjectSettingName,
  ProjectSettingSpec,
][];

/** Most project ids a list may hold. */
const MAX_PROJECT_LIST = 200;

function settingSchema(spec: ProjectSettingSpec): Record<string, unknown> {
  if (spec.strict) return {};
  const { values, unset, minLength, maxLength, minimum } = spec;
  const type = spec.type === "projects" ? "array" : spec.type;
  return {
    type: unset ? [type, "null"] : type,
    ...(values && { enum: unset ? [...values, null] : [...values] }),
    ...(minLength !== undefined && { minLength }),
    ...(maxLength !== undefined && { maxLength }),
    ...(minimum !== undefined && { minimum }),
    ...(spec.type === "projects" && {
      items: { type: "integer", minimum: 1 },
      maxItems: MAX_PROJECT_LIST,
      uniqueItems: true,
    }),
  };
}

/** The JSON schema properties of an update, or of a create. */
export function projectSettingSchemas(on: "create" | "update"): Record<string, unknown> {
  return Object.fromEntries(
    PROJECT_SETTING_ENTRIES.filter(([, spec]) => on === "update" || spec.onCreate).map(
      ([name, spec]) => [name, settingSchema(spec)],
    ),
  );
}

/** Why a `strict` setting's value is refused, or null. */
export function strictSettingProblem(patch: ProjectSettingsPatch): string | null {
  for (const [name, { strict, minimum = 0 }] of PROJECT_SETTING_ENTRIES) {
    const value: unknown = patch[name];
    if (!strict || value === undefined || value === null) continue;
    if (!(Number.isInteger(value) && (value as number) >= minimum)) {
      return `${name} must be an integer >= ${minimum}, or null for no limit`;
    }
  }
  return null;
}

/** The first setting that says "listed" while its list names no known project. */
export function emptyListedSetting(
  settings: Partial<Record<ProjectSettingName, unknown>>,
  isKnown: (id: number) => boolean = () => true,
): { list: string; what: string } | null {
  for (const [name, { listed }] of PROJECT_SETTING_ENTRIES) {
    if (!listed || settings[name] !== "listed") continue;
    const ids = settings[listed.list as ProjectSettingName] as number[] | null | undefined;
    if (!ids?.some(isKnown)) return listed;
  }
  return null;
}

/** One spelling per meaning: unset is the default, a list has no order. */
function comparable(name: ProjectSettingName, settings: ProjectSettingsPatch): unknown {
  const value = settings[name];
  if (Array.isArray(value)) return value.length > 0 ? [...value].sort().join() : null;
  return value ?? (PROJECT_SETTINGS[name] as ProjectSettingSpec).default ?? null;
}

/** The settings of `edited` that mean something else than in `saved`: what a
 * form sends, so that saving never rewrites a setting nobody touched. */
export function changedProjectSettings(
  saved: ProjectSettingsPatch,
  edited: ProjectSettingsPatch,
): ProjectSettingsPatch {
  return Object.fromEntries(
    PROJECT_SETTING_ENTRIES.filter(
      ([name]) =>
        edited[name] !== undefined && comparable(name, saved) !== comparable(name, edited),
    ).map(([name]) => [name, edited[name]]),
  );
}
