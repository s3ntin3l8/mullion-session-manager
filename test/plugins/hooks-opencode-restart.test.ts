import { describe, it, expect, afterEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  closeHooksApp,
  fakeChildProcess,
  fakeNodePty,
  openSession,
} from "../helpers/hooks-socket.js";
import { createFakeCtx } from "../hooks/helpers/opencode-ctx.js";
import { MullionHookEmitter, ev } from "../hooks/helpers/opencode-emitter.js";

// Issue #4445 — an opencode turn that ends while Mullion restarts. The real
// plugin against the real hook server plugin (fakes as in hooks.test.ts).

vi.mock("node-pty", () => fakeNodePty());
vi.mock("node:child_process", async (actual) =>
  fakeChildProcess(await actual<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");

let app: Awaited<ReturnType<typeof buildApp>> | null = null;
let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  await closeHooksApp(app);
  app = null;
  delete process.env.MULLION_HOOK_SOCKET;
  delete process.env.MULLION_HOOK_TOKEN;
  delete process.env.MULLION_FORWARDER_STOP_RETRY_DELAYS_MS;
});

async function boot() {
  app = await buildApp();
  await app.ready();
  return app;
}

describe("opencode turn end across a restart", () => {
  it("is recorded exactly once after the server is back and the session adopted", async () => {
    process.env.MULLION_FORWARDER_STOP_RETRY_DELAYS_MS = Array(200).fill(50).join(",");
    const first = await boot();
    const session = openSession(first);
    process.env.MULLION_HOOK_SOCKET = first.pty.hookSocketPath;
    process.env.MULLION_HOOK_TOKEN = session.hookToken;

    const fake = createFakeCtx();
    cleanup = (await MullionHookEmitter.setup(fake.ctx)) as () => Promise<void>;
    const before = vi.spyOn(session, "emitHookEvent");
    fake.push(ev("session.execution.started", { sessionID: "ses" }));
    await expect.poll(() => before.mock.calls.length).toBeGreaterThanOrEqual(2);

    await first.close();
    app = null;
    fake.push(ev("session.execution.succeeded", { sessionID: "ses" }));

    const second = await boot();
    // Up but not yet adopted: the delivery is refused and retried.
    const refused = vi.spyOn(second.pty, "resolveToken");
    await expect.poll(() => refused.mock.calls.length).toBeGreaterThanOrEqual(1);
    const dispatched = vi.spyOn(openSession(second), "emitHookEvent");

    const turnEnds = () =>
      dispatched.mock.calls.filter(
        ([message]) =>
          message.kind === "progress" && "phase" in message && message.phase === "done",
      );
    await expect.poll(() => turnEnds().length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(turnEnds()).toHaveLength(1);
  });
});
