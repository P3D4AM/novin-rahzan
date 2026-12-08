#!/usr/bin/env node
/**
 * HozorPlus v1.9.3 — migration (payroll, sick leave, review workflow,
 * effective punch direction, SMS outbox, shift tolerance rules).
 * =====================================================================
 * Adds (ALL additive — nothing dropped, no data rewritten):
 *   * Shift:            lateRuleEnabled, lateMultiplier, earlyRuleEnabled,
 *                        earlyMultiplier, overtimeThresholdMin
 *   * PunchRecord:      effectiveDirection, directionSource
 *   * DailyAttendance:  nightMinutes, reviewStatus, reviewNote,
 *                        reviewOutcome, reviewedBy, reviewedAt
 *   * LeaveType:        isSick
 *   * LeaveRequest:     certificateNumber, certificateIssuedAt,
 *                        certificateStatus, sickCompensationStatus
 *   * NEW tables:       LeaveCertificateFile, PayrollYearRule, SalaryProfile,
 *                        PayrollRun, PayrollLine, ReportPreset,
 *                        SmsSubscription, SmsOutbox (+ indexes/uniques)
 *
 * Rules honoured (same family as migrate-v1.7.0..v1.9.2):
 *   * INCREMENTAL — columns are ADDED with safe defaults; rows keep meaning.
 *   * IDEMPOTENT — every step guards its own presence; re-runs are no-ops and
 *     report how many objects were examined / added / already present.
 *   * NO DATA LOSS — no UPDATE/DELETE of existing business data. The engine
 *     direction column, all PunchRecord/RawPunch rows and every setting stay
 *     exactly as they are (effectiveDirection/directionSource start NULL and
 *     are filled by the recalc engine, never by this migration).
 *   * CONVERGENT — `prisma db push` from the v1.9.3 schema produces the same
 *     shape (asserted by scripts/test-migrate-v193.ts).
 *   * EMPTY-DB SAFE — a fresh database (no tables yet) is a clean no-op: the
 *     full shape comes from prisma db push.
 *
 * Usage:
 *   node scripts/migrate-v1.9.3.mjs            # up (default)
 *   node scripts/migrate-v1.9.3.mjs status
 *   node scripts/migrate-v1.9.3.mjs down --confirm   # drops exactly what was added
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
  ['Shift', 'lateRuleEnabled', `BOOLEAN NOT NULL DEFAULT 1`],
  ['Shift', 'lateMultiplier', `REAL NOT NULL DEFAULT 1`],
  ['Shift', 'earlyRuleEnabled', `BOOLEAN NOT NULL DEFAULT 1`],
  ['Shift', 'earlyMultiplier', `REAL NOT NULL DEFAULT 1`],
  ['Shift', 'overtimeThresholdMin', `INTEGER`],
  ['PunchRecord', 'effectiveDirection', `TEXT`],
  ['PunchRecord', 'directionSource', `TEXT`],
  ['DailyAttendance', 'nightMinutes', `INTEGER NOT NULL DEFAULT 0`],
  ['DailyAttendance', 'reviewStatus', `TEXT NOT NULL DEFAULT 'NONE'`],
  ['DailyAttendance', 'reviewNote', `TEXT`],
  ['DailyAttendance', 'reviewOutcome', `TEXT`],
  ['DailyAttendance', 'reviewedBy', `TEXT`],
  ['DailyAttendance', 'reviewedAt', `DATETIME`],
  ['LeaveType', 'isSick', `BOOLEAN NOT NULL DEFAULT 0`],
  ['LeaveRequest', 'certificateNumber', `TEXT`],
  ['LeaveRequest', 'certificateIssuedAt', `DATETIME`],
  ['LeaveRequest', 'certificateStatus', `TEXT NOT NULL DEFAULT 'NONE'`],
  ['LeaveRequest', 'sickCompensationStatus', `TEXT NOT NULL DEFAULT 'UNKNOWN'`],
]

/** New tables — EXACTLY the DDL prisma db push creates (convergence proven). */
const NEW_TABLES = [
  `CREATE TABLE IF NOT EXISTS "LeaveCertificateFile" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "leaveRequestId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "dataBase64" TEXT NOT NULL,
    "uploadedBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LeaveCertificateFile_leaveRequestId_fkey" FOREIGN KEY ("leaveRequestId") REFERENCES "LeaveRequest" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`,
  `CREATE TABLE IF NOT EXISTS "PayrollYearRule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "jYear" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "value" REAL,
    "unit" TEXT NOT NULL,
    "valueJson" TEXT,
    "source" TEXT,
    "fetchedAt" DATETIME,
    "effectiveFrom" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "note" TEXT,
    "editedBy" TEXT,
    "editedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
)`,
  `CREATE TABLE IF NOT EXISTS "SalaryProfile" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "personnelId" TEXT NOT NULL,
    "effectiveFrom" DATETIME NOT NULL,
    "effectiveTo" DATETIME,
    "contractType" TEXT NOT NULL DEFAULT 'FULL_TIME',
    "contractStart" DATETIME,
    "contractEnd" DATETIME,
    "baseSalaryMonthly" INTEGER NOT NULL DEFAULT 0,
    "dailyWage" INTEGER,
    "housingAllowance" INTEGER NOT NULL DEFAULT 0,
    "foodAllowance" INTEGER NOT NULL DEFAULT 0,
    "childAllowance" INTEGER NOT NULL DEFAULT 0,
    "childCount" INTEGER NOT NULL DEFAULT 0,
    "baseSeniority" INTEGER NOT NULL DEFAULT 0,
    "otherAllowancesJson" TEXT,
    "otherDeductionsJson" TEXT,
    "insuranceStatus" TEXT NOT NULL DEFAULT 'INSURED',
    "taxStatus" TEXT NOT NULL DEFAULT 'TAXABLE',
    "paymentMethod" TEXT NOT NULL DEFAULT 'BANK',
    "bankAccount" TEXT,
    "otPayMethod" TEXT,
    "otFixedHourly" INTEGER,
    "otWageMultiplier" REAL,
    "note" TEXT,
    "changedBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "SalaryProfile_personnelId_fkey" FOREIGN KEY ("personnelId") REFERENCES "Personnel" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`,
  `CREATE TABLE IF NOT EXISTS "PayrollRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "jYear" INTEGER NOT NULL,
    "jMonth" INTEGER NOT NULL,
    "title" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "periodStart" DATETIME NOT NULL,
    "periodEnd" DATETIME NOT NULL,
    "finalizedAt" DATETIME,
    "finalizedBy" TEXT,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS "PayrollLine" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "runId" TEXT NOT NULL,
    "personnelId" TEXT NOT NULL,
    "salaryProfileId" TEXT,
    "snapshotJson" TEXT NOT NULL,
    "workedMinutes" INTEGER NOT NULL DEFAULT 0,
    "presentDays" REAL NOT NULL DEFAULT 0,
    "absentDays" REAL NOT NULL DEFAULT 0,
    "leaveDaysAnnual" REAL NOT NULL DEFAULT 0,
    "leaveDaysSick" REAL NOT NULL DEFAULT 0,
    "leaveDaysUnpaid" REAL NOT NULL DEFAULT 0,
    "missionDays" REAL NOT NULL DEFAULT 0,
    "lateMinutes" INTEGER NOT NULL DEFAULT 0,
    "earlyMinutes" INTEGER NOT NULL DEFAULT 0,
    "overtimeMinutes" INTEGER NOT NULL DEFAULT 0,
    "holidayOvertimeMinutes" INTEGER NOT NULL DEFAULT 0,
    "nightMinutes" INTEGER NOT NULL DEFAULT 0,
    "earningsJson" TEXT NOT NULL,
    "deductionsJson" TEXT NOT NULL,
    "grossEarnings" INTEGER NOT NULL DEFAULT 0,
    "totalDeductions" INTEGER NOT NULL DEFAULT 0,
    "netPay" INTEGER NOT NULL DEFAULT 0,
    "warningsJson" TEXT,
    "adjusted" BOOLEAN NOT NULL DEFAULT false,
    "adjustmentReason" TEXT,
    "adjustedBy" TEXT,
    "adjustedAt" DATETIME,
    "amendedFromLineId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PayrollLine_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PayrollRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PayrollLine_personnelId_fkey" FOREIGN KEY ("personnelId") REFERENCES "Personnel" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`,
  `CREATE TABLE IF NOT EXISTS "ReportPreset" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "filtersJson" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
)`,
  `CREATE TABLE IF NOT EXISTS "SmsSubscription" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "personnelId" TEXT NOT NULL,
    "targetPhone" TEXT NOT NULL,
    "onIn" BOOLEAN NOT NULL DEFAULT true,
    "onOut" BOOLEAN NOT NULL DEFAULT true,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SmsSubscription_personnelId_fkey" FOREIGN KEY ("personnelId") REFERENCES "Personnel" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`,
  `CREATE TABLE IF NOT EXISTS "SmsOutbox" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "punchId" TEXT,
    "personId" TEXT,
    "direction" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "nextAttemptAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAttemptAt" DATETIME,
    "providerMessageId" TEXT,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" DATETIME
)`,
]

