#!/usr/bin/env node
/**
 * v1.9.1 — build the Prisma SQLite `file:` URL from a raw filesystem path.
 * =====================================================================
 * Called by INSTALL.bat (stage 1c). The v1.9.0 installer built this URL with
 * batch string substitution, which only handled spaces (%20) and silently
 * mangled anything else unusual ("%" paths corrupted outright; "!" paths were
 * corrupted by the global EnableDelayedExpansion). Node percent-encodes the
 * path properly (UTF-8) for EVERY safe path, and the output is pure ASCII —
 * safe for the batch `for /f` capture that reads it.
 *
 * Usage:  node scripts/dburl-from-path.mjs "C:\Some Folder (x86)\HozorPlus\db\custom.db"
 * Out:    file:C:/Some%20Folder%20%28x86%29/HozorPlus/db/custom.db
 * Exit:   0 ok / 2 missing argument / 1 non-ASCII path (refused by the installer earlier,
 *         double-guarded here because a non-ASCII URL through cmd corrupts anyway)
 */
'use strict'

const raw = process.argv[2]
if (!raw) {
  console.error('usage: node scripts/dburl-from-path.mjs "<absolute database path>"')
  process.exit(2)
}
if (/[^\x20-\x7E]/.test(raw)) {
  console.error('non-ASCII path refused — run the installer from an English-only path (e.g. C:\\HozorPlus)')
  process.exit(1)
}

/**
 * URL path safe characters. Deliberately CONSERVATIVE: only the RFC 3986
 * unreserved set plus the path separators `:` `/` `@` stays literal — every
 * other byte (spaces, parens, `!`, `%`, `&`, …) is percent-encoded. Encoding
 * more than strictly necessary is always URL-legal (Prisma percent-decodes
 * the file: path) and keeps the output free of characters cmd could ever
 * misinterpret in an unquoted context.
 */
const SAFE = /[A-Za-z0-9\-._~/:@]/

function toFileUrl(p) {
  const fwd = p.replace(/\\/g, '/')
  const bytes = new TextEncoder().encode(fwd)
  let out = ''
  for (const b of bytes) {
    const c = String.fromCharCode(b)
    out += SAFE.test(c) ? c : '%' + b.toString(16).toUpperCase().padStart(2, '0')
  }
  return 'file:' + out
}

console.log(toFileUrl(raw))
