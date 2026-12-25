import fs from "node:fs/promises";
import path from "node:path";
import { resolveScopeCgroupPaths } from "../cgroup-inventory.js";
import { listOwnedScopes } from "../session-process.js";

/** How long a CPU sample waits before asking systemd again about an id it could not resolve. */
const UNRESOLVED_RETRY_MS = 30_000;

/**
 * Per-session cgroup readings for the systemd backend. A scope's cgroup path is
 * resolved once and kept while the cgroup exists, so that reading a known
 * session is file reads only and starts no process.
 */
export class ScopeCgroups {
  private readonly paths = new Map<string, string>();
  /** When an id that could not be resolved may be tried again by `cpu()`. */
  private readonly retryAt = new Map<string, number>();

  constructor(
    private readonly ownedDirs: ReadonlySet<string>,
    private readonly instanceId: string,
    private readonly prefix: string,
    private readonly cgroupRoot = "/sys/fs/cgroup",
  ) {}

  /** Drop what is known about `id`: its scope is being stopped or replaced. */
  forget(id: string): void {
    this.paths.delete(id);
    this.retryAt.delete(id);
  }

  async memory(ids: string[]): Promise<Map<string, number>> {
    await this.resolve(ids.filter((id) => !this.paths.has(id)));
    return this.read(ids, "memory.current", /^(\d+)\s*$/);
  }

  async cpu(ids: string[]): Promise<Map<string, number>> {
    const now = performance.now();
    await this.resolve(
      ids.filter((id) => !this.paths.has(id) && now >= (this.retryAt.get(id) ?? 0)),
    );
    for (const id of ids) {
      if (!this.paths.has(id) && now >= (this.retryAt.get(id) ?? 0)) {
        this.retryAt.set(id, now + UNRESOLVED_RETRY_MS);
      }
    }
    return this.read(ids, "cpu.stat", /^usage_usec (\d+)$/m);
  }

  private async resolve(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const { owned } = await listOwnedScopes(this.ownedDirs, this.instanceId, {
      states: "active",
      prefix: this.prefix,
    });
    const unitToId = new Map<string, string>();
    for (const [id, unit] of owned) {
      if (ids.includes(id)) unitToId.set(unit, id);
    }
    for (const [unit, group] of await resolveScopeCgroupPaths([...unitToId.keys()])) {
      const id = unitToId.get(unit);
      if (id === undefined) continue;
      this.paths.set(id, group);
      this.retryAt.delete(id);
    }
  }

  private async read(ids: string[], file: string, pattern: RegExp): Promise<Map<string, number>> {
    const values = new Map<string, number>();
    for (const id of ids) {
      const group = this.paths.get(id);
      if (group === undefined) continue;
      const dir = path.join(this.cgroupRoot, group);
      try {
        const match = pattern.exec(await fs.readFile(path.join(dir, file), "utf8"));
        const value = Number(match?.[1]);
        if (Number.isSafeInteger(value)) values.set(id, value);
      } catch {
        // Either the scope has exited, or only this controller's file is
        // unavailable. Only the first makes the path worth resolving again.
        await fs.access(dir).catch(() => this.paths.delete(id));
      }
    }
    return values;
  }
}
