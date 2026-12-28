import { describe, it, expect, vi, afterEach } from "vitest";
import { Readable } from "node:stream";

const { uploadOverChannelMock, downloadOverChannelMock } = vi.hoisted(() => ({
  uploadOverChannelMock: vi.fn(),
  downloadOverChannelMock: vi.fn(),
}));
vi.mock("../../src/services/remote-host-channel-transfers.js", () => ({
  uploadOverChannel: uploadOverChannelMock,
  downloadOverChannel: downloadOverChannelMock,
}));

const { createFilesClient, overrideTransferIdleTimeoutForTests, TRANSFER_IDLE_TIMEOUT_MS } =
  await import("../../src/services/remote-host-files.js");

function rig() {
  const request = vi.fn().mockResolvedValue({ files: { "a.md": "x" } });
  const transport = { kind: "channel", channel: {} } as never;
  const requestTransport = vi.fn(() => transport);
  const files = createFilesClient({ request, hostId: "h1", requestTransport });
  return { request, transport, requestTransport, files };
}

function postedBody(init: unknown): unknown {
  const { method, headers, body } = init as RequestInit;
  expect(method).toBe("POST");
  expect(headers).toEqual({ "content-type": "application/json" });
  return JSON.parse(body as string);
}

afterEach(() => {
  uploadOverChannelMock.mockReset();
  downloadOverChannelMock.mockReset();
});

describe("createFilesClient", () => {
  it("lists directories with the path encoded and the hidden flag", async () => {
    const { request, files } = rig();
    await files.listDirectories("/srv/a b", true);
    await files.listDirectories("/srv", false);
    expect(request.mock.calls).toEqual([
      ["/internal/fs/dirs?path=%2Fsrv%2Fa%20b&hidden=1"],
      ["/internal/fs/dirs?path=%2Fsrv"],
    ]);
  });

  it("readFiles unwraps the agent's record and passes the caller's budget through", async () => {
    const { request, files } = rig();
    await expect(files.readFiles("/p", ["a.md"], 30_000)).resolves.toEqual({ "a.md": "x" });
    const [path, init, timeoutMs] = request.mock.calls[0]!;
    expect(path).toBe("/internal/read-files");
    expect(postedBody(init)).toEqual({ cwd: "/p", paths: ["a.md"] });
    expect(timeoutMs).toBe(30_000);
  });

  it("readFilesWithRealPaths unwraps both, with no real paths from an older agent", async () => {
    const { request, files } = rig();
    request.mockResolvedValueOnce({ files: {}, realPaths: { "a.md": "b.md" } });
    request.mockResolvedValueOnce({ files: { "a.md": "x" } });
    await expect(files.readFilesWithRealPaths("/p", ["a.md"])).resolves.toEqual({
      files: {},
      realPaths: { "a.md": "b.md" },
    });
    await expect(files.readFilesWithRealPaths("/p", ["a.md"])).resolves.toEqual({
      files: { "a.md": "x" },
      realPaths: {},
    });
    expect(request.mock.calls[0]![0]).toBe("/internal/read-files");
  });

  it("sceneNames posts the cwd and unwraps a null result to undefined", async () => {
    const { request, files } = rig();
    request
      .mockResolvedValueOnce({ sceneNames: ["a"] })
      .mockResolvedValueOnce({ sceneNames: null });
    await expect(files.sceneNames("/p")).resolves.toEqual(["a"]);
    await expect(files.sceneNames("/p")).resolves.toBeUndefined();
    expect(request.mock.calls.map(([path, init]) => [path, postedBody(init)])).toEqual([
      ["/internal/scene-names", { cwd: "/p" }],
      ["/internal/scene-names", { cwd: "/p" }],
    ]);
  });

  it("posts each project-file call to its own route with the same body as before", async () => {
    const { request, files } = rig();
    const entries = [{ path: "AGENTS.md", kind: "file" as const, contents: "hi\n" }];
    await files.writeFiles("/p", entries, true);
    await files.listDir("/p", "src");
    await files.read("/p", "a.ts");
    await files.stat("/p", "a.ts");
    await files.write("/p", "a.ts", "body", { expectedMtimeMs: 5, create: true });
    await files.mkdir("/p", "d");
    await files.delete("/p", "d");
    await files.rename("/p", "a", "b");
    await files.search("/p", "needle");
    await files.scaffoldScan("/p");
    expect(request.mock.calls.map(([path, init]) => [path, postedBody(init)])).toEqual([
      ["/internal/write-files", { cwd: "/p", entries, stage: true }],
      ["/internal/project-files/list", { cwd: "/p", path: "src" }],
      ["/internal/project-files/read", { cwd: "/p", path: "a.ts" }],
      ["/internal/project-files/stat", { cwd: "/p", path: "a.ts" }],
      [
        "/internal/project-files/write",
        { cwd: "/p", path: "a.ts", content: "body", expectedMtimeMs: 5, create: true },
      ],
      ["/internal/project-files/mkdir", { cwd: "/p", path: "d" }],
      ["/internal/project-files/delete", { cwd: "/p", path: "d" }],
      ["/internal/project-files/rename", { cwd: "/p", from: "a", to: "b" }],
      ["/internal/project-files/search", { cwd: "/p", query: "needle" }],
      ["/internal/scaffold-scan", { cwd: "/p" }],
    ]);
    // Every change states its own budget (#4328); the reads keep the default.
    expect(request.mock.calls.map((call) => call[2])).toEqual([
      60_000,
      undefined,
      undefined,
      undefined,
      15_000,
      15_000,
      60_000,
      15_000,
      undefined,
      undefined,
    ]);
  });

  it("streams an upload over the host's transport under the idle budget", async () => {
    const { transport, files } = rig();
    uploadOverChannelMock.mockResolvedValue({ path: "up.bin", size: 3 });
    const body = Readable.from([Buffer.from("abc")]);
    await expect(
      files.upload("/p", "dir/up.bin", body, { mkdirs: true, declaredBytes: 3 }),
    ).resolves.toEqual({ path: "up.bin", size: 3 });
    expect(uploadOverChannelMock).toHaveBeenCalledWith(
      "h1",
      transport,
      "/internal/project-files/upload?cwd=%2Fp&path=dir%2Fup.bin&mkdirs=1",
      body,
      TRANSFER_IDLE_TIMEOUT_MS,
      { mkdirs: true, declaredBytes: 3 },
    );
  });

  it("opens a download over the host's transport, honouring the test override", async () => {
    const { transport, files } = rig();
    downloadOverChannelMock.mockResolvedValue({ path: "a", name: "a", size: 1 });
    const restore = overrideTransferIdleTimeoutForTests(50);
    try {
      await files.download("/p", "a");
    } finally {
      restore();
    }
    await files.download("/p", "b");
    expect(downloadOverChannelMock.mock.calls).toEqual([
      ["h1", transport, "/p", "a", 50],
      ["h1", transport, "/p", "b", TRANSFER_IDLE_TIMEOUT_MS],
    ]);
  });

  it("rejects an out-of-range idle-timeout override", () => {
    expect(() => overrideTransferIdleTimeoutForTests(0)).toThrow(RangeError);
  });
});
