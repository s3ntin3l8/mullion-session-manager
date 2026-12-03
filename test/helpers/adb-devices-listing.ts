/** A fake adb server connection answering `host:devices-l` the way the real
 * one does: one `<serial> <state> ...` line per transport, in EVERY state
 * (`offline` included), which is what device-manager.ts's
 * listAdbSerialStates() reads. `state` defaults to `device`. */
export function devicesListingConnection(devices: Array<{ serial: string; state?: string }>) {
  const listing = devices
    .map((d, i) => `${d.serial}          ${d.state ?? "device"} transport_id:${i + 1}`)
    .join("\n");
  return {
    readString: async () => (listing ? `${listing}\n` : ""),
    dispose: async () => {},
  };
}
