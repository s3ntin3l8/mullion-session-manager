import type { WebSocket as NodeWebSocket } from "ws";
import type {
  AvailableSystemImage,
  CreateAvdInput,
  CreateAvdResult,
  SystemImage,
} from "./avd-manager.js";
import { HostUnreachableError } from "./remote-host-errors.js";

/** The client's `request`, bound. An omitted timeout means the client default. */
export type AvdRequest = <T>(path: string, init?: RequestInit, timeoutMs?: number) => Promise<T>;

export interface AvdsClientDeps {
  hostId: string;
  request: AvdRequest;
}

/** `avdmanager list avd` / `list device` have a 15 s agent-side timeout. */
const AVD_LIST_TIMEOUT_MS = 20_000;
/** `sdkmanager --list` has a 60 s agent-side timeout; leave margin above it. */
const AVAILABLE_SYSTEM_IMAGES_TIMEOUT_MS = 70_000;
/** `avdmanager create avd` has a 120 s agent-side timeout plus a 15 s
 * `avdmanager list avd` when `ramSize`/`dataPartitionSize` is set; leave
 * margin above that 135 s worst-case budget so the client never aborts a
 * create that just succeeded on the agent. */
const AVD_CREATE_TIMEOUT_MS = 150_000;

export function createAvdsClient({ hostId, request }: AvdsClientDeps) {
  return {
    async list(): Promise<string[]> {
      return (await request<{ avds: string[] }>("/internal/avds", undefined, AVD_LIST_TIMEOUT_MS))
        .avds;
    },

    async systemImages(): Promise<SystemImage[]> {
      return (await request<{ systemImages: SystemImage[] }>("/internal/system-images"))
        .systemImages;
    },

    async availableSystemImages(): Promise<AvailableSystemImage[]> {
      return (
        await request<{ systemImages: AvailableSystemImage[] }>(
          "/internal/system-images/available",
          undefined,
          AVAILABLE_SYSTEM_IMAGES_TIMEOUT_MS,
        )
      ).systemImages;
    },

    sdkLicensesStatus(): Promise<{ pending: boolean }> {
      return request<{ pending: boolean }>("/internal/sdk-licenses/status");
    },

    openInstallSocket(): NodeWebSocket {
      throw new HostUnreachableError(
        hostId,
        new Error("system-image-install stream is not carried over the outbound channel"),
      );
    },

    openLicensesSocket(): NodeWebSocket {
      throw new HostUnreachableError(
        hostId,
        new Error("sdk-licenses stream is not carried over the outbound channel"),
      );
    },

    async deviceProfiles(): Promise<string[]> {
      return (
        await request<{ deviceProfiles: string[] }>(
          "/internal/device-profiles",
          undefined,
          AVD_LIST_TIMEOUT_MS,
        )
      ).deviceProfiles;
    },

    create(input: CreateAvdInput): Promise<CreateAvdResult> {
      return request<CreateAvdResult>(
        "/internal/avds",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        },
        AVD_CREATE_TIMEOUT_MS,
      );
    },
  };
}

export type AvdsClient = ReturnType<typeof createAvdsClient>;
