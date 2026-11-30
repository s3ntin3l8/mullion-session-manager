// Types for browser-protocol.mjs, which stays plain ESM (src/cli is copied
// into dist/ verbatim, see package.json's "build"). Declared here so the
// TypeScript side — services/browser-automation-actions.ts — clamps with the
// same numbers the MCP client sizes its timeout from.
export const DOWNLOAD_DEFAULT_TIMEOUT_MS: number;
export const DOWNLOAD_MAX_TIMEOUT_MS: number;
export const UPLOAD_MAX_FILES: number;
export const UPLOAD_MAX_FILE_BYTES: number;
export const BROWSER_ACTION_BASE_TIMEOUT_MS: number;
export const UPLOAD_ACTION_TIMEOUT_MS: number;
export function clampDownloadTimeoutMs(value: number | undefined): number;
export function browserActionTimeoutMs(payload: {
  action?: string;
  timeout_ms?: number;
  value?: unknown;
}): number;
