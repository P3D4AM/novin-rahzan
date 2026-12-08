#!/usr/bin/env node
/**
 * v1.9.2 (hotfix 2) / v1.9.3 — build the Prisma SQLite `file:` URL from a raw path.
 * =====================================================================
 * Called by INSTALL.bat (stage 1c). The output is the RAW path with
 * backslashes converted to forward slashes — NO percent-encoding.
 *
 * WHY RAW (the v1.9.1 encoding was wrong — proven, not assumed):
 *   * Prisma does NOT percent-decode `file:` URLs. The v1.9.1 helper encoded
 *     every unusual byte (` `→%20, `!`→%21, `(`→%28, `)`→%29, …) on the
 *     assumption "Prisma percent-decodes the file: path" — it does not.
 *     Verified against Prisma 6.19.2: `DATABASE_URL="file:/tmp/Ho%21zor%20Plus/…/db/custom.db" npx prisma db push`
 *     creates the file at a LITERAL directory named `Ho%21zor%20Plus` — while
 *     the raw URL `file:/tmp/Ho!zor Plus/Installer (E2e)/db/custom2.db`
 *     lands the file exactly where it belongs. Every v1.9.x CI install ran
 *     from an ASCII-only path (no bytes to encode), so the encoded branch was
 *     never exercised end to end until the v1.9.2 S10 E2E installed from
 *     C:\Ho!zor Plus\Installer (E2e) — stage 5 created a junk-named tree at
 *     the drive root and stage 7 (db-admin, which decodes only %20) correctly
 *     refused to proceed (NO_FILE). The installer stops safely either way;
 *     the fix is to stop encoding.
 *   * Raw is batch-safe at every use site in INSTALL.bat: the `for /f`
 *     capture expands a for-variable (%%L) — those expand AFTER block
 *     parsing, so spaces/parens/`!` in the value cannot break a block — and
 *     both later uses (`set "DATABASE_URL=%DBURL%"`, `node scripts\env-ensure.js
 *     "DATABASE_URL=%DBURL%"`) are top-level QUOTED lines. The static rule in
 *     scripts/test-installer-bat.ts pins this: no %DBURL%/%DATABASE_URL%
 *     expansion inside a parenthesized block.
 *   * Raw is .env-safe: dotenv takes everything after `=` to end of line.
 *
 * v1.9.3: the URL-building logic lives in scripts/lib/dburl.cjs (shared with
 * the LAUNCHER scripts/start-windows.js) so the installer and the launcher
 * can never build different URLs for the same install folder (task §1.1).
 *
 * The output stays PURE ASCII (the installer refuses non-ASCII paths earlier;
 * this helper double-guards because cmd cannot carry them anyway).
 *
 * Usage:  node scripts/dburl-from-path.mjs "C:\Some Folder (x86)!\db\custom.db"
 * Out:    file:C:/Some Folder (x86)!/db/custom.db
 * Exit:   0 ok / 2 missing argument / 1 non-ASCII path
 */
'use strict'

import { dbUrlFromPath, nonAsciiPathError } from './lib/dburl.cjs'

const raw = process.argv[2]
if (!raw) {
  console.error('usage: node scripts/dburl-from-path.mjs "<absolute database path>"')
  process.exit(2)
}
const asciiErr = nonAsciiPathError(raw)
if (asciiErr) {
  console.error(asciiErr)
  process.exit(1)
}

// RAW forward-slash path — Prisma takes the file: URL literally (proven), so
// the URL must BE the path. A Windows path cannot contain `"` (illegal in
// file names), so the batch `set "DBURL=%%L"` capture can never break.
console.log(dbUrlFromPath(raw))
