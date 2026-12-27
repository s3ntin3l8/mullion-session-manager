import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Phase 3, issue #184 — reads cookies straight out of the operator's real
// Chrome/Firefox profile *on this same host* (the roadmap's own framing:
// "import cookies from the user's real browser"). Both browsers keep their
// cookie DB open with an exclusive-ish lock while running, so every reader
// here copies the file to a scratch temp path first rather than opening the
// live path directly — the same reasoning deploy/install.sh's own copy-then-
// verify steps use for a different file, just applied to a locked SQLite
// file instead of a downloaded tarball.

export interface ImportedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix time in seconds, or undefined for a session cookie — matches
   * Playwright's BrowserContext.addCookies() shape exactly so the caller
   * (browser-manager.ts) can pass this straight through. */
  expires?: number;
  httpOnly: boolean;
  secure: boolean;
}

// Restricts an operator-supplied profile path to the well-known directories
// each browser actually stores profiles in (including Snap/Flatpak
// variants, common on the minimal/headless Linux hosts this deploys to —
// see this file's header comment). Computed per-call (not module-level)
// so it reflects the current $HOME, including in tests that stub it.
function chromeAllowedRoots(): string[] {
  const home = os.homedir();
  return [
    path.join(home, ".config/google-chrome"),
    path.join(home, ".config/google-chrome-beta"),
    path.join(home, ".config/google-chrome-unstable"),
    path.join(home, ".config/chromium"),
    path.join(home, "snap/chromium/common/chromium"),
    path.join(home, ".var/app/com.google.Chrome/config/google-chrome"),
    path.join(home, ".var/app/org.chromium.Chromium/config/chromium"),
  ];
}

function firefoxAllowedRoots(): string[] {
  const home = os.homedir();
  return [
    path.join(home, ".mozilla/firefox"),
    path.join(home, "snap/firefox/common/.mozilla/firefox"),
    path.join(home, ".var/app/org.mozilla.firefox/.mozilla/firefox"),
  ];
}

// sourcePath ultimately comes from an operator-supplied API request body —
// resolved and checked against a known-browser-profile-directory allowlist
// right here, in the same function that touches the filesystem, before it
// ever reaches fs.existsSync/fs.copyFileSync (CodeQL js/path-injection): an
// operator can only point this at their own browser profiles, not an
// arbitrary host path.
function copyToScratchFile(sourcePath: string, allowedRoots: string[]): string {
  const resolved = path.resolve(sourcePath);

  let withinAllowedRoot = false;
  for (const root of allowedRoots) {
    const relativeToRoot = path.relative(path.resolve(root), resolved);
    if (
      relativeToRoot === "" ||
      (!relativeToRoot.startsWith("..") && !path.isAbsolute(relativeToRoot))
    ) {
      withinAllowedRoot = true;
      break;
    }
  }
  if (!withinAllowedRoot) {
    throw new Error(
      `Cookie database path must be inside a known browser profile directory, got: ${resolved}`,
    );
  }

  if (!fs.existsSync(resolved)) {
    throw new Error(`Cookie database not found: ${resolved}`);
  }
  const scratchPath = path.join(
    os.tmpdir(),
    `mullion-cookie-import-${crypto.randomBytes(8).toString("hex")}.sqlite`,
  );
  fs.copyFileSync(resolved, scratchPath);
  return scratchPath;
}

