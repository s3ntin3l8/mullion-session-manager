import crypto from "node:crypto";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Issue #3181 — a stable, non-secret fingerprint of the machine an agent runs
// on, so the primary can recognise a machine that paired again (its
// agent-identity.json was lost) and offer to adopt its old host. It is a HINT
// only: the operator confirms every adoption. The raw OS machine id never
// leaves the machine, only a salted hash of it.

const execFileAsync = promisify(execFile);
const FINGERPRINT_SALT = "mullion-host:";
const EXEC_TIMEOUT_MS = 5000;

/** 64 lowercase hex chars — what the primary accepts and stores. */
export const MACHINE_FINGERPRINT_RE = /^[0-9a-f]{64}$/;

function readLinuxMachineId(): string | undefined {
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const id = fs.readFileSync(file, "utf8").trim();
      if (id) return id;
    } catch {
      // try the next source
    }
  }
  return undefined;
}

async function readWindowsMachineId(): Promise<string | undefined> {
  const { stdout } = await execFileAsync(
    "reg",
    ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
    { windowsHide: true, timeout: EXEC_TIMEOUT_MS },
  );
  const match = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(stdout);
  return match?.[1];
}

async function readMacMachineId(): Promise<string | undefined> {
  const { stdout } = await execFileAsync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
    timeout: EXEC_TIMEOUT_MS,
  });
  const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout);
  return match?.[1];
}

async function readOsMachineId(platform: NodeJS.Platform): Promise<string | undefined> {
  if (platform === "linux") return readLinuxMachineId();
  if (platform === "win32") return readWindowsMachineId();
  if (platform === "darwin") return readMacMachineId();
  return undefined;
}

/**
 * `sha256("mullion-host:" + osMachineId)` as hex, or `undefined` when the OS id
 * cannot be read (an unsupported platform, a missing file, a failed probe).
 */
export async function getMachineFingerprint(
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  let id: string | undefined;
  try {
    id = await readOsMachineId(platform);
  } catch {
    return undefined;
  }
  id = id?.trim();
  if (!id) return undefined;
  return crypto
    .createHash("sha256")
    .update(FINGERPRINT_SALT + id)
    .digest("hex");
}
