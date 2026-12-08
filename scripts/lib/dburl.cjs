'use strict'
/**
 * v1.9.3 (§1.1) — THE single source of truth for building the Prisma SQLite
 * `file:` DATABASE_URL from a filesystem path.
 * =====================================================================
 * Shared by:
 *   * scripts/dburl-from-path.mjs   (the INSTALLER — INSTALL.bat stage 1c)
 *   * scripts/start-windows.js      (the LAUNCHER — START.bat)
 *
 * The rule (proven in the v1.9.2 hotfix 2 investigation, re-pinned here):
 * Prisma does NOT percent-decode `file:` URLs — the URL must BE the path.
 * The v1.9.1 %-encoding created literal `Ho%21zor%20Plus` junk directories;
 * the launcher's leftover `.replace(/ /g, '%20')` made an install succeed
 * but a LAUNCH open/create a DIFFERENT database. Both consumers now derive
 * the URL from THIS module, so installer and launcher can never diverge.
 *
 * Paths with spaces, parentheses and `!` are fully supported (batch-safe
 * capture is a property of the call sites, not of this value). Non-ASCII
 * paths are refused loudly (cmd cannot carry them; the installer refuses
 * them earlier — this is the double guard).
 */

/** @param {string} raw absolute filesystem path (any separators)
 *  @returns {string} the `file:` URL — raw path, forward slashes, NO encoding */
function dbUrlFromPath(raw) {
  if (!raw || typeof raw !== 'string') throw new Error('dbUrlFromPath: path required')
  return 'file:' + raw.replace(/\\/g, '/')
}

/** @returns {null|string} null when the path is ASCII-safe (printable),
 *  a short reason string when it must be refused */
function nonAsciiPathError(raw) {
  if (!/[^\x20-\x7E]/.test(String(raw ?? ''))) return null
  return 'non-ASCII path refused — run the app from an English-only path (e.g. C:\\HozorPlus)'
}

module.exports = { dbUrlFromPath, nonAsciiPathError }
