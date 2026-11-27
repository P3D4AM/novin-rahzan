#!/usr/bin/env node
/**
 * HozorPlus v1.9.0 (Persian calendar phase) — migration: provider-syncable
 * holidays + the occasions / sync-log tables.
 *
 * Adds:
 *   * Holiday.category / origin / source / sourceKey / estimate / fetchedAt /
 *     jYear / createdBy / editedAt — additive columns that make the existing
 *     Holiday table provider-syncable WITHOUT touching its unique(date)
 *     constraint or its engine meaning. Existing rows become origin=MANUAL
 *     (the SAFE default: data we cannot prove is provider-owned is treated as
 *     the administrator's and is never overwritten by a sync).
 *   * NEW TABLE CalendarOccasion — مناسبت‌ها (non-holiday events). Kept fully
 *     separate from Holiday so adding occasions can never affect attendance
 *     math (the engine only reads Holiday).
 *   * NEW TABLE CalendarSyncLog — per (provider, kind, year) fetch log with a
 *     content hash for change detection.
 *
 * Rules honoured (same family as the v1.7.0/v1.8.0 migrations):
 *   * INCREMENTAL — columns/tables are only ADDED on `up`; nothing dropped.
 *   * IDEMPOTENT — existence guards; re-runs are no-ops.
 *   * REVERSIBLE (documented) — `down --confirm` drops exactly what was added;
 *     existing rows (holidays, occasions the admin wants to keep as Holiday
 *     rows) are untouched either way.
 *   * COMPATIBLE — `prisma db push` from the v1.9.0 schema converges to the
 *     same shape (asserted in the test suite).
 *
 * Usage:
 *   node scripts/migrate-v1.9.0-calendar.mjs            # up (default)
 *   node scripts/migrate-v1.9.0-calendar.mjs status
 *   node scripts/migrate-v1.9.0-calendar.mjs down --confirm
 */
import { createRequire } from 'module'
import { existsSync, readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

const require = createRequire(import.meta.url)
const { PrismaClient } = require('@prisma/client')
const { toJalaali } = require('jalaali-js')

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

const HOLIDAY_COLUMNS = [
  { name: 'category', ddl: 'TEXT' },
  { name: 'origin', ddl: "TEXT NOT NULL DEFAULT 'MANUAL'" },
  { name: 'source', ddl: 'TEXT' },
  { name: 'sourceKey', ddl: 'TEXT' },
  { name: 'estimate', ddl: 'BOOLEAN NOT NULL DEFAULT 0' },
  { name: 'fetchedAt', ddl: 'DATETIME' },
  { name: 'jYear', ddl: 'INTEGER' },
  { name: 'createdBy', ddl: 'TEXT' },
  { name: 'editedAt', ddl: 'DATETIME' },
]

async function columnsOf(table) {
  return (await db.$queryRawUnsafe(`PRAGMA table_info("${table}")`)).map((c) => c.name)
}

async function tableExists(table) {
  const r = await db.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`
  )
  return r.length > 0
}

async function indexExists(name) {
  const r = await db.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type='index' AND name='${name}'`
  )
  return r.length > 0
}

/** Jalali year of a UTC-midnight day marker (same math as the app's jalali.ts). */
function jalaliYearOf(date) {
  const j = toJalaali(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate())
  return j.jy
}

