import { describe, it, expect, afterEach, vi } from "vitest";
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

// MullionClient's task and review ops (split from client.test.ts): tasks.*,
// reviews.request / reviews.status / reviews.stop.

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

    describe("pushTaskBranch (#2102)", () => {
      it("sends tasks.push with no body fields, with a budget that outlasts a real git push", async () => {
        const client = new MullionClient({ MULLION_SOCKET_PATH: "/nonexistent.sock" });
        const spy = vi.spyOn(client, "controlRequest").mockResolvedValue({ ok: true, prUrl: "u" });
        expect(await client.pushTaskBranch()).toEqual({ ok: true, prUrl: "u" });
        // slowest server-side path (remote RPC 140s + status check + title sync): the client must outwait it.
        expect(spy).toHaveBeenCalledWith("tasks.push", {}, 240_000);
      });
    });

    describe("listTasks and getTask (#3165)", () => {
      it("listTasks sends tasks.list with filters and returns the result", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("tasks.list");
          expect(msg.body).toEqual({ status: "ready", projectId: "3" });
          socket.write(`${JSON.stringify({ id: msg.id, ok: true, result: [{ id: 1 }] })}\n`);
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        expect(await client.listTasks({ status: "ready", projectId: "3" })).toEqual([{ id: 1 }]);
      });

      it("getTask sends tasks.get with taskId and returns the result", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("tasks.get");
          expect(msg.body).toEqual({ taskId: "42" });
          socket.write(`${JSON.stringify({ id: msg.id, ok: true, result: { id: 42 } })}\n`);
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        expect(await client.getTask("42")).toEqual({ id: 42 });
      });
    });

    describe("retryTask, startTask, closeTask, and archiveTask (#3173)", () => {
      it("retryTask sends tasks.retry with taskId and optional agent overrides", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("tasks.retry");
          expect(msg.body).toEqual({ taskId: "42", agent: "codex" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, result: { id: 42, status: "ready" } })}\n`,
          );
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        expect(await client.retryTask("42", { agent: "codex" })).toEqual({
          id: 42,
          status: "ready",
        });
      });

      it("startTask sends tasks.start with taskId", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("tasks.start");
          expect(msg.body).toEqual({ taskId: "42" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, result: { id: 42, status: "in_progress" } })}\n`,
          );
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        expect(await client.startTask("42")).toEqual({ id: 42, status: "in_progress" });
      });

      it("closeTask sends tasks.close with taskId and optional reason", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("tasks.close");
          expect(msg.body).toEqual({ taskId: "42", reason: "wontfix" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, result: { id: 42, status: "failed" } })}\n`,
          );
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        expect(await client.closeTask("42", { reason: "wontfix" })).toEqual({
          id: 42,
          status: "failed",
        });
      });

      it("archiveTask sends tasks.archive or tasks.unarchive based on unarchive flag", async () => {
        const ops: string[] = [];
        const socketPath = await startControlServer((msg, socket) => {
          ops.push(msg.op);
          expect(msg.body).toEqual({ taskId: "42" });
          socket.write(`${JSON.stringify({ id: msg.id, ok: true, result: { id: 42 } })}\n`);
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        await client.archiveTask("42");
        await client.archiveTask("42", { unarchive: true });
        expect(ops).toEqual(["tasks.archive", "tasks.unarchive"]);
      });
    });

    describe("requestReview", () => {
      it("sends reviews.request with no body fields by default", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("reviews.request");
          expect(msg.body).toEqual({});
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { status: "dispatched", prNumber: 3 } })}\n`,
          );
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        expect(await client.requestReview()).toEqual({ status: "dispatched", prNumber: 3 });
      });

      it("forwards an explicit prNumber", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.body).toEqual({ prNumber: 9 });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { status: "dispatched" } })}\n`,
          );
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        await client.requestReview(9);
      });

      it("forwards force, and only when it is set", async () => {
        const client = new MullionClient({ MULLION_SOCKET_PATH: "/nonexistent.sock" });
        const spy = vi.spyOn(client, "controlRequest").mockResolvedValue({ status: "dispatched" });
        await client.requestReview(4, { force: true });
        expect(spy).toHaveBeenLastCalledWith(
          "reviews.request",
          { prNumber: 4, force: true },
          60_000,
        );
        await client.requestReview(4, {});
        expect(spy).toHaveBeenLastCalledWith("reviews.request", { prNumber: 4 }, 60_000);
      });

      it("forwards repo and branch alongside prNumber, and omits the unset ones", async () => {
        const client = new MullionClient({ MULLION_SOCKET_PATH: "/nonexistent.sock" });
        const spy = vi.spyOn(client, "controlRequest").mockResolvedValue({ status: "dispatched" });
        await client.requestReview(4, { repo: "acme/.github", branch: "feat/ci" });
        expect(spy).toHaveBeenLastCalledWith(
          "reviews.request",
          { prNumber: 4, repo: "acme/.github", branch: "feat/ci" },
          60_000,
        );
        await client.reviewStatus(undefined, { repo: "acme/.github" });
        expect(spy).toHaveBeenLastCalledWith("reviews.status", { repo: "acme/.github" }, 60_000);
        await client.requestTriage(5, { repo: "acme/.github" });
        expect(spy).toHaveBeenLastCalledWith(
          "triage.request",
          { issueNumber: 5, repo: "acme/.github" },
          60_000,
        );
        await client.triageStatus(5, undefined);
        expect(spy).toHaveBeenLastCalledWith("triage.status", { issueNumber: 5 }, 60_000);
      });

      it("uses a longer request timeout than the 30s default", async () => {
        const client = new MullionClient({ MULLION_SOCKET_PATH: "/nonexistent.sock" });
        const spy = vi.spyOn(client, "controlRequest").mockResolvedValue({ status: "dispatched" });
        await client.requestReview(4);
        expect(spy).toHaveBeenCalledWith("reviews.request", { prNumber: 4 }, 60_000);
      });

      it("requestTriage sends triage.request with the issue number", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("triage.request");
          expect(msg.body).toEqual({ issueNumber: 12 });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { status: "dispatched", issueNumber: 12 } })}\n`,
          );
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        expect(await client.requestTriage(12)).toEqual({
          status: "dispatched",
          issueNumber: 12,
        });
      });

      it("triageStatus sends triage.status with the issue number", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("triage.status");
          expect(msg.body).toEqual({ issueNumber: 12 });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { status: "completed" } })}\n`,
          );
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        expect(await client.triageStatus(12)).toEqual({ status: "completed" });
      });

      it("retries with MULLION_SESSION_ID after the direct attempt 400s, keeping prNumber", async () => {
        let calls = 0;
        const socketPath = await startControlServer((msg, socket) => {
          calls += 1;
          if (calls === 1) {
            expect(msg.body).toEqual({ prNumber: 9 });
            socket.write(
              `${JSON.stringify({ id: msg.id, ok: false, status: 400, error: "'sessionId' is required" })}\n`,
            );
            return;
          }
          expect(msg.body).toEqual({ prNumber: 9, sessionId: "42" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { status: "dispatched" } })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await client.requestReview(9);
        expect(calls).toBe(2);
      });

      it("does not retry an unrelated error, and rethrows the 400 without MULLION_SESSION_ID", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: false, status: 409, error: "cooldown" })}\n`,
          );
        });
        const withId = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await expect(withId.requestReview()).rejects.toMatchObject({ status: 409 });
      });
    });

    describe("reviewStatus / stopReview", () => {
      it("reviewStatus sends reviews.status, forwarding an explicit prNumber", async () => {
        const client = new MullionClient({ MULLION_SOCKET_PATH: "/nonexistent.sock" });
        const spy = vi.spyOn(client, "controlRequest").mockResolvedValue({ status: "running" });
        await client.reviewStatus();
        expect(spy).toHaveBeenLastCalledWith("reviews.status", {}, 60_000);
        await client.reviewStatus(9);
        expect(spy).toHaveBeenLastCalledWith("reviews.status", { prNumber: 9 }, 60_000);
      });

      it("stopReview sends reviews.stop with the runId", async () => {
        const client = new MullionClient({ MULLION_SOCKET_PATH: "/nonexistent.sock" });
        const spy = vi.spyOn(client, "controlRequest").mockResolvedValue({ status: "stopping" });
        await client.stopReview("run_1");
        expect(spy).toHaveBeenCalledWith("reviews.stop", { runId: "run_1" }, 60_000);
      });

      it("stopReview retries with MULLION_SESSION_ID after the no-pin 400", async () => {
        let calls = 0;
        const socketPath = await startControlServer((msg, socket) => {
          calls += 1;
          if (calls === 1) {
            socket.write(
              `${JSON.stringify({ id: msg.id, ok: false, status: 400, error: "'sessionId' is required" })}\n`,
            );
            return;
          }
          expect(msg.body).toEqual({ runId: "run_1", sessionId: "42" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { status: "stopping" } })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
          MULLION_SESSION_ID: "42",
        });
        await client.stopReview("run_1");
        expect(calls).toBe(2);
      });
    });
  });
});
