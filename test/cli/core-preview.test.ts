import { describe, it, expect } from "vitest";
import { runCommand } from "../../src/cli/core.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

describe("runCommand", () => {
  describe("project/preview/dock commands", () => {
    it("preview create requires exactly one of --project/--url", async () => {
      const io = fakeIo();
      expect(await runCommand(["preview", "create"], { client: fakeClient(), io })).toBe(2);
      expect(
        await runCommand(["preview", "create", "--project", "1", "--url", "http://x"], {
          client: fakeClient(),
          io,
        }),
      ).toBe(2);

      const client = fakeClient();
      await runCommand(["preview", "create", "--project", "1"], { client, io });
      expect(client.request).toHaveBeenCalledWith("previews.create", {
        kind: "project",
        projectId: "1",
      });

      await runCommand(["preview", "create", "--url", "http://x"], { client, io });
      expect(client.request).toHaveBeenCalledWith("previews.create", {
        kind: "external",
        url: "http://x",
      });
    });

    it("preview get/delete require a slug", async () => {
      const io = fakeIo();
      expect(await runCommand(["preview", "get"], { client: fakeClient(), io })).toBe(2);
      const client = fakeClient();
      await runCommand(["preview", "get", "abc"], { client, io });
      expect(client.request).toHaveBeenCalledWith("previews.get", { slug: "abc" });
      await runCommand(["preview", "delete", "abc"], { client, io });
      expect(client.request).toHaveBeenCalledWith("previews.delete", { slug: "abc" });
    });

    it("preview list requests previews.list with no arguments", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["preview", "list"], { client, io });
      expect(client.request).toHaveBeenCalledWith("previews.list", {});
    });
  });
});
