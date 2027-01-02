import { describe, expect, it } from "vitest";
import { AGENT_SETTABLE, redactSettings } from "../../src/services/agent-settings.js";
import { DEFAULT_SETTINGS } from "../../src/shared/settings-defaults.js";
import { isPlainObject } from "../../src/shared/is-plain-object.js";

// Issue #5062. Every setting is in exactly one list: AGENT_SETTABLE, or this one.
// A new setting fails here until someone decides which.
const REFUSED = [
  // Commands and tokens every session gets.
  "mcpServers",
  // What the file viewer, terminal programs and agents may reach.
  "externalReadRoots",
  "autoDetectHostCheckouts",
  "terminal.clipboardWrite",
  "terminal.voice.hostMicrophone",
  // Where pairing links and stored keys are sent.
  "hosts.publicUrl",
  "hosts.agentUrl",
  "reviewRelay.apiUrl",
  "runway.apiUrl",
  // Whose word counts as a review, and what the reviewer is told.
  "reviewRelay.reviewerBotLogin",
  "reviewRelay.ledgerName",
  "reviewRelay.promptRepo",
  "reviewRelay.promptPath",
  "reviewRelay.triagePromptRepo",
  "reviewRelay.triagePromptPath",
  // Permissions of agents.
  // A command the user's next shell runs, with no permission prompt.
  "launchers.defaultShell",
  "launchers.skipPermissionsAgents",
  "sessions.maxChildSessionsPerParent",
  "sessions.confirmDestructiveMcpTools",
  "sessions.claudeNoChrome",
  "sessions.autoResumeAfterRateLimit",
  // Unattended runs, and who may start them.
  "taskMaster.enabled",
  "taskMaster.skipPermissions",
  "taskMaster.trustedLogins",
  "taskMaster.autoClaimPaused",
  "taskMaster.autoApproveFollowUps",
  "taskMaster.nitSweep.autoApprove",
  "taskMaster.autoAdoptRebasedRemote",
  "taskMaster.leanLaunch",
  // The limits on unattended runs and on asking for reviews, and who reviews.
  "taskMaster.maxConcurrent",
  "taskMaster.budgetMinutes",
  "taskMaster.featureBudgetHours",
  "taskMaster.maxAutoReturnRounds",
  "taskMaster.defaultReviewAgent",
  "reviewRelay.cooldownMinutes",
  "reviewRelay.reReviewAfterApproval",
  // Instructions every session of every project gets.
  "sessions.injectAgentGuide",
  "sessions.injectProjectBriefing",
  "sessions.injectMullionBundle",
  "sessions.workflowConventionsText",
  "sessions.workflowConventionAnswers",
  // Deletes history, the record of agents' changes included.
  "sessions.eventPersistence",
  "sessions.eventRetentionDays",
  "sessions.eventRetentionPerSession",
  // The user's half of the consent to a disk cleanup.
  "diskCleanup.cacheDirs",
  "diskCleanup.optIns",
  // Written by the server only.
  "sessions.workflowConventionsAppliedText",
];

// Maps keyed by data are one setting each.
const MAPS = [
  "mcpServers",
  "models",
  "runway.providerMap",
  "notifications.notificationMatrix",
  "sessions.workflowConventionAnswers",
];

function leaves(node: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(node).flatMap(([name, value]) => {
    const key = `${prefix}${name}`;
    return isPlainObject(value) && !MAPS.includes(key) ? leaves(value, `${key}.`) : [key];
  });
}

describe("the settings an agent may change", () => {
  const all = leaves(DEFAULT_SETTINGS as unknown as Record<string, unknown>);

  it.each(all)("%s is allowed or refused, not both", (key) => {
    expect(AGENT_SETTABLE.has(key)).toBe(!REFUSED.includes(key));
  });

  it("lists no key that is not a setting", () => {
    expect([...AGENT_SETTABLE, ...REFUSED].filter((key) => !all.includes(key))).toEqual([]);
  });

  it("only says whether a secret is set", () => {
    const shown = redactSettings({
      ...DEFAULT_SETTINGS,
      mcpServers: {
        a: { enabled: true, command: "x", args: ["--key=s3cret"], env: { K: "s3cret" } },
        b: { enabled: false, url: "https://h/?t=s3cret", headers: { Authorization: "s3cret" } },
      },
      runway: { ...DEFAULT_SETTINGS.runway, apiUrl: "https://u:s3cret@runway.test" }, // pragma: allowlist secret
    });
    expect(JSON.stringify(shown)).not.toContain("s3cret");
    expect(shown.mcpServers).toEqual({
      a: { enabled: true, set: true },
      b: { enabled: false, set: true },
    });
    expect(shown.runway.apiUrl).toBe("set");
  });
});
