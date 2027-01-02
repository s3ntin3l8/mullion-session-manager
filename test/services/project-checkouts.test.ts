import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestApp } from "../helpers/app.js";
import { insertProject, setHostCwds } from "../helpers/project-checkouts.js";
import { MAX_HOST_CWDS } from "../../src/shared/constants.js";
import {
  addCheckout,
  getCheckouts,
  projectCwdOnHost,
  saveFolderMap,
  withHostFolders,
  type CheckoutSource,
} from "../../src/services/project-checkouts.js";

// #4983 — a project's folders on other hosts (#1724), which of them Mullion
// found or cloned, and which hosts the user removed (#2090).

describe("project-checkouts", () => {
  let app: FastifyInstance;
  let project: ReturnType<typeof insertProject>[0];
  const none = { auto: [], declined: [], managed: [] };
  const stored = () => getCheckouts(app.db, project.id);
  const save = (map: Record<string, string>) =>
    app.db.transaction((tx) => saveFolderMap(tx, project, map));
  const add = (hostId: string, cwd: string, by: CheckoutSource) =>
    addCheckout(app.db, project.id, hostId, cwd, by);

  beforeEach(async () => {
    app = await buildTestApp();
    await app.ready();
    [project] = insertProject(app, { name: "p", cwd: "/home/x/repo" });
    setHostCwds(app, project.id, { mac: "/mac", box: "/box" }, { declined: ["off", "nas"] });
  });
  afterEach(() => app.close());

  it("has a folder on its own host and where one is stored, and nowhere else", () => {
    const [preloaded] = withHostFolders(app.db, [project]);
    for (const p of [project, preloaded]) {
      expect(projectCwdOnHost(app.db, p, "local")).toBe("/home/x/repo");
      expect(projectCwdOnHost(app.db, p, "mac")).toBe("/mac");
      // No fallback to the project's own path: it does not exist there.
      for (const host of ["off", "unknown", "__proto__", "constructor"]) {
        expect(projectCwdOnHost(app.db, p, host), host).toBeNull();
      }
    }
  });

  it("keeps a project that is not created yet on its own host only", () => {
    expect(projectCwdOnHost(app.db, { hostId: "local" }, "local")).not.toBeNull();
    expect(projectCwdOnHost(app.db, { hostId: "local" }, "mac")).toBeNull();
  });

  describe("saving the whole map", () => {
    it("removes the hosts left out, and takes back one that is set again", () => {
      save({ mac: "/mac", off: "/off", local: "/ignored" });
      expect(stored().folders).toEqual({ mac: "/mac", off: "/off" });
      expect(stored().meta).toEqual({ ...none, declined: ["box", "nas"] });
    });

    it("makes every folder the user's, except an unchanged clone", () => {
      const notes = { auto: ["mac"], managed: ["box", "nas"] };
      setHostCwds(app, project.id, { mac: "/mac", box: "/box", nas: "/nas" }, notes);
      save({ mac: "/mac", box: "/box", nas: "/other" });
      expect(stored().meta).toEqual({ ...none, managed: ["box"] });
    });
  });

  describe("adding one folder", () => {
    it("never replaces a folder that was stored in the meantime", () => {
      expect(add("mac", "/clone", "managed")).toEqual({ result: "exists", cwd: "/mac" });
      expect(add("mac", "/found", "auto")).toEqual({ result: "exists", cwd: "/mac" });
      expect(add("mac", "/elsewhere", "user")).toEqual({ result: "exists", cwd: "/mac" });
      expect(stored().folders.mac).toBe("/mac");
    });

    it("adds to a removed host for the user and a clone, not for auto-detect", () => {
      expect(add("off", "/off", "auto")).toEqual({ result: "removed" });
      expect(add("off", "/off", "user")).toEqual({ result: "added", cwd: "/off" });
      expect(add("nas", "/nas", "managed")).toEqual({ result: "added", cwd: "/nas" });
      expect(stored().meta).toEqual({ ...none, managed: ["nas"] });
    });

    it("makes an auto-detected folder the user's when they add the same one", () => {
      setHostCwds(app, project.id, { mac: "/mac" }, { auto: ["mac"] });
      expect(add("mac", "/mac", "user")).toEqual({ result: "added", cwd: "/mac" });
      expect(stored().meta).toEqual(none);
    });

    it("refuses the project's own host, an unknown id and a full map", () => {
      expect(add("local", "/x", "user")).toEqual({ result: "own-host", cwd: "/home/x/repo" });
      expect(add("deleted", "/x", "managed")).toEqual({ result: "not-found" });
      expect(addCheckout(app.db, 99999, "mac", "/x", "user")).toEqual({ result: "not-found" });
      const full = Array.from({ length: MAX_HOST_CWDS }, (_, i) => [`h${i}`, `/p${i}`]);
      setHostCwds(app, project.id, Object.fromEntries(full));
      expect(add("mac", "/new", "user")).toEqual({ result: "limit" });
      expect(add("h0", "/p0", "user")).toEqual({ result: "added", cwd: "/p0" });
    });
  });
});