async function up() {
  console.log(`[migrate v1.9.0-calendar] up — database: ${dbUrl}`)

  // ---- 1) Holiday additive columns ----
  const hCols = await columnsOf('Holiday').catch(() => null)
  if (!hCols) {
    console.log(`[migrate v1.9.0-calendar] Holiday table not found — a FRESH database gets the full v1.9.0 shape from prisma db push; nothing to migrate.`)
  } else {
    for (const col of HOLIDAY_COLUMNS) {
      if (hCols.includes(col.name)) {
        console.log(`[migrate v1.9.0-calendar] Holiday.${col.name} already present`)
        continue
      }
      await db.$executeRawUnsafe(`ALTER TABLE "Holiday" ADD COLUMN "${col.name}" ${col.ddl}`)
      console.log(`[migrate v1.9.0-calendar] added Holiday.${col.name}`)
    }
    // ---- 2) backfill jYear for existing rows (origin already defaults to MANUAL) ----
    const rows = await db.$queryRawUnsafe(`SELECT id, date FROM "Holiday" WHERE "jYear" IS NULL`)
    let fixed = 0
    for (const r of rows) {
      const d = new Date(r.date)
      await db.$executeRawUnsafe(`UPDATE "Holiday" SET "jYear" = ${jalaliYearOf(d)} WHERE id = '${r.id}'`)
      fixed++
    }
    if (fixed) console.log(`[migrate v1.9.0-calendar] backfilled Holiday.jYear for ${fixed} existing rows`)
    console.log(`[migrate v1.9.0-calendar] existing Holiday rows keep origin=MANUAL (protected from provider syncs)`)
  }

  // ---- 3) CalendarOccasion table ----
  if (await tableExists('CalendarOccasion')) {
    console.log(`[migrate v1.9.0-calendar] CalendarOccasion table already present`)
  } else {
    await db.$executeRawUnsafe(`
      CREATE TABLE "CalendarOccasion" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "date" DATETIME NOT NULL,
        "jYear" INTEGER NOT NULL,
        "title" TEXT NOT NULL,
        "category" TEXT NOT NULL DEFAULT 'NATIONAL',
        "origin" TEXT NOT NULL DEFAULT 'PROVIDER',
        "source" TEXT,
        "sourceKey" TEXT,
        "estimate" BOOLEAN NOT NULL DEFAULT 0,
        "fetchedAt" DATETIME,
        "createdBy" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL
      )
    `)
    await db.$executeRawUnsafe(
      `CREATE UNIQUE INDEX "CalendarOccasion_date_source_sourceKey_key" ON "CalendarOccasion"("date", "source", "sourceKey")`
    )
    await db.$executeRawUnsafe(`CREATE INDEX "CalendarOccasion_date_idx" ON "CalendarOccasion"("date")`)
    await db.$executeRawUnsafe(`CREATE INDEX "CalendarOccasion_jYear_idx" ON "CalendarOccasion"("jYear")`)
    console.log(`[migrate v1.9.0-calendar] created CalendarOccasion table (+ unique & 2 indexes)`)
  }

  // ---- 4) CalendarSyncLog table ----
  if (await tableExists('CalendarSyncLog')) {
    console.log(`[migrate v1.9.0-calendar] CalendarSyncLog table already present`)
  } else {
    await db.$executeRawUnsafe(`
      CREATE TABLE "CalendarSyncLog" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "source" TEXT NOT NULL,
        "kind" TEXT NOT NULL DEFAULT 'HOLIDAYS',
        "jYear" INTEGER NOT NULL,
        "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "finishedAt" DATETIME,
        "status" TEXT NOT NULL DEFAULT 'RUNNING',
        "contentHash" TEXT,
        "changed" BOOLEAN,
        "added" INTEGER NOT NULL DEFAULT 0,
        "updated" INTEGER NOT NULL DEFAULT 0,
        "removed" INTEGER NOT NULL DEFAULT 0,
        "skippedManual" INTEGER NOT NULL DEFAULT 0,
        "errorCount" INTEGER NOT NULL DEFAULT 0,
        "error" TEXT,
        "trigger" TEXT NOT NULL DEFAULT 'MANUAL',
        "triggeredBy" TEXT
      )
    `)
    await db.$executeRawUnsafe(
      `CREATE INDEX "CalendarSyncLog_source_kind_jYear_startedAt_idx" ON "CalendarSyncLog"("source", "kind", "jYear", "startedAt")`
    )
    console.log(`[migrate v1.9.0-calendar] created CalendarSyncLog table (+ index)`)
  }

  await status()
}

async function status() {
  const hCols = await columnsOf('Holiday').catch(() => null)
  if (!hCols) {
    console.log(`[migrate v1.9.0-calendar] status: Holiday table does not exist yet`)
  } else {
    for (const col of HOLIDAY_COLUMNS) {
      console.log(`[migrate v1.9.0-calendar] Holiday.${col.name} = ${hCols.includes(col.name) ? 'present' : 'ABSENT'}`)
    }
    const n = await db.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM "Holiday"`).catch(() => [{ n: 0 }])
    const manual = await db
      .$queryRawUnsafe(`SELECT COUNT(*) AS n FROM "Holiday" WHERE "origin" = 'MANUAL'`)
      .catch(() => [{ n: 0 }])
    console.log(
      `[migrate v1.9.0-calendar] Holiday rows: ${Number(n[0]?.n ?? 0)} (origin=MANUAL: ${Number(manual[0]?.n ?? 0)}) — untouched`
    )
  }
  console.log(`[migrate v1.9.0-calendar] CalendarOccasion table = ${(await tableExists('CalendarOccasion')) ? 'present' : 'ABSENT'}`)
  console.log(`[migrate v1.9.0-calendar] CalendarSyncLog table = ${(await tableExists('CalendarSyncLog')) ? 'present' : 'ABSENT'}`)
}

async function down() {
  if (process.argv[3] !== '--confirm') {
    console.error('[migrate v1.9.0-calendar] rollback drops the nine new Holiday columns and the two new tables;')
    console.error('[migrate v1.9.0-calendar] existing holiday ROWS are untouched. Occasion rows are LOST (new data). Re-run with:')
    console.error('  node scripts/migrate-v1.9.0-calendar.mjs down --confirm')
    process.exitCode = 2
    return
  }
  console.log(`[migrate v1.9.0-calendar] down — database: ${dbUrl}`)
  for (const col of HOLIDAY_COLUMNS.slice().reverse()) {
    const cols = await columnsOf('Holiday').catch(() => null)
    if (!cols || !cols.includes(col.name)) {
      console.log(`[migrate v1.9.0-calendar] Holiday.${col.name} already absent`)
      continue
    }
    await db.$executeRawUnsafe(`ALTER TABLE "Holiday" DROP COLUMN "${col.name}"`)
    console.log(`[migrate v1.9.0-calendar] dropped Holiday.${col.name}`)
  }
  for (const table of ['CalendarOccasion', 'CalendarSyncLog']) {
    if (await tableExists(table)) {
      await db.$executeRawUnsafe(`DROP TABLE "${table}"`)
      console.log(`[migrate v1.9.0-calendar] dropped ${table} table`)
    } else {
      console.log(`[migrate v1.9.0-calendar] ${table} already absent`)
    }
  }
  await status()
}

const cmd = process.argv[2] ?? 'up'
if (cmd === 'up') await up()
else if (cmd === 'status') await status()
else if (cmd === 'down') await down()
else {
  console.error(`[migrate v1.9.0-calendar] unknown command "${cmd}" — use up | status | down --confirm`)
  process.exitCode = 2
}

await db.$disconnect()
