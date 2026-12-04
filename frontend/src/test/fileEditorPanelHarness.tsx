// The fake backend and the CodeEditor stand-in every FileEditorPanel.*.test.tsx
// suite shares. Extracted from the former frontend/src/FileEditorPanel.test.tsx
// when it was split by concern (issue #3699).
//
// This module imports no application module, so a suite may import it before
// ../FileEditorPanel.js — which is what lets its
// `vi.mock("./components/CodeEditor.js", ...)` factory call
// `mockCodeEditorFactory`.
import { vi } from "vitest";
import type { ProjectDirEntry } from "../api/index.js";
import { jsonResponse } from "./jsonResponse.js";

// CodeMirror is exercised for real in components/CodeEditor.test.tsx; here a
// textarea stands in so the panel's own behaviour is the thing under test.
export function mockCodeEditorFactory() {
  return {
    CodeEditor: ({
      value,
      onChange,
      onSave,
      fileName,
      revealLine,
    }: {
      value: string;
      onChange?: (v: string) => void;
      onSave?: () => void;
      fileName?: string;
      revealLine?: { line: number; token: number };
    }) => (
      <textarea
        aria-label={`editor:${fileName}`}
        data-reveal-line={revealLine?.line ?? ""}
        value={value}
        onChange={(e) => onChange?.(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "s" && e.ctrlKey) onSave?.();
        }}
      />
    ),
  };
}

export const file = (name: string, size = 1): ProjectDirEntry => ({ name, kind: "file", size });
export const dir = (name: string): ProjectDirEntry => ({ name, kind: "dir", size: 0 });

export const ROOT = [dir("src"), file(".env"), file("big.bin")];
export const SRC = [file("index.ts")];

export interface Handlers {
  extra?: (method: string, url: string, body?: Record<string, unknown>) => Response | undefined;
  write?: (body: Record<string, unknown>) => Response;
  rootError?: boolean;
}

export function mockFetch(h: Handlers = {}) {
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  const fn = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body
      ? (JSON.parse(init.body as string) as Record<string, unknown>)
      : undefined;
    calls.push({ method, url, body });
    const extra = h.extra?.(method, url, body);
    if (extra) return Promise.resolve(extra);
    if (method === "GET" && url.includes("/files?path=")) {
      const p = new URL(url, "http://x").searchParams.get("path") ?? "";
      if (p === "" && h.rootError)
        return Promise.resolve(jsonResponse(503, { message: "Host down" }));
      if (p === "")
        return Promise.resolve(jsonResponse(200, { path: "", entries: ROOT, truncated: false }));
      if (p === "src")
        return Promise.resolve(jsonResponse(200, { path: "src", entries: SRC, truncated: false }));
    }
    if (method === "GET" && url.includes("/file?path=")) {
      const p = new URL(url, "http://x").searchParams.get("path") ?? "";
      if (p === ".env") {
        return Promise.resolve(
          jsonResponse(200, { path: ".env", content: "A=1\n", size: 4, mtimeMs: 100 }),
        );
      }
      if (p === "src/index.ts") {
        return Promise.resolve(
          jsonResponse(200, {
            path: "src/index.ts",
            content: "x",
            size: 1,
            mtimeMs: 5,
            symlinkTarget: "src/real.ts",
          }),
        );
      }
      if (p === "big.bin") {
        return Promise.resolve(jsonResponse(415, { message: "not text", code: "binary" }));
      }
    }
    if (method === "PUT" && url.endsWith("/file")) {
      return Promise.resolve(
        h.write ? h.write(body!) : jsonResponse(200, { size: 4, mtimeMs: 200 }),
      );
    }
    return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
  });
  return { fn, calls };
}
