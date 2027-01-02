import type { OpSpec } from "./control-socket-core.js";
import { dockConfigOps } from "./control-socket-dock-config.js";
import { setupRecipeOps } from "./control-socket-setup-recipe.js";
import { fileOps } from "./control-socket-files.js";
import { taskOps } from "./control-socket-tasks.js";
import { readOps } from "./control-socket-reads.js";
import { reviewWaitOps } from "./control-socket-review-wait.js";
import { sessionOps } from "./control-socket-ops-sessions.js";
import { relayOps } from "./control-socket-ops-tasks.js";
import { eventOps } from "./control-socket-ops-events.js";
import { browserOps } from "./control-socket-ops-browser.js";
import { deviceOps } from "./control-socket-ops-devices.js";
import { projectOps } from "./control-socket-ops-projects.js";
import { dockOps } from "./control-socket-ops-dock.js";
import { hostOps } from "./control-socket-ops-host.js";
import { modelOps } from "./control-socket-ops-models.js";
import { interruptOps } from "./control-socket-ops-interrupt.js";
import { restoreOps } from "./control-socket-ops-restore.js";
import { htmlOps } from "./control-socket-ops-html.js";
import { watchOps } from "./control-socket-ops-watch.js";
import { lintOps } from "./control-socket-ops-lint.js";
import { settingsOps } from "./control-socket-ops-settings.js";

export { routeOp, pinned, unscoped, owned, type DeclaredResolver } from "./control-socket-core.js";

// The op table is assembled from partials (issue #3889). Each partial is a
// move-only slice; spreading them here keeps every OPS key and handler.
export const OPS: Record<string, OpSpec> = {
  ...dockConfigOps,
  ...setupRecipeOps,
  ...fileOps,
  ...taskOps,
  ...readOps,
  ...reviewWaitOps,
  ...sessionOps,
  ...relayOps,
  ...eventOps,
  ...browserOps,
  ...deviceOps,
  ...projectOps,
  ...dockOps,
  ...hostOps,
  ...modelOps,
  ...interruptOps,
  ...restoreOps,
  ...htmlOps,
  ...watchOps,
  ...lintOps,
  ...settingsOps,
};
