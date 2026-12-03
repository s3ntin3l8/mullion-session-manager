// core-bundle.mjs — the bundle command family.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

// Issue #944/#945 — thin passthroughs to the bundle.status/resync/remove
// control-socket ops (see plugins/control-socket.ts), same shape as
// previewCommands' own list/get/delete/create in core-preview.mjs: no
// client-side validation of its own, since these ops take no meaningful body.
const bundleCommands = {
  async status(client) {
    return { json: await client.request("bundle.status", {}) };
  },
  async resync(client) {
    return { json: await client.request("bundle.resync", {}) };
  },
  async remove(client) {
    return { json: await client.request("bundle.remove", {}) };
  },
};

export { bundleCommands };
