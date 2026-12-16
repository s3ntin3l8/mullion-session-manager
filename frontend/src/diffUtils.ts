// Per-file diff line (issue #262, follow-up to #177) — one line of a unified
// diff patch, classified for styling. oldLine/newLine come from hunk headers
// (issue #3980): a context line has both, an addition only newLine, a deletion
// only oldLine. File headers, hunk headers, "\ No newline at end of file", and
// the backend's "[diff truncated: …]" marker have neither.
export interface DiffLine {
  type: "add" | "del" | "hunk" | "file" | "context";
  text: string;
  oldLine?: number;
  newLine?: number;
}

/** Git's end-of-file marker. It is not a content line, so it takes no number. */
const NO_NEWLINE_MARKER = "\\ No newline at end of file";

/**
 * Appended by getFileDiff (src/services/git-diff.ts) once a patch exceeds
 * FILE_DIFF_MAX_BYTES. Same rule as the no-newline marker: not a content line.
 */
const TRUNCATION_MARKER_PREFIX = "[diff truncated:";

// `@@ -l[,s] +l[,s] @@`. An omitted count means 1. A count of 0 (new or
// deleted file) still carries a start line; only the side that has lines is
// emitted below.
const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

interface HunkCursor {
  oldLine: number;
  newLine: number;
  active: boolean;
}

function classify(raw: string): DiffLine["type"] {
  if (raw.startsWith("+")) return raw.startsWith("+++ ") ? "file" : "add";
  if (raw.startsWith("-")) return raw.startsWith("--- ") ? "file" : "del";
  if (raw.startsWith("@@")) return "hunk";
  if (raw.startsWith("diff --git")) return "file";
  return "context";
}

function isUnnumberedMarker(raw: string): boolean {
  return raw === NO_NEWLINE_MARKER || raw.startsWith(TRUNCATION_MARKER_PREFIX);
}

function withLineNumbers(raw: string, cursor: HunkCursor): DiffLine {
  const type = classify(raw);
  if (type === "hunk") {
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      cursor.oldLine = Number(header[1]);
      cursor.newLine = Number(header[2]);
      cursor.active = true;
    } else {
      cursor.active = false;
    }
    return { type, text: raw };
  }
  // A new file header ends the previous file's hunk. `+++`/`---` stay
  // unnumbered too, but they precede the hunk they belong to, so they must
  // not clear a hunk that has already started (a content line can itself
  // begin with "+++ " / "--- " and is classified as a file header today).
  if (raw.startsWith("diff --git")) {
    cursor.active = false;
    return { type, text: raw };
  }
  if (type === "file" || !cursor.active || isUnnumberedMarker(raw)) {
    return { type, text: raw };
  }
  if (type === "add") {
    const line: DiffLine = {
      type,
      text: raw,
      ...(cursor.newLine > 0 ? { newLine: cursor.newLine } : {}),
    };
    cursor.newLine += 1;
    return line;
  }
  if (type === "del") {
    const line: DiffLine = {
      type,
      text: raw,
      ...(cursor.oldLine > 0 ? { oldLine: cursor.oldLine } : {}),
    };
    cursor.oldLine += 1;
    return line;
  }
  // A context body line is a leading space (a blank source line is " ").
  // Anything else inside a hunk — metadata, a blank separator before the
  // truncation marker — is not a content line.
  if (!raw.startsWith(" ")) return { type, text: raw };
  const line: DiffLine = {
    type,
    text: raw,
    ...(cursor.oldLine > 0 ? { oldLine: cursor.oldLine } : {}),
    ...(cursor.newLine > 0 ? { newLine: cursor.newLine } : {}),
  };
  cursor.oldLine += 1;
  cursor.newLine += 1;
  return line;
}

export function parseUnifiedDiff(patch: string): DiffLine[] {
  if (!patch) return [];
  const lines: DiffLine[] = [];
  const cursor: HunkCursor = { oldLine: 0, newLine: 0, active: false };
  const cleanPatch = patch.replace(/\r?\n$/, "");
  for (const raw of cleanPatch.split(/\r?\n/)) {
    lines.push(withLineNumbers(raw, cursor));
  }
  return lines;
}