const NEW_INDEXES = [
  `CREATE INDEX IF NOT EXISTS "LeaveCertificateFile_leaveRequestId_idx" ON "LeaveCertificateFile"("leaveRequestId")`,
  `CREATE INDEX IF NOT EXISTS "PayrollYearRule_jYear_idx" ON "PayrollYearRule"("jYear")`,
  `CREATE INDEX IF NOT EXISTS "PayrollYearRule_status_idx" ON "PayrollYearRule"("status")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "PayrollYearRule_jYear_key_key" ON "PayrollYearRule"("jYear", "key")`,
  `CREATE INDEX IF NOT EXISTS "SalaryProfile_personnelId_effectiveFrom_idx" ON "SalaryProfile"("personnelId", "effectiveFrom")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "PayrollRun_jYear_jMonth_key" ON "PayrollRun"("jYear", "jMonth")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "PayrollLine_runId_personnelId_key" ON "PayrollLine"("runId", "personnelId")`,
  `CREATE INDEX IF NOT EXISTS "ReportPreset_userId_idx" ON "ReportPreset"("userId")`,
  `CREATE INDEX IF NOT EXISTS "SmsSubscription_personnelId_idx" ON "SmsSubscription"("personnelId")`,
  `CREATE INDEX IF NOT EXISTS "SmsSubscription_targetPhone_idx" ON "SmsSubscription"("targetPhone")`,
  `CREATE INDEX IF NOT EXISTS "SmsOutbox_status_nextAttemptAt_idx" ON "SmsOutbox"("status", "nextAttemptAt")`,
  `CREATE INDEX IF NOT EXISTS "SmsOutbox_createdAt_idx" ON "SmsOutbox"("createdAt")`,
  `CREATE INDEX IF NOT EXISTS "SmsOutbox_personId_idx" ON "SmsOutbox"("personId")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "SmsOutbox_punchId_phone_key" ON "SmsOutbox"("punchId", "phone")`,
]

