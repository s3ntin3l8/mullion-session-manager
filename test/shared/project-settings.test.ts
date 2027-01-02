import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { createProject, mockProjectsSpawn, useProjectsDb } from "../helpers/projects-routes.js";
import {
  changedProjectSettings,
  type ProjectSettingName,
} from "../../src/shared/project-settings.js";

vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (orig) => mockProjectsSpawn(await orig()));

interface Row {
  /** Accepted values; `[sent, read back]` where the two differ. */
  takes: unknown[];
  refuses: unknown[];
  /** What a new project has, where that is not null. */
  initially?: unknown;
  /** Sent along, where one setting needs another. */
  with?: object;
}
const ON_OFF: Row = { takes: [true, false, ["true", true]], refuses: ["yes", 2, {}] };
const UNKNOWN = 999_999;

// Written out by hand, not derived from the table it checks. `OTHER` is
// replaced by another project's id, `SELF` by the project's own.
const OTHER = "<other>";
const SELF = "<self>";
const LIST: Row = {
  takes: [
    [[OTHER], [OTHER]],
    [[], null],
  ],
  refuses: [[UNKNOWN], [SELF], [OTHER, OTHER], [0], ["x"], "x"],
};
const ROWS: Record<ProjectSettingName, Row> = {
  placement: { takes: ["auto", "pinned"], refuses: [null, "somewhere"], initially: "pinned" },
  devServerUrl: {
    takes: ["5173", "http://localhost:5173/base"],
    refuses: ["99999", "ftp://localhost:5173"],
  },
  setupRecipe: {
    takes: [["  npm ci  ", "npm ci"], ["   ", null], "x".repeat(4096)],
    refuses: ["x".repeat(4097), {}],
  },
  autoFetch: ON_OFF,
  defaultAgent: { takes: ["codex", "pi"], refuses: ["not-a-real-agent", "hermes"] },
  // `hermes` needs its setup first: projects-update.test.ts.
  defaultReviewAgent: { takes: ["agy"], refuses: ["not-a-real-agent", "hermes"] },
  mergeOnApprove: ON_OFF,
  autoApprove: ON_OFF,
  // ajv reads null as false for a boolean that is not nullable.
  pushTaskBranchOnFailure: {
    takes: [true, false, [null, false]],
    refuses: ["yes", 2],
    initially: false,
  },
  maxAutoReturnRounds: { takes: [5, 0], refuses: [-1, 1.5, "x"] },
  autoClaim: ON_OFF,
  maxConcurrentTasks: { takes: [1, 2], refuses: [0, -1, 1.5, "2", true, "", []] },
  priority: { takes: ["high", "low", ["normal", null]], refuses: ["urgent"] },
  conventionalCommitTitles: ON_OFF,
  autoTagRelease: ON_OFF,
  allowCrossProjectSpawn: ON_OFF,
  crossProjectTargets: LIST,
  acceptsChildrenFrom: {
    takes: ["none", "listed", ["any", null]],
    refuses: ["sometimes"],
    with: { acceptsChildrenFromList: [OTHER] },
  },
  acceptsChildrenFromList: LIST,
  acceptsMessagesFrom: {
    takes: ["any", "listed", ["none", null]],
    refuses: ["sometimes"],
    with: { acceptsMessagesFromList: [OTHER] },
  },
  acceptsMessagesFromList: LIST,
  injectAgentGuide: ON_OFF,
  injectProjectBriefing: ON_OFF,
  injectWorkflowConventions: ON_OFF,
  suppressConventionsInjectionAfterScaffold: ON_OFF,
};

describe("the simple project settings (#4981)", () => {
  useProjectsDb("settings");
  let app: FastifyInstance;
  let id: number;
  let other: number;
  let created: Record<string, unknown>;

  // One app for the whole table; the routes' rate limits are per address.
  let requests = 0;
  const patchProject = (payload: object) =>
    app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload,
      remoteAddress: `10.0.0.${Math.floor(requests++ / 20) + 1}`,
    });

  beforeAll(async () => {
    const { buildApp } = await import("../../src/app.js");
    app = await buildApp();
    other = (await createProject(app, "settings-other")).json().id;
    created = (await createProject(app, "settings-p")).json();
    id = created.id as number;
  });
  afterAll(() => app.close());

  const fill = <T>(value: T): T =>
    JSON.parse(
      JSON.stringify(value).replaceAll(`"${OTHER}"`, `${other}`).replaceAll(`"${SELF}"`, `${id}`),
    );
  const listed = async () =>
    (await app.inject({ method: "GET", url: "/api/projects" }))
      .json()
      .find((p: { id: number }) => p.id === id);

  it.each(Object.entries(ROWS))("%s", async (name, row) => {
    const unset = row.initially ?? null;
    expect(created[name]).toBe(unset);

    for (const entry of row.takes) {
      const pair = Array.isArray(entry) ? entry : [entry, entry];
      const [sent, stored] = fill(pair) as unknown[];
      const res = await patchProject({ [name]: sent, ...fill(row.with ?? {}) });
      expect(res.statusCode, `${JSON.stringify(sent)}: ${res.body.slice(0, 200)}`).toBe(200);
      expect(res.json()[name]).toEqual(stored);

      // Left out, it stays; the list the UI reads carries it.
      expect((await patchProject({ name: "renamed" })).json()[name]).toEqual(stored);
      expect((await listed())[name]).toEqual(stored);
    }

    const before = (await listed())[name];
    for (const bad of fill(row.refuses)) {
      const res = await patchProject({ [name]: bad });
      expect(res.statusCode, `value ${JSON.stringify(bad)}`).toBe(400);
    }
    expect((await listed())[name]).toEqual(before);

    if (row.initially !== undefined) return;
    const cleared = await patchProject({ [name]: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()[name]).toBeNull();
  });

  it.each(["acceptsChildrenFrom", "acceptsMessagesFrom"])(
    "%s refuses 'listed' while its list is empty",
    async (name) => {
      await patchProject({ [name]: null, [`${name}List`]: null });
      const res = await patchProject({ [name]: "listed" });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain(`${name}List`);
    },
  );

  it("takes placement when the project is created, and ignores the other settings", async () => {
    const res = await createProject(app, "settings-create", undefined, {
      placement: "auto",
      mergeOnApprove: true,
      crossProjectTargets: [other],
    });
    expect(res.json()).toMatchObject({
      placement: "auto",
      mergeOnApprove: null,
      crossProjectTargets: null,
    });
  });

  it("changedProjectSettings keeps what means something else, and null stays null", () => {
    const saved = { autoClaim: null, priority: null, crossProjectTargets: [3, 2], autoFetch: null };
    expect(
      changedProjectSettings(saved, {
        autoClaim: true, // the default, so the same as null
        priority: "normal",
        crossProjectTargets: [2, 3],
        autoFetch: false, // null follows the global setting, so this differs
        mergeOnApprove: undefined,
      }),
    ).toStrictEqual({ autoFetch: false });
    expect(
      changedProjectSettings(
        { defaultAgent: "codex", maxAutoReturnRounds: 0 },
        {
          defaultAgent: null,
          maxAutoReturnRounds: null,
        },
      ),
    ).toStrictEqual({ defaultAgent: null, maxAutoReturnRounds: null });
  });
});
