// AVD (Android Virtual Device) provisioning — the counterpart to device.ts
// (which only RUNS an AVD that already exists on the host). Split out the
// same way device.ts is: one file per backend route module (routes/avds.ts).
import { request } from "./client.js";
import { LOCAL_HOST_ID } from "../../../src/shared/constants.js";
import type { SystemImage, AvailableSystemImage } from "./types.js";

// The host to ask (routes/avds.ts's optional `hostId`); omitted for the
// primary, so its requests read as they always have.
const onHost = (path: string, hostId?: string) =>
  hostId && hostId !== LOCAL_HOST_ID ? `${path}?hostId=${encodeURIComponent(hostId)}` : path;

export const avdsApi = {
  listAvds: (hostId?: string) => request<{ avds: string[] }>(onHost("/api/avds", hostId)),

  listSystemImages: (hostId?: string) =>
    request<{ systemImages: SystemImage[] }>(onHost("/api/system-images", hostId)),

  listDeviceProfiles: (hostId?: string) =>
    request<{ deviceProfiles: string[] }>(onHost("/api/device-profiles", hostId)),

  listAvailableSystemImages: () =>
    request<{ systemImages: AvailableSystemImage[] }>("/api/system-images/available"),

  createAvd: (body: {
    name: string;
    systemImage: string;
    deviceProfile: string;
    sdcardSize?: string;
    ramSize?: string;
    dataPartitionSize?: string;
    /** The host to create it on; omitted for the primary. */
    hostId?: string;
  }) =>
    request<{ name: string; warning?: string }>("/api/avds", {
      method: "POST",
      body: JSON.stringify(body),
    }),
};
