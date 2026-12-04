/**
 * The same-repo checkout fixture (issue #2231: one project per repo), shared
 * by test/routes/projects-duplicate-prevention.test.ts and
 * test/routes/projects-checkouts.test.ts since #3701 split them apart.
 *
 * `useSameRepoCheckouts()` gives every test a fresh temp directory, `base`,
 * and removes it afterwards; `checkout()` fakes a git clone under it whose
 * `origin` is `ORIGIN` unless told otherwise. `base` is a live ESM binding:
 * a suite that imports it sees the current test's directory.
 */
import { beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { seedHostResponse } from "./hosts.js";

export const ORIGIN = "git@github.com:acme/dup.git";
export let base: string;

export function checkout(name: string, origin: string | null = ORIGIN): string {
  const cwd = path.join(base, name);
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  if (origin) {
    fs.writeFileSync(path.join(cwd, ".git", "config"), `[remote "origin"]\n\turl = ${origin}\n`);
  }
  return cwd;
}

export async function addHost(app: FastifyInstance, name: string) {
  const res = await seedHostResponse(app, { name, baseUrl: "http://127.0.0.1:1", token: "t" });
  return res.json().id as string;
}

export function useSameRepoCheckouts(): void {
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "projects-dup-"));
  });
  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });
}
