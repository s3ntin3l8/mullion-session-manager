import { describe, it, expect, vi, beforeEach } from "vitest";
import { getCachedAgents } from "../../src/services/agent-detect.js";
import { listMcodeModels } from "../../src/services/mcode-models.js";
import { modelOps } from "../../src/plugins/control-socket-ops-models.js";
import { runCommand } from "../../src/cli/core.mjs";
import { fakeClient, fakeIo } from "../helpers/cli-core-fakes.js";

vi.mock("../../src/services/agent-detect.js", () => ({
  getCachedAgents: vi.fn(),
}));
vi.mock("../../src/services/opencode-models.js", () => ({
  listOpenCodeModels: vi.fn(async () => ["oc"]),
  listAgyModels: vi.fn(async () => ["agy-1"]),
  listCodexModels: vi.fn(async () => ["cx"]),
  listGrokModels: vi.fn(async () => ["gk"]),
}));
vi.mock("../../src/services/settings.js", () => ({
  getStoredSettings: () => ({
    models: { tiers: { claude: { max: "fable", high: "opus" } }, steps: {} },
  }),
}));
vi.mock("../../src/services/mcode-models.js", () => ({
  listMcodeModels: vi.fn(async () => {
    throw new Error("mcode blew up");
  }),
}));

const AGENTS = ["claude", "codex", "opencode", "agy", "mcode"];

function installed(names: string[]) {
  return AGENTS.map((command) => ({
    command,
    available: names.includes(command),
  }));
}

async function callOp(body: Record<string, unknown> = {}) {
  const replies: { ok?: boolean; status?: number; result?: unknown }[] = [];
  await modelOps["models.list"].handler({
    app: {} as never,
    conn: { scope: "session", sessionId: "1" } as never,
    id: 1,
    body,
    reply: (r) => replies.push(r),
  });
  return replies[0];
}

describe("models.list (issue #3977)", () => {
  beforeEach(() => {
    vi.mocked(getCachedAgents).mockReset();
  });

  it("is readable at session scope", () => {
    expect(modelOps["models.list"].scopes).toEqual(["full", "session"]);
  });

  it("returns static Claude models and CLI catalogs, and an error for a missing or failed CLI", async () => {
    vi.mocked(getCachedAgents).mockResolvedValue(
      installed(["claude", "opencode", "mcode"]) as never,
    );
    const reply = await callOp();
    expect(reply).toMatchObject({ ok: true, status: 200 });
    const result = reply.result as {
      host: string;
      agents: {
        agent: string;
        source: string;
        models: string[];
        error?: string;
        smallModels?: string[];
      }[];
    };
    expect(result.host).toBe("primary");
    const claude = result.agents.find((row) => row.agent === "claude");
    expect(claude).toMatchObject({
      source: "static",
      models: expect.arrayContaining(["opus", "sonnet"]),
    });
    expect(claude?.smallModels).toEqual(["claude-haiku-5-5"]);
    expect(claude).toMatchObject({ tiers: { max: "fable", high: "opus", medium: null } });
    expect(result.agents.find((row) => row.agent === "opencode")).toMatchObject({
      source: "cli",
      models: ["oc"],
    });
    expect(result.agents.find((row) => row.agent === "codex")?.error).toMatch(/not found/);
    expect(result.agents.find((row) => row.agent === "mcode")?.error).toBe("mcode blew up");
    expect(listMcodeModels).toHaveBeenCalled();
  });

  it("filters by agent and does not fail the call", async () => {
    vi.mocked(getCachedAgents).mockResolvedValue(installed(["agy"]) as never);
    const reply = await callOp({ agent: "agy" });
    expect(reply.result).toMatchObject({
      host: "primary",
      agents: [{ agent: "agy", source: "cli", models: ["agy-1"] }],
    });
  });

  it("mullion models forwards the optional agent filter", async () => {
    const client = fakeClient({ request: vi.fn(async () => ({ host: "primary", agents: [] })) });
    expect(await runCommand(["models", "--agent", "codex"], { client, io: fakeIo() })).toBe(0);
    expect(client.request).toHaveBeenCalledWith("models.list", { agent: "codex" });
  });
});
