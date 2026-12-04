import { describe, it, expect, vi } from "vitest";
import { runCommand } from "../../src/cli/core.mjs";
import { MullionSocketError } from "../../src/cli/client.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

describe("runCommand", () => {
  describe("session commands", () => {
    it("session list forwards --project/--kind as query fields", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "list", "--project", "1", "--kind", "dock"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.list", {
        projectId: "1",
        kind: "dock",
      });
    });

    it("session get uses the positional id, falling back to --session", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "get", "5"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.get", { sessionId: "5" });

      await runCommand(["session", "get", "--session", "9"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.get", { sessionId: "9" });
    });

    // Issue #1457 — mirrors mcp/client.mjs's own ownSessionId retry (issue
    // #1291/#1292): on an auth-disabled host the control socket has no
    // pinned session to resolve "self" from, so the omit-it-to-target-
    // yourself shape 400s there. Retry against MULLION_SESSION_ID, never an
    // eager substitution — a "does not retry" companion test locks in that
    // the already-working (real session-scope) case takes no extra round
    // trip at all.
    describe("MULLION_SESSION_ID fallback on an auth-disabled host (issue #1457)", () => {
      it("session get retries with MULLION_SESSION_ID after the direct attempt 400s", async () => {
        let calls = 0;
        const client = fakeClient({
          request: vi.fn(async (op, body) => {
            calls += 1;
            if (calls === 1) {
              expect(op).toBe("sessions.get");
              expect(body).toEqual({});
              throw new MullionSocketError(400, "'sessionId' is required");
            }
            expect(body).toEqual({ sessionId: "42" });
            return { id: 42 };
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["session", "get"], { client, io });
        expect(calls).toBe(2);
      });

      it("session get does not retry when the direct attempt already succeeds", async () => {
        const client = fakeClient({ request: vi.fn(async () => ({ id: 1 })) });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["session", "get"], { client, io });
        expect(client.request).toHaveBeenCalledTimes(1);
        expect(client.request).toHaveBeenCalledWith("sessions.get", {});
      });

      it("session get propagates the error unchanged when MULLION_SESSION_ID is absent", async () => {
        const client = fakeClient({
          request: vi.fn(async () => {
            throw new MullionSocketError(400, "'sessionId' is required");
          }),
        });
        const io = fakeIo();
        const code = await runCommand(["session", "get"], { client, io });
        expect(code).toBe(1);
        expect(client.request).toHaveBeenCalledTimes(1);
      });

      it("session get propagates an unrelated error without retrying, even with MULLION_SESSION_ID set", async () => {
        const client = fakeClient({
          request: vi.fn(async () => {
            throw new MullionSocketError(404, "no such session");
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        const code = await runCommand(["session", "get"], { client, io });
        expect(code).toBe(1);
        expect(client.request).toHaveBeenCalledTimes(1);
      });

      it("session spawn-child retries with MULLION_SESSION_ID as parentSessionId after the direct attempt 400s", async () => {
        let calls = 0;
        const client = fakeClient({
          request: vi.fn(async (op, body) => {
            calls += 1;
            if (calls === 1) {
              expect(op).toBe("sessions.spawn_child");
              expect(body).toEqual({ command: "bash" });
              throw new MullionSocketError(400, "'parentSessionId' is required");
            }
            expect(body).toEqual({ command: "bash", parentSessionId: "42" });
            return { id: 5 };
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["session", "spawn-child", "--command", "bash"], { client, io });
        expect(calls).toBe(2);
      });

      it("session children retries with MULLION_SESSION_ID after the direct attempt 400s", async () => {
        let calls = 0;
        const client = fakeClient({
          request: vi.fn(async (op, body) => {
            calls += 1;
            expect(op).toBe("sessions.children");
            if (calls === 1) {
              expect(body).toEqual({});
              throw new MullionSocketError(400, "'sessionId' is required");
            }
            expect(body).toEqual({ sessionId: "42" });
            return [];
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        expect(await runCommand(["session", "children"], { client, io })).toBe(0);
        expect(calls).toBe(2);
      });

      it("session spawn-child sends --host/--platform/--isolate as the wire target fields (#1951)", async () => {
        const request = vi.fn(async () => ({ id: 5 }));
        const code = await runCommand(
          [
            "session",
            "spawn-child",
            "--command",
            "claude",
            "--parent",
            "3",
            "--platform",
            "darwin",
            "--isolate",
          ],
          { client: fakeClient({ request }), io: fakeIo() },
        );
        expect(code).toBe(0);
        expect(request).toHaveBeenCalledWith("sessions.spawn_child", {
          command: "claude",
          parentSessionId: "3",
          targetPlatform: "darwin",
          isolate: true,
        });
        await runCommand(
          ["session", "spawn-child", "--command", "claude", "--parent", "3", "--host", "mac-1"],
          { client: fakeClient({ request }), io: fakeIo() },
        );
        expect(request).toHaveBeenLastCalledWith("sessions.spawn_child", {
          command: "claude",
          parentSessionId: "3",
          targetHostId: "mac-1",
        });
      });

      it("session spawn-child sends --project as `project` (#2110)", async () => {
        const request = vi.fn(async () => ({ id: 5 }));
        const code = await runCommand(
          ["session", "spawn-child", "--command", "claude", "--parent", "3", "--project", "runway"],
          { client: fakeClient({ request }), io: fakeIo() },
        );
        expect(code).toBe(0);
        expect(request).toHaveBeenCalledWith("sessions.spawn_child", {
          command: "claude",
          parentSessionId: "3",
          project: "runway",
        });
      });

      it("project targets asks projects.spawn_targets for the named or current session (#2110)", async () => {
        const request = vi.fn(async () => ({ ok: true, result: [] }));
        await runCommand(["project", "targets", "7"], {
          client: fakeClient({ request }),
          io: fakeIo(),
        });
        expect(request).toHaveBeenLastCalledWith("projects.spawn_targets", {
          parentSessionId: "7",
        });
        await runCommand(["--session", "12", "project", "targets"], {
          client: fakeClient({ request }),
          io: fakeIo(),
        });
        expect(request).toHaveBeenLastCalledWith("projects.spawn_targets", {
          parentSessionId: "12",
        });
      });

      it("session spawn-child sends --open and rejects other values (#1624)", async () => {
        const request = vi.fn(async () => ({ id: 5 }));
        const code = await runCommand(
          ["session", "spawn-child", "--command", "bash", "--parent", "3", "--open", "below"],
          { client: fakeClient({ request }), io: fakeIo() },
        );
        expect(code).toBe(0);
        expect(request).toHaveBeenCalledWith("sessions.spawn_child", {
          command: "bash",
          parentSessionId: "3",
          open: "below",
        });
        expect(
          await runCommand(
            ["session", "spawn-child", "--command", "bash", "--parent", "3", "--open", "left"],
            { client: fakeClient({ request }), io: fakeIo() },
          ),
        ).toBe(2);
      });

      it("session spawn-child does not retry when --parent/--session was already given", async () => {
        const client = fakeClient({ request: vi.fn(async () => ({ id: 5 })) });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["session", "spawn-child", "--command", "bash", "--parent", "9"], {
          client,
          io,
        });
        expect(client.request).toHaveBeenCalledTimes(1);
        expect(client.request).toHaveBeenCalledWith("sessions.spawn_child", {
          command: "bash",
          parentSessionId: "9",
        });
      });

      it("browser click retries with MULLION_SESSION_ID after the direct attempt 400s", async () => {
        let calls = 0;
        const client = fakeClient({
          request: vi.fn(async (op, body) => {
            calls += 1;
            if (calls === 1) {
              expect(op).toBe("browser.action");
              expect(body).toEqual({ action: "click", ref: "e1" });
              throw new MullionSocketError(400, "'sessionId' is required");
            }
            expect(body).toEqual({ action: "click", ref: "e1", sessionId: "42" });
            return { ok: true };
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["browser", "click", "--ref", "e1"], { client, io });
        expect(calls).toBe(2);
      });

      it("browser click does not retry when --session was already given", async () => {
        const client = fakeClient({ request: vi.fn(async () => ({ ok: true })) });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["browser", "click", "--ref", "e1", "--session", "9"], { client, io });
        expect(client.request).toHaveBeenCalledTimes(1);
        expect(client.request).toHaveBeenCalledWith("browser.action", {
          action: "click",
          ref: "e1",
          sessionId: "9",
        });
      });
    });

    it("session create requires --project and --command", async () => {
      const io = fakeIo();
      expect(
        await runCommand(["session", "create", "--command", "bash"], { client: fakeClient(), io }),
      ).toBe(2);
      expect(
        await runCommand(["session", "create", "--project", "1"], { client: fakeClient(), io }),
      ).toBe(2);

      const client = fakeClient();
      await runCommand(
        [
          "session",
          "create",
          "--project",
          "1",
          "--command",
          "bash",
          "--kind",
          "dock",
          "--skip-permissions",
        ],
        { client, io },
      );
      expect(client.request).toHaveBeenCalledWith("sessions.create", {
        projectId: "1",
        command: "bash",
        kind: "dock",
        skipPermissions: true,
      });
    });

    it("session kill requires an id", async () => {
      const io = fakeIo();
      expect(await runCommand(["session", "kill"], { client: fakeClient(), io })).toBe(2);
      const client = fakeClient();
      await runCommand(["session", "kill", "3"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.kill", { sessionId: "3" });
    });

    // Phase 5 (Track B, issue #196 5.6).
    it("session kill forwards --cascade when given", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "kill", "3", "--cascade", "kill"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.kill", {
        sessionId: "3",
        cascade: "kill",
      });
    });

    // Hermes review, PR #426 — fail fast on a typo'd --cascade value
    // instead of a round trip to the server first.
    it("session kill rejects an invalid --cascade value before ever calling the client", async () => {
      const client = fakeClient();
      const io = fakeIo();
      expect(await runCommand(["session", "kill", "3", "--cascade", "bogus"], { client, io })).toBe(
        2,
      );
      expect(client.request).not.toHaveBeenCalled();
    });

    // Phase 5 (Track B, issue #193 5.3b).
    it("session children passes the parent id and --status through, and rejects a bad --status", async () => {
      const client = fakeClient({ request: vi.fn(async () => []) });
      expect(
        await runCommand(["session", "children", "5", "--status", "exited"], {
          client,
          io: fakeIo(),
        }),
      ).toBe(0);
      expect(client.request).toHaveBeenCalledWith("sessions.children", {
        status: "exited",
        sessionId: "5",
      });
      expect(
        await runCommand(["session", "children", "5", "--status", "bogus"], {
          client: fakeClient(),
          io: fakeIo(),
        }),
      ).toBe(2);
    });

    it("session wait builds the body, stretches the socket timeout, and validates flags", async () => {
      const client = fakeClient({ request: vi.fn(async () => ({ timedOut: false })) });
      expect(
        await runCommand(
          [
            "session",
            "wait",
            "7",
            "--until",
            "finished,blocked",
            "--timeout",
            "30",
            "--after-seq",
            "4",
          ],
          { client, io: fakeIo() },
        ),
      ).toBe(0);
      expect(client.request).toHaveBeenCalledWith(
        "sessions.wait",
        { sessionId: "7", until: ["finished", "blocked"], timeoutMs: 30_000, afterSeq: 4 },
        { timeoutMs: 45_000 },
      );
      // Whitespace around list items is forgiven; an oversized --timeout is clamped to 1 h.
      await runCommand(
        ["session", "wait", "7", "--until", "finished, blocked ,", "--timeout", "99999999"],
        { client, io: fakeIo() },
      );
      expect(client.request).toHaveBeenLastCalledWith(
        "sessions.wait",
        { sessionId: "7", until: ["finished", "blocked"], timeoutMs: 3_600_000 },
        { timeoutMs: 3_615_000 },
      );
      await runCommand(["session", "wait", "7"], { client, io: fakeIo() });
      expect(client.request).toHaveBeenLastCalledWith(
        "sessions.wait",
        { sessionId: "7" },
        { timeoutMs: 615_000 },
      );
      for (const bad of [
        ["session", "wait"],
        ["session", "wait", "7", "--timeout", "0"],
        ["session", "wait", "7", "--timeout", "abc"],
        ["session", "wait", "7", "--after-seq", "-1"],
        ["session", "wait", "7", "--after-seq", "1.5"],
      ]) {
        expect(await runCommand(bad, { client: fakeClient(), io: fakeIo() })).toBe(2);
      }
    });

    describe("session prompt", () => {
      const ok = () => fakeClient({ request: vi.fn(async () => ({ delivered: true })) });

      it("joins the remaining words as the text; no wait by default (default socket timeout)", async () => {
        const client = ok();
        expect(
          await runCommand(["session", "prompt", "7", "fix", "the", "bug"], {
            client,
            io: fakeIo(),
          }),
        ).toBe(0);
        expect(client.request).toHaveBeenCalledWith(
          "sessions.prompt",
          { sessionId: "7", text: "fix the bug" },
          undefined,
        );
      });

      it("--wait/--until/--timeout build the wait object and stretch the socket timeout; --no-submit sends submit:false", async () => {
        const client = ok();
        await runCommand(
          [
            "session",
            "prompt",
            "7",
            "go",
            "--wait",
            "--until",
            "finished, blocked",
            "--timeout",
            "30",
          ],
          { client, io: fakeIo() },
        );
        expect(client.request).toHaveBeenLastCalledWith(
          "sessions.prompt",
          {
            sessionId: "7",
            text: "go",
            wait: { until: ["finished", "blocked"], timeoutMs: 30_000 },
          },
          { timeoutMs: 45_000 },
        );
        await runCommand(["session", "prompt", "7", "go", "--wait"], { client, io: fakeIo() });
        expect(client.request).toHaveBeenLastCalledWith(
          "sessions.prompt",
          { sessionId: "7", text: "go", wait: {} },
          { timeoutMs: 615_000 },
        );
        await runCommand(["session", "prompt", "7", "draft", "--no-submit"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenLastCalledWith(
          "sessions.prompt",
          { sessionId: "7", text: "draft", submit: false },
          undefined,
        );
      });

      it("with --session supplying the id, every positional is the text", async () => {
        const client = ok();
        await runCommand(["session", "prompt", "one", "two", "--session", "9"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenCalledWith(
          "sessions.prompt",
          { sessionId: "9", text: "one two" },
          undefined,
        );
        // A lone word is the text too, never mistaken for an id.
        await runCommand(["session", "prompt", "hello", "--session", "9"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenLastCalledWith(
          "sessions.prompt",
          { sessionId: "9", text: "hello" },
          undefined,
        );
      });

      it("reads the text from stdin when it is `-`", async () => {
        const client = ok();
        const io = fakeIo();
        const run = runCommand(["session", "prompt", "7", "-"], { client, io });
        await new Promise((resolve) => setImmediate(resolve));
        io.stdin.emit("data", Buffer.from("multi\nline "));
        io.stdin.emit("data", Buffer.from("prompt"));
        io.stdin.emit("end");
        expect(await run).toBe(0);
        expect(client.request).toHaveBeenCalledWith(
          "sessions.prompt",
          { sessionId: "7", text: "multi\nline prompt" },
          undefined,
        );
      });

      it("rejects bad usage with exit code 2", async () => {
        for (const argv of [
          ["session", "prompt"],
          ["session", "prompt", "7"],
          ["session", "prompt", "7", "go", "--until", "done"],
          ["session", "prompt", "7", "go", "--timeout", "5"],
          ["session", "prompt", "7", "go", "--wait", "--no-submit"],
          ["session", "prompt", "7", "go", "--wait", "--timeout", "0"],
        ]) {
          expect(await runCommand(argv, { client: fakeClient(), io: fakeIo() })).toBe(2);
        }
      });
    });

    it("session spawn-child requires --command", async () => {
      const io = fakeIo();
      expect(await runCommand(["session", "spawn-child"], { client: fakeClient(), io })).toBe(2);
    });

    it("session spawn-child has no --project flag — the parent is always the target, via --parent or --session", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "spawn-child", "--command", "claude", "--parent", "9"], {
        client,
        io,
      });
      expect(client.request).toHaveBeenCalledWith("sessions.spawn_child", {
        command: "claude",
        parentSessionId: "9",
      });
    });

    it("session spawn-child falls back to --session for the parent when --parent is omitted", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(
        ["session", "spawn-child", "--command", "bash", "--session", "4", "--name", "child"],
        { client, io },
      );
      expect(client.request).toHaveBeenCalledWith("sessions.spawn_child", {
        command: "bash",
        parentSessionId: "4",
        name: "child",
      });
    });

    it("session spawn-child omits parentSessionId entirely when neither --parent nor --session is given", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "spawn-child", "--command", "bash"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.spawn_child", { command: "bash" });
    });

    // Root-cause fix for the opencode `command`-embedded-prompt trap. Sent
    // as `seedPrompt` on the wire — POST /api/sessions' own field name for
    // this (routes/sessions.ts's createSessionSchema) — named
    // `--initial-prompt` here to match the MCP tool's `initialPrompt` param.
    it("session spawn-child sends --initial-prompt as seedPrompt", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(
        ["session", "spawn-child", "--command", "opencode", "--initial-prompt", "do the thing"],
        { client, io },
      );
      expect(client.request).toHaveBeenCalledWith("sessions.spawn_child", {
        command: "opencode",
        seedPrompt: "do the thing",
      });
    });

    it("session rename: two positionals, or one positional name with --session for the id", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "rename", "3", "new-name"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.rename", {
        sessionId: "3",
        name: "new-name",
      });

      await runCommand(["session", "rename", "--session", "3", "other-name"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.rename", {
        sessionId: "3",
        name: "other-name",
      });

      expect(await runCommand(["session", "rename"], { client: fakeClient(), io })).toBe(2);
    });

    it("session logs writes decoded scrollback bytes to stdout", async () => {
      const client = fakeClient({
        request: vi.fn(async () => ({ b64: Buffer.from("hello\n").toString("base64") })),
      });
      const io = fakeIo();
      const code = await runCommand(["logs", "1"], { client, io });
      expect(code).toBe(0);
      expect(io.written.map((b) => b.toString()).join("")).toBe("hello\n");
    });

    it("session logs --text asks for the rendered screen and prints it as text (issue #2112)", async () => {
      const request = vi.fn(async () => ({ text: "the final answer" }));
      const io = fakeIo();
      const code = await runCommand(["logs", "1", "--text"], {
        client: fakeClient({ request }),
        io,
      });
      expect(code).toBe(0);
      expect(request).toHaveBeenCalledWith("sessions.scrollback", {
        sessionId: "1",
        mode: "rendered",
      });
      expect(io.written.map((b) => b.toString()).join("")).toBe("the final answer\n");
    });

    it("session transcript sends the cursor options and prints entries with a resume trailer (issue #2268)", async () => {
      const request = vi.fn(async () => ({
        entries: [
          { seq: 2000, role: "user", text: "run the tests", ts: "2026-10-29T10:00:00Z" },
          { seq: 3000, role: "assistant", text: "All pass.", ts: null },
        ],
        nextSeq: 3999,
        more: true,
      }));
      const io = fakeIo();
      const code = await runCommand(
        ["session", "transcript", "7", "--after", "1999", "--limit", "20", "--tools"],
        { client: fakeClient({ request }), io },
      );
      expect(code).toBe(0);
      expect(request).toHaveBeenCalledWith("sessions.transcript", {
        sessionId: "7",
        afterSeq: 1999,
        limit: 20,
        tools: true,
      });
      const out = io.written.map((b) => b.toString()).join("");
      expect(out).toContain("[user 2026-10-29T10:00:00Z]\nrun the tests");
      expect(out).toContain("[assistant]\nAll pass.");
      expect(out).toContain("-- more entries: mullion session transcript 7 --after 3999");
    });

    it("session transcript with nothing more says where to poll from, and defaults to --session", async () => {
      const request = vi.fn(async () => ({ entries: [], nextSeq: 5999, more: false }));
      const io = fakeIo();
      const code = await runCommand(["session", "transcript", "--session", "4"], {
        client: fakeClient({ request }),
        io,
      });
      expect(code).toBe(0);
      expect(request).toHaveBeenCalledWith("sessions.transcript", { sessionId: "4" });
      expect(io.written.map((b) => b.toString()).join("")).toContain(
        "end of transcript so far; read new entries with: mullion session transcript 4 --after 5999",
      );
    });

    it("session transcript needs a session id", async () => {
      expect(
        await runCommand(["session", "transcript"], { client: fakeClient(), io: fakeIo() }),
      ).toBe(2);
    });

    it("session message queues a note for a session in another project, optionally waiting (#2270)", async () => {
      const request = vi.fn(async () => ({ messageId: "m-1", status: "queued" }));
      const io = fakeIo();
      const code = await runCommand(
        ["session", "message", "9", "please", "re-run", "CI", "--ttl", "120"],
        { client: fakeClient({ request }), io },
      );
      expect(code).toBe(0);
      expect(request).toHaveBeenCalledWith(
        "sessions.message",
        { sessionId: "9", text: "please re-run CI", ttlSeconds: 120 },
        undefined,
      );
      expect(io.written.map((b) => b.toString()).join("")).toContain("message m-1: queued");

      await runCommand(["session", "message", "9", "hi", "--wait", "--ttl", "30"], {
        client: fakeClient({ request }),
        io: fakeIo(),
      });
      expect(request).toHaveBeenLastCalledWith(
        "sessions.message",
        { sessionId: "9", text: "hi", ttlSeconds: 30, wait: true },
        { timeoutMs: 30_000 + 15_000 },
      );
    });

    it("session message needs a target and text; message-status needs an id (#2270)", async () => {
      const client = fakeClient();
      expect(await runCommand(["session", "message"], { client, io: fakeIo() })).toBe(2);
      expect(await runCommand(["session", "message", "9"], { client, io: fakeIo() })).toBe(2);
      expect(await runCommand(["session", "message-status"], { client, io: fakeIo() })).toBe(2);
      const request = vi.fn(async () => ({
        messageId: "m-1",
        status: "refused",
        reason: "not supported",
      }));
      const io = fakeIo();
      expect(
        await runCommand(["session", "message-status", "m-1"], {
          client: fakeClient({ request }),
          io,
        }),
      ).toBe(0);
      expect(request).toHaveBeenCalledWith("sessions.message_status", { messageId: "m-1" });
      expect(io.written.map((b) => b.toString()).join("")).toContain("refused (not supported)");
    });

    it("session logs --text prints nothing for an empty screen (issue #2112)", async () => {
      const io = fakeIo();
      const code = await runCommand(["logs", "1", "--text"], {
        client: fakeClient({ request: vi.fn(async () => ({ text: "" })) }),
        io,
      });
      expect(code).toBe(0);
      expect(io.written).toEqual([]);
    });
  });
});

describe("runCommand", () => {
  describe("session wait-output (issue #1625)", () => {
    it("sends match/regex/offset and stretches the socket timeout past the wait", async () => {
      const request = vi.fn(async () => ({ matched: true }));
      const client = fakeClient({ request });
      const io = fakeIo();
      const code = await runCommand(
        [
          "session",
          "wait-output",
          "7",
          "tests",
          "passed",
          "--regex",
          "--timeout",
          "30",
          "--after-offset",
          "99",
        ],
        { client, io },
      );
      expect(code).toBe(0);
      expect(request).toHaveBeenCalledWith(
        "sessions.wait_for_output",
        { sessionId: "7", match: "tests passed", regex: true, timeoutMs: 30_000, afterOffset: 99 },
        { timeoutMs: 45_000 },
      );
    });

    it("with --session, every positional is the text", async () => {
      const request = vi.fn(async (_op: string, _body: unknown) => ({ matched: true }));
      const code = await runCommand(["--session", "7", "session", "wait-output", "a", "b"], {
        client: fakeClient({ request }),
        io: fakeIo(),
      });
      expect(code).toBe(0);
      expect(request.mock.calls[0][1]).toMatchObject({ sessionId: "7", match: "a b" });
    });

    it("usage errors: missing id, missing text, bad offset", async () => {
      const run = (args: string[]) =>
        runCommand(["session", "wait-output", ...args], { client: fakeClient(), io: fakeIo() });
      expect(await run([])).toBe(2);
      expect(await run(["7"])).toBe(2);
      expect(await run(["7", "x", "--after-offset", "-1"])).toBe(2);
      expect(await run(["7", "x", "--after-seq", "-1"])).toBe(2);
      expect(await run(["7", "x", "--after-seq", "abc"])).toBe(2);
    });

    it("sends --after-seq as afterSeq", async () => {
      const request = vi.fn(async (_op: string, _body: unknown) => ({ matched: true }));
      const code = await runCommand(["session", "wait-output", "7", "x", "--after-seq", "12"], {
        client: fakeClient({ request }),
        io: fakeIo(),
      });
      expect(code).toBe(0);
      expect(request.mock.calls[0][1]).toMatchObject({ sessionId: "7", afterSeq: 12 });
    });
  });
});
