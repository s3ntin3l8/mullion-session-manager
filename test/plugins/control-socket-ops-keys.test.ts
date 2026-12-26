import { describe, expect, it, vi } from "vitest";
import { createControlSocketPtyMock } from "../helpers/control-socket.js";

// Importing OPS loads the session attach path, which value-imports pty-manager.
// The key list does not spawn a PTY; mock the native binding so the suite does
// not depend on a compiled node-pty.
const ptyMock = createControlSocketPtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));

const { OPS } = await import("../../src/plugins/control-socket-ops.js");

/**
 * Sorted `OPS` keys snapshotted before the #3889 move-only split.
 * A partial-table split must not add, drop, or rename a key.
 */
const OPS_KEYS_BEFORE_SPLIT = [
  "agents.list",
  "browser.action",
  "browser.bindings",
  "browser.find",
  "browser.unbind",
  "bundle.remove",
  "bundle.resync",
  "bundle.status",
  "connection.info",
  "device.action",
  "device.create",
  "device.delete",
  "device.discovered",
  "device.get",
  "device.list",
  "device.pair",
  "device.pair-and-connect",
  "device.qr-pairing.cancel",
  "device.qr-pairing.start",
  "device.qr-pairing.status",
  "device.start",
  "device.terminate",
  "docks.list",
  "docks.logs",
  "docks.start",
  "docks.stop",
  "docks.switch",
  "docks.wait_for_output",
  "events.query",
  "events.seen",
  "events.subscribe",
  "events.unsubscribe",
  "files.delete",
  "files.list",
  "files.mkdir",
  "files.read",
  "files.search",
  "files.stat",
  "files.write",
  "issues.lint",
  "models.list",
  "ping",
  "previews.create",
  "previews.delete",
  "previews.get",
  "previews.list",
  "projects.actions",
  "projects.dock",
  "projects.get_dock_config",
  "projects.get_setup_recipe",
  "projects.get_tooling",
  "projects.list",
  "projects.set_dock_config",
  "projects.set_setup_recipe",
  "projects.set_tooling",
  "projects.spawn_targets",
  "projects.wait_setup",
  "reviews.request",
  "reviews.status",
  "reviews.stop",
  "reviews.wait",
  "sessions.attach",
  "sessions.children",
  "sessions.create",
  "sessions.detach",
  "sessions.get",
  "sessions.input",
  "sessions.interrupt",
  "sessions.kill",
  "sessions.list",
  "sessions.message",
  "sessions.message_status",
  "sessions.prompt",
  "sessions.rename",
  "sessions.resize",
  "sessions.scrollback",
  "sessions.show_html",
  "sessions.spawn_child",
  "sessions.transcript",
  "sessions.wait",
  "sessions.wait_for_output",
  "sessions.watch_pr",
  "tasks.archive",
  "tasks.close",
  "tasks.done",
  "tasks.get",
  "tasks.list",
  "tasks.push",
  "tasks.retry",
  "tasks.start",
  "tasks.stop",
  "tasks.unarchive",
  "triage.request",
  "triage.status",
] as const;

describe("control-socket OPS keys", () => {
  it("matches the pre-split key list", () => {
    expect(Object.keys(OPS).sort()).toEqual([...OPS_KEYS_BEFORE_SPLIT]);
  });
});