function withScratchCopy<T>(
  sourcePath: string,
  allowedRoots: string[],
  fn: (db: Database.Database) => T,
): T {
  const scratchPath = copyToScratchFile(sourcePath, allowedRoots);
  const db = new Database(scratchPath, { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
    fs.rmSync(scratchPath, { force: true });
  }
}

// cookies.sqlite stores values in plaintext, unlike Chrome's encrypted store,
// so no decryption step is needed. From schema version 16 (Firefox 142)
// moz_cookies.expiry is in milliseconds, before that in seconds.
function readFirefoxRows(db: Database.Database): ImportedCookie[] {
  const expiryInMs = (db.pragma("user_version", { simple: true }) as number) >= 16;
  const rows = db
    .prepare(`SELECT name, value, host, path, expiry, isSecure, isHttpOnly FROM moz_cookies`)
    .all() as Array<{
    name: string;
    value: string;
    host: string;
    path: string;
    expiry: number;
    isSecure: number;
    isHttpOnly: number;
  }>;
  return rows.map((row) => ({
    name: row.name,
    value: row.value,
    domain: row.host,
    path: row.path,
    // 0 means session cookie.
    expires: row.expiry > 0 ? (expiryInMs ? Math.floor(row.expiry / 1000) : row.expiry) : undefined,
    httpOnly: row.isHttpOnly === 1,
    secure: row.isSecure === 1,
  }));
}

export function readFirefoxCookies(profileCookiesPath: string): ImportedCookie[] {
  return withScratchCopy(profileCookiesPath, firefoxAllowedRoots(), readFirefoxRows);
}

// Chrome's "Basic" (no OS keyring daemon) encryption scheme for "v10"-
// prefixed encrypted_value blobs on Linux: AES-128-CBC, key derived via
// PBKDF2("peanuts", "saltysalt", 1 iteration, sha1), a fixed 16-space IV.
// This is the well-documented fallback Chromium itself uses when no GNOME
// Keyring/KWallet secret-service is available — genuinely common on a
// minimal/headless Linux host, which is exactly the kind of host this app
// deploys to (see deploy/README.md). When the real OS keyring backend was
// used instead (a desktop session with GNOME Keyring/KWallet running),
// this key won't decrypt the ciphertext — handled per-cookie below by
// skipping any cookie that fails to decrypt rather than storing garbage or
// crashing the whole import. Integrating the real secret-service D-Bus
// protocol is out of scope here (a new native dependency, and this project
// has none today) — see the Settings UI copy for this documented limit.
const CHROME_LINUX_BASIC_KEY = crypto.pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
const CHROME_LINUX_BASIC_IV = Buffer.from(" ".repeat(16), "utf8");

function decryptChromeValue(encrypted: Buffer): Buffer | null {
  const prefix = encrypted.subarray(0, 3).toString("utf8");
  if (prefix !== "v10" && prefix !== "v11") {
    // Pre-encryption-era Chrome (older, rare) stores the plaintext value in
    // the `value` column instead — handled by the caller falling back to
    // it, not here.
    return null;
  }
  const ciphertext = encrypted.subarray(3);
  try {
    const decipher = crypto.createDecipheriv(
      "aes-128-cbc",
      CHROME_LINUX_BASIC_KEY,
      CHROME_LINUX_BASIC_IV,
    );
    decipher.setAutoPadding(true);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return null; // OS-keyring-backed encryption in use — can't decrypt without it.
  }
}

// Chrome's `expires_utc`/`creation_utc` are microseconds since 1601-01-01
// (Windows FILETIME epoch), not Unix epoch — 11644473600 is the number of
// seconds between the two epochs.
const CHROME_EPOCH_OFFSET_SECONDS = 11644473600;

function chromeTimeToUnixSeconds(chromeMicroseconds: number): number | undefined {
  if (!chromeMicroseconds) return undefined; // 0 => session cookie
  return Math.round(chromeMicroseconds / 1_000_000 - CHROME_EPOCH_OFFSET_SECONDS);
}

// From cookie database version 24 (Chrome 130) the plaintext starts with the
// SHA-256 of host_key. Returns null when it doesn't match.
function stripHostHash(plaintext: Buffer, hostKey: string): Buffer | null {
  const hash = crypto.createHash("sha256").update(hostKey).digest();
  return plaintext.subarray(0, hash.length).equals(hash) ? plaintext.subarray(hash.length) : null;
}

function chromeDbVersion(db: Database.Database): number {
  // No meta table means a database older than any version checked here.
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'meta'`).get()) return 0;
  const row = db.prepare(`SELECT value FROM meta WHERE key = 'version'`).get() as
    { value: string } | undefined;
  return Number(row?.value ?? 0);
}

function readChromeRows(db: Database.Database): ImportedCookie[] {
  const hostHashed = chromeDbVersion(db) >= 24;
  const rows = db
    .prepare(
      `SELECT name, value, encrypted_value, host_key, path, expires_utc, is_secure, is_httponly FROM cookies`,
    )
    .all() as Array<{
    name: string;
    value: string;
    encrypted_value: Buffer;
    host_key: string;
    path: string;
    expires_utc: number;
    is_secure: number;
    is_httponly: number;
  }>;

  const cookies: ImportedCookie[] = [];
  for (const row of rows) {
    let value = row.value;
    if (row.encrypted_value && row.encrypted_value.length > 0) {
      let plaintext = decryptChromeValue(row.encrypted_value);
      if (plaintext && hostHashed) plaintext = stripHostHash(plaintext, row.host_key);
      if (!plaintext) continue; // couldn't decrypt (OS-keyring-backed) — skip, don't guess
      value = plaintext.toString("utf8");
    }

    cookies.push({
      name: row.name,
      value,
      domain: row.host_key,
      path: row.path,
      expires: chromeTimeToUnixSeconds(row.expires_utc),
      httpOnly: row.is_httponly === 1,
      secure: row.is_secure === 1,
    });
  }
  return cookies;
}

export function readChromeCookies(profileCookiesPath: string): ImportedCookie[] {
  return withScratchCopy(profileCookiesPath, chromeAllowedRoots(), readChromeRows);
}

export function readBrowserCookies(
  browser: "chrome" | "firefox",
  profilePath: string,
): ImportedCookie[] {
  return browser === "firefox" ? readFirefoxCookies(profilePath) : readChromeCookies(profilePath);
}

export function readBrowserCookiesFromBuffer(
  browser: "chrome" | "firefox",
  buffer: Buffer,
): ImportedCookie[] {
  const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii");
  if (buffer.length < 16 || !buffer.subarray(0, 16).equals(SQLITE_HEADER)) {
    throw new Error("Invalid database format: missing SQLite header");
  }

  const scratchPath = path.join(
    os.tmpdir(),
    `mullion-cookie-upload-${crypto.randomBytes(8).toString("hex")}.sqlite`,
  );
  fs.writeFileSync(scratchPath, buffer, { mode: 0o600 });

  const db = new Database(scratchPath, { readonly: true });
  try {
    return browser === "firefox" ? readFirefoxRows(db) : readChromeRows(db);
  } finally {
    db.close();
    fs.rmSync(scratchPath, { force: true });
  }
}
