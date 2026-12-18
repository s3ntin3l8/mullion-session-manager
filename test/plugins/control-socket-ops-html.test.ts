import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import sensible from "@fastify/sensible";

vi.mock("../../src/services/control-session-authority.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionRowIsActive: (_app: unknown, id: string) => id !== "99",
}));

const { htmlOps } = await import("../../src/plugins/control-socket-ops-html.js");
const { sessionHtmlItemsRoute } = await import("../../src/routes/session-html-items.js");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "html-op-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const app = () => ({ pty: { sessionsDir: dir }, log: { error: vi.fn() } }) as never;

async function call(conn: Record<string, unknown>, body: Record<string, unknown>) {
  const replies: { ok?: boolean; status?: number; result?: unknown; error?: string }[] = [];
  await htmlOps["sessions.show_html"].handler({
    app: app(),
    conn: conn as never,
    id: 1,
    body,
    reply: (r) => replies.push(r),
  });
  return replies[0];
}

describe("sessions.show_html", () => {
  it("is reachable at full scope too (auth-disabled primary)", () => {
    expect(htmlOps["sessions.show_html"].scopes).toEqual(["full", "session"]);
  });

  it("writes the caller's own session", async () => {
    const reply = await call({ scope: "session", sessionId: "7" }, { title: "T", html: "<b/>" });
    expect(reply).toMatchObject({ ok: true, result: { sessionId: 7, id: 1, title: "T" } });
    expect(fs.existsSync(path.join(dir, "7.show-html", "1.html"))).toBe(true);
  });

  it("at full scope writes the named session, and needs one", async () => {
    const named = await call(
      { scope: "full", sessionId: null },
      { sessionId: "7", title: "T", html: "<b/>" },
    );
    expect(named).toMatchObject({ ok: true, result: { sessionId: 7 } });
    const unnamed = await call({ scope: "full", sessionId: null }, { title: "T", html: "<b/>" });
    expect(unnamed).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses to write another session", async () => {
    const reply = await call(
      { scope: "session", sessionId: "7" },
      { sessionId: "8", title: "T", html: "<b/>" },
    );
    expect(reply).toMatchObject({ ok: false, status: 403 });
    expect(fs.existsSync(path.join(dir, "8.show-html"))).toBe(false);
  });

  it("enforces the size limit and an active session", async () => {
    const big = await call(
      { scope: "session", sessionId: "7" },
      { title: "T", html: "x".repeat(512 * 1024 + 1) },
    );
    expect(big).toMatchObject({ ok: false, status: 413 });
    const gone = await call({ scope: "session", sessionId: "99" }, { title: "T", html: "x" });
    expect(gone).toMatchObject({ ok: false, status: 409 });
  });
});

describe("html item routes", () => {
  async function server() {
    const f = Fastify();
    await f.register(sensible);
    f.decorate("pty", { sessionsDir: dir } as never);
    await f.register(sessionHtmlItemsRoute);
    return f;
  }

  it("lists and returns items as JSON, never as a document", async () => {
    await call({ scope: "session", sessionId: "7" }, { title: "T", html: "<script>x</script>" });
    const f = await server();
    const list = await f.inject("/api/sessions/7/html-items");
    expect(list.json()).toMatchObject([{ id: 1, title: "T" }]);
    const one = await f.inject("/api/sessions/7/html-items/1");
    expect(one.headers["content-type"]).toMatch(/^application\/json/);
    expect(one.json()).toMatchObject({ html: "<script>x</script>" });
    const summary = await f.inject("/api/html-items");
    expect(summary.json()).toMatchObject([{ sessionId: 7, latestId: 1 }]);
    await f.close();
  });

  it("404s a missing or malformed item and 400s a bad session id", async () => {
    const f = await server();
    expect((await f.inject("/api/sessions/7/html-items/5")).statusCode).toBe(404);
    expect((await f.inject("/api/sessions/7/html-items/..%2F1")).statusCode).toBe(404);
    expect((await f.inject("/api/sessions/abc/html-items")).statusCode).toBe(400);
    await f.close();
  });
});
