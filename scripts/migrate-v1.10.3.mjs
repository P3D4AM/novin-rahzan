#!/usr/bin/env node
/**
 * HozorPlus v1.10.3 — migration (NP756+ device-clock sync settings).
 * =====================================================================
 * Adds (ALL additive — nothing dropped, no data rewritten):
 *   * Device: clockSyncEnabled, clockSyncThresholdSec, clockSyncIntervalHours,
 *             clockLastCheckAt, clockLastSyncAt, clockLastStatus, clockLastError
 *
 * Rules honoured (same family as migrate-v1.9.x/v1.10.0):
 *   * INCREMENTAL — columns are ADDED with safe defaults; rows keep meaning.
 *   * IDEMPOTENT — every step guards its own presence; re-runs are no-ops and
 *     report how many objects were examined / added / already present.
 *   * NO DATA LOSS — no UPDATE/DELETE of any business data. Existing devices
 *     keep everything; the clock columns start at their defaults
 *     (clockSyncEnabled = 0: auto-sync ships DISABLED until real-hardware
 *     verification is recorded — mission §7.6).
 *   * CONVERGENT — `prisma db push` from the v1.10.3 schema produces the
 *     same shape (asserted by scripts/test-migrate-v1103.ts).
 *   * EMPTY-DB SAFE — a fresh database (no Device table yet) is a clean
 *     no-op: the full shape comes from prisma db push.
 *
 * Usage:
 *   node scripts/migrate-v1.10.3.mjs            # up (default)
 *   node scripts/migrate-v1.10.3.mjs status
 *   node scripts/migrate-v1.10.3.mjs down --confirm   # drops exactly what was added
 */
import { createRequire } from 'module'
import { existsSync, readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

const require = createRequire(import.meta.url)
const { PrismaClient } = require('@prisma/client')

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function resolveDbUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  const envFile = path.join(root, '.env')
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf-8').split(/\r?\n/)) {
      const m = line.match(/^\s*DATABASE_URL\s*=\s*(.+)\s*$/)
      if (m) return m[1].trim().replace(/^["']|["']$/g, '')
    }
  }
  return 'file:' + path.join('db', 'custom.db')
}

const dbUrl = resolveDbUrl()
process.env.DATABASE_URL = dbUrl
const db = new PrismaClient()

async function columnsOf(table) {
  return (await db.$queryRawUnsafe(`PRAGMA table_info("${table}")`)).map((c) => c.name)
}

async function tableExists(table) {
  const r = await db.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`
  )
  return r.length > 0
}

/** [table, column, DDL-type-with-default] additions (all nullable/defaulted). */
const COLUMN_ADDITIONS = [
  ['Device', 'clockSyncEnabled', `BOOLEAN NOT NULL DEFAULT 0`],
  ['Device', 'clockSyncThresholdSec', `INTEGER NOT NULL DEFAULT 60`],
  ['Device', 'clockSyncIntervalHours', `INTEGER NOT NULL DEFAULT 6`],
  ['Device', 'clockLastCheckAt', `DATETIME`],
  ['Device', 'clockLastSyncAt', `DATETIME`],
  ['Device', 'clockLastStatus', `TEXT`],
  ['Device', 'clockLastError', `TEXT`],
]

async function up() {
  const report = { examined: 0, added: [], alreadyPresent: [] }
  if (!(await tableExists('Device'))) {
    console.log('[migrate-v1.10.3] Device table not present (fresh DB) — nothing to do; the schema push creates everything.')
    return report
  }
  const cols = await columnsOf('Device')
  for (const [table, column, ddl] of COLUMN_ADDITIONS) {
    report.examined++
    if (cols.includes(column)) {
      report.alreadyPresent.push(`${table}.${column}`)
      continue
    }
    await db.$executeRawUnsafe(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${ddl}`)
    report.added.push(`${table}.${column}`)
  }
  return report
}

async function status() {
  if (!(await tableExists('Device'))) {
    console.log('Device table absent (fresh DB) — migration is a no-op here.')
    return
  }
  const cols = await columnsOf('Device')
  for (const [, column] of COLUMN_ADDITIONS) {
    console.log(`Device.${column}: ${cols.includes(column) ? 'present' : 'MISSING'}`)
  }
}

async function down() {
  // SQLite cannot DROP COLUMN safely on old sqlite versions; we follow the
  // family rule: DOWN is explicit and guarded. (SQLite ≥ 3.35 supports it.)
  if (!(await tableExists('Device'))) return
  const cols = await columnsOf('Device')
  for (const [, column] of [...COLUMN_ADDITIONS].reverse()) {
    if (cols.includes(column)) {
      await db.$executeRawUnsafe(`ALTER TABLE "Device" DROP COLUMN "${column}"`)
      console.log(`dropped Device.${column}`)
    }
  }
}

const cmd = process.argv[2] ?? 'up'
try {
  if (cmd === 'status') {
    await status()
  } else if (cmd === 'down') {
    if (process.argv[3] !== '--confirm') {
      console.log('refusing to run DOWN without --confirm (this drops the v1.10.3 columns)')
      process.exit(1)
    }
    await down()
  } else if (cmd === 'up') {
    const r = await up()
    console.log(`[migrate-v1.10.3] examined=${r.examined} added=${r.added.length} already-present=${r.alreadyPresent.length}`)
    if (r.added.length) console.log('  added: ' + r.added.join(', '))
  } else {
    console.log('usage: migrate-v1.10.3.mjs [up|status|down --confirm]')
    process.exit(1)
  }
} finally {
  await db.$disconnect()
}
