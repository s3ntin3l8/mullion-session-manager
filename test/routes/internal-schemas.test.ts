import { describe, it, expect } from "vitest";
import Fastify from "fastify";
import {
  SESSION_ID_PATTERN,
  SESSION_ID_SCHEMA,
  SESSION_ID_PARAMS_SCHEMA,
  spawnSessionSchema,
  liveStatusSchema,
  livenessSchema,
  terminateSchema,
  reviewGateSchema,
  gitWorktreeCreateSchema,
  gitWorktreeRemoveSchema,
  gitWorktreeCheckoutSchema,
  gitWorktreeForceRemoveSchema,
  gitWorktreeSyncSchema,
  gitWorktreeClearOrphanSchema,
  gitWorktreePruneSchema,
  gitBranchDeleteSchema,
  gitWorktreeRemoveListedSchema,
  gitWorktreePruneMetadataSchema,
  gitPushSchema,
  gitWorktreeResumeSchema,
  readFilesSchema,
  writeFilesSchema,
  scaffoldScanSchema,
  gitCommitWipSchema,
  bundleSyncRemoveSchema,
  promoteDecisionSchema,
  writeDockConfigBodySchema,
  agentRuleWriteBodySchema,
  toggleSkillBodySchema,
} from "../../src/routes/internal-schemas.js";

