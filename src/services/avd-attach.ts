import type { FastifyInstance } from "fastify";
import type { WebSocket } from "@fastify/websocket";
import {
  listAvailableSystemImages,
  installSystemImage,
  uninstallSystemImage,
  acceptLicenses,
  listInstalledSystemImages,
  type AvailableSystemImage,
} from "./avd-manager.js";
import { getSdkHostState } from "./avd-host.js";
import { isPlainObject } from "../shared/is-plain-object.js";

/** `message` listener that lets no throw escape: an unhandled rejection ends the process (#4453). */
function onMessageSafely(
  app: FastifyInstance,
  socket: WebSocket,
  handle: (raw: unknown) => Promise<void>,
): void {
  socket.on("message", (raw) => {
    handle(raw).catch((err: unknown) => {
      app.log.error({ err }, "SDK socket message handler failed");
      if (socket.readyState === socket.OPEN) {
        socket.send(
          JSON.stringify({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    });
  });
}

/**
 * Handles a `/ws/system-image-install` or `/internal/ws/system-image-install`
 * WebSocket against this host's own Android SDK.
 */
export function attachSystemImageInstallSocket(app: FastifyInstance, socket: WebSocket): void {
  const state = getSdkHostState(app);
  let active = false;

  onMessageSafely(app, socket, async (raw) => {
    if (active) {
      socket.send(JSON.stringify({ type: "error", message: "Operation already in progress" }));
      return;
    }

    let msg: unknown;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      socket.send(JSON.stringify({ type: "error", message: "Invalid JSON" }));
      return;
    }

    if (!isPlainObject(msg) || (msg.type !== "install" && msg.type !== "uninstall")) {
      socket.send(
        JSON.stringify({ type: "error", message: 'type must be "install" or "uninstall"' }),
      );
      return;
    }

    const { type, packagePath } = msg;
    if (typeof packagePath !== "string" || !packagePath.startsWith("system-images;")) {
      socket.send(JSON.stringify({ type: "error", message: "Invalid packagePath" }));
      return;
    }

    // The platform reason FIRST: on a platform the panel does not exist on,
    // "set DEVICE_ENABLED=true" would be advice that cannot help. Below
    // that, this socket's original combined message — its own contract,
    // asserted as such by this file's own tests.
    if (!app.deviceEmulatorSupported) {
      socket.send(JSON.stringify({ type: "error", message: app.deviceEmulatorUnavailableMessage }));
      return;
    }

    if (!app.config.DEVICE_ENABLED || !app.config.DEVICE_SDKMANAGER_PATH) {
      socket.send(
        JSON.stringify({
          type: "error",
          message: "Device panel is disabled or DEVICE_SDKMANAGER_PATH is not configured",
        }),
      );
      return;
    }

    if (!app.config.DEVICE_ANDROID_SDK_ROOT) {
      socket.send(
        JSON.stringify({ type: "error", message: "DEVICE_ANDROID_SDK_ROOT is not configured" }),
      );
      return;
    }

    // Validate packagePath against the allowlist (installed + available).
    const installed = listInstalledSystemImages(app.config.DEVICE_ANDROID_SDK_ROOT);
    let available: AvailableSystemImage[];
    try {
      available = await listAvailableSystemImages(
        app.config.DEVICE_SDKMANAGER_PATH,
        app.config.DEVICE_ANDROID_SDK_ROOT,
      );
    } catch {
      available = [];
    }
    const allPaths = new Set([
      ...installed.map((img) => img.packagePath),
      ...available.map((img) => img.packagePath),
    ]);
    if (!allPaths.has(packagePath)) {
      socket.send(
        JSON.stringify({
          type: "error",
          message: "packagePath is not in the installed or available images list",
        }),
      );
      return;
    }

    // Reject concurrent operations.
    if (state.sdkOperationInProgress) {
      socket.send(
        JSON.stringify({
          type: "error",
          message: "An SDK operation is already in progress",
        }),
      );
      return;
    }

    state.sdkOperationInProgress = true;
    active = true;
    const onLine = (line: string) => {
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({ type: "progress", message: line }));
      }
    };

    try {
      if (type === "install") {
        await installSystemImage(
          app.config.DEVICE_SDKMANAGER_PATH,
          app.config.DEVICE_ANDROID_SDK_ROOT,
          packagePath,
          { onLine },
        );
      } else {
        await uninstallSystemImage(
          app.config.DEVICE_SDKMANAGER_PATH,
          app.config.DEVICE_ANDROID_SDK_ROOT,
          packagePath,
          { onLine },
        );
      }
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({ type: "done" }));
      }
    } catch (err) {
      if (socket.readyState === socket.OPEN) {
        socket.send(
          JSON.stringify({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
            ...(err instanceof Error && "code" in err
              ? { code: (err as { code?: string }).code }
              : {}),
          }),
        );
      }
    } finally {
      state.sdkOperationInProgress = false;
      active = false;
      // Invalidate the available-images cache so the next GET refreshes
      // from the network — the just-installed/uninstalled image's
      // `installed` flag would otherwise stay stale for up to 5 min.
      state.availableImagesCache.clear();
    }
  });

  socket.on("close", () => {
    active = false;
  });
}

