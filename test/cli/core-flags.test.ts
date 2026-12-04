import { describe, it, expect } from "vitest";
import {
  extractFlags as extractFlagsInferred,
  parseGlobalFlags,
  CliUsageError,
} from "../../src/cli/core.mjs";

/**
 * core.mjs is plain JS, so extractFlags' return type is inferred: `flags`
 * starts as an empty object literal, so it comes out as `{}` and the parsed
 * values are invisible to the type system. This is what the function
 * actually returns — the flags it collected, keyed by flag name.
 */
type ExtractedFlags = {
  flags: Record<string, string | number | boolean | string[]>;
  rest: string[];
};

const extractFlags = extractFlagsInferred as (
  tokens: string[],
  spec: Record<string, "string" | "number" | "boolean" | "array">,
  opts?: { strict?: boolean },
) => ExtractedFlags;

// ---------------------------------------------------------------------------
// extractFlags / parseGlobalFlags
// ---------------------------------------------------------------------------

describe("extractFlags", () => {
  it("parses --flag value pairs by kind", () => {
    const { flags, rest } = extractFlags(
      ["--name", "foo", "--limit", "5", "--verbose", "positional"],
      { name: "string", limit: "number", verbose: "boolean" },
    );
    expect(flags).toEqual({ name: "foo", limit: 5, verbose: true });
    expect(rest).toEqual(["positional"]);
  });

  it("parses --flag=value inline form", () => {
    const { flags } = extractFlags(["--name=foo", "--limit=5"], {
      name: "string",
      limit: "number",
    });
    expect(flags).toEqual({ name: "foo", limit: 5 });
  });

  it("accumulates repeated array flags", () => {
    const { flags } = extractFlags(["--tag", "a", "--tag", "b"], { tag: "array" });
    expect(flags.tag).toEqual(["a", "b"]);
  });

  it("throws on an unknown flag in strict mode (default)", () => {
    expect(() => extractFlags(["--bogus", "x"], {})).toThrow(CliUsageError);
  });

  it("leaves an unknown flag in rest when non-strict", () => {
    const { flags, rest } = extractFlags(["--bogus", "x"], {}, { strict: false });
    expect(flags).toEqual({});
    expect(rest).toEqual(["--bogus", "x"]);
  });

  it("throws when a value flag is missing its value", () => {
    expect(() => extractFlags(["--name"], { name: "string" })).toThrow(CliUsageError);
  });

  it("throws when a number flag's value isn't numeric", () => {
    expect(() => extractFlags(["--limit", "abc"], { limit: "number" })).toThrow(CliUsageError);
  });

  it("boolean flag with inline =false is false, not the string 'false'", () => {
    const { flags } = extractFlags(["--verbose=false"], { verbose: "boolean" });
    expect(flags.verbose).toBe(false);
  });
});

describe("parseGlobalFlags", () => {
  it("extracts json/session/socket/quiet from anywhere in argv", () => {
    const result = parseGlobalFlags(["session", "--json", "list", "--session", "5"]);
    expect(result.json).toBe(true);
    expect(result.session).toBe("5");
    expect(result.rest).toEqual(["session", "list"]);
  });

  it("defaults json/quiet to false and session/socket to undefined", () => {
    const result = parseGlobalFlags(["ps"]);
    expect(result.json).toBe(false);
    expect(result.quiet).toBe(false);
    expect(result.session).toBeUndefined();
    expect(result.socket).toBeUndefined();
  });

  it("leaves command-specific flags untouched in rest", () => {
    const result = parseGlobalFlags(["session", "create", "--project", "1"]);
    expect(result.rest).toEqual(["session", "create", "--project", "1"]);
  });
});
