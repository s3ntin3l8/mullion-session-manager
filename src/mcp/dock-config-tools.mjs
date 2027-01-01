// MCP tools for an agent session's own project's dock config (#3050).
import { CONFIRM_NOTE, confirmDestructive } from "./confirm.mjs";

/** The ids of a dock config's controls, from projects.get_dock_config. */
function controlIds(config) {
  return Array.isArray(config?.controls)
    ? config.controls.map((c) => c?.id).filter((id) => typeof id === "string")
    : [];
}

/** The confirm question for a `remove` or whole-list `controls` edit (an
 * `upsert` keeps the user's other controls and never asks), or null when the
 * config shows the `remove` id is not there. */
async function describeDockEdit(client, args) {
  const current = await client.getDockConfig(args?.projectId);
  if (args?.controls !== undefined) {
    const next = new Set(controlIds({ controls: args.controls }));
    const dropped = controlIds(current).filter((id) => !next.has(id));
    return (
      `Replace the whole dock config (${controlIds(current).length} controls) with ` +
      `${Array.isArray(args.controls) ? args.controls.length : 0} controls?` +
      (dropped.length > 0 ? ` Removed: ${dropped.join(", ")}.` : "")
    );
  }
  const control = current?.controls?.find?.((c) => c?.id === args.remove);
  // The read proves the id is not there: the op 404s, nothing to confirm.
  if (Array.isArray(current?.controls) && control === undefined) return null;
  const detail = control?.title ?? control?.command;
  return (
    `Remove dock control "${args.remove}"${typeof detail === "string" ? ` (${detail})` : ""} ` +
    "from the project's .crs/dock.json?"
  );
}
const projectIdProp = {
  type: "string",
  description: "The project (full scope; defaults to your own project in a session).",
};

export const getDockConfig = {
  name: "get_dock_config",
  description:
    "Your project's dock config: the raw `.crs/dock.json` ({controls, invalid, reason}) behind " +
    "Settings → Projects & previews. Read it before set_dock_config.",
  inputSchema: { type: "object", properties: { projectId: projectIdProp } },
  async handler(args, client) {
    return JSON.stringify(await client.getDockConfig(args?.projectId));
  },
};

export const setDockConfig = {
  name: "set_dock_config",
  description:
    "Edit your project's dock config: `.crs/dock.json` in the project's checkout on your host, the " +
    "file the dock itself reads (if you work in a separate git worktree, it is NOT inside that " +
    "worktree, so it will not appear in your worktree's diff). Pass exactly one of: `upsert` (one control object with an id — added, or replaced " +
    "if the id exists), `remove` (a control id), or `controls` (the whole list, replacing it). " +
    "Control fields: id, title, command, cwd, height, env, worktreeRefresh, port, preview. " +
    "Validated exactly like the Settings editor; upsert/remove keep the user's other controls. " +
    "`remove` and `controls`" +
    CONFIRM_NOTE.replace(" May", " may"),
  inputSchema: {
    type: "object",
    properties: {
      projectId: projectIdProp,
      upsert: { type: "object", description: "One dock control (needs `id`)." },
      remove: { type: "string", description: "Id of the control to remove." },
      controls: { type: "array", items: { type: "object" }, description: "The whole list." },
    },
  },
  async handler(args, client, ctx) {
    // Only a well-formed `remove` or `controls` edit asks; a call the op will
    // reject anyway ("exactly one of", a non-array list, a non-string or empty
    // id, an id not in the config) must not bother the human first.
    const given = ["controls", "upsert", "remove"].filter((k) => args?.[k] !== undefined);
    const wellFormed =
      given.length === 1 &&
      (Array.isArray(args.controls) || (typeof args.remove === "string" && args.remove.length > 0));
    if (wellFormed) {
      const replacing = args?.controls !== undefined;
      await confirmDestructive(ctx, client, {
        action: replacing ? "replacing the dock config" : `removing dock control ${args.remove}`,
        describe: () => describeDockEdit(client, args),
        fallback: replacing
          ? "Replace the whole dock config (.crs/dock.json)?"
          : `Remove dock control "${args.remove}" from the project's .crs/dock.json?`,
      });
    }
    const result = await client.setDockConfig(args?.projectId, {
      controls: args?.controls,
      upsert: args?.upsert,
      remove: args?.remove,
    });
    return JSON.stringify(result);
  },
};