async function up() {
  console.log(`[migrate v1.9.3] up — database: ${dbUrl}`)
  let examined = 0
  let added = 0
  let alreadyPresent = 0
  let unchangedTables = 0

  // ---- 1) additive columns on existing tables ----
  for (const [table, column, ddl] of COLUMN_ADDITIONS) {
    examined++
    if (!(await tableExists(table))) {
      // Fresh database (or table not yet created): prisma db push creates the
      // full v1.9.3 shape — nothing to ALTER. Not an error.
      unchangedTables++
      continue
    }
    const cols = await columnsOf(table)
    if (cols.includes(column)) {
      alreadyPresent++
      continue
    }
    await db.$executeRawUnsafe(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${ddl}`)
    added++
  }
  console.log(
    `[migrate v1.9.3] columns: ${examined} examined, ${added} added, ${alreadyPresent} already present` +
      (unchangedTables ? `, ${unchangedTables} skipped (fresh table — db push creates the full shape)` : '')
  )

  // ---- 2) new tables + indexes (IF NOT EXISTS → idempotent) ----
  let tablesAdded = 0
  let tablesAlready = 0
  for (const ddl of NEW_TABLES) {
    const name = ddl.match(/"([^"]+)"/)[1]
    if (await tableExists(name)) tablesAlready++
    else {
      await db.$executeRawUnsafe(ddl)
      tablesAdded++
    }
  }
  let indexesAdded = 0
  for (const ddl of NEW_INDEXES) {
    await db.$executeRawUnsafe(ddl)
    indexesAdded++
  }
  console.log(
    `[migrate v1.9.3] tables: ${NEW_TABLES.length} examined, ${tablesAdded} created, ${tablesAlready} already present; indexes ensured: ${indexesAdded}`
  )

  // ---- 3) explicit no-data-mutation statement + counts ----
  const counts = {}
  for (const t of ['PunchRecord', 'DailyAttendance', 'LeaveRequest']) {
    if (await tableExists(t)) {
      const r = await db.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM "${t}"`)
      counts[t] = r[0].n
    }
  }
  console.log(
    `[migrate v1.9.3] existing business rows PRESERVED (read-only): ` +
      Object.entries(counts).map(([t, n]) => `${t}=${n}`).join(', ')
  )
  console.log(
    `[migrate v1.9.3] no data was rewritten: effectiveDirection/directionSource start NULL and are filled by the recalc engine; reviewStatus starts NONE; existing leave types are NOT auto-flagged isSick (admin decision).`
  )
}

