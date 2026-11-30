// Issue #249 / roadmap 7.5 introduced HMAC-signed primary->agent requests;
// issue #3618 removed them along with inbound dialling (an agent now accepts
// /internal/* requests only from its outbound channel). The header names stay:
// the preview and configured-preview forwards strip them so a stray one never
// reaches a project's dev server.
export const SIGNATURE_HEADER = "x-request-signature";
export const TIMESTAMP_HEADER = "x-request-timestamp";
export const NONCE_HEADER = "x-request-nonce";
