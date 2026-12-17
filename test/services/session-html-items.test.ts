import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  addHtmlItem,
  getHtmlItem,
  HTML_ITEM_MAX_BYTES,
  HTML_ITEMS_KEPT,
  HtmlItemError,
  listHtmlItems,
  removeSessionHtmlItems,
  summarizeHtmlItems,
} from "../../src/services/session-html-items.js";
import { cleanupSessionFiles } from "../../src/services/session-files-cleanup.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "html-items-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("session html items", () => {
  it("stores, lists newest first and reads one back", async () => {
    await addHtmlItem(dir, "7", { title: " Chart ", html: "<svg/>" });
    await addHtmlItem(dir, "7", { title: "Two", html: "<p>2</p>" });
    const list = await listHtmlItems(dir, "7");
    expect(list.map((i) => [i.id, i.title])).toEqual([
      [2, "Two"],
      [1, "Chart"],
    ]);
    expect(await getHtmlItem(dir, "7", "1")).toMatchObject({ html: "<svg/>", title: "Chart" });
    expect(await getHtmlItem(dir, "8", "1")).toBeNull();
  });

  it("rejects bad input and measures the limit in bytes", async () => {
    const tooBig = "é".repeat(HTML_ITEM_MAX_BYTES / 2 + 1);
    expect(tooBig.length).toBeLessThan(HTML_ITEM_MAX_BYTES);
    await expect(addHtmlItem(dir, "7", { title: "t", html: tooBig })).rejects.toMatchObject({
      status: 413,
    });
    await expect(addHtmlItem(dir, "7", { title: "", html: "x" })).rejects.toBeInstanceOf(
      HtmlItemError,
    );
    await expect(addHtmlItem(dir, "7", { title: "t", html: 5 })).rejects.toMatchObject({
      status: 400,
    });
    await expect(addHtmlItem(dir, "../x", { title: "t", html: "x" })).rejects.toMatchObject({
      status: 400,
    });
    await addHtmlItem(dir, "7", { title: "t", html: "x".repeat(HTML_ITEM_MAX_BYTES) });
  });

  it("keeps only the latest items, with ids that never repeat", async () => {
    for (let i = 0; i < HTML_ITEMS_KEPT + 2; i++) {
      await addHtmlItem(dir, "7", { title: `n${i}`, html: "x" });
    }
    const ids = (await listHtmlItems(dir, "7")).map((i) => i.id);
    expect(ids).toHaveLength(HTML_ITEMS_KEPT);
    expect(ids[0]).toBe(HTML_ITEMS_KEPT + 2);
    expect(await getHtmlItem(dir, "7", "1")).toBeNull();
  });

  it("gives concurrent writers distinct ids", async () => {
    const metas = await Promise.all(
      [1, 2, 3].map((n) => addHtmlItem(dir, "7", { title: `c${n}`, html: "x" })),
    );
    expect(new Set(metas.map((m) => m.id)).size).toBe(3);
  });

  it("refuses an item id that is not a plain integer", async () => {
    await addHtmlItem(dir, "7", { title: "t", html: "x" });
    for (const bad of ["../1", "01", "1.json", ""]) {
      expect(await getHtmlItem(dir, "7", bad)).toBeNull();
    }
  });

  it("summarizes sessions with items and removes them with the session's files", async () => {
    await addHtmlItem(dir, "7", { title: "a", html: "x" });
    await addHtmlItem(dir, "9", { title: "b", html: "x" });
    expect((await summarizeHtmlItems(dir)).map((s) => s.sessionId).sort()).toEqual([7, 9]);
    await cleanupSessionFiles(dir, "7");
    expect(await listHtmlItems(dir, "7")).toEqual([]);
    await removeSessionHtmlItems(dir, "9");
    expect(await summarizeHtmlItems(dir)).toEqual([]);
  });
});