async function status() {
  console.log(`database: ${dbUrl}`)
  for (const [table, column] of COLUMN_ADDITIONS) {
    if (!(await tableExists(table))) {
      console.log(`${table}.${column}: TABLE MISSING (fresh db — prisma db push creates the full shape)`)
      continue
    }
    const has = (await columnsOf(table)).includes(column)
    console.log(`${table}.${column}: ${has ? 'PRESENT' : 'MISSING'}`)
  }
  for (const ddl of NEW_TABLES) {
    const name = ddl.match(/"([^"]+)"/)[1]
    console.log(`table ${name}: ${(await tableExists(name)) ? 'PRESENT' : 'MISSING'}`)
  }
}

/** down --confirm: drops EXACTLY what up added (tables first, then columns). */
async function down() {
  console.log(`[migrate v1.9.3] down — dropping exactly the v1.9.3 additions`)
  for (const ddl of [...NEW_TABLES].reverse()) {
    const name = ddl.match(/"([^"]+)"/)[1]
    if (await tableExists(name)) {
      await db.$executeRawUnsafe(`DROP TABLE "${name}"`)
      console.log(`[migrate v1.9.3] dropped table ${name}`)
    }
  }
  // SQLite cannot DROP COLUMN before 3.35; the bundled engine supports it.
  for (const [table, column] of [...COLUMN_ADDITIONS].reverse()) {
    if (!(await tableExists(table))) continue
    const cols = await columnsOf(table)
    if (cols.includes(column)) {
      await db.$executeRawUnsafe(`ALTER TABLE "${table}" DROP COLUMN "${column}"`)
      console.log(`[migrate v1.9.3] dropped ${table}.${column}`)
    }
  }
  console.log(`[migrate v1.9.3] down complete (v1.9.2 shape restored; no business data touched)`)
}

const cmd = process.argv[2] ?? 'up'
try {
  if (cmd === 'up') await up()
  else if (cmd === 'status') await status()
  else if (cmd === 'down') {
    if (process.argv[3] === '--confirm') await down()
    else console.log('down requires --confirm (drops exactly the added objects)')
  } else {
    console.log(`unknown command "${cmd}" — use: up | status | down --confirm`)
    process.exitCode = 2
  }
} finally {
  await db.$disconnect()
}
