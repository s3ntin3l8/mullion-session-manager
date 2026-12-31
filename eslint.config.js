import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import { sharedTypescriptRules } from "./eslint.shared.js";

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: sharedTypescriptRules,
  },
  {
    // A chunk can end inside a multi-byte character, so decoding chunks one by
    // one corrupts text (#4448): use `stream.setEncoding("utf8")`, or one
    // `StringDecoder` per stream.
    files: ["src/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...[
          "CallExpression[callee.object.name='chunk'][callee.property.name='toString'][arguments.length=0]",
          "CallExpression[callee.object.name='chunk'][callee.property.name='toString'][arguments.0.value=/^utf-?8$/i]",
          "AssignmentExpression[operator='+='] > CallExpression.right[callee.name='String'][arguments.0.name='chunk']",
        ].map((selector) => ({
          selector,
          message: "Decode a stream with setEncoding or one StringDecoder, not chunk by chunk.",
        })),
      ],
    },
  },
  {
    // src/hooks/*.mjs and *.js (issues #174/#175), src/mcp/*.mjs (issue
    // #271), and src/cli/*.mjs (Phase 4, #134) are plain JavaScript, not
    // TypeScript — see their own header comments for why (loaded directly
    // by an external agent's own hook runner/plugin loader/MCP client, or —
    // for src/cli/ — spawned as the `mullion` binary itself, must run
    // unmodified under both tsx-watched dev and the compiled dist/ build,
    // with no tsc step of their own). TS files get Node globals (process,
    // setTimeout, ...) resolved through typescript-eslint's project
    // service; plain JS files under eslint's own `recommended` config
    // don't have any environment assumed, so `no-undef` flags every Node
    // global unless declared explicitly here.
    files: [
      "src/hooks/**/*.mjs",
      "src/hooks/**/*.js",
      "src/mcp/**/*.mjs",
      "src/cli/**/*.mjs",
      "src/pty-host/**/*.mjs",
      "scripts/**/*.mjs",
      // visual-kit hooks: Node code that runs inside the visual-kit image.
      "visual/**/*.mjs",
    ],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        setImmediate: "readonly",
        Buffer: "readonly",
        // Node 18+ globals, for files that talk HTTP directly (for example,
        // scripts/demo/seed.mjs's own API calls).
        fetch: "readonly",
        AbortController: "readonly",
        AbortSignal: "readonly",
        // Node 21+ globals used by standalone scripts.
        WebSocket: "readonly",
        URL: "readonly",
      },
    },
  },
  {
    // `.wt/` (issue #277's worktree-isolation feature, AGENTS.md's "two
    // worktree concepts" invariant — developer workspaces for isolating
    // concurrent agent sessions) holds full, separate checkouts of this same repo —
    // each with its own `src/` (and `frontend/`, already excluded above via
    // the unanchored "frontend/" pattern matching at any depth). Without
    // this, `eslint .` from root also re-lints every active worktree's own
    // backend source a second time — confirmed empirically to be the
    // majority of files linted with two worktrees present. Same rationale
    // as vitest.config.ts's identical `.wt/**` exclusion — this entry had
    // drifted out of sync with it under the stale name `.worktrees/`
    // (pre-dating the directory's rename to `.wt/`), which stopped
    // excluding anything real and let a live `.wt/*` worktree from a
    // concurrent agent session reproduce the exact "multiple candidate
    // TSConfigRootDirs" failure this whole ignores block exists to
    // prevent — the practical trigger for fixing it here. `.claude/
    // worktrees/` is the same class of directory under a different root
    // (already gitignored via `.git/info/exclude`'s
    // `**/.claude/worktrees/` — an agent-isolation worktree location, not
    // this repo's own product feature) that was simply missing from this
    // list; multiple concurrent ones present at once produced the same
    // failure. `.mullion-worktrees/` is yet another instance of the same
    // class of directory — Mullion's OWN product feature
    // (git-worktree.ts, AGENTS.md's "two worktree concepts" invariant), also full separate
    // checkouts, also gitignored via `.git/info/exclude`, and also missing
    // here until now: a live Task Master worktree (e.g. an `in_progress` task)
    // hits this exact same failure the moment `eslint .`/`make lint` runs
    // from the primary checkout.
    ignores: [
      "dist/",
      "build/",
      "node_modules/",
      "drizzle/",
      "coverage/",
      "frontend/",
      ".wt/",
      ".claude/worktrees/",
      ".mullion-worktrees/",
    ],
  },
);
