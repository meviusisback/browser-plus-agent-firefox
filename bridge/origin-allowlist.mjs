/**
 * Bridge browser-origin allowlist parsing and validation.
 *
 * Accepts only well-formed Firefox (`moz-extension://<uuid-host>`) extension
 * origins. Chromium extension origins, wildcards, http(s) web
 * origins, and malformed values are always rejected.
 */

export const FIREFOX_EXTENSION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Canonicalize a full Firefox extension origin, or return null when malformed.
 * Chromium extension origins and every non-moz-extension scheme are rejected.
 *
 * @param {unknown} origin
 * @returns {string | null}
 */
export function canonicalExtensionOrigin(origin) {
  const value = String(origin || "").trim();
  const moz = /^moz-extension:\/\/([^/]+)$/i.exec(value);
  if (moz) {
    return FIREFOX_EXTENSION_UUID_RE.test(moz[1]) ? `moz-extension://${moz[1].toLowerCase()}` : null;
  }
  return null;
}

/**
 * Parse `BPA_ALLOWED_EXTENSION_ID`: comma-separated Firefox UUID hosts or
 * explicit full `moz-extension://<uuid>` origins. Every other entry
 * (Chromium extension origins, 32-char Chrome IDs, gecko.id, wildcards, URLs) is
 * dropped.
 *
 * @param {unknown} raw
 * @returns {string[]} canonical origins (invalid entries are dropped)
 */
export function parseAllowedExtensionOrigins(raw) {
  const entries = String(raw || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const origins = [];
  for (const entry of entries) {
    let origin = null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(entry)) {
      origin = canonicalExtensionOrigin(entry.replace(/\/+$/, ""));
    } else if (FIREFOX_EXTENSION_UUID_RE.test(entry)) {
      origin = `moz-extension://${entry.toLowerCase()}`;
    }
    if (origin && !origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

/**
 * True when `origin` is a well-formed Firefox extension origin allowed by the
 * config.
 * - With pinned origins, only exact canonical `moz-extension://<uuid>` matches
 *   are accepted.
 * - With no pinned origins, the default is deny-all; only an explicit
 *   `allowAnyOrigin` opt-out accepts well-formed Firefox extension origins.
 * Chromium extension origins, http(s), wildcard and malformed origins are always
 * rejected, even when `allowAnyOrigin` is true.
 *
 * @param {unknown} origin
 * @param {{ allowedOrigins?: string[], allowAnyOrigin?: boolean }} [options]
 * @returns {boolean}
 */
export function isAllowedExtensionOrigin(origin, { allowedOrigins = [], allowAnyOrigin = false } = {}) {
  const canonical = canonicalExtensionOrigin(origin);
  if (!canonical) return false;
  if (Array.isArray(allowedOrigins) && allowedOrigins.length > 0) {
    return allowedOrigins.includes(canonical);
  }
  return allowAnyOrigin === true;
}
