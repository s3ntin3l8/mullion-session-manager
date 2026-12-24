/**
 * Path patterns for `settings.taskMaster.fileOverlapIgnore`: `*` matches within
 * one segment, `**` any number of segments (none included), everything else is
 * literal. Not `path.matchesGlob`, which also reads `[…]`, `{…}` and `?` as
 * syntax and so would miss a path like `app/[id]/page.tsx`.
 */
export function matchesPathPattern(path: string, pattern: string): boolean {
  return wildcardMatch(
    path.split("/"),
    pattern.split("/"),
    (part) => part === "**",
    (segment, part) =>
      wildcardMatch(
        segment,
        part,
        (char) => char === "*",
        (a, b) => a === b,
      ),
  );
}

// Greedy matching that backtracks only to the last star, so a pattern full of
// stars cannot blow up the way the equivalent RegExp would.
function wildcardMatch(
  input: ArrayLike<string>,
  pattern: ArrayLike<string>,
  isStar: (part: string) => boolean,
  matches: (item: string, part: string) => boolean,
): boolean {
  let i = 0;
  let p = 0;
  let star = -1;
  let resume = 0;
  while (i < input.length) {
    if (p < pattern.length && isStar(pattern[p])) {
      star = p++;
      resume = i;
    } else if (p < pattern.length && matches(input[i], pattern[p])) {
      i++;
      p++;
    } else if (star >= 0) {
      p = star + 1;
      i = ++resume;
    } else {
      return false;
    }
  }
  while (p < pattern.length && isStar(pattern[p])) p++;
  return p === pattern.length;
}
