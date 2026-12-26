// Issue #4563 — whether this process runs in a Linux container, where
// `/proc/loadavg` can be the whole physical server's. A module of its own so
// test/setup.ts can pin it: a suite must read the same on a host and in a
// container.

import fs from "node:fs";

/** systemd's own note of the container manager, and Docker's marker file. */
const CONTAINER_MARKERS = ["/run/systemd/container", "/.dockerenv"];

/** Looked up once, at start: a process does not move in or out of a container. */
const hasMarker = CONTAINER_MARKERS.some((marker) => fs.existsSync(marker));

export function inLinuxContainer(): boolean {
  return process.platform === "linux" && hasMarker;
}
