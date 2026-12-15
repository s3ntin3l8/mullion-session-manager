import { describe, it, expect, vi } from "vitest";
import { runCommand } from "../../src/cli/core.mjs";
import { MullionSocketError } from "../../src/cli/client.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

describe("runCommand", () => {
  describe("device commands (PR #1324)", () => {
    it("device list calls device.list and prints platform and udid in text and --json", async () => {
      const rows = [
        { id: 1, platform: "ios", kind: "emulator", udid: "0F4A9B7E-1111", status: "active" },
        { id: 2, kind: "emulator", avdName: "dev35", serial: "emulator-5554", status: "active" },
      ];
      const client = fakeClient({ request: vi.fn(async () => rows) });
      const io = fakeIo();
      expect(await runCommand(["device", "list"], { client, io })).toBe(0);
      expect(client.request).toHaveBeenCalledWith("device.list", {});
      expect(JSON.parse(io.written.join(""))[0]).toMatchObject({
        id: 1,
        platform: "ios",
        udid: "0F4A9B7E-1111",
      });
      expect(JSON.parse(io.written.join(""))[1]).toMatchObject({
        id: 2,
        platform: "android",
        udid: null,
      });

      const jsonIo = fakeIo();
      expect(await runCommand(["device", "list", "--json"], { client, io: jsonIo })).toBe(0);
      const parsed = JSON.parse(jsonIo.written.join(""));
      expect(parsed[0]).toMatchObject({ id: 1, platform: "ios", udid: "0F4A9B7E-1111" });
      expect(parsed[1]).toMatchObject({ id: 2, platform: "android", udid: null });
    });

    it("device get calls device.get, prints platform and udid in text and --json, and requires deviceId", async () => {
      const row = { id: 7, platform: "ios", kind: "emulator", udid: "1A2B3C4D", status: "active" };
      const client = fakeClient({ request: vi.fn(async () => row) });
      const io = fakeIo();
      expect(await runCommand(["device", "get", "7"], { client, io })).toBe(0);
      expect(client.request).toHaveBeenCalledWith("device.get", { deviceId: "7" });
      expect(JSON.parse(io.written.join(""))).toMatchObject({
        id: 7,
        platform: "ios",
        udid: "1A2B3C4D",
      });

      const jsonIo = fakeIo();
      expect(await runCommand(["device", "get", "7", "--json"], { client, io: jsonIo })).toBe(0);
      expect(JSON.parse(jsonIo.written.join(""))).toMatchObject({
        id: 7,
        platform: "ios",
        udid: "1A2B3C4D",
      });
      expect(await runCommand(["device", "get"], { client: fakeClient(), io: fakeIo() })).toBe(2);
    });

    it("device create validates args and passes avdName and flags", async () => {
      const client = fakeClient();
      const args = ["device", "create", "dev35", "--project", "1", "--name", "My Em"];
      await runCommand(args, { client, io: fakeIo() });
      expect(client.request).toHaveBeenCalledWith("device.create", {
        avdName: "dev35",
        projectId: "1",
        name: "My Em",
      });
      const bad = await runCommand(["device", "create"], { client: fakeClient(), io: fakeIo() });
      expect(bad).toBe(2);

      const flagIo = fakeIo();
      const flagClient = fakeClient();
      const flagCode = await runCommand(
        ["device", "create", "--platform", "ios", "--sim", "9C248150-1111"],
        { client: flagClient, io: flagIo },
      );
      expect(flagCode).toBe(2);
      expect(flagClient.request).not.toHaveBeenCalled();
      const errOut = flagIo.stderr.write.mock.calls.map(([c]) => String(c)).join("");
      expect(errOut).toContain("device create <avd-name>");
      expect(errOut).toContain('platform: "ios"');
      expect(errOut).toContain("udid");

      const orderIo = fakeIo();
      const orderClient = fakeClient();
      const orderCode = await runCommand(["device", "create", "--project", "1", "dev35"], {
        client: orderClient,
        io: orderIo,
      });
      expect(orderCode).toBe(2);
      expect(orderClient.request).not.toHaveBeenCalled();
      const orderErr = orderIo.stderr.write.mock.calls.map(([c]) => String(c)).join("");
      expect(orderErr).toContain("put <avd-name> before --project");
      expect(orderErr).not.toContain("Unexpected flag");
    });

    it("device pair validates args and passes pairingAddress and code", async () => {
      const client = fakeClient();
      await runCommand(["device", "pair", "192.168.1.23:41234", "123456"], {
        client,
        io: fakeIo(),
      });
      expect(client.request).toHaveBeenCalledWith("device.pair", {
        pairingAddress: "192.168.1.23:41234",
        pairingCode: "123456",
      });
      const bad1 = await runCommand(["device", "pair", "192.168.1.23:41234"], {
        client: fakeClient(),
        io: fakeIo(),
      });
      expect(bad1).toBe(2);
      expect(await runCommand(["device", "pair"], { client: fakeClient(), io: fakeIo() })).toBe(2);
    });

    it("device connect validates args and passes kind/address and flags", async () => {
      const client = fakeClient();
      await runCommand(
        ["device", "connect", "192.168.1.23:37251", "--project", "1", "--name", "My Pixel"],
        { client, io: fakeIo() },
      );
      expect(client.request).toHaveBeenCalledWith("device.create", {
        kind: "physical",
        address: "192.168.1.23:37251",
        projectId: "1",
        name: "My Pixel",
      });
      const bad = await runCommand(["device", "connect"], { client: fakeClient(), io: fakeIo() });
      expect(bad).toBe(2);
    });

    it("device discovered forwards to device.discovered and rejects positional args", async () => {
      const client = fakeClient();
      await runCommand(["device", "discovered"], { client, io: fakeIo() });
      expect(client.request).toHaveBeenCalledWith("device.discovered", {});
      expect(
        await runCommand(["device", "discovered", "extra"], { client: fakeClient(), io: fakeIo() }),
      ).toBe(2);
    });

    it("device pair-and-connect validates flags and forwards to device.pair-and-connect", async () => {
      const client = fakeClient();
      const run = (a: string[]) => runCommand(["device", ...a], { client, io: fakeIo() });
      const bad = (a: string[]) =>
        runCommand(["device", ...a], { client: fakeClient(), io: fakeIo() });

      await run(["pair-and-connect", "--discovery-id", "192.168.1.23", "--pairing-code", "123456"]);
      expect(client.request).toHaveBeenCalledWith("device.pair-and-connect", {
        discoveryId: "192.168.1.23",
        pairingCode: "123456",
      });
      await run([
        "pair-and-connect",
        "--pairing-address",
        "192.168.1.23:41234",
        "--connect-address",
        "192.168.1.23:37251",
        "--pairing-code",
        "123456",
        "--name",
        "My Pixel",
      ]);
      expect(client.request).toHaveBeenLastCalledWith("device.pair-and-connect", {
        pairingAddress: "192.168.1.23:41234",
        connectAddress: "192.168.1.23:37251",
        pairingCode: "123456",
        name: "My Pixel",
      });
      expect(await bad(["pair-and-connect", "--discovery-id", "192.168.1.23"])).toBe(2);
      expect(
        await bad([
          "pair-and-connect",
          "--discovery-id",
          "192.168.1.23",
          "--pairing-address",
          "192.168.1.23:41234",
          "--pairing-code",
          "123456",
        ]),
      ).toBe(2);
      expect(await bad(["pair-and-connect", "--pairing-code", "123456"])).toBe(2);
    });

    it("device stop and start pass deviceId and require it", async () => {
      const client = fakeClient();
      await runCommand(["device", "stop", "5"], { client, io: fakeIo() });
      expect(client.request).toHaveBeenCalledWith("device.terminate", { deviceId: "5" });
      await runCommand(["device", "start", "5"], { client, io: fakeIo() });
      expect(client.request).toHaveBeenCalledWith("device.start", { deviceId: "5" });
      expect(await runCommand(["device", "stop"], { client: fakeClient(), io: fakeIo() })).toBe(2);
      expect(await runCommand(["device", "start"], { client: fakeClient(), io: fakeIo() })).toBe(2);
    });

    it("device delete passes deviceId to the irreversible op (not device.terminate) and requires deviceId", async () => {
      const client = fakeClient();
      await runCommand(["device", "delete", "5"], { client, io: fakeIo() });
      expect(client.request).toHaveBeenCalledWith("device.delete", { deviceId: "5" });
      expect(client.request).not.toHaveBeenCalledWith("device.terminate", expect.anything());
      const bad = await runCommand(["device", "delete"], { client: fakeClient(), io: fakeIo() });
      expect(bad).toBe(2);
    });

    it("device tap, swipe, text, and key validate args and call device.action", async () => {
      const actClient = fakeClient();
      await runCommand(["device", "tap", "5", "100", "200"], { client: actClient, io: fakeIo() });
      expect(actClient.request).toHaveBeenCalledWith("device.action", {
        deviceId: "5",
        action: "tap",
        x: 100,
        y: 200,
      });
      expect(
        await runCommand(["device", "tap", "5", "100"], { client: fakeClient(), io: fakeIo() }),
      ).toBe(2);

      await runCommand(["device", "swipe", "5", "10", "20", "30", "40", "300"], {
        client: actClient,
        io: fakeIo(),
      });
      expect(actClient.request).toHaveBeenCalledWith("device.action", {
        deviceId: "5",
        action: "swipe",
        x1: 10,
        y1: 20,
        x2: 30,
        y2: 40,
        durationMs: 300,
      });
      expect(
        await runCommand(["device", "swipe", "5", "10", "20", "30"], {
          client: fakeClient(),
          io: fakeIo(),
        }),
      ).toBe(2);

      await runCommand(["device", "text", "5", "hello", "world"], {
        client: actClient,
        io: fakeIo(),
      });
      expect(actClient.request).toHaveBeenCalledWith("device.action", {
        deviceId: "5",
        action: "text",
        text: "hello world",
      });
      expect(
        await runCommand(["device", "text", "5"], { client: fakeClient(), io: fakeIo() }),
      ).toBe(2);

      await runCommand(["device", "key", "5", "4"], { client: actClient, io: fakeIo() });
      expect(actClient.request).toHaveBeenCalledWith("device.action", {
        deviceId: "5",
        action: "key",
        androidKeyCode: 4,
      });
      expect(await runCommand(["device", "key", "5"], { client: fakeClient(), io: fakeIo() })).toBe(
        2,
      );
    });

    it("device logcat and its logs alias pass lines and filter and print output", async () => {
      const client = fakeClient({
        request: vi.fn(async () => ({ logcat: "log line 1\nlog line 2" })),
      });
      const io = fakeIo();
      await runCommand(["device", "logcat", "5", "--lines", "100", "--filter", "Test:*"], {
        client,
        io,
      });
      expect(client.request).toHaveBeenCalledWith("device.action", {
        deviceId: "5",
        action: "logcat",
        lines: 100,
        filter: "Test:*",
      });
      expect(io.stdout.write).toHaveBeenCalledWith(expect.stringContaining("log line 1"));

      const logsIo = fakeIo();
      const code = await runCommand(["device", "logs", "5", "--lines", "50", "--filter", "App"], {
        client,
        io: logsIo,
      });
      expect(code).toBe(0);
      expect(client.request).toHaveBeenLastCalledWith("device.action", {
        deviceId: "5",
        action: "logcat",
        lines: 50,
        filter: "App",
      });
      expect(logsIo.written.join("")).toBe("log line 1\nlog line 2\n");
    });

    it("device button sends home|lock|side|siri and rejects invalid button names", async () => {
      const client = fakeClient();
      for (const btn of ["home", "lock", "side", "siri"]) {
        expect(await runCommand(["device", "button", "5", btn], { client, io: fakeIo() })).toBe(0);
        expect(client.request).toHaveBeenLastCalledWith("device.action", {
          deviceId: "5",
          action: "button",
          button: btn,
        });
      }
      expect(await runCommand(["device", "button"], { client: fakeClient(), io: fakeIo() })).toBe(
        2,
      );
      expect(
        await runCommand(["device", "button", "5"], { client: fakeClient(), io: fakeIo() }),
      ).toBe(2);
      const ioInvalidBtn = fakeIo();
      expect(
        await runCommand(["device", "button", "5", "power"], {
          client: fakeClient(),
          io: ioInvalidBtn,
        }),
      ).toBe(2);
      expect(ioInvalidBtn.stderr.write).toHaveBeenCalledWith(
        expect.stringContaining("button must be one of: home, lock, side, siri"),
      );
    });

    it("an unsupported action prints the server's 4xx message verbatim on stderr and exits non-zero without retrying", async () => {
      const msg = 'action "key" is not supported on ios devices';
      const request = vi.fn(async () => {
        throw new MullionSocketError(400, msg);
      });
      const client = fakeClient({ request });
      const io = fakeIo();
      const code = await runCommand(["device", "key", "5", "4"], { client, io });
      expect(code).toBe(1);
      expect(request).toHaveBeenCalledTimes(1);
      expect(io.stderr.write).toHaveBeenCalledWith(`${msg}\n`);
    });

    describe("device openurl (issue #3429)", () => {
      it("forwards the url and requires both arguments", async () => {
        const client = fakeClient();
        await runCommand(["device", "openurl", "5", "http://127.0.0.1:3000"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenCalledWith("device.action", {
          deviceId: "5",
          action: "openurl",
          url: "http://127.0.0.1:3000",
        });
        expect(
          await runCommand(["device", "openurl", "5"], { client: fakeClient(), io: fakeIo() }),
        ).toBe(2);
        expect(
          await runCommand(["device", "openurl"], { client: fakeClient(), io: fakeIo() }),
        ).toBe(2);
      });
    });

    describe("device clipboard (issue #1422)", () => {
      it("device clipboard get forwards op: get, prints cached text or empty line, and requires deviceId", async () => {
        const client = fakeClient({ request: vi.fn(async () => ({ text: "copied text" })) });
        const io = fakeIo();
        await runCommand(["device", "clipboard", "get", "5"], { client, io });
        expect(client.request).toHaveBeenCalledWith("device.action", {
          deviceId: "5",
          action: "clipboard",
          op: "get",
        });
        expect(io.stdout.write).toHaveBeenCalledWith(expect.stringContaining("copied text"));

        const emptyIo = fakeIo();
        await runCommand(["device", "clipboard", "get", "5"], {
          client: fakeClient({ request: vi.fn(async () => ({ text: null })) }),
          io: emptyIo,
        });
        expect(emptyIo.stdout.write).toHaveBeenCalledWith("\n");
        expect(
          await runCommand(["device", "clipboard", "get"], { client: fakeClient(), io: fakeIo() }),
        ).toBe(2);
      });

      it("device clipboard set forwards op: set, text, and --paste; rejects missing text or bad op", async () => {
        const client = fakeClient();
        await runCommand(["device", "clipboard", "set", "5", "hello", "world"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenCalledWith("device.action", {
          deviceId: "5",
          action: "clipboard",
          op: "set",
          text: "hello world",
        });

        await runCommand(["device", "clipboard", "set", "5", "--paste", "hi"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenLastCalledWith("device.action", {
          deviceId: "5",
          action: "clipboard",
          op: "set",
          text: "hi",
          paste: true,
        });

        expect(
          await runCommand(["device", "clipboard", "set", "5"], {
            client: fakeClient(),
            io: fakeIo(),
          }),
        ).toBe(2);
        expect(
          await runCommand(["device", "clipboard", "bogus", "5"], {
            client: fakeClient(),
            io: fakeIo(),
          }),
        ).toBe(2);
      });
    });
  });
});
