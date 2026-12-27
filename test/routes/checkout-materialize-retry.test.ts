import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { projects } from "../../src/db/schema.js";
import { createNodePtyMock } from "../helpers/mock-pty.js";

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const projectOrigin = await import("../../src/services/project-origin.js");
const setupRecipe = await import("../../src/services/setup-recipe.js");
const { parseHostCwds } = await import("../../src/services/placement.js");

// A failed clone followed by a retry, through the materialize route and the real
// `cloneCheckout`, with a fake `git` whose first `clone` fails part way.

const base = fs.mkdtempSync(path.join(os.tmpdir(), "materialize-retry-"));
const root = path.join(base, "projects");
const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
const originalPath = process.env.PATH;

describe.skipIf(process.platform === "win32")("materialize route after a failed clone", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    fs.mkdirSync(path.join(base, "bin"));
    fs.writeFileSync(
      path.join(base, "bin", "git"),
      `#!/bin/sh
url=; dest=; cloning=
for a in "$@"; do
  [ "$a" = clone ] && cloning=1
  url=$dest; dest=$a
done
[ -z "$cloning" ] && exec ${realGit} "$@"
${realGit} init -q "$dest"
${realGit} -C "$dest" remote add origin "$url"
if [ ! -e ${base}/failed-once ]; then
  touch ${base}/failed-once
  echo "fatal: early EOF" >&2
  exit 128
fi
${realGit} -C "$dest" -c user.name=t -c user.email=t@t commit -q --allow-empty -m one
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${path.join(base, "bin")}${path.delimiter}${originalPath}`;
    process.env.PROJECTS_ROOTS = root;
    process.env.DATABASE_URL = `file:${path.join(base, "app.db")}`;
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
    closeDb();
    process.env.PATH = originalPath;
    delete process.env.PROJECTS_ROOTS;
    delete process.env.DATABASE_URL;
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("records a checkout only after the retry succeeded", async () => {
    vi.spyOn(projectOrigin, "warmProjectOriginUrl").mockResolvedValue(
      "https://github.com/acme/widget.git",
    );
    vi.spyOn(setupRecipe, "startSetupAfterClone").mockImplementation(() => {});
    // The project lives on another host, so "local" is the one to clone onto.
    const [project] = app.db
      .insert(projects)
      .values({ name: "widget", cwd: "/elsewhere/widget", hostId: "other" })
      .returning()
      .all();
    const url = `/api/projects/${project.id}/host-checkouts/local/materialize`;
    const recorded = () =>
      parseHostCwds(
        app.db.select().from(projects).where(eq(projects.id, project.id)).all()[0].hostCwds,
      ).local;
    const settle = async (state: string) =>
      vi.waitFor(async () => expect((await app.inject({ url })).json()).toMatchObject({ state }), {
        timeout: 10_000,
      });

    expect((await app.inject({ method: "POST", url })).statusCode).toBe(202);
    await settle("failed");
    expect(recorded()).toBeUndefined();
    expect(fs.readdirSync(root)).toEqual([]);

    expect((await app.inject({ method: "POST", url })).statusCode).toBe(202);
    await settle("done");
    expect(recorded()).toBe(path.join(root, "widget"));
  });
});
