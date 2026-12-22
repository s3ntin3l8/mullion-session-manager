import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonResponse } from "../test/jsonResponse.js";
import { systemApi } from "./system.js";

afterEach(() => vi.unstubAllGlobals());

describe("system stats API", () => {
  it.each([
    [undefined, undefined, ""],
    [true, undefined, "?refresh=1"],
    [false, { sessionMemory: true }, "?sessionMemory=1"],
    [true, { sessionMemory: true }, "?refresh=1&sessionMemory=1"],
  ] as const)(
    "builds the stats URL for refresh=%s, options=%j",
    async (refresh, options, query) => {
      const fetchMock = vi.fn(async () => jsonResponse(200, {}));
      vi.stubGlobal("fetch", fetchMock);
      await systemApi.getSystemStats(refresh, options);
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        `/api/system-stats${query}`,
        expect.any(Object),
      );
    },
  );
});
