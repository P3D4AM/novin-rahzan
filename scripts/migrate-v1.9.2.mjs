#!/usr/bin/env node
/**
 * HozorPlus v1.9.2 (device direction semantics) — migration.
 *
 * Adds:
 *   * PunchRecord.deviceDirection TEXT NULL — the DEVICE-REPORTED direction
 *     (display layer), kept strictly separate from the ENGINE direction
 *     (`direction`: IN | OUT | AUTO). Evidence-based per-protocol semantics
 *     (src/lib/direction.ts): FKATTEND inOutMode 1..3=IN / 4..6=OUT /
 *     0=unknown; SBXPC frames carry no direction byte (deviceDirection stays
 *     NULL); EBIO XML text statuses per the vendor's own GetIdTerafic.
 *
 * Backfill: existing DEVICE-source PunchRecords whose rawPayload carries the
 * FKAttend projection JSON ({"proto":"fkattend",...,"inOutMode":N}) get their
 * deviceDirection from that raw value with the SAME verified mapping — old
 * records become displayable too. Records without a recognizable payload
 * keep NULL (نامشخص — never a guess). The ENGINE direction column is NEVER
 * touched by this migration (pairing/attribution semantics unchanged).
 *
 * Rules honoured (same family as the v1.7.0..v1.9.0 migrations):
 *   * INCREMENTAL — one nullable column is ADDED on `up`; nothing dropped.
 *   * IDEMPOTENT — existence guard; re-runs are no-ops.
 *   * REVERSIBLE (documented) — `down --confirm` drops exactly the added
 *     column (the backfill is re-derivable from rawPayload at any time).
 *   * COMPATIBLE — `prisma db push` from the v1.9.2 schema converges to the
 *     same shape (asserted in the test suite).
 *
 * Usage:
 *   node scripts/migrate-v1.9.2.mjs            # up (default)
 *   node scripts/migrate-v1.9.2.mjs status
 *   node scripts/migrate-v1.9.2.mjs down --confirm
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

/** the verified FKATTEND enum (vendor's own enumGLogIOMode — src/lib/direction.ts) */
function fkDirection(inOutMode) {
  const n = Math.trunc(Number(inOutMode))
  if (!Number.isFinite(n)) return null
  if (n >= 1 && n <= 3) return 'IN'
  if (n >= 4 && n <= 6) return 'OUT'
  return null // LOG_MODE_IO (0) / out of enum — never a guess
}

async function columnsOf(table) {
  return (await db.$queryRawUnsafe(`PRAGMA table_info("${table}")`)).map((c) => c.name)
}

async function tableExists(table) {
  const r = await db.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`
  )
  return r.length > 0
}

async function up() {
  console.log(`[migrate v1.9.2] up — database: ${dbUrl}`)

  if (!(await tableExists('PunchRecord'))) {
    console.log(`[migrate v1.9.2] PunchRecord table not found — a FRESH database gets the full v1.9.2 shape from prisma db push; nothing to migrate.`)
    return
  }

  // ---- 1) the additive column ----
  const cols = await columnsOf('PunchRecord')
  if (cols.includes('deviceDirection')) {
    console.log(`[migrate v1.9.2] PunchRecord.deviceDirection already present`)
  } else {
    await db.$executeRawUnsafe(`ALTER TABLE "PunchRecord" ADD COLUMN "deviceDirection" TEXT`)
    console.log(`[migrate v1.9.2] added PunchRecord.deviceDirection (TEXT NULL)`)
  }

  // ---- 2) backfill from the FK projection's raw payload (same mapping) ----
  const rows = await db.$queryRawUnsafe(
    `SELECT id, "rawPayload" FROM "PunchRecord" WHERE "deviceDirection" IS NULL AND "rawPayload" IS NOT NULL`
  )
  let backfilled = 0
  let unrecognized = 0
  for (const r of rows) {
    let dir = null
    try {
      const payload = JSON.parse(String(r.rawPayload))
      if (payload && payload.proto === 'fkattend' && payload.inOutMode !== undefined) {
        dir = fkDirection(payload.inOutMode)
      }
    } catch {
      dir = null // not JSON / not the FK payload — stays NULL (نامشخص)
    }
    if (dir) {
      await db.$executeRawUnsafe(
        `UPDATE "PunchRecord" SET "deviceDirection" = '${dir}' WHERE id = '${r.id}'`
      )
      backfilled++
    } else {
      unrecognized++
    }
  }
  console.log(`[migrate v1.9.2] backfilled deviceDirection for ${backfilled} FK-attendance record(s) from their preserved raw payload`)
  if (unrecognized) console.log(`[migrate v1.9.2] ${unrecognized} record(s) without a recognizable FK payload keep NULL (نامشخص — never a guess)`)
  console.log(`[migrate v1.9.2] PunchRecord.direction (engine semantics) untouched by this migration`)
}

async function status() {
  if (!(await tableExists('PunchRecord'))) {
    console.log('PunchRecord table: MISSING (fresh database — prisma db push will create the full v1.9.2 shape)')
    return
  }
  const cols = await columnsOf('PunchRecord')
  const has = cols.includes('deviceDirection')
  let n = null
  if (has) {
    const r = await db.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM "PunchRecord" WHERE "deviceDirection" IS NOT NULL`)
    n = r[0].n
  }
  console.log(`PunchRecord.deviceDirection: ${has ? 'PRESENT' : 'MISSING'}${has ? ` (${n} rows carry a device-reported direction)` : ''}`)
}

async function down() {
  const cols = await columnsOf('PunchRecord')
  if (!cols.includes('deviceDirection')) {
    console.log(`[migrate v1.9.2] down: PunchRecord.deviceDirection not present — nothing to do`)
    return
  }
  await db.$executeRawUnsafe(`ALTER TABLE "PunchRecord" DROP COLUMN "deviceDirection"`)
  console.log(`[migrate v1.9.2] down: dropped PunchRecord.deviceDirection (engine direction column untouched; the backfill is re-derivable from rawPayload)`)
}

const cmd = process.argv[2] ?? 'up'
try {
  if (cmd === 'up') await up()
  else if (cmd === 'status') await status()
  else if (cmd === 'down') {
    if (process.argv[3] === '--confirm') await down()
    else console.log('down requires --confirm (drops exactly the added column)')
  } else {
    console.log(`unknown command "${cmd}" — use: up | status | down --confirm`)
    process.exitCode = 2
  }
} finally {
  await db.$disconnect()
}
