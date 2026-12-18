// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { HtmlItemPane } from "./HtmlItemPane.js";
import { jsonResponse } from "./test/jsonResponse.js";

afterEach(() => vi.unstubAllGlobals());

function stubFetch(respond: (url: string) => Response) {
  const fn = vi.fn((input: RequestInfo | URL) => Promise.resolve(respond(String(input))));
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("HtmlItemPane", () => {
  it("renders the item in a fully sandboxed srcDoc iframe", async () => {
    const fetchMock = stubFetch(() =>
      jsonResponse(200, {
        id: 3,
        title: "Chart",
        createdAt: 1,
        bytes: 9,
        html: "<script>alert(1)</script><svg/>",
      }),
    );
    render(<HtmlItemPane params={{ sessionId: 7, itemId: 3 }} />);
    const frame = await screen.findByTitle("Chart");
    // An empty sandbox attribute: no scripts, no same origin, no forms, no navigation.
    expect(frame.getAttribute("sandbox")).toBe("");
    const srcdoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcdoc.endsWith("<script>alert(1)</script><svg/>")).toBe(true);
    // The frame is sealed to inline styles and data: media.
    expect(srcdoc).toContain("Content-Security-Policy");
    expect(srcdoc).toContain("default-src 'none'");
    expect(frame.getAttribute("src")).toBeNull();
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/sessions/7/html-items/3");
  });

  it("shows an empty state when the item no longer exists", async () => {
    stubFetch(() => jsonResponse(404, { message: "Not Found" }));
    render(<HtmlItemPane params={{ sessionId: 7, itemId: 3 }} />);
    expect(await screen.findByText(/no longer available/)).toBeTruthy();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("says so when loading fails for another reason", async () => {
    stubFetch(() => jsonResponse(500, { message: "boom" }));
    render(<HtmlItemPane params={{ sessionId: 7, itemId: 3 }} />);
    expect(await screen.findByText("Couldn't load this item.")).toBeTruthy();
  });
});