/**
 * Handles a `/ws/sdk-licenses` or `/internal/ws/sdk-licenses` WebSocket
 * against this host's own Android SDK.
 */
export function attachSdkLicensesSocket(app: FastifyInstance, socket: WebSocket): void {
  const state = getSdkHostState(app);
  let active = false;

  onMessageSafely(app, socket, async (raw) => {
    if (active) {
      socket.send(
        JSON.stringify({ type: "error", message: "License acceptance already in progress" }),
      );
      return;
    }

    let msg: unknown;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      socket.send(JSON.stringify({ type: "error", message: "Invalid JSON" }));
      return;
    }

    if (!isPlainObject(msg) || msg.type !== "accept-licenses") {
      socket.send(JSON.stringify({ type: "error", message: 'type must be "accept-licenses"' }));
      return;
    }

    // The platform reason FIRST: on a platform the panel does not exist on,
    // "set DEVICE_ENABLED=true" would be advice that cannot help. Below
    // that, this socket's original combined message — its own contract,
    // asserted as such by this file's own tests.
    if (!app.deviceEmulatorSupported) {
      socket.send(JSON.stringify({ type: "error", message: app.deviceEmulatorUnavailableMessage }));
      return;
    }

    if (!app.config.DEVICE_ENABLED || !app.config.DEVICE_SDKMANAGER_PATH) {
      socket.send(
        JSON.stringify({
          type: "error",
          message: "Device panel is disabled or DEVICE_SDKMANAGER_PATH is not configured",
        }),
      );
      return;
    }

    if (!app.config.DEVICE_ANDROID_SDK_ROOT) {
      socket.send(
        JSON.stringify({ type: "error", message: "DEVICE_ANDROID_SDK_ROOT is not configured" }),
      );
      return;
    }

    // Reject concurrent operations.
    if (state.sdkOperationInProgress) {
      socket.send(
        JSON.stringify({
          type: "error",
          message: "An SDK operation is already in progress",
        }),
      );
      return;
    }

    state.sdkOperationInProgress = true;
    active = true;
    const onLine = (line: string) => {
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({ type: "progress", message: line }));
      }
    };

    try {
      await acceptLicenses(app.config.DEVICE_SDKMANAGER_PATH, app.config.DEVICE_ANDROID_SDK_ROOT, {
        onLine,
      });
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({ type: "done" }));
      }
    } catch (err) {
      if (socket.readyState === socket.OPEN) {
        socket.send(
          JSON.stringify({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    } finally {
      state.sdkOperationInProgress = false;
      active = false;
    }
  });

  socket.on("close", () => {
    active = false;
  });
}
