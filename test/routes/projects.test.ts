import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment for
// the empirically confirmed hoisting/ordering failure mode.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import {
  GIT_INIT_FAIL_MARKER,
  mockProjectsSpawn,
  useProjectsDb,
} from "../helpers/projects-routes.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { seedHostResponse } from "../helpers/hosts.js";

// Session creation spawns a real OS process (systemd-run) via PtyManager;
// only `systemd-run` is faked — see mockProjectsSpawn's doc comment in
// test/helpers/projects-routes.ts for why nothing broader is.
vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (orig) => mockProjectsSpawn(await orig()));

const { buildApp } = await import("../../src/app.js");

describe("projects route", () => {
  useProjectsDb("crud");

  it("creates and lists projects", async () => {
    const app = await buildApp();

    // A plain temp dir, not a hardcoded personal home path — the original
    // "/home/bjoern" only ever worked on the one machine it was authored on;
    // real CI runners (a different user, no such path, no write access to
    // create it) hit EACCES on the best-effort mkdir in POST /api/projects,
    // which doesn't fail this request itself but corrupts later assertions
    // in this file that batch git-status/dev-server-detect across every
    // project row still in the DB. Matches this file's own dominant
    // `fs.mkdtempSync(path.join(os.tmpdir(), ...))` pattern used everywhere
    // else here.
    const homeCwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-home-"));

    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { createDir: true, allowDuplicate: true, name: "home", cwd: homeCwd },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ name: "home", cwd: homeCwd });

    const listed = await app.inject({ method: "GET", url: "/api/projects" });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toHaveLength(1);
    // Always present, even with no dock session to detect from — see the
    // "detectedDevServerPort" describe block below for the detection cases.
    expect(listed.json()[0].detectedDevServerPort).toBeNull();
    // Not a git repo — see the "currentBranch" describe block below for the
    // git-repo case.
    expect(listed.json()[0].currentBranch).toBeNull();

    await app.close();
    fs.rmSync(homeCwd, { recursive: true, force: true });
  });

  // Issue #1723 / roadmap 8.9 — the placement opt-in. "pinned" is the
  // default, so nothing changes until a user asks for "auto".
  it("defaults a new project to the pinned placement mode", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-placement-"));
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { createDir: true, allowDuplicate: true, name: "pinned-project", cwd },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().placement).toBe("pinned");

    const listed = await app.inject({ method: "GET", url: "/api/projects" });
    expect(listed.json()[0].placement).toBe("pinned");
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("opts a project into automatic placement on create, and back out of it on PATCH", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-placement-"));
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        createDir: true,
        allowDuplicate: true,
        name: "auto-project",
        cwd,
        placement: "auto",
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().placement).toBe("auto");

    const { id } = created.json();
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload: { placement: "pinned" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().placement).toBe("pinned");

    const optedIn = await app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload: { placement: "auto" },
    });
    expect(optedIn.statusCode).toBe(200);
    expect(optedIn.json().placement).toBe("auto");

    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Issue #1724 / roadmap 8.10 — the per-host cwd map. It is what makes a
  // remote host a placement CANDIDATE at all: a session runs in a
  // directory, and this says where the project is on each host.
  it("round-trips the per-host cwd map, and clears it with null", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-hostcwds-"));
    // A REAL host: the map's keys must name hosts we know about, so the
    // test registers one rather than inventing an id.
    const host = await seedHostResponse(app, {
      name: "remote-a",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const hostId = host.json().id as string;

    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: "mapped-project",
        cwd,
        placement: "auto",
        hostCwds: { [hostId]: "/srv/repo" },
      },
    });
    expect(created.statusCode).toBe(201);
    // The API speaks the shape it accepts: an object, not the column's
    // JSON encoding.
    expect(created.json().hostCwds).toEqual({ [hostId]: "/srv/repo" });

    const { id } = created.json();
    const listed = await app.inject({ method: "GET", url: "/api/projects" });
    // The list holds every project in this file's shared DB, so find ours
    // by id rather than by position.
    expect(listed.json().find((p: { id: number }) => p.id === id).hostCwds).toEqual({
      [hostId]: "/srv/repo",
    });

    const patched = await app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload: { hostCwds: { [hostId]: "/opt/repo" } },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().hostCwds).toEqual({ [hostId]: "/opt/repo" });

    // null clears the map: the project lives on its own host and nowhere
    // else, which is what an absent map means.
    const cleared = await app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload: { hostCwds: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().hostCwds).toEqual({});

    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("round-trips a per-project gitIdentity and clears it with null", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-git-identity-"));
    const identity = { name: "Ada Lovelace", email: "ada@example.com" };

    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: "ident-project",
        cwd,
        gitIdentity: identity,
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().gitIdentity).toEqual(identity);
    const id = created.json().id;

    const half = await app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload: { gitIdentity: { name: "only a name" } },
    });
    expect(half.statusCode).toBe(400);

    const changed = await app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload: { gitIdentity: { name: "Grace", email: "grace@example.com" } },
    });
    expect(changed.json().gitIdentity).toEqual({ name: "Grace", email: "grace@example.com" });

    const cleared = await app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload: { gitIdentity: null },
    });
    expect(cleared.json().gitIdentity).toBeNull();

    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Issue #2241 — placement steering flags.
  it("round-trips placementConstraints, reads back defaults, and clears them with null", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-constraints-"));

    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: "steered-project",
        cwd,
        placementConstraints: {
          platform: ["darwin"],
          allowBurst: true,
          capabilities: ["xcode"],
        },
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().placementConstraints).toEqual({
      platform: ["darwin"],
      allowBurst: true,
      capabilities: ["xcode"],
    });
    const { id } = created.json();

    const listed = await app.inject({ method: "GET", url: "/api/projects" });
    expect(listed.json().find((p: { id: number }) => p.id === id).placementConstraints).toEqual({
      platform: ["darwin"],
      allowBurst: true,
      capabilities: ["xcode"],
    });

    // A partial object fills the defaults.
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload: { placementConstraints: { platform: ["linux", "win32"], allowBurst: false } },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().placementConstraints).toEqual({
      platform: ["linux", "win32"],
      allowBurst: false,
      capabilities: [],
    });

    // Capabilities alone are a real flag, and an unknown one is rejected.
    const capsOnly = await app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload: {
        placementConstraints: {
          platform: [],
          allowBurst: false,
          capabilities: ["android-emulator"],
        },
      },
    });
    expect(capsOnly.statusCode).toBe(200);
    expect(capsOnly.json().placementConstraints.capabilities).toEqual(["android-emulator"]);
    const bad = await app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload: { placementConstraints: { platform: [], allowBurst: false, capabilities: ["gpu"] } },
    });
    expect(bad.statusCode).toBe(400);

    // null (and default-valued flags) clear them: no flags, the column's default.
    const cleared = await app.inject({
      method: "PATCH",
      url: `/api/projects/${id}`,
      payload: { placementConstraints: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().placementConstraints).toEqual({
      platform: [],
      allowBurst: false,
      capabilities: [],
    });

    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("rejects placementConstraints with an unknown or repeated platform, or a non-boolean allowBurst", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-constraints-"));
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "steer-bad", cwd },
    });
    const { id } = created.json();
    for (const bad of [
      { platform: ["freebsd"] },
      { platform: ["darwin", "darwin"] },
      { platform: [], allowBurst: "yes" },
      { platform: ["darwin"] },
    ]) {
      const res = await app.inject({
        method: "PATCH",
        url: `/api/projects/${id}`,
        payload: { placementConstraints: bad },
      });
      expect(res.statusCode).toBe(400);
    }
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("rejects a hostCwds path that is not absolute", async () => {
    // The paths become a session's working directory on THAT host, so a
    // relative one would resolve against whatever the agent's cwd
    // happened to be.
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-hostcwds-"));
    const rejected = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: "relative-map",
        cwd,
        hostCwds: { "remote-a": "relative/path" },
      },
    });
    expect(rejected.statusCode).toBe(400);
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("rejects a hostCwds key that names no known host", async () => {
    // A typo in a host id would sit in the map forever — the host it
    // names would never become a placement candidate, so the map would
    // look like it had done nothing.
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-hostcwds-"));
    const rejected = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: "typo-map",
        cwd,
        hostCwds: { "remtoe-a": "/srv/repo" },
      },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().message).toMatch(/unknown host/i);
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("rejects a hostCwds key that names a host still waiting for its agent", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-hostcwds-"));
    const host = await seedHostResponse(app, { name: "pending-box" });
    expect(host.statusCode).toBe(201);
    const rejected = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: "pending-map",
        cwd,
        hostCwds: { [host.json().id]: "/srv/repo" },
      },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().message).toMatch(/has no machine identity — re-pair it/i);
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("rejects a hostCwds value that is not a path", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-hostcwds-"));
    // An object cannot be coerced into a path (Fastify coerces a NUMBER to
    // a string, so the value has to be a shape no coercion can rescue).
    const rejected = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: "bad-map",
        cwd,
        hostCwds: { "remote-a": { nested: "not a path" } },
      },
    });
    expect(rejected.statusCode).toBe(400);
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("rejects an unknown placement mode", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-placement-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        createDir: true,
        allowDuplicate: true,
        name: "bad-placement",
        cwd,
        placement: "whatever",
      },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("lists projects in case-insensitive alphabetical order", async () => {
    const app = await buildApp();

    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { createDir: true, allowDuplicate: true, name: "zeta", cwd: "/tmp/z" },
    });
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { createDir: true, allowDuplicate: true, name: "Alpha", cwd: "/tmp/a" },
    });
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { createDir: true, allowDuplicate: true, name: "beta", cwd: "/tmp/b" },
    });
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { createDir: true, allowDuplicate: true, name: "Gamma", cwd: "/tmp/g" },
    });

    const listed = await app.inject({ method: "GET", url: "/api/projects" });
    expect(listed.statusCode).toBe(200);
    const names = listed.json().map((p: { name: string }) => p.name);
    const sorted = [...names].sort((a: string, b: string) =>
      a.localeCompare(b, undefined, { sensitivity: "base" }),
    );
    expect(names).toEqual(sorted);

    await app.close();
  });

  it("expands a leading ~ in cwd before validating, on create", async () => {
    const app = await buildApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "tilde", cwd: "~/definitely-not-here/my-project" },
    });
    // Proves expandHome() still runs before directory validation, with zero
    // filesystem side effects — the error message carries the *expanded*
    // path, not the literal `~/...` one. Not `cwd: "~"` itself: that would
    // register the developer's real $HOME and push it through
    // maybeRegisterProjectWebhook (reads a git remote) — live-fire on a
    // dev box.
    expect(created.statusCode).toBe(400);
    expect(created.json().code).toBe("PROJECT_PARENT_MISSING");
    expect(created.json().message).toContain(path.join(os.homedir(), "definitely-not-here"));
    await app.close();
  });

  it("only creates the directory when createDir is set, on create", async () => {
    const app = await buildApp();
    const cwd = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mkdir-create-")), "project");
    expect(fs.existsSync(cwd)).toBe(false);

    const withoutFlag = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "mkdir-test", cwd },
    });
    expect(withoutFlag.statusCode).toBe(400);
    expect(withoutFlag.json().code).toBe("PROJECT_DIR_MISSING");
    expect(fs.existsSync(cwd)).toBe(false);
    // No orphan row from the rejected create.
    const listedAfterReject = await app.inject({ method: "GET", url: "/api/projects" });
    expect(listedAfterReject.json().some((p: { cwd: string }) => p.cwd === cwd)).toBe(false);

    const withFlag = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "mkdir-test", cwd, createDir: true },
    });
    expect(withFlag.statusCode).toBe(201);
    expect(withFlag.json()).toMatchObject({ dirCreated: true, gitInitialized: false });
    expect(fs.existsSync(cwd)).toBe(true);
    await app.close();
  });

  it("400s when the path exists as a file, on create", async () => {
    const app = await buildApp();
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "mkdir-fail-create-"));
    const cwd = path.join(parent, "project");
    fs.writeFileSync(cwd, "i am a file, not a directory", "utf-8");

    const withoutFlag = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "mkdir-fail", cwd },
    });
    expect(withoutFlag.statusCode).toBe(400);
    expect(withoutFlag.json().code).toBe("PROJECT_PATH_NOT_A_DIRECTORY");

    const withFlag = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "mkdir-fail", cwd, createDir: true },
    });
    expect(withFlag.statusCode).toBe(400);
    expect(withFlag.json().code).toBe("PROJECT_PATH_NOT_A_DIRECTORY");
    await app.close();
  });

  it("400s with PROJECT_PARENT_MISSING (not PROJECT_DIR_MISSING) when the parent is also missing, even with createDir — the leaf-only guarantee", async () => {
    const app = await buildApp();
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "leaf-only-"));
    const cwd = path.join(base, "a", "b");

    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "leaf-only", cwd, createDir: true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("PROJECT_PARENT_MISSING");
    // Only the leaf may ever be created — never an ancestor tree.
    expect(fs.existsSync(path.join(base, "a"))).toBe(false);
    await app.close();
  });

  it("createDir against an already-existing directory is idempotent (dirCreated: false), on create", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mkdir-existing-"));

    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "mkdir-existing", cwd, createDir: true },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().dirCreated).toBe(false);
    await app.close();
  });

  it("400s PROJECT_PATH_IS_SYMLINK for a dangling symlink even with createDir, and never creates a directory at the symlink's target", async () => {
    const app = await buildApp();
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "dangling-symlink-"));
    const cwd = path.join(parent, "project");
    const target = path.join(parent, "nonexistent-target");
    fs.symlinkSync(target, cwd, "dir");

    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "dangling", cwd, createDir: true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("PROJECT_PATH_IS_SYMLINK");
    expect(fs.existsSync(target)).toBe(false);
    await app.close();
  });

  it("createDir on a remote hostId 400s with PROJECT_DIR_REMOTE_UNSUPPORTED", async () => {
    const app = await buildApp();
    const host = await seedHostResponse(app, {
      name: "remote-createdir",
      baseUrl: "http://127.0.0.1:59999",
      token: "t",
    });
    const hostId = host.json().id as string;

    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        name: "remote-createdir",
        cwd: "/remote/path",
        hostId,
        createDir: true,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("PROJECT_DIR_REMOTE_UNSUPPORTED");
    await app.close();
  });

  it("gitInit runs git init only on a freshly-created directory, on create", async () => {
    const app = await buildApp();
    const cwd = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "git-init-")), "project");

    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        name: "git-init-fresh",
        cwd,
        createDir: true,
        gitInit: true,
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ dirCreated: true, gitInitialized: true });
    expect(fs.existsSync(path.join(cwd, ".git"))).toBe(true);
    await app.close();
  });

  it("gitInit does not run on an already-existing directory, on create", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "git-init-existing-"));

    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        name: "git-init-existing",
        cwd,
        createDir: true,
        gitInit: true,
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ dirCreated: false, gitInitialized: false });
    expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false);
    await app.close();
  });

  it("still 201s with gitInitialized: false when git init itself fails, on create — Hermes review, PR #620", async () => {
    const app = await buildApp();
    const base = fs.mkdtempSync(path.join(os.tmpdir(), `${GIT_INIT_FAIL_MARKER}-`));
    const cwd = path.join(base, "project");

    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        name: "git-init-fails",
        cwd,
        createDir: true,
        gitInit: true,
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ dirCreated: true, gitInitialized: false });
    // The directory itself still exists — a failed git init doesn't undo
    // the directory creation or the project row.
    expect(fs.existsSync(cwd)).toBe(true);
    await app.close();
  });

  it("gitInit without createDir 400s with PROJECT_GIT_INIT_WITHOUT_CREATE_DIR, on create — Hermes review, PR #620", async () => {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "git-init-no-createdir-create-"));

    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "git-init-no-createdir", cwd, gitInit: true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("PROJECT_GIT_INIT_WITHOUT_CREATE_DIR");
    await app.close();
  });

  it("rejects a project missing cwd", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "no-cwd" },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("404s deleting an unknown project", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "DELETE", url: "/api/projects/999999" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("deletes a project with no sessions", async () => {
    const app = await buildApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { createDir: true, allowDuplicate: true, name: "throwaway", cwd: "/tmp" },
    });
    const { id } = created.json();

    const deleted = await app.inject({ method: "DELETE", url: `/api/projects/${id}` });
    expect(deleted.statusCode).toBe(204);

    await app.close();
  });

  describe("GET /api/projects/:id (issue #2148)", () => {
    it("returns exactly the row GET /api/projects has for that project", async () => {
      const app = await buildApp();
      try {
        const created = await app.inject({
          method: "POST",
          url: "/api/projects",
          payload: {
            createDir: true,
            allowDuplicate: true,
            name: "single-read",
            cwd: "/tmp/single-read",
          },
        });
        const { id } = created.json();

        const single = await app.inject({ method: "GET", url: `/api/projects/${id}` });
        expect(single.statusCode).toBe(200);
        const list = await app.inject({ method: "GET", url: "/api/projects" });
        const row = (list.json() as Array<{ id: number }>).find((p) => p.id === id);
        expect(single.body).toBe(JSON.stringify(row));
        expect(single.json().hostCwds).toEqual({});
        expect(single.json().hostCwdsMeta).toBeTypeOf("object");
      } finally {
        await app.close();
      }
    });

    it("serialises a remote-hosted project like its list row, degrading an unreachable host", async () => {
      const app = await buildApp();
      try {
        const host = await seedHostResponse(app, {
          name: "single-read-host",
          baseUrl: "http://127.0.0.1:1",
          token: "t",
        });
        const created = await app.inject({
          method: "POST",
          url: "/api/projects",
          payload: {
            allowDuplicate: true,
            name: "single-read-remote",
            cwd: "/x",
            hostId: host.json().id,
          },
        });
        const { id } = created.json();

        const single = await app.inject({ method: "GET", url: `/api/projects/${id}` });
        expect(single.statusCode).toBe(200);
        expect(single.json()).toMatchObject({
          id,
          currentBranch: null,
          ruleFiles: [],
          detectedDevServerPort: null,
        });
        const list = await app.inject({ method: "GET", url: "/api/projects" });
        const row = (list.json() as Array<{ id: number }>).find((p) => p.id === id);
        expect(single.body).toBe(JSON.stringify(row));
      } finally {
        await app.close();
      }
    });

    it("404s for an unknown id", async () => {
      const app = await buildApp();
      try {
        const res = await app.inject({ method: "GET", url: "/api/projects/987654" });
        expect(res.statusCode).toBe(404);
      } finally {
        await app.close();
      }
    });

    it("400s for a malformed id", async () => {
      const app = await buildApp();
      try {
        const res = await app.inject({ method: "GET", url: "/api/projects/abc" });
        expect(res.statusCode).toBe(400);
      } finally {
        await app.close();
      }
    });
  });

  describe("GET /api/projects/discover", () => {
    let root: string;

    beforeAll(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "projects-discover-root-"));
      fs.mkdirSync(path.join(root, "git-repo", ".git"), { recursive: true });
      fs.mkdirSync(path.join(root, "plain-dir"), { recursive: true });
      fs.writeFileSync(path.join(root, "not-a-dir.txt"), "");
      process.env.PROJECTS_ROOTS = root;
    });

    afterAll(() => {
      fs.rmSync(root, { recursive: true, force: true });
      delete process.env.PROJECTS_ROOTS;
    });

    it("returns candidate subdirectories, flagging git repos and skipping files", async () => {
      const app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/projects/discover" });
      expect(res.statusCode).toBe(200);

      const byName = Object.fromEntries(res.json().map((c: { name: string }) => [c.name, c]));
      expect(byName["git-repo"]).toMatchObject({
        cwd: path.join(root, "git-repo"),
        isGitRepo: true,
        isRegistered: false,
      });
      expect(byName["plain-dir"]).toMatchObject({ isGitRepo: false, isRegistered: false });
      expect(byName["not-a-dir.txt"]).toBeUndefined();

      await app.close();
    });

    it("flags a candidate already registered as a project", async () => {
      const app = await buildApp();
      await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "git-repo",
          cwd: path.join(root, "git-repo"),
        },
      });

      const res = await app.inject({ method: "GET", url: "/api/projects/discover" });
      const byName = Object.fromEntries(res.json().map((c: { name: string }) => [c.name, c]));
      expect(byName["git-repo"].isRegistered).toBe(true);

      await app.close();
    });

    it("ignores a PROJECTS_ROOTS entry that doesn't exist", async () => {
      process.env.PROJECTS_ROOTS = path.join(root, "does-not-exist");
      const app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/projects/discover" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
      process.env.PROJECTS_ROOTS = root;
      await app.close();
    });

    it("prefers settings.projectRoots (Settings -> Projects & discovery) over the PROJECTS_ROOTS env var", async () => {
      const settingsRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "projects-discover-settings-root-"),
      );
      fs.mkdirSync(path.join(settingsRoot, "from-settings"), { recursive: true });

      const app = await buildApp();
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { projectRoots: [settingsRoot] },
      });

      const res = await app.inject({ method: "GET", url: "/api/projects/discover" });
      const names = res.json().map((c: { name: string }) => c.name);
      // Only the settings-configured root is scanned — the env-configured
      // root's "git-repo"/"plain-dir" candidates must NOT appear.
      expect(names).toEqual(["from-settings"]);

      // Clearing the array falls back to the env var again.
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { projectRoots: [] },
      });
      const fallback = await app.inject({ method: "GET", url: "/api/projects/discover" });
      expect(
        fallback
          .json()
          .map((c: { name: string }) => c.name)
          .sort(),
      ).toEqual(["git-repo", "plain-dir"]);

      fs.rmSync(settingsRoot, { recursive: true, force: true });
      await app.close();
    });
  });

  describe("currentBranch (issue #96)", () => {
    it("is the branch name for a local git repo", async () => {
      const projectCwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-current-branch-"));
      fs.mkdirSync(path.join(projectCwd, ".git"));
      fs.writeFileSync(path.join(projectCwd, ".git", "HEAD"), "ref: refs/heads/feature/foo\n");

      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { createDir: true, allowDuplicate: true, name: "branchy", cwd: projectCwd },
      });

      const listed = await app.inject({ method: "GET", url: "/api/projects" });
      const project = listed.json().find((p: { id: number }) => p.id === created.json().id);
      expect(project.currentBranch).toBe("feature/foo");

      fs.rmSync(projectCwd, { recursive: true, force: true });
      await app.close();
    });

    it("is null for a project on an unreachable remote host, without failing the whole list", async () => {
      const app = await buildApp();
      const host = await seedHostResponse(app, {
        name: "branch-remote-host",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name: "remote-branch", cwd: "/x", hostId: host.json().id },
      });

      const listed = await app.inject({ method: "GET", url: "/api/projects" });
      expect(listed.statusCode).toBe(200);
      const project = listed.json().find((p: { id: number }) => p.id === created.json().id);
      expect(project.currentBranch).toBeNull();
      // Issue #431, Hermes review on PR #458 — currentBranch and ruleFiles
      // now fetch concurrently (Promise.all) instead of in series; each
      // keeps its own independent catch, so one host failure degrades both
      // to their own empty value rather than one masking the other.
      expect(project.ruleFiles).toEqual([]);

      await app.close();
    });

    // Issue #431, Hermes review on PR #458 (round 6) — getRemoteHostClient()
    // throws SYNCHRONOUSLY for a hostId with no matching host row (this
    // repo's hostId FK is deliberately unenforced at the SQLite level — see
    // schema.ts — and DELETE /api/hosts/:id?cascade=true is a real,
    // reachable way to leave a project's hostId dangling like this). The
    // round-4 concurrency refactor hoisted that call outside its own
    // try/catch, so this single project's dangling hostId used to 500 the
    // ENTIRE GET /api/projects list instead of just its own row degrading.
    it("degrades a single project with a dangling hostId instead of 500ing the whole list", async () => {
      const app = await buildApp();
      const host = await seedHostResponse(app, {
        name: "dangling-host",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          name: "dangling-hostid-project",
          cwd: "/x",
          hostId: host.json().id,
        },
      });
      const otherLocal = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          createDir: true,
          name: "still-fine-local",
          cwd: fs.mkdtempSync(path.join(os.tmpdir(), "dangling-hostid-sibling-")),
        },
      });

      // schema.ts is explicit that projects.hostId's FK isn't enforced at
      // the SQLite level — deleting the host row directly (not via
      // DELETE /api/hosts, whose ?cascade=true also deletes the projects
      // themselves, never leaving one dangling) reproduces the case a
      // stale/corrupted row would: a project whose hostId no longer
      // resolves to any host at all.
      const { hosts } = await import("../../src/db/schema.js");
      const { eq } = await import("drizzle-orm");
      app.db.delete(hosts).where(eq(hosts.id, host.json().id)).run();

      const listed = await app.inject({ method: "GET", url: "/api/projects" });
      expect(listed.statusCode).toBe(200);
      const danglingProject = listed.json().find((p: { id: number }) => p.id === created.json().id);
      expect(danglingProject.currentBranch).toBeNull();
      expect(danglingProject.ruleFiles).toEqual([]);
      // The sibling local project's own row must be unaffected.
      const sibling = listed.json().find((p: { id: number }) => p.id === otherLocal.json().id);
      expect(sibling.currentBranch).not.toBeUndefined();

      await app.close();
    });
  });

  describe("multi-host (issue #26)", () => {
    it("rejects creating a project with an unknown hostId", async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name: "orphan", cwd: "/x", hostId: "does-not-exist" },
      });
      expect(res.statusCode).toBe(400);
      await app.close();
    });

    it("stores a remote project's cwd raw, without local ~-expansion", async () => {
      const app = await buildApp();
      const host = await seedHostResponse(app, {
        name: "box",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          name: "remote",
          cwd: "~/on-the-agent",
          hostId: host.json().id,
        },
      });
      expect(created.statusCode).toBe(201);
      // Expanding against *this* process's home dir would be wrong — issue
      // #26's landmine #3: a remote cwd must resolve on the agent's own
      // filesystem, so the primary stores/forwards it untouched.
      expect(created.json().cwd).toBe("~/on-the-agent");
      await app.close();
    });

    it("keys discovery's isRegistered match by (hostId, cwd), not cwd alone", async () => {
      const app = await buildApp();
      const host = await seedHostResponse(app, {
        name: "box-2",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const hostId = host.json().id as string;
      // A *local* project at the same cwd a remote discover candidate would
      // report must not make that remote candidate look already-registered.
      await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          createDir: true,
          allowDuplicate: true,
          name: "same-path-local",
          cwd: "/shared/path",
        },
      });

      const res = await app.inject({
        method: "GET",
        url: `/api/projects/discover?hostId=${hostId}`,
      });
      // The unreachable remote host makes discovery itself fail — 503,
      // never a false "isRegistered" derived from the local project above.
      expect(res.statusCode).toBe(503);
      await app.close();
    });

    it("404s discovery for an unknown hostId", async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: "GET",
        url: "/api/projects/discover?hostId=does-not-exist",
      });
      expect(res.statusCode).toBe(404);
      await app.close();
    });
  });

  describe("detectedDevServerPort (issue #28 phase 7)", () => {
    it("is null for a project with an active dock session this process hasn't tracked in PtyManager", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { createDir: true, allowDuplicate: true, name: "untracked-dock", cwd: "/tmp" },
      });
      const projectId = created.json().id as number;

      // Seeded straight into the DB, not via POST /api/sessions: this
      // process's own PtyManager never spawned/attached it (app.pty.get
      // returns undefined either way), so this only exercises the
      // dock-session *query* and grouping, not a real PTY.
      const { sessions } = await import("../../src/db/schema.js");
      app.db.insert(sessions).values({ projectId, command: "npm run dev", kind: "dock" }).run();

      const listed = await app.inject({ method: "GET", url: "/api/projects" });
      const project = listed.json().find((p: { id: number }) => p.id === projectId);
      expect(project.detectedDevServerPort).toBeNull();

      await app.close();
    });

    it("is null for a remote-hosted project, even with an active local-looking dock session row", async () => {
      const app = await buildApp();
      const host = await seedHostResponse(app, {
        name: "detect-box",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name: "remote-dock", cwd: "/x", hostId: host.json().id },
      });
      const projectId = created.json().id as number;

      const { sessions } = await import("../../src/db/schema.js");
      app.db.insert(sessions).values({ projectId, command: "npm run dev", kind: "dock" }).run();

      const listed = await app.inject({ method: "GET", url: "/api/projects" });
      const project = listed.json().find((p: { id: number }) => p.id === projectId);
      expect(project.detectedDevServerPort).toBeNull();

      await app.close();
    });

    it("ignores a killed or terminal-kind session, only ever considering active dock sessions", async () => {
      const app = await buildApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { createDir: true, allowDuplicate: true, name: "mixed-sessions", cwd: "/tmp" },
      });
      const projectId = created.json().id as number;

      const { sessions } = await import("../../src/db/schema.js");
      app.db
        .insert(sessions)
        .values([
          { projectId, command: "npm run dev", kind: "dock", status: "killed" },
          { projectId, command: "bash", kind: "terminal", status: "active" },
        ])
        .run();

      // Not a security/correctness assertion beyond "the route doesn't
      // crash or misclassify these" — with no *active dock* session at all,
      // the result is still null regardless of what PtyManager itself
      // would have returned.
      const listed = await app.inject({ method: "GET", url: "/api/projects" });
      const project = listed.json().find((p: { id: number }) => p.id === projectId);
      expect(project.detectedDevServerPort).toBeNull();

      await app.close();
    });
  });
});
