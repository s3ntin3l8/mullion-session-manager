import type { FastifyInstance } from "fastify";
import path from "node:path";
import { readdirSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { viaRemote } from "./host-git.js";
import {
  scaffoldSkillPath,
  scaffoldReviewerPath,
  isValidScaffoldSlug,
  hasScaffoldStamp,
} from "./mullion-scaffold.js";

const SCAFFOLD_SKILLS_DIRNAME = path.join(".claude", "skills");
const SCAFFOLD_AGENTS_DIRNAME = path.join(".claude", "agents");
const SCAFFOLD_REVIEWER_SUFFIX = "-reviewer.md";

/**
 * Issue #1098 — `projects.slug` only ever reflects whichever slug was most
 * recently STAMPED by `/setup/apply` (at the moment it commits scaffold
 * files into a worktree checkout), not necessarily whichever slug's PR
 * actually MERGED into the branch a real session checks out. Under
 * concurrent re-scaffolds (a project renamed, or Scaffold-Mullion re-run
 * under a different slug — each slug gets its own independent
 * branch/worktree/PR, `project-setup.ts`'s `ensureSetupWorktree` has no
 * cross-slug guard), the committed files actually on disk can carry a
 * DIFFERENT slug than `projects.slug` — e.g. the stamped slug's PR never
 * merged (or hasn't yet) while a DIFFERENT slug's PR did. Gating on the
 * single stamped `project.slug` alone can then miss a real committed
 * scaffold entirely and silently double-inject the DB-authored copy — the
 * exact double-delivery bug this whole gate exists to prevent.
 *
 * Fix: scan disk for ANY scaffold-shaped slug rather than trusting the one
 * stamped column. Candidate slugs are gathered from BOTH
 * `.claude/skills/<slug>/` subdirectory names AND
 * `.claude/agents/<slug>-reviewer.md` filenames — deliberately not
 * `.claude/skills/` alone — because a partial scaffold (see this repo's own
 * "keeps composing the skill (only) when the reviewer's scaffold file is
 * committed but the skill's isn't" test in
 * test/services/session-lifecycle-scaffold-gate.test.ts) can commit a
 * reviewer file for a slug that never got a `.claude/skills/<slug>`
 * directory at all, or vice versa — sourcing candidates from only one of
 * the two directories would miss that slug's file living in the other.
 * Note the `.claude/agents/` side of this is NOT an independent
 * cross-check of anything: a candidate sourced from an
 * `<slug>-reviewer.md` filename and then existsSync-verified against
 * `scaffoldReviewerPath(slug)` is checking the exact same file it just
 * listed — that step exists only to keep both directories going through
 * one shared "is this candidate actually present as a real file" shape,
 * not to add real evidence. The genuine two-step check is the SKILL side:
 * a `.claude/skills/<slug>` directory can exist without a `SKILL.md`
 * inside it, so `skillCommitted` still has to existsSync the file itself,
 * not just the directory listing.
 *
 * Every discovered name still runs through `isValidScaffoldSlug` before
 * it's ever joined into a path — the scan changes WHERE candidate slugs
 * come from, not the path-traversal safety boundary itself (defense in
 * depth: a real directory entry can never literally be `..`, but
 * `isDangerousSkillName`'s `DANGEROUS_PROPERTY_NAMES` set, e.g.
 * `__proto__`, names a perfectly legal POSIX directory/file name that IS
 * reachable this way — see this file's own "treats a directory-listed slug
 * that fails isValidScaffoldSlug..." test).
 *
 * `skillCommitted`/`reviewerCommitted` are each true if ANY valid candidate
 * slug has that specific file committed — evaluated independently of one
 * another (deliberately NOT "the same candidate slug needs both its skill
 * AND its reviewer file present"). This is what keeps the existing
 * skill-committed-but-reviewer-isn't (and reviewer-committed-but-skill-
 * isn't) partial-scaffold cases suppressing exactly the one DB-authored
 * copy that's actually redundant — never both, never neither — the same
 * independent-suppression behavior the original single-slug gate had, now
 * preserved across however many candidate slugs the scan turns up.
 *
 * Deliberate widening vs. the original gate, worth flagging explicitly:
 * the old check only ever fired for a `project.slug` that `/setup/apply`
 * itself had stamped — i.e. a project this repo's own scaffold feature had
 * actually run against. This scan has no such precondition: ANY
 * `.claude/skills/<validslug>/SKILL.md` (+ matching reviewer file,
 * independently) suppresses the DB copy, even for a project whose
 * `.claude/skills`/`.claude/agents` content was hand-authored or came from
 * something other than Mullion's own scaffold feature — this repo's own
 * checkout (`.claude/skills/mullion-review-invariants`,
 * `.claude/agents/mullion-reviewer.md`) is itself an example. That's the
 * correct posture for the bug this issue fixes (the gate's whole job is to
 * describe what's really on disk, not what a DB column claims), but it is
 * a real behavior change from the pre-#1098 gate, not just a bugfix that
 * leaves every other case byte-identical.
 *
 * Issue #1123 — stamp-based identity check. Reads each candidate's file
 * and checks for `mullion-scaffold.ts`'s own stamp (`scaffoldStampLine`)
 * naming that exact slug — proof this repo's own `computeScaffold` actually
 * wrote it, not just something shape-compatible living at the same path.
 *
 * The shape-based fallback (pass-2) that previously ran for unstamped
 * candidates was retired in #1143 — pre-release, all repos are expected to
 * be re-scaffolded with stamps. The mullion:scaffold:<slug> stamp is now
 * the sole identity signal.
 */
// Hermes review, PR #1150 — the original per-candidate read used a full,
// unbounded `readFileSync` on `createSessionRecord`'s own hot path (every
// session create). A single large vendored SKILL.md (or a candidate slug
// that happens to resolve to a symlinked huge file) would block the event
// loop for the whole process just to check for a marker line
// `computeScaffold` always places within a few hundred bytes of the
// frontmatter. Bounded to a head read instead — enough headroom for any
// real stamped file's frontmatter + stamp line, while capping the worst
// case. A stamp that happens to fall outside this window (implausible given
// where `stampScaffoldBody` places it, but not impossible for a hand-edited
// file) simply results in a false negative — the candidate is treated as
// unstamped and not counted as committed.
const STAMP_SCAN_HEAD_BYTES = 16 * 1024;

function readFileHeadSync(filePath: string, maxBytes: number): string | undefined {
  // Hermes review round 2, PR #1150 — `statSync` follows symlinks and
  // reports the REAL target's type without opening it, so a committed
  // SKILL.md/reviewer path that's actually a symlink to a FIFO (or a
  // socket, char/block device) is skipped here instead of ever reaching
  // `openSync` below — verified empirically that `openSync` on a FIFO with
  // no writer BLOCKS FOREVER, which would hang every future session
  // create for that project, not just slow this one read down. `isFile()`
  // rejects every non-regular-file type at once. A statSync-then-openSync
  // TOCTOU race (something swaps the path for a FIFO between the two
  // calls) is a real but far narrower threat than the unconditional hang
  // this guards against — it would require an actively malicious,
  // concurrently-writing process with access to this exact path.
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export function discoverCommittedScaffold(scaffoldCwd: string): {
  skillCommitted: boolean;
  reviewerCommitted: boolean;
  warnings: string[];
} {
  const candidateSlugs = new Set<string>();

  try {
    for (const entry of readdirSync(path.join(scaffoldCwd, SCAFFOLD_SKILLS_DIRNAME))) {
      candidateSlugs.add(entry);
    }
  } catch {
    // No .claude/skills directory at all (or unreadable) — no candidates
    // from this source, same as an empty directory.
  }

  try {
    for (const entry of readdirSync(path.join(scaffoldCwd, SCAFFOLD_AGENTS_DIRNAME))) {
      if (entry.endsWith(SCAFFOLD_REVIEWER_SUFFIX)) {
        candidateSlugs.add(entry.slice(0, -SCAFFOLD_REVIEWER_SUFFIX.length));
      }
    }
  } catch {
    // No .claude/agents directory at all (or unreadable) — same as above.
  }

  // Validated once, up front, rather than inline per pass — both passes
  // below iterate the identical validated set, and re-validating per pass
  // would just be redundant work against the same Set.
  const validCandidates = [...candidateSlugs].filter(isValidScaffoldSlug);

  let skillCommitted = false;
  let reviewerCommitted = false;
  const warnings: string[] = [];

  // Pass 1 — identity. CodeQL (js/path-injection) flags these path.join
  // calls, same as it did the original existsSync pair this extends — see
  // this function's own header for the fuller "not a sanitizer, dismissed
  // as a documented false positive" reasoning: a real directory entry can
  // never literally be `..`, but `isValidScaffoldSlug` (applied above,
  // before any candidate reaches here) is still the actual containment
  // boundary against a dangerous-but-legal name like `__proto__`.
  for (const candidate of validCandidates) {
    if (!skillCommitted) {
      const skillFile = path.join(scaffoldCwd, scaffoldSkillPath(candidate));
      const contents = readFileHeadSync(skillFile, STAMP_SCAN_HEAD_BYTES);
      if (contents !== undefined && hasScaffoldStamp(contents, candidate)) {
        skillCommitted = true;
      } else if (contents !== undefined) {
        warnings.push(
          `candidate skill "${candidate}" exists at ${skillFile} but lacks a scaffold stamp — unre-scaffolded pre-#1123 repo?`,
        );
      }
    }
    if (!reviewerCommitted) {
      const reviewerFile = path.join(scaffoldCwd, scaffoldReviewerPath(candidate));
      const contents = readFileHeadSync(reviewerFile, STAMP_SCAN_HEAD_BYTES);
      if (contents !== undefined && hasScaffoldStamp(contents, candidate)) {
        reviewerCommitted = true;
      } else if (contents !== undefined) {
        warnings.push(
          `candidate reviewer "${candidate}" exists at ${reviewerFile} but lacks a scaffold stamp — unre-scaffolded pre-#1123 repo?`,
        );
      }
    }
    if (skillCommitted && reviewerCommitted) break;
  }

  // Pass 2 (shape-based fallback) retired in #1143 — pre-release, all repos
  // are expected to be re-scaffolded with stamps. The mullion:scaffold:<slug>
  // stamp is now the sole identity signal.

  return { skillCommitted, reviewerCommitted, warnings };
}

/**
 * Issue #1124 — `discoverCommittedScaffold` above does local, synchronous
 * `readFileSync`/`existsSync` calls against `scaffoldCwd`. That's correct
 * for a local-hosted project, but silently wrong for a remote-hosted one:
 * issue #895/#1102 made `/setup/apply` reachable for a remote-hosted
 * project (so `projects.slug` — and real committed scaffold files — can now
 * live on that project's OWNING host, not the primary's own filesystem),
 * and #1101/#1134 moved `/setup/generate` there too. A local-only read
 * against a remote project's `scaffoldCwd` always finds nothing, so the
 * gate always reports "not committed" and the DB-authored copy gets
 * re-injected ON TOP of the real committed scaffold — the exact
 * double-delivery bug this whole gate exists to prevent, reopened for
 * remote hosts by #1102 rather than by #1098 itself.
 *
 * Dispatches to the SAME `discoverCommittedScaffold` either way — directly,
 * in-process, for `LOCAL_HOST_ID`; over `/internal/scaffold-scan` (via
 * `RemoteHostClient.files.scaffoldScan`) for a remote host, where that route
 * handler calls this exact function again, now running on the agent's own
 * process against its own filesystem. Sharing the function (not
 * re-implementing an equivalent scan agent-side) is what stops the two
 * ever drifting apart — the same posture #1134's
 * `runGenerationTurnInScratchWorktree` already established for
 * `/setup/generate`.
 *
 * A directory-LISTING primitive can't serve this: `discoverCommittedScaffold`
 * discovers UNKNOWN candidate slugs from `.claude/skills`/`.claude/agents`
 * directory entries, then reads each candidate's file content to check its
 * stamp — `readHostFiles` (host-files.ts) takes an explicit `relPaths` list,
 * which doesn't compose with "enumerate whatever's actually there." Running
 * the whole scan on the owning host, instead, is what host-files.ts's own
 * design would otherwise have to become to serve this case.
 */
export async function discoverCommittedScaffoldOnHost(
  app: FastifyInstance,
  hostId: string,
  scaffoldCwd: string,
): Promise<{ skillCommitted: boolean; reviewerCommitted: boolean; warnings: string[] }> {
  if (hostId === LOCAL_HOST_ID) {
    return discoverCommittedScaffold(scaffoldCwd);
  }
  const result = await viaRemote(
    app,
    hostId,
    (client) => client.files.scaffoldScan(scaffoldCwd),
    "scaffold",
  );
  if (result.ok) return result.value;
  // Hermes review round 2, PR #1150 — a transient blip (host unreachable)
  // or a version-skewed agent build predating this route (unsupported)
  // used to degrade to "not committed", which re-opens the EXACT
  // double-delivery this whole gate exists to prevent: a remote host that
  // genuinely HAS a committed scaffold, but is briefly unreachable at the
  // wrong moment, would get the DB-authored copy re-injected on top of it.
  // Flipped to fail CLOSED instead: "couldn't determine" now suppresses
  // injection the same way "confirmed committed" does, rather than the
  // same way "confirmed not committed" does. The tradeoff this accepts is
  // the opposite failure mode — a session that transiently lacks the
  // DB-authored draft content on a genuinely un-scaffolded, but momentarily
  // unreachable, remote host — which is strictly preferable: a missing
  // ephemeral draft self-heals on the next session launch once the host
  // answers again, but a double-delivered scaffold file does not self-heal
  // at all (it is committed, real content, sitting duplicated in the
  // session's own composed bundle). Still warns loudly either way, so a
  // human can tell the two failure reasons apart in the logs even though
  // the session-create behavior converges.
  // Hermes review round 3, PR #1150 — `viaRemote`'s own two-reason shape
  // folds ANY non-404 failure into `reason: "unreachable"`, including a
  // real HostRequestError the agent actively rejected (e.g.
  // requireWithinRoots refusing `scaffoldCwd`) — the exact "rejected" vs
  // "actually unreachable" conflation `resolveWorktreeCwd` above splits
  // apart for its own call (it doesn't go through `viaRemote` at all).
  // Not resplit here: `viaRemote` is shared, widely-used infrastructure —
  // changing its own two-bucket taxonomy is a bigger, separate decision
  // than this gate's fail-closed fix. `result.detail` (only present on the
  // `unreachable` branch) still carries the real underlying message either
  // way — a rejection's own detail text names the HTTP status, a genuine
  // network failure's does not — so it's logged here even though the
  // `reason` field itself can't distinguish the two.
  app.log.warn(
    {
      hostId,
      scaffoldCwd,
      reason: result.reason,
      detail: result.reason === "unreachable" ? result.detail : undefined,
    },
    result.reason === "unsupported"
      ? "scaffold-scan: agent host predates the /internal/scaffold-scan route (update the agent build) — treating as committed (fail closed, suppressing DB-draft injection)"
      : "scaffold-scan: could not reach agent host to check committed scaffold state — treating as committed (fail closed, suppressing DB-draft injection)",
  );
  return { skillCommitted: true, reviewerCommitted: true, warnings: [] };
}
