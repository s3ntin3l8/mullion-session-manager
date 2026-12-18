import { describe, it, expect, afterEach } from "vitest";
import type net from "node:net";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { MullionClient } from "../../src/mcp/client.mjs";
import {
  listen,
  serveControlRequests,
  type ControlRequest,
} from "../helpers/mcp-client-harness.js";

// MullionClient's ownSessionId (MULLION_SESSION_ID) fallback (split from client.test.ts).

describe("MullionClient (issue #271)", () => {
  let dir: string;
  let server: net.Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  describe("control-socket ops (issue #134 part 2)", () => {
    async function startControlServer(
      onRequest: (msg: ControlRequest, socket: net.Socket) => void,
    ) {
      dir = mkdtempSync(path.join(os.tmpdir(), "mullion-mcp-control-"));
      const socketPath = path.join(dir, "mullion.sock");
      server = await listen(socketPath);
      serveControlRequests(server, onRequest);
      return socketPath;
    }

    // Issue #1291 — ownSessionId (MULLION_SESSION_ID) fallback, for the
    // auth-disabled-host case where the control socket itself has no
    // pinned session to resolve "self" from. Hermes review, PR #1292: the
    // fallback is a RETRY on the specific "no pin" 400, never an eager
    // substitution — so every "falls back" test below drives a first
    // failing attempt, and a companion "does not retry" test locks in
    // that the already-working (real session-scope) case takes no extra
    // round trip at all.
    describe("ownSessionId fallback (issue #1291)", () => {
      it("getScrollback retries with MULLION_SESSION_ID after the direct attempt 400s", async () => {
        let calls = 0;
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("sessions.scrollback");
          calls += 1;
          if (calls === 1) {
            expect(msg.body).toEqual({});
            socket.write(
              `${JSON.stringify({ id: msg.id, ok: false, status: 400, error: "'sessionId' is required" })}\n`,
            );
            return;
          }
          expect(msg.body).toEqual({ sessionId: "42" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { b64: "" } })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await client.getScrollback(undefined);
        expect(calls).toBe(2);
      });

      it("showHtml retries with MULLION_SESSION_ID after the direct attempt 400s", async () => {
        let calls = 0;
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("sessions.show_html");
          calls += 1;
          if (calls === 1) {
            socket.write(
              `${JSON.stringify({ id: msg.id, ok: false, status: 400, error: "'sessionId' is required" })}\n`,
            );
            return;
          }
          expect(msg.body).toEqual({ title: "T", html: "<b/>", sessionId: "42" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { id: 1 } })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await client.showHtml("T", "<b/>");
        expect(calls).toBe(2);
      });

      it("getScrollback does not retry when the direct attempt already succeeds", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.body).toEqual({});
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { b64: "" } })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await client.getScrollback(undefined);
      });

      it("getScrollback prefers an explicit sessionId over MULLION_SESSION_ID", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.body).toEqual({ sessionId: "7" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { b64: "" } })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await client.getScrollback("7");
      });

      it("spawnChildSession retries with MULLION_SESSION_ID after the direct attempt 400s", async () => {
        let calls = 0;
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("sessions.spawn_child");
          calls += 1;
          if (calls === 1) {
            expect(msg.body).toEqual({ command: "bash" });
            socket.write(
              `${JSON.stringify({ id: msg.id, ok: false, status: 400, error: "'parentSessionId' is required" })}\n`,
            );
            return;
          }
          expect(msg.body).toEqual({ command: "bash", parentSessionId: "42" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 201, result: { id: 5 } })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await client.spawnChildSession({ command: "bash" });
        expect(calls).toBe(2);
      });

      it("spawnChildSession does not retry when the direct attempt already succeeds", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.body).toEqual({ command: "bash" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 201, result: { id: 5 } })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await client.spawnChildSession({ command: "bash" });
      });

      // Hermes review, PR #1292 — the fallback must only fire after the
      // direct (empty-body) attempt actually fails with the "no pin"
      // 400, never unconditionally, so the already-working session-scope
      // path never pays for or risks the sessions.get-derived lookup.
      it("listActions retries via sessions.get only after the direct attempt 400s", async () => {
        let actionsCalls = 0;
        const socketPath = await startControlServer((msg, socket) => {
          if (msg.op === "sessions.get") {
            expect(msg.body).toEqual({ sessionId: "42" });
            socket.write(
              `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { id: 42, projectId: 3 } })}\n`,
            );
            return;
          }
          expect(msg.op).toBe("projects.actions");
          actionsCalls += 1;
          if (actionsCalls === 1) {
            expect(msg.body).toEqual({});
            socket.write(
              `${JSON.stringify({ id: msg.id, ok: false, status: 400, error: "'projectId' is required" })}\n`,
            );
            return;
          }
          expect(msg.body).toEqual({ projectId: "3" });
          socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result: [] })}\n`);
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await client.listActions(undefined);
        expect(actionsCalls).toBe(2);
      });

      it("listActions does not retry when the direct attempt already succeeds", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("projects.actions");
          expect(msg.body).toEqual({});
          socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result: [] })}\n`);
        });
        // MULLION_SESSION_ID is set (as it always is inside a real session),
        // but with no failure to recover from, sessions.get must never fire —
        // this is the genuinely-session-scoped case working exactly as it
        // did before this fix, no extra round trip at all.
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await client.listActions(undefined);
      });

      it("listActions rethrows the original 400 when its own session has no project", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          if (msg.op === "sessions.get") {
            socket.write(
              `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { id: 42, projectId: null } })}\n`,
            );
            return;
          }
          expect(msg.op).toBe("projects.actions");
          expect(msg.body).toEqual({});
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: false, status: 400, error: "'projectId' is required" })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await expect(client.listActions(undefined)).rejects.toThrow("'projectId' is required");
      });

      // Hermes review, PR #1292 — the retry must key off the exact
      // "no pin" message, not just "any 400", so an unrelated 400 doesn't
      // trigger a sessions.get lookup and mask the real error behind a
      // different one.
      it("listActions does not retry on an unrelated 400", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("projects.actions");
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: false, status: 400, error: "something else entirely" })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await expect(client.listActions(undefined)).rejects.toThrow("something else entirely");
      });

      // Hermes review, PR #1292 — the sessions.get lookup itself can fail
      // (e.g. a stale/deleted MULLION_SESSION_ID); that failure must not
      // mask the canonical "'projectId' is required" this whole retry
      // exists to recover from.
      it("listActions rethrows the original 400 when the sessions.get lookup itself fails", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          if (msg.op === "sessions.get") {
            socket.write(
              `${JSON.stringify({ id: msg.id, ok: false, status: 404, error: "session not found" })}\n`,
            );
            return;
          }
          expect(msg.op).toBe("projects.actions");
          expect(msg.body).toEqual({});
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: false, status: 400, error: "'projectId' is required" })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await expect(client.listActions(undefined)).rejects.toThrow("'projectId' is required");
      });
    });
  });
});
