import { afterAll, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { projectCheckouts } from "../../src/db/schema.js";
import { setHostCwds } from "../helpers/project-checkouts.js";
import { seedHostResponse } from "../helpers/hosts.js";

const projectDirs: string[] = [];

afterAll(() => {
  closeDb();
  for (const dir of projectDirs) fs.rmSync(dir, { recursive: true, force: true });
});

it("drops a deleted host from every project, and nothing else (#3170)", async () => {
  const app = await buildApp();
  try {
    const createHost = async (name: string) => {
      const response = await seedHostResponse(app, { name, token: "t" });
      expect(response.statusCode).toBe(201);
      return response.json().id as string;
    };
    const hostId = await createHost("mapped-host");
    const otherHostId = await createHost("other-mapped-host");
    const unmappedHostId = await createHost("unmapped-host");

    const createProject = async (name: string) => {
      const cwd = path.join(os.tmpdir(), `hosts-delete-${process.pid}-${name}`);
      projectDirs.push(cwd);
      const response = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name, cwd },
      });
      expect(response.statusCode).toBe(201);
      return response.json().id as number;
    };
    const mappedProjectId = await createProject("delete-host-mapped");
    const onlyMapProjectId = await createProject("delete-host-only-map");
    const metadataOnlyProjectId = await createProject("delete-host-metadata-only");
    const untouchedProjectId = await createProject("delete-host-untouched");

    setHostCwds(
      app,
      mappedProjectId,
      { [hostId]: "/deleted/path", [otherHostId]: "/kept/path" },
      { auto: [hostId], managed: [otherHostId] },
    );
    setHostCwds(app, onlyMapProjectId, { [hostId]: "/only/path" });
    setHostCwds(app, metadataOnlyProjectId, {}, { declined: [hostId] });
    setHostCwds(app, untouchedProjectId, {}, { declined: [otherHostId] });

    const deleted = await app.inject({ method: "DELETE", url: `/api/hosts/${hostId}` });
    expect(deleted.statusCode).toBe(204);

    const none = { auto: [], declined: [], managed: [] };
    for (const [projectId, hostCwds, hostCwdsMeta] of [
      [mappedProjectId, { [otherHostId]: "/kept/path" }, { ...none, managed: [otherHostId] }],
      [onlyMapProjectId, {}, none],
      [metadataOnlyProjectId, {}, none],
      [untouchedProjectId, {}, { ...none, declined: [otherHostId] }],
    ] as const) {
      const project = await app.inject({ method: "GET", url: `/api/projects/${projectId}` });
      expect(project.statusCode).toBe(200);
      expect(project.json()).toMatchObject({ hostCwds, hostCwdsMeta });
      expect(project.json().hostCwds).toEqual(hostCwds);
    }

    const rows = () => app.db.select().from(projectCheckouts).all();
    const beforeUnmappedDelete = rows();
    const unmappedDelete = await app.inject({
      method: "DELETE",
      url: `/api/hosts/${unmappedHostId}`,
    });
    expect(unmappedDelete.statusCode).toBe(204);
    expect(rows()).toEqual(beforeUnmappedDelete);
  } finally {
    await app.close();
  }
});