// Regression guard for PR 17 of the refactoring roadmap (extracting
// internal.ts's hand-written JSON Schema literals into a shared
// schemaFor({required, optional}) builder over internal-schemas.ts). Every
// object below is a byte-for-byte transcription of what internal.ts
// literally contained before the extraction — this test exists to prove the
// builder emits the EXACT same shape, not an equivalent-looking one.
//
// This matters more than usual here because of a documented, non-obvious
// interaction: Fastify's ajv defaults to `removeAdditional: true`, which
// SILENTLY STRIPS an unknown property under `additionalProperties: false`
// instead of rejecting the request (see internal.ts's own comment on
// POST /internal/sessions). A builder bug that widens `additionalProperties`
// or drops a `required` entry would not throw — it would just silently
// accept/strip more than before, and only a shape-level diff like this one
// would catch it.
describe("internal-schemas.ts — byte-identical output regression guard", () => {
  it("SESSION_ID_SCHEMA / SESSION_ID_PATTERN / SESSION_ID_PARAMS_SCHEMA", () => {
    expect(SESSION_ID_PATTERN.source).toBe("^[A-Za-z0-9_-]+$");
    expect(SESSION_ID_SCHEMA).toEqual({
      type: "string",
      minLength: 1,
      pattern: "^[A-Za-z0-9_-]+$",
    });
    expect(SESSION_ID_PARAMS_SCHEMA).toEqual({
      type: "object",
      required: ["id"],
      properties: { id: SESSION_ID_SCHEMA },
    });
  });

  // Issue #1117 — the primary adds the microphone flag on top of the caller's env.
  it("accepts a full caller env plus the host-microphone flag", async () => {
    const app = Fastify();
    app.post("/", { schema: structuredClone(spawnSessionSchema) }, async () => ({}));
    const env = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`K${i}`, "v"]));
    const res = await app.inject({
      method: "POST",
      url: "/",
      payload: {
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
        env: { ...env, MULLION_HOST_MICROPHONE: "1" },
      },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("spawnSessionSchema", () => {
    expect(spawnSessionSchema).toEqual({
      body: {
        type: "object",
        required: ["id", "cwd", "command", "cols", "rows"],
        additionalProperties: false,
        properties: {
          id: SESSION_ID_SCHEMA,
          cwd: { type: "string", minLength: 1 },
          command: { type: "string", minLength: 1 },
          cols: { type: "integer", minimum: 1 },
          rows: { type: "integer", minimum: 1 },
          skipPermissions: { type: "boolean" },
          promptsOn: { type: "boolean" },
          reattachOnly: { type: "boolean" },
          replayStopSince: { type: "integer", minimum: 0 },
          initialPrompt: { type: "string" },
          resumeAgentSessionId: { type: "string", minLength: 1, maxLength: 512, pattern: "^[^-]" },
          seedPrompt: { type: "string" },
          projectId: { type: "integer" },
          env: {
            type: "object",
            maxProperties: 17,
            additionalProperties: { type: "string", maxLength: 256 },
          },
          briefingOverride: { type: "string", maxLength: 8192 },
          // Issue #937 — see CreateSessionOptions.workflowConventionsText's
          // own doc comment (pty-manager.ts).
          workflowConventionsText: { type: "string", maxLength: 8192 },
          // PR-5 — see CreateSessionOptions.projectSkill/projectReviewerAgent's
          // own doc comments (pty-manager.ts).
          projectSkill: { type: "string", maxLength: 8192 },
          projectReviewerAgent: { type: "string", maxLength: 8192 },
          // Issue #884 — see CreateSessionOptions.injectAgentGuide/
          // injectProjectBriefing's own doc comments (pty-manager.ts).
          injectAgentGuide: { type: "boolean" },
          injectProjectBriefing: { type: "boolean" },
          // Issue #1089 — see CreateSessionOptions.injectMullionBundle's
          // own doc comment (pty-manager.ts).
          injectMullionBundle: { type: "boolean" },
          // CreateSessionOptions.mcpConfirm (session-types.ts).
          mcpConfirm: { type: "boolean" },
          // CreateSessionOptions.claudeNoChrome (session-types.ts).
          claudeNoChrome: { type: "boolean" },
          leanLaunch: { type: "boolean" },
          signCommits: { type: "boolean" },
          // CreateSessionOptions.mcpServers (session-types.ts).
          mcpServers: {
            type: "object",
            maxProperties: 32,
            additionalProperties: { type: "object" },
          },
          // Issue #1337 — opencode model overrides forwarded from spawn_child_session
          // MCP tool.
          model: { type: "string" },
          smallModel: { type: "string" },
          // Hermes review, PR #966 — Task Master marker, see
          // CreateSessionOptions.taskId's own doc comment (pty-manager.ts).
          taskId: { type: "integer" },
          background: { type: "boolean" },
          githubAuth: {
            type: "object",
            additionalProperties: false,
            required: ["mode"],
            properties: {
              mode: { type: "string", enum: ["manual", "task"] },
              token: { type: "string", minLength: 1, maxLength: 1024 },
              username: { type: "string", minLength: 1, maxLength: 256 },
              expiresAt: { type: "integer", minimum: 0 },
              hint: { type: "string", maxLength: 1024 },
            },
          },
          // #2528 — the creating dashboard's palette.
          palette: {
            type: "object",
            additionalProperties: false,
            required: ["foreground", "background", "cursor"],
            properties: {
              foreground: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
              background: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
              cursor: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
            },
          },
          browserTarget: {
            type: "object",
            additionalProperties: false,
            required: ["projectId", "hostId", "checkoutRoot", "legacy"],
            properties: {
              projectId: { type: "integer" },
              hostId: { type: "string", minLength: 1, maxLength: 256 },
              checkoutRoot: { type: "string", minLength: 1, maxLength: 4096 },
              endpoint: { type: "string", maxLength: 256 },
              legacy: { type: "boolean" },
            },
          },
          gitIdentity: {
            type: "object",
            additionalProperties: false,
            required: ["name", "email"],
            properties: {
              name: { type: "string", minLength: 1, maxLength: 256 },
              email: { type: "string", minLength: 1, maxLength: 256 },
            },
          },
        },
      },
    });
  });

  it("liveStatusSchema", () => {
    expect(liveStatusSchema).toEqual({
      body: {
        type: "object",
        required: ["ids", "idleThresholdMs"],
        additionalProperties: false,
        properties: {
          ids: { type: "array", items: SESSION_ID_SCHEMA },
          idleThresholdMs: { type: "integer", minimum: 0 },
          sessionProjectIds: {
            type: "object",
            additionalProperties: { type: "integer" },
          },
        },
      },
    });
  });

  it("livenessSchema", () => {
    expect(livenessSchema).toEqual({
      body: {
        type: "object",
        required: ["ids"],
        additionalProperties: false,
        properties: {
          ids: { type: "array", items: SESSION_ID_SCHEMA },
        },
      },
    });
  });

  it("terminateSchema", () => {
    expect(terminateSchema).toEqual({
      params: {
        type: "object",
        required: ["id"],
        properties: { id: SESSION_ID_SCHEMA },
      },
    });
  });

  it("reviewGateSchema", () => {
    expect(reviewGateSchema).toEqual({
      params: {
        type: "object",
        required: ["id"],
        properties: { id: SESSION_ID_SCHEMA },
      },
      body: {
        type: "object",
        required: ["decision"],
        additionalProperties: false,
        properties: {
          decision: { type: "string", enum: ["approved", "denied"] },
          reason: { type: "string" },
          gateId: { type: "string" },
        },
      },
    });
  });

  it("gitWorktreeCreateSchema", () => {
    expect(gitWorktreeCreateSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd", "baseRef", "seed"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
          baseRef: { type: "string", minLength: 1 },
          seed: { type: "string", minLength: 1 },
          branchName: { type: "string" },
          copyWorktreeInclude: { type: "boolean" },
        },
      },
    });
  });

  it("gitWorktreeRemoveSchema", () => {
    expect(gitWorktreeRemoveSchema).toEqual({
      body: {
        type: "object",
        required: ["worktreePath"],
        additionalProperties: false,
        properties: {
          worktreePath: { type: "string", minLength: 1 },
          parentCwd: { type: "string" },
        },
      },
    });
  });

  it("gitWorktreeCheckoutSchema", () => {
    expect(gitWorktreeCheckoutSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd", "branch"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
          branch: { type: "string", minLength: 1 },
          copyWorktreeInclude: { type: "boolean" },
          // #3620 — the opt-in to git's reason on a failed checkout.
          reportFailure: { type: "boolean" },
        },
      },
    });
  });

  it("gitWorktreeForceRemoveSchema", () => {
    expect(gitWorktreeForceRemoveSchema).toEqual({
      body: {
        type: "object",
        required: ["worktreePath"],
        additionalProperties: false,
        properties: {
          worktreePath: { type: "string", minLength: 1 },
          parentCwd: { type: "string" },
        },
      },
    });
  });

  it("gitWorktreeSyncSchema", () => {
    expect(gitWorktreeSyncSchema).toEqual({
      body: {
        type: "object",
        required: ["worktreePath", "branch"],
        additionalProperties: false,
        properties: {
          worktreePath: { type: "string", minLength: 1 },
          branch: { type: "string", minLength: 1 },
        },
      },
    });
  });

  it("gitWorktreeClearOrphanSchema", () => {
    expect(gitWorktreeClearOrphanSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd", "worktreePath", "branchName"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
          worktreePath: { type: "string", minLength: 1 },
          branchName: { type: "string", minLength: 1 },
          // #3229 — the branches the task row records as abandoned: the
          // agent never deletes one of them.
          abandonedBranchNames: {
            type: "array",
            items: { type: "string", minLength: 1 },
            maxItems: 50,
          },
        },
      },
    });
  });

  it("gitWorktreePruneSchema", () => {
    expect(gitWorktreePruneSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd", "orphanPaths"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
          orphanPaths: {
            type: "array",
            items: { type: "string", minLength: 1 },
            maxItems: 200,
          },
          finishRemovalPaths: {
            type: "array",
            items: { type: "string", minLength: 1 },
            maxItems: 200,
          },
        },
      },
    });
  });

  it("gitBranchDeleteSchema", () => {
    expect(gitBranchDeleteSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd", "name"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
          name: { type: "string", minLength: 1 },
          force: { type: "boolean" },
          fromSubdirectory: { type: "boolean" },
        },
      },
    });
  });

  it("gitWorktreeRemoveListedSchema", () => {
    expect(gitWorktreeRemoveListedSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd", "worktreePath"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
          worktreePath: { type: "string", minLength: 1 },
          force: { type: "boolean" },
        },
      },
    });
  });

  it("gitWorktreePruneMetadataSchema", () => {
    expect(gitWorktreePruneMetadataSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
        },
      },
    });
  });

  it("gitPushSchema", () => {
    expect(gitPushSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd", "branch", "token"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
          branch: { type: "string", minLength: 1 },
          token: { type: "string", minLength: 1 },
        },
      },
    });
  });

  it("gitWorktreeResumeSchema", () => {
    expect(gitWorktreeResumeSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd", "branchName"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
          branchName: { type: "string", minLength: 1 },
          // Issue #3194 — the optional "this host does not have the branch,
          // fetch it from origin" flag. Optional, so an older primary that
          // never sends it still resumes the branch the ordinary way.
          fromOrigin: { type: "boolean" },
          unsigned: { type: "boolean" },
        },
      },
    });
  });

  // Issue #895
  it("readFilesSchema", () => {
    expect(readFilesSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd", "paths"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
          paths: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 200 },
        },
      },
    });
  });

  // Issue #1124
  it("scaffoldScanSchema", () => {
    expect(scaffoldScanSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
        },
      },
    });
  });

  it("writeFilesSchema", () => {
    expect(writeFilesSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd", "entries"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
          entries: {
            type: "array",
            items: {
              type: "object",
              required: ["path", "kind"],
              additionalProperties: false,
              properties: {
                path: { type: "string", minLength: 1 },
                kind: { type: "string", enum: ["file", "symlink"] },
                contents: { type: "string" },
                target: { type: "string" },
              },
            },
            maxItems: 50,
          },
          stage: { type: "boolean" },
        },
      },
    });
  });

  it("gitCommitWipSchema", () => {
    expect(gitCommitWipSchema).toEqual({
      body: {
        type: "object",
        required: ["cwd"],
        additionalProperties: false,
        properties: {
          cwd: { type: "string", minLength: 1 },
          message: { type: "string" },
          unsigned: { type: "boolean" },
          gitIdentity: {
            type: "object",
            additionalProperties: false,
            required: ["name", "email"],
            properties: {
              name: { type: "string", minLength: 1, maxLength: 256 },
              email: { type: "string", minLength: 1, maxLength: 256 },
            },
          },
        },
      },
    });
  });

  // Issue #1089 — the agent-side counterpart of routes/bundle-sync.ts's
  // POST /api/bundle-sync/remove fan-out. Not a byte-identical-extraction
  // guard like most of this file's other cases (this schema is new, not
  // moved out of internal.ts) — just a plain shape assertion, same style
  // as promoteDecisionSchema just below.
  it("bundleSyncRemoveSchema", () => {
    expect(bundleSyncRemoveSchema).toEqual({
      body: {
        type: "object",
        required: ["disabled"],
        additionalProperties: false,
        properties: {
          disabled: { type: "boolean" },
        },
      },
    });
  });

  it("promoteDecisionSchema", () => {
    expect(promoteDecisionSchema).toEqual({
      type: "object",
      required: ["decision"],
      properties: {
        decision: { type: "string", enum: ["accepted", "declined"] },
        worktreePath: { type: "string" },
        newSessionId: { type: "integer" },
        reason: { type: "string" },
      },
    });
  });

  it("writeDockConfigBodySchema", () => {
    expect(writeDockConfigBodySchema).toEqual({
      body: {
        type: "object",
        required: ["controls"],
        additionalProperties: false,
        properties: {
          expectedMtimeMs: { type: ["number", "null"] },
          controls: { type: "array", items: { type: "object" } },
        },
      },
    });
  });

  it("agentRuleWriteBodySchema", () => {
    expect(agentRuleWriteBodySchema).toEqual({
      body: {
        type: "object",
        required: ["content"],
        additionalProperties: false,
        properties: { expectedMtimeMs: { type: ["number", "null"] }, content: { type: "string" } },
      },
    });
  });

  it("toggleSkillBodySchema", () => {
    expect(toggleSkillBodySchema).toEqual({
      body: {
        type: "object",
        required: ["agent", "name", "enabled"],
        additionalProperties: false,
        properties: {
          agent: {
            type: "string",
            enum: ["claude-code", "codex", "opencode", "agy", "mcode", "grok"],
          },
          name: { type: "string", minLength: 1 },
          enabled: { type: "boolean" },
        },
      },
    });
  });
});

describe("githubAuth (issue #2246)", () => {
  it("spawnSessionSchema accepts the session's GitHub credential, bounded", () => {
    const props = spawnSessionSchema.body.properties as Record<string, { properties?: object }>;
    expect(props.githubAuth).toBeDefined();
    expect(Object.keys(props.githubAuth.properties ?? {}).sort()).toEqual([
      "expiresAt",
      "hint",
      "mode",
      "token",
      "username",
    ]);
  });
});
