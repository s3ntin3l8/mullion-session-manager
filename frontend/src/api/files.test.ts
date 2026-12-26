// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { filesApi } from "./files.js";
import { ApiError, RateLimitedError } from "./client.js";

class FakeXhr {
  static last: FakeXhr;
  method = "";
  url = "";
  headers: Record<string, string> = {};
  sent: unknown;
  status = 0;
  responseText = "";
  responseHeaders: Record<string, string> = {};
  getResponseHeader(name: string) {
    return this.responseHeaders[name.toLowerCase()] ?? null;
  }
  aborted = false;
  upload: {
    onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void;
  } = {};
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k] = v;
  }
  send(body: unknown) {
    this.sent = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  finish(status: number, body: string) {
    this.status = status;
    this.responseText = body;
    this.onload?.();
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("filesApi transfer", () => {
  it("builds a same-origin download URL with the path and session encoded", () => {
    expect(filesApi.projectFileDownloadUrl(3, "a b/c&d.txt")).toBe(
      "/api/projects/3/files/download?path=a%20b%2Fc%26d.txt",
    );
    expect(filesApi.projectFileDownloadUrl(3, "x", { sessionId: 9 })).toBe(
      "/api/projects/3/files/download?path=x&sessionId=9",
    );
  });

  it("names a host checkout in the query of reads and the body of writes", async () => {
    expect(filesApi.projectFileDownloadUrl(3, "x", { hostId: "mac / 1" })).toBe(
      "/api/projects/3/files/download?path=x&hostId=mac%20%2F%201",
    );
    const fetchMock = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const last = () => fetchMock.mock.calls.at(-1) as [string, RequestInit | undefined];
    await filesApi.listProjectFiles(3, "src", { hostId: "mac" });
    expect(last()[0]).toBe("/api/projects/3/files?path=src&hostId=mac");
    await filesApi.writeProjectFile(3, "a", "c", { create: true }, { hostId: "mac" });
    expect(JSON.parse(String(last()[1]?.body))).toEqual({
      path: "a",
      content: "c",
      create: true,
      hostId: "mac",
    });
    await filesApi.renameProjectPath(3, "a", "b", { sessionId: 9 });
    expect(JSON.parse(String(last()[1]?.body))).toEqual({ from: "a", to: "b", sessionId: 9 });
  });

  describe("uploadProjectFile", () => {
    const file = new File(["abc"], "a.bin");

    it("posts the file body as octet-stream and resolves with the result", async () => {
      vi.stubGlobal("XMLHttpRequest", FakeXhr);
      const onProgress = vi.fn();
      const p = filesApi.uploadProjectFile(3, "d/a.bin", file, {
        target: { sessionId: 7 },
        mkdirs: true,
        onProgress,
      });
      const xhr = FakeXhr.last;
      expect(xhr.method).toBe("POST");
      expect(xhr.url).toBe("/api/projects/3/files/upload?path=d%2Fa.bin&mkdirs=1&sessionId=7");
      expect(xhr.headers["Content-Type"]).toBe("application/octet-stream");
      expect(xhr.sent).toBe(file);
      xhr.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 3 });
      xhr.upload.onprogress?.({ lengthComputable: false, loaded: 0, total: 0 });
      expect(onProgress).toHaveBeenCalledTimes(1);
      expect(onProgress).toHaveBeenCalledWith(2, 3);
      xhr.finish(200, JSON.stringify({ path: "d/a.bin", size: 3 }));
      await expect(p).resolves.toEqual({ path: "d/a.bin", size: 3 });
    });

    it("rejects with the server's message and code", async () => {
      vi.stubGlobal("XMLHttpRequest", FakeXhr);
      const p = filesApi.uploadProjectFile(3, "a.bin", file);
      FakeXhr.last.finish(409, JSON.stringify({ message: "exists", code: "conflict" }));
      const err = (await p.catch((e: unknown) => e)) as ApiError;
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ statusCode: 409, code: "conflict", message: "exists" });
    });

    it("reports a 429 as a rate limit carrying Retry-After, defaulting to a minute", async () => {
      vi.stubGlobal("XMLHttpRequest", FakeXhr);
      const p = filesApi.uploadProjectFile(3, "a.bin", file);
      FakeXhr.last.responseHeaders["retry-after"] = "7";
      FakeXhr.last.finish(429, "{}");
      const err = (await p.catch((e: unknown) => e)) as RateLimitedError;
      expect(err).toBeInstanceOf(RateLimitedError);
      expect(err.retryAfterMs).toBe(7000);
      const q = filesApi.uploadProjectFile(3, "b.bin", file);
      FakeXhr.last.finish(429, "{}");
      expect(((await q.catch((e: unknown) => e)) as RateLimitedError).retryAfterMs).toBe(60_000);
    });

    it("falls back to a generic message for a non-JSON error body", async () => {
      vi.stubGlobal("XMLHttpRequest", FakeXhr);
      const p = filesApi.uploadProjectFile(3, "a.bin", file);
      FakeXhr.last.finish(502, "<html>Bad gateway</html>");
      const err = (await p.catch((e: unknown) => e)) as ApiError;
      expect(err.statusCode).toBe(502);
      expect(err.code).toBeUndefined();
      expect(err.message).toMatch(/502/);
    });

    it("rejects an unparseable success body", async () => {
      vi.stubGlobal("XMLHttpRequest", FakeXhr);
      const p = filesApi.uploadProjectFile(3, "a.bin", file);
      FakeXhr.last.finish(200, "not json");
      await expect(p).rejects.toBeInstanceOf(ApiError);
    });

    it("rejects on a network error", async () => {
      vi.stubGlobal("XMLHttpRequest", FakeXhr);
      const p = filesApi.uploadProjectFile(3, "a.bin", file);
      FakeXhr.last.onerror?.();
      await expect(p).rejects.toMatchObject({ statusCode: 0 });
    });

    it("aborts the request when the signal fires, rejecting with AbortError", async () => {
      vi.stubGlobal("XMLHttpRequest", FakeXhr);
      const controller = new AbortController();
      const p = filesApi.uploadProjectFile(3, "a.bin", file, { signal: controller.signal });
      controller.abort();
      expect(FakeXhr.last.aborted).toBe(true);
      await expect(p).rejects.toMatchObject({ name: "AbortError" });
    });

    it("rejects immediately, without sending, when already aborted", async () => {
      vi.stubGlobal("XMLHttpRequest", FakeXhr);
      const controller = new AbortController();
      controller.abort();
      const p = filesApi.uploadProjectFile(3, "a.bin", file, { signal: controller.signal });
      await expect(p).rejects.toMatchObject({ name: "AbortError" });
      expect(FakeXhr.last.sent).toBeUndefined();
    });
  });

  describe("fetchProjectFileBlob", () => {
    it("returns the bytes, retyped to the caller's type", async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response("<svg/>", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const blob = await filesApi.fetchProjectFileBlob(3, "i.svg", {
        target: { sessionId: 2 },
        type: "image/svg+xml",
      });
      expect(fetchMock.mock.calls[0]![0]).toBe(
        "/api/projects/3/files/download?path=i.svg&sessionId=2",
      );
      expect(blob.type).toBe("image/svg+xml");
      expect(await blob.text()).toBe("<svg/>");
    });

    it("refuses a body past the cap even when Content-Length is missing", async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(600));
          c.enqueue(new Uint8Array(600));
          c.close();
        },
      });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(stream, { status: 200 })));
      await expect(
        filesApi.fetchProjectFileBlob(3, "big", { maxBytes: 1000 }),
      ).rejects.toMatchObject({
        statusCode: 413,
        code: "too_large",
      });
    });

    it("refuses on a declared length without reading the body", async () => {
      const res = new Response("x", { status: 200, headers: { "content-length": "5000" } });
      const cancel = vi.spyOn(res.body!, "cancel");
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res));
      await expect(
        filesApi.fetchProjectFileBlob(3, "big", { maxBytes: 1000 }),
      ).rejects.toMatchObject({
        code: "too_large",
      });
      expect(cancel).toHaveBeenCalled();
    });

    it("returns a body under the cap in full, retyped", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<svg/>", { status: 200 })));
      const blob = await filesApi.fetchProjectFileBlob(3, "i.svg", {
        maxBytes: 1000,
        type: "image/svg+xml",
      });
      expect(blob.type).toBe("image/svg+xml");
      expect(await blob.text()).toBe("<svg/>");
    });

    it("throws an ApiError carrying the server code on failure", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ message: "too big", code: "too_large" }), {
            status: 413,
          }),
        ),
      );
      await expect(filesApi.fetchProjectFileBlob(3, "big")).rejects.toMatchObject({
        statusCode: 413,
        code: "too_large",
      });
    });
  });
});
