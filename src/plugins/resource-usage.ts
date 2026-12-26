import os from "node:os";
import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { createResourceSampler, type ResourceSampler } from "../services/resource-usage.js";
import { createResourceManager, type ResourceManager } from "../services/resource-manager.js";
import { currentBackgroundShare, followResourceManager } from "../services/background-pool.js";
import { createStartProbe } from "../services/host-start-probe.js";
import { createDarwinMemoryReader } from "../services/host-memory.js";
import { getAvailableHostCores } from "../services/host-resources.js";

declare module "fastify" {
  interface FastifyInstance {
    resourceUsage: ResourceSampler;
    resourceManager: ResourceManager;
  }
}

// Registered for BOTH roles, after ptyPlugin: each host measures its own.
export const resourceUsagePlugin = fp(async (app: FastifyInstance) => {
  const sampler = createResourceSampler({
    backgroundSessionIds: () => app.pty.backgroundSessionIds(),
    sampleCpu: (ids) => app.pty.sampleSessionCpu(ids),
    sampleMemory: (ids) => app.pty.sampleSessionMemory(ids),
    onError: (err) => app.log.debug({ err }, "could not sample background sessions"),
  });
  app.decorate("resourceUsage", sampler);
  const startProbe = createStartProbe();
  const darwinMemory = process.platform === "darwin" ? createDarwinMemoryReader() : null;
  const manager = createResourceManager({
    sampler,
    logicalCores: () => getAvailableHostCores(),
    sessionIds: () => app.pty.backgroundSessionIds(),
    inTurn: (id) => app.pty.agentInTurn(id),
    share: () => currentBackgroundShare(app),
    totalMemoryBytes: () => os.totalmem(),
    // macOS counts only unused pages as free, not what it can reclaim.
    freeMemoryBytes: () => (process.platform === "darwin" ? null : os.freemem()),
    ...(darwinMemory ? { overloadFreeMemoryBytes: darwinMemory.read } : {}),
    startProbe,
    // Watches the host while no background session runs, too.
    hostCpus: () => os.cpus().map((cpu) => cpu.times),
    log: app.log,
  });
  app.decorate("resourceManager", manager);
  // After the manager's own sample listener, so it reads this sample's decision.
  const stopFollowing = followResourceManager(app, sampler);
  // Also after the manager's: each background session's number, in its file.
  const stopWriting = sampler.onSample(() => app.pty.writeWorkerNumbers(manager.current()));
  app.pty.setWorkerNumberSource((id) => manager.workersForLaunch(id));
  const unsubscribe = app.pty.onBackgroundSpawn(() => sampler.sync());
  // A session adopted before this plugin registered has already spawned.
  app.addHook("onReady", async () => sampler.sync());
  app.addHook("onClose", async () => {
    unsubscribe();
    stopWriting();
    manager.stop();
    await Promise.all([startProbe.stop(), darwinMemory?.stop()]);
    sampler.stop();
    await stopFollowing();
  });
});
