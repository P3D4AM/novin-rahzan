/**
 * v1.3.1 test helper — run raw SQL statements against DATABASE_URL.
 * v1.9.1 — SELECT ROUTING FIX (the v1.9.0 audit finding).
 * =====================================================================
 * Used by the E2E installer workflows to seed rows and to verify them.
 *
 * THE v1.9.0 DEFECT this fixes: SELECT statements were ALWAYS routed through
 * `$executeRawUnsafe`, which SQLite REJECTS for anything that returns rows
 * ("Execute returned results, which is not allowed in SQLite."). The failed
 * query printed RAW_FAILED to STDERR and exited 1 — but the (empty) STDOUT
 * made the old PowerShell assertions silently pass on $null. The green CI
 * never actually verified any preserved row (proven in the run logs).
 *
 * Semantics now:
 *   * statement routing is AUTOMATIC and explicit — statements that return
 *     rows (SELECT / WITH / PRAGMA / EXPLAIN, case-insensitive, ignoring
 *     leading comments/whitespace) go through $queryRawUnsafe and print
 *     `RAW_JSON <json>` on STDOUT; everything else goes through
 *     $executeRawUnsafe and prints `RAW_OK`.
 *   * `--json` is still accepted (explicit query mode, asserts the statement
 *     is row-returning).
 *   * BigInt values are made JSON-safe (SQLite counts are BigInt).
 *   * ANY error prints `RAW_FAILED: <message>` and exits 1 — callers MUST
 *     check the exit code.
 *   * missing DATABASE_URL exits 2; no statements exits 2.
 *
 * Usage:
 *   DATABASE_URL=file:… node scripts/test-db-raw.mjs "INSERT …" "INSERT …"
 *   DATABASE_URL=file:… node scripts/test-db-raw.mjs "SELECT …"        → RAW_JSON […]
 *   DATABASE_URL=file:… node scripts/test-db-raw.mjs --json "SELECT …" → RAW_JSON […]
 */
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const { PrismaClient } = require('@prisma/client')

/** Statements that RETURN ROWS — must go through $queryRawUnsafe on SQLite. */
const ROW_RETURNING = /^\s*(--[^\n]*\n|\s)*\b(select|with|pragma|explain|values)\b/i

function isRowReturning(sql) {
  return ROW_RETURNING.test(sql)
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is required')
    process.exit(2)
  }
  const args = process.argv.slice(2)
  const jsonMode = args[0] === '--json'
  const stmts = jsonMode ? args.slice(1) : args
  if (!stmts.length) {
    console.error('no statements given')
    process.exit(2)
  }
  if (jsonMode) {
    for (const s of stmts) {
      if (!isRowReturning(s)) {
        console.error('--json is only for row-returning statements (SELECT/WITH/PRAGMA/EXPLAIN); got: ' + s.slice(0, 60))
        process.exit(2)
      }
    }
  }
  const db = new PrismaClient()
  try {
    let producedRows = false
    for (const s of stmts) {
      if (jsonMode || isRowReturning(s)) {
        // $queryRawUnsafe — the ONLY correct Prisma API for row-returning
        // statements on SQLite ($executeRawUnsafe throws on them).
        const rows = await db.$queryRawUnsafe(s)
        // SQLite counts come back as BigInt — make them JSON-safe
        const safe = JSON.parse(JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)))
        console.log('RAW_JSON ' + JSON.stringify(safe))
        producedRows = true
      } else {
        await db.$executeRawUnsafe(s)
      }
    }
    // RAW_OK only when the batch produced no row output (mixed batches say
    // what they did via RAW_JSON; the exit code stays the single success signal)
    if (!jsonMode && !producedRows) console.log('RAW_OK')
  } catch (err) {
    console.error('RAW_FAILED: ' + err.message)
    process.exit(1)
  } finally {
    await db.$disconnect()
  }
}

main()
