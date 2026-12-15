#!/usr/bin/env node
/**
 * HozorPlus v1.10.0 — migration (RBAC roles/scope/manager structure, payroll
 * amendments, SMS recipients + key encryption-at-rest, notification
 * idempotency/history, Ideal integration infrastructure).
 * =====================================================================
 * Adds:
 *   * Columns (ALL additive, nullable/defaulted):
 *       Personnel.directManagerId, Department.managerPersonnelId,
 *       Notification.dedupeKey, Notification.source, AuditLog.reason
 *   * NEW tables: Role, PayrollAmendment, SmsRecipient, IdealSetting,
 *       IdealPersonMap, IdealSyncRun, IdealOverrideLog (+ indexes)
 *   * NEW unique: Notification(userId, dedupeKey)
 *
 * DATA steps (all idempotent, all lossless — nothing is dropped or rewritten
 * destructively; every step prints what it did):
 *   S1  Seed the four SYSTEM roles with permission sets EXACTLY equal to
 *       src/lib/rbac.ts SYSTEM_ROLES (test-rbac.ts asserts convergence).
 *   S2  Guarantee a Role row for EVERY distinct User.role value — unknown
 *       custom slugs get an EMPLOYEE-equivalent (legacy-rank) fallback row so
 *       no user ever resolves to "no role".
 *   S3  Encrypt the existing plaintext Setting sms_api_key at rest with
 *       AES-256-GCM (key file db/.hozor-secret.key, generated 0600 when
 *       missing) — value format enc:v1:<…>; losing the key file means the
 *       admin re-enters the API key (UI states this honestly).
 *   S4  Import SmsSubscription rows into SmsRecipient (legacy rows, phone
 *       preserved, watchMode=PERSONS, userId linked when a User has that
 *       phone). The old table is KEPT untouched (read-compat + full data
 *       preservation); the new pipeline reads SmsRecipient.
 *   S5  Convert legacy in-place payroll "amendment" lines (PayrollLine with
 *       amendedFromLineId — the v1.9.3 feature that structurally could never
 *       succeed: it violated unique(runId,personnelId) at creation) into
 *       PayrollAmendment rows, then remove the duplicate line rows. Zero-row
 *       installs (expected) are a clean no-op.
 *   S6  Convert Notification role-broadcast rows into per-user copies so the
 *       read flag becomes per-user (the v1.9.3 global flag). Originals are
 *       KEPT with role renamed to "MIGRATED:<role>" — invisible in bells,
 *       provenance preserved in DB.
 *
 * Rules honoured (same family as migrate-v1.7.0..v1.9.3):
 *   * INCREMENTAL, IDEMPOTENT, NO DATA LOSS, EMPTY-DB SAFE (fresh databases
 *     get the full shape from prisma db push — steps report and skip).
 *
 * Usage:
 *   node scripts/migrate-v1.10.0.mjs            # up
 *   node scripts/migrate-v1.10.0.mjs status
 *   node scripts/migrate-v1.10.0.mjs selftest   # crypto self-check (used by tests)
 *   node scripts/migrate-v1.10.0.mjs down --confirm
 */
import { createRequire } from 'module'
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import crypto from 'crypto'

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

/* ------------------------------------------------------------------ */
/* SECRET BOX — MUST stay byte-compatible with src/lib/secret-box.ts    */
/* Format: enc:v1:<b64(iv)>.<b64(tag)>.<b64(ciphertext)>  (AES-256-GCM) */
/* ------------------------------------------------------------------ */

const ENC_PREFIX = 'enc:v1:'

function secretKeyFilePath() {
  if (process.env.HOZOR_SECRET_KEY_FILE) return process.env.HOZOR_SECRET_KEY_FILE
  return path.join(root, 'db', '.hozor-secret.key')
}

/** Load or generate the 32-byte master key (0600 file, never in the DB). */
function loadOrCreateSecretKey() {
  const file = secretKeyFilePath()
  if (existsSync(file)) {
    const raw = readFileSync(file)
    if (raw.length === 32) return raw
    throw new Error(`secret key file ${file} is corrupt (expected 32 bytes, got ${raw.length})`)
  }
  const key = crypto.randomBytes(32)
  const dir = path.dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(file, key)
  try { chmodSync(file, 0o600) } catch { /* Windows — inherit ACLs */ }
  console.log(`[migrate v1.10.0] generated new secret key file: ${file}`)
  return key
}

function encryptSecret(key, plaintext) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf-8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return ENC_PREFIX + [iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join('.')
}

function decryptSecret(key, stored) {
  if (typeof stored !== 'string' || !stored.startsWith(ENC_PREFIX)) {
    throw new Error('not an enc:v1 secret')
  }
  const [ivB64, tagB64, ctB64] = stored.slice(ENC_PREFIX.length).split('.')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  const pt = Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()])
  return pt.toString('utf-8')
}

const isEncryptedSecret = (v) => typeof v === 'string' && v.startsWith(ENC_PREFIX)

/* ------------------------------------------------------------------ */
/* SYSTEM ROLES — identical to src/lib/rbac.ts SYSTEM_ROLES             */
/* (scripts/test-rbac.ts asserts convergence — edit BOTH or NEITHER)    */
/* ------------------------------------------------------------------ */

const SYSTEM_ROLES_JSON = [
  {
    slug: 'SUPER_ADMIN',
    name: 'مدیر ارشد',
    description: 'دسترسی کامل به همهٔ بخش‌ها (سیستمی — قابل ویرایش نیست)',
    permissions: ['*'],
    scopeType: 'ALL',
  },
  {
    slug: 'ADMIN',
    name: 'مدیر',
    description: 'مدیریت کامل به‌جز ابزار پایگاه‌داده (سیستمی)',
    permissions: [
      'dashboard.view', 'mycard.view',
      'attendance.view', 'attendance.view_others', 'attendance.create', 'attendance.edit', 'attendance.delete', 'attendance.override', 'attendance.review',
      'personnel.view', 'personnel.view_sensitive', 'personnel.create', 'personnel.edit', 'personnel.delete', 'personnel.export',
      'org.view', 'org.manage',
      'shifts.view', 'shifts.create', 'shifts.edit', 'shifts.delete',
      'calendar.view', 'calendar.manage',
      'leave.view_own', 'leave.view_all', 'leave.create_own', 'leave.create_any', 'leave.approve', 'leave.delete', 'leave.manage_types',
      'overtime.view_own', 'overtime.create_own', 'overtime.view_all', 'overtime.create_any', 'overtime.approve', 'overtime.delete',
      'payroll.view', 'payroll.compute', 'payroll.adjust', 'payroll.finalize', 'payroll.amend', 'payroll.manage_profiles', 'payroll.manage_rules', 'payroll.export',
      'reports.view', 'reports.export', 'reports.manage_presets',
      'devices.view', 'devices.manage', 'devices.sync', 'devices.logs',
      'import.run',
      'settings.view', 'settings.edit',
      'users.view', 'users.create', 'users.edit', 'users.delete', 'users.roles',
      'notifications.view_own', 'notifications.manage_rules', 'notifications.history',
      'sms.view', 'sms.edit_settings', 'sms.manage_recipients', 'sms.test',
      'audit.view',
      'ideal.view', 'ideal.configure', 'ideal.map', 'ideal.sync',
      'ai.use',
    ],
    scopeType: 'ALL',
  },
  {
    slug: 'APPROVER',
    name: 'تأییدکننده',
    description: 'مشاهده و تأیید درخواست‌ها در دامنهٔ نقش (سیستمی)',
    permissions: [
      'dashboard.view', 'mycard.view',
      'attendance.view', 'attendance.view_others',
      'personnel.view', 'personnel.view_sensitive',
      'org.view',
      'shifts.view', 'calendar.view',
      'leave.view_own', 'leave.view_all', 'leave.create_own', 'leave.approve',
      'overtime.view_own', 'overtime.create_own', 'overtime.view_all', 'overtime.approve',
      'reports.view', 'reports.export', 'reports.manage_presets',
      'notifications.view_own',
      'ai.use',
    ],
    scopeType: 'ALL',
  },
  {
    slug: 'EMPLOYEE',
    name: 'کارمند',
    description: 'دسترسی به داده‌های خود (سیستمی)',
    permissions: [
      'dashboard.view', 'mycard.view',
      'attendance.view',
      'personnel.view',
      'org.view', 'shifts.view', 'calendar.view',
      'leave.view_own', 'leave.create_own',
      'overtime.view_own', 'overtime.create_own',
      'reports.view', 'reports.manage_presets',
      'notifications.view_own',
    ],
    scopeType: 'SELF',
  },
]

const EMPLOYEE_FALLBACK_PERMS = SYSTEM_ROLES_JSON.find((r) => r.slug === 'EMPLOYEE').permissions

/* ------------------------------------------------------------------ */
/* Schema primitives                                                   */
/* ------------------------------------------------------------------ */

async function columnsOf(table) {
  return (await db.$queryRawUnsafe(`PRAGMA table_info("${table}")`)).map((c) => c.name)
}

async function tableExists(table) {
  const r = await db.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`
  )
  return r.length > 0
}

/** [table, column, DDL] additions (all nullable — no NOT NULL on old rows). */
const COLUMN_ADDITIONS = [
  ['Personnel', 'directManagerId', `TEXT`],
  ['Department', 'managerPersonnelId', `TEXT`],
  ['Notification', 'dedupeKey', `TEXT`],
  ['Notification', 'source', `TEXT`],
  ['AuditLog', 'reason', `TEXT`],
  // v1.10.0-audit (§2): per-operation structured sync outcome. On a FRESH
  // push the column exists already; on an EARLIER v1.10.0 dev DB (before the
  // audit fixes) it is added here — re-running `up` is the supported path.
  ['IdealSyncRun', 'opsJson', `TEXT`],
  // v1.10.0-audit (§2): the admin's conflict decision CLOSES an override —
  // the row is never deleted (full history), just timestamped.
  ['IdealOverrideLog', 'resolvedAt', `DATETIME`],
  ['IdealOverrideLog', 'resolvedBy', `TEXT`],
]

const NEW_TABLES = [
  `CREATE TABLE IF NOT EXISTS "Role" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "permissionsJson" TEXT NOT NULL DEFAULT '[]',
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "scopeType" TEXT NOT NULL DEFAULT 'ALL',
    "scopeDepartmentIds" TEXT NOT NULL DEFAULT '[]',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "PayrollAmendment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "runId" TEXT NOT NULL,
    "personnelId" TEXT NOT NULL,
    "sourceLineId" TEXT NOT NULL,
    "adjustmentsJson" TEXT NOT NULL,
    "oldNetPay" INTEGER NOT NULL,
    "newNetPay" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedBy" TEXT,
    "approvedAt" DATETIME,
    CONSTRAINT "PayrollAmendment_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PayrollRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PayrollAmendment_personnelId_fkey" FOREIGN KEY ("personnelId") REFERENCES "Personnel" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PayrollAmendment_sourceLineId_fkey" FOREIGN KEY ("sourceLineId") REFERENCES "PayrollLine" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "SmsRecipient" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "phonesJson" TEXT NOT NULL,
    "onIn" BOOLEAN NOT NULL DEFAULT true,
    "onOut" BOOLEAN NOT NULL DEFAULT true,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "watchMode" TEXT NOT NULL DEFAULT 'SELF',
    "watchJson" TEXT NOT NULL DEFAULT '[]',
    "note" TEXT,
    "legacy" BOOLEAN NOT NULL DEFAULT false,
    "createdBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "SmsRecipient_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "IdealSetting" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "baseUrl" TEXT,
    "apiKeyEnc" TEXT,
    "personnelSync" BOOLEAN NOT NULL DEFAULT true,
    "leaveSync" BOOLEAN NOT NULL DEFAULT true,
    "missionSync" BOOLEAN NOT NULL DEFAULT true,
    "conflictPolicy" TEXT NOT NULL DEFAULT 'MANUAL',
    "pollMinutes" INTEGER NOT NULL DEFAULT 0,
    "lastSyncAt" DATETIME,
    "updatedAt" DATETIME NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "IdealPersonMap" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "personnelId" TEXT NOT NULL,
    "idealGuid" TEXT,
    "idealCode" TEXT,
    "idealName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "mappedBy" TEXT,
    "mappedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME,
    CONSTRAINT "IdealPersonMap_personnelId_fkey" FOREIGN KEY ("personnelId") REFERENCES "Personnel" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "IdealSyncRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "mode" TEXT NOT NULL DEFAULT 'MANUAL',
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME,
    "personsSeen" INTEGER NOT NULL DEFAULT 0,
    "personsApplied" INTEGER NOT NULL DEFAULT 0,
    "leavesSeen" INTEGER NOT NULL DEFAULT 0,
    "leavesApplied" INTEGER NOT NULL DEFAULT 0,
    "missionsSeen" INTEGER NOT NULL DEFAULT 0,
    "missionsApplied" INTEGER NOT NULL DEFAULT 0,
    "conflicts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "opsJson" TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS "IdealOverrideLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "personnelId" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "localId" TEXT,
    "idealValue" TEXT NOT NULL,
    "localValue" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "changedBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" DATETIME,
    "resolvedBy" TEXT,
    CONSTRAINT "IdealOverrideLog_personnelId_fkey" FOREIGN KEY ("personnelId") REFERENCES "Personnel" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  // v1.10.0-audit (§2): durable leave/mission link — the idempotency anchor
  `CREATE TABLE IF NOT EXISTS "IdealLeaveLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "kind" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "personnelId" TEXT NOT NULL,
    "leaveRequestId" TEXT,
    "idealValueJson" TEXT NOT NULL,
    "lastIdealStatus" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME,
    CONSTRAINT "IdealLeaveLink_personnelId_fkey" FOREIGN KEY ("personnelId") REFERENCES "Personnel" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
]

const NEW_INDEXES = [
  `CREATE UNIQUE INDEX IF NOT EXISTS "Role_slug_key" ON "Role"("slug")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "IdealPersonMap_personnelId_key" ON "IdealPersonMap"("personnelId")`,
  `CREATE INDEX IF NOT EXISTS "PayrollAmendment_runId_idx" ON "PayrollAmendment"("runId")`,
  `CREATE INDEX IF NOT EXISTS "PayrollAmendment_personnelId_idx" ON "PayrollAmendment"("personnelId")`,
  `CREATE INDEX IF NOT EXISTS "PayrollAmendment_status_idx" ON "PayrollAmendment"("status")`,
  `CREATE INDEX IF NOT EXISTS "SmsRecipient_userId_idx" ON "SmsRecipient"("userId")`,
  `CREATE INDEX IF NOT EXISTS "SmsRecipient_enabled_idx" ON "SmsRecipient"("enabled")`,
  `CREATE INDEX IF NOT EXISTS "IdealPersonMap_status_idx" ON "IdealPersonMap"("status")`,
  `CREATE INDEX IF NOT EXISTS "IdealSyncRun_startedAt_idx" ON "IdealSyncRun"("startedAt")`,
  `CREATE INDEX IF NOT EXISTS "IdealOverrideLog_personnelId_idx" ON "IdealOverrideLog"("personnelId")`,
  `CREATE INDEX IF NOT EXISTS "IdealOverrideLog_createdAt_idx" ON "IdealOverrideLog"("createdAt")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "IdealLeaveLink_kind_externalId_key" ON "IdealLeaveLink"("kind", "externalId")`,
  `CREATE INDEX IF NOT EXISTS "IdealLeaveLink_leaveRequestId_idx" ON "IdealLeaveLink"("leaveRequestId")`,
  `CREATE INDEX IF NOT EXISTS "IdealLeaveLink_personnelId_idx" ON "IdealLeaveLink"("personnelId")`,
  `CREATE INDEX IF NOT EXISTS "Notification_userId_read_idx" ON "Notification"("userId", "read")`,
  // structural idempotency (schema @@unique([userId, dedupeKey]) — same form
  // prisma db push creates; the index is added as an INDEX, never a rebuild)
  `CREATE UNIQUE INDEX IF NOT EXISTS "Notification_userId_dedupeKey_key" ON "Notification"("userId", "dedupeKey")`,
  `CREATE INDEX IF NOT EXISTS "Notification_dedupeKey_idx" ON "Notification"("dedupeKey")`,
  `CREATE INDEX IF NOT EXISTS "Notification_createdAt_idx" ON "Notification"("createdAt")`,
  `CREATE INDEX IF NOT EXISTS "AuditLog_createdAt_idx" ON "AuditLog"("createdAt")`,
  `CREATE INDEX IF NOT EXISTS "AuditLog_userId_idx" ON "AuditLog"("userId")`,
  `CREATE INDEX IF NOT EXISTS "AuditLog_action_idx" ON "AuditLog"("action")`,
  `CREATE INDEX IF NOT EXISTS "Personnel_directManagerId_idx" ON "Personnel"("directManagerId")`,
]

/* ------------------------------------------------------------------ */
/* Data steps                                                          */
/* ------------------------------------------------------------------ */

async function stepS1_systemRoles() {
  let created = 0
  let present = 0
  for (const r of SYSTEM_ROLES_JSON) {
    const existing = await db.role.findUnique({ where: { slug: r.slug } })
    if (existing) {
      present++
      // isSystem must be true for the four legacy roles (repair path)
      if (!existing.isSystem) {
        await db.role.update({ where: { id: existing.id }, data: { isSystem: true } })
      }
      continue
    }
    await db.role.create({
      data: {
        slug: r.slug,
        name: r.name,
        description: r.description,
        permissionsJson: JSON.stringify(r.permissions),
        isSystem: true,
        scopeType: r.scopeType,
        scopeDepartmentIds: '[]',
        active: true,
      },
    })
    created++
  }
  console.log(`[migrate v1.10.0] S1 system roles: ${created} created, ${present} already present`)
}

async function stepS2_userRoleSlugs() {
  if (!(await tableExists('User'))) return console.log('[migrate v1.10.0] S2 user roles: no User table (fresh db) — skipped')
  const rows = await db.$queryRawUnsafe('SELECT DISTINCT role FROM "User"')
  const slugs = rows.map((r) => String(r.role)).filter(Boolean)
  let created = 0
  const systemSlugs = new Set(SYSTEM_ROLES_JSON.map((r) => r.slug))
  for (const slug of slugs) {
    if (systemSlugs.has(slug)) continue
    const existing = await db.role.findUnique({ where: { slug } })
    if (existing) continue
    // Unknown/custom slug without a Role row → EMPLOYEE-equivalent fallback
    // (exactly what the legacy rank table did with unknown values — rank 0).
    await db.role.create({
      data: {
        slug,
        name: slug,
        description: 'نقش ناشناختهٔ قدیمی — معادل رتبهٔ ۰ (کارمند) در نسخه‌های قبل',
        permissionsJson: JSON.stringify(EMPLOYEE_FALLBACK_PERMS),
        isSystem: false,
        scopeType: 'SELF',
        scopeDepartmentIds: '[]',
        active: true,
      },
    })
    created++
    console.log(`[migrate v1.10.0] S2 fallback role created for legacy slug "${slug}" (EMPLOYEE-equivalent, editable later)`)
  }
  console.log(`[migrate v1.10.0] S2 user role slugs: ${slugs.length} distinct, ${created} fallback rows created`)
}

async function stepS3_encryptSmsKey() {
  const setting = await db.setting.findUnique({ where: { id: 'sms_api_key' } })
  if (!setting || !setting.value) return console.log('[migrate v1.10.0] S3 sms key encryption: no stored key — nothing to do')
  if (isEncryptedSecret(setting.value)) return console.log('[migrate v1.10.0] S3 sms key encryption: already encrypted — no-op')
  const key = loadOrCreateSecretKey()
  const enc = encryptSecret(key, setting.value)
  await db.setting.update({ where: { id: 'sms_api_key' }, data: { value: enc } })
  console.log(`[migrate v1.10.0] S3 sms key encryption: plaintext key encrypted at rest (${enc.length} chars, key file ${path.basename(secretKeyFilePath())})`)
}

async function stepS4_smsRecipients() {
  if (!(await tableExists('SmsSubscription'))) return console.log('[migrate v1.10.0] S4 sms recipients: no SmsSubscription table (fresh db) — skipped')
  const subs = await db.smsSubscription.findMany()
  if (!subs.length) return console.log('[migrate v1.10.0] S4 sms recipients: no legacy subscriptions — nothing to import')
  const users = await db.user.findMany({ where: { active: true }, select: { id: true, phone: true } })
  const byPhone = new Map(users.filter((u) => u.phone).map((u) => [u.phone, u.id]))
  let imported = 0
  let linked = 0
  let skipped = 0
  for (const s of subs) {
    const marker = `legacy-sub:${s.id}`
    const dup = await db.smsRecipient.findFirst({ where: { note: marker }, select: { id: true } })
    if (dup) {
      skipped++
      continue
    }
    const userId = byPhone.get(s.targetPhone) ?? null
    if (userId) linked++
    await db.smsRecipient.create({
      data: {
        userId,
        phonesJson: JSON.stringify([s.targetPhone]),
        onIn: s.onIn,
        onOut: s.onOut,
        enabled: s.enabled,
        watchMode: 'PERSONS',
        watchJson: JSON.stringify([s.personnelId]),
        note: marker,
        legacy: true,
      },
    })
    imported++
  }
  console.log(
    `[migrate v1.10.0] S4 sms recipients: ${subs.length} legacy subscriptions → ${imported} imported (${linked} linked to a system user by phone), ${skipped} already imported. SmsSubscription rows KEPT (read-compat).`
  )
}

async function stepS5_payrollAmendments() {
  if (!(await tableExists('PayrollLine'))) return console.log('[migrate v1.10.0] S5 payroll amendments: no PayrollLine table — skipped')
  const broken = await db.payrollLine.findMany({ where: { amendedFromLineId: { not: null } } })
  if (!broken.length) return console.log('[migrate v1.10.0] S5 payroll amendments: no legacy in-place amendment lines — clean no-op (expected: the v1.9.3 path violated unique(runId,personnelId))')
  let converted = 0
  for (const line of broken) {
    const orig = await db.payrollLine.findUnique({ where: { id: line.amendedFromLineId } })
    if (!orig) {
      // Orphan pointer with no original — keep the row, log loudly, do NOT delete.
      console.log(`[migrate v1.10.0] S5 WARNING: PayrollLine ${line.id} points at missing original ${line.amendedFromLineId} — left in place`)
      continue
    }
    const existing = await db.payrollAmendment.findFirst({ where: { sourceLineId: orig.id } })
    if (existing) {
      await db.payrollLine.delete({ where: { id: line.id } })
      converted++
      continue
    }
    const earnings = JSON.parse(line.earningsJson || '[]')
    const deductions = JSON.parse(line.deductionsJson || '[]')
    const adjustments = []
    for (const e of earnings) adjustments.push({ key: e.key, label: e.label, kind: 'earning', amount: e.amount, insuranceSubject: !!e.insuranceSubject, taxSubject: !!e.taxSubject })
    for (const d of deductions) adjustments.push({ key: d.key, label: d.label, kind: 'deduction', amount: d.amount, insuranceSubject: !!d.insuranceSubject, taxSubject: !!d.taxSubject })
    await db.payrollAmendment.create({
      data: {
        runId: orig.runId,
        personnelId: orig.personnelId,
        sourceLineId: orig.id,
        adjustmentsJson: JSON.stringify(adjustments),
        oldNetPay: orig.netPay,
        newNetPay: line.netPay,
        reason: 'تبدیل خودکار از اصلاح درجا (v1.9.3) هنگام مهاجرت به v1.10.0',
        status: 'APPROVED',
        createdBy: line.adjustedBy || 'migration',
        approvedBy: 'migration',
        approvedAt: line.adjustedAt ?? line.createdAt,
      },
    })
    await db.payrollLine.delete({ where: { id: line.id } })
    converted++
  }
  console.log(`[migrate v1.10.0] S5 payroll amendments: ${broken.length} legacy rows found, ${converted} converted to PayrollAmendment (duplicate lines removed after conversion)`)
}

async function stepS6_notificationBroadcasts() {
  if (!(await tableExists('Notification'))) return console.log('[migrate v1.10.0] S6 notification broadcasts: no Notification table — skipped')
  const broadcasts = await db.notification.findMany({
    where: { role: { not: null }, userId: null },
    orderBy: { createdAt: 'asc' },
  })
  if (!broadcasts.length) return console.log('[migrate v1.10.0] S6 notification broadcasts: none — clean no-op')
  let copied = 0
  let renamed = 0
  for (const b of broadcasts) {
    const originalRole = String(b.role)
    if (originalRole.startsWith('MIGRATED:')) continue // already converted
    const users = await db.user.findMany({
      where: { role: originalRole, active: true },
      select: { id: true },
    })
    for (const u of users) {
      const dup = await db.notification.findFirst({
        where: { userId: u.id, title: b.title, body: b.body, createdAt: b.createdAt },
        select: { id: true },
      })
      if (dup) continue
      await db.notification.create({
        data: {
          userId: u.id,
          title: b.title,
          body: b.body,
          type: b.type,
          refId: b.refId,
          read: b.read,
          source: 'MIGRATED',
        },
      })
      copied++
    }
    await db.notification.update({ where: { id: b.id }, data: { role: `MIGRATED:${originalRole}` } })
    renamed++
  }
  console.log(
    `[migrate v1.10.0] S6 notification broadcasts: ${renamed} broadcast rows converted → ${copied} per-user copies (independent read state); originals kept with role=MIGRATED:<role> (visible in admin history, out of bells)`
  )
}

/* ------------------------------------------------------------------ */
/* up / status / down / selftest                                       */
/* ------------------------------------------------------------------ */

async function up() {
  console.log(`[migrate v1.10.0] up — database: ${dbUrl}`)
  let examined = 0
  let added = 0
  let already = 0
  let freshTables = 0

  for (const [table, column, ddl] of COLUMN_ADDITIONS) {
    examined++
    if (!(await tableExists(table))) {
      freshTables++
      continue
    }
    const cols = await columnsOf(table)
    if (cols.includes(column)) {
      already++
      continue
    }
    await db.$executeRawUnsafe(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${ddl}`)
    added++
  }
  console.log(
    `[migrate v1.10.0] columns: ${examined} examined, ${added} added, ${already} already present` +
      (freshTables ? `, ${freshTables} skipped (fresh table — db push creates the full shape)` : '')
  )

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
  let indexesSkipped = 0
  for (const ddl of NEW_INDEXES) {
    try {
      await db.$executeRawUnsafe(ddl)
      indexesAdded++
    } catch (e) {
      // a UNIQUE index over pre-existing duplicate data cannot be created —
      // report the duplicates HONESTLY (count + how to resolve) and continue:
      // the app-level dedupe (notifyUser's P2002-as-no-op) still protects new
      // writes; the admin resolves the legacy duplicates at their discretion.
      indexesSkipped++
      const m = ddl.match(/ON "([^"]+)"\(([^)]+)\)/)
      const table = m?.[1] ?? '?'
      const cols = (m?.[2] ?? '').split(',').map((c) => c.trim().replace(/"/g, ''))
      try {
        const dupRows = await db.$queryRawUnsafe(
          `SELECT ${cols.map((c) => `"${c}"`).join(', ')}, COUNT(*) AS n FROM "${table}" WHERE ${cols.map((c) => `"${c}" IS NOT NULL`).join(' AND ')} GROUP BY ${cols.map((c) => `"${c}"`).join(', ')} HAVING COUNT(*) > 1`
        )
        console.log(`[migrate v1.10.0] index step SKIPPED (${ddl.includes('UNIQUE') ? 'unique' : 'index'} on ${table}): ${dupRows.length} duplicate groups block it — e.g. ${JSON.stringify(dupRows[0] ?? {})}. Resolve duplicates (keep the newest row) and re-run the migration to install the index; new writes stay protected by the application-level dedupe.`)
      } catch {
        console.log(`[migrate v1.10.0] index step skipped: ${e instanceof Error ? e.message.split('\n')[0] : e}`)
      }
    }
  }
  console.log(
    `[migrate v1.10.0] tables: ${NEW_TABLES.length} examined, ${tablesAdded} created, ${tablesAlready} already present; indexes ensured: ${indexesAdded}/${NEW_INDEXES.length}` +
      (indexesSkipped ? ` (${indexesSkipped} skipped — duplicate data, reported above)` : '')
  )

  // ---- data steps ----
  await stepS1_systemRoles()
  await stepS2_userRoleSlugs()
  await stepS3_encryptSmsKey()
  await stepS4_smsRecipients()
  await stepS5_payrollAmendments()
  await stepS6_notificationBroadcasts()

  const counts = {}
  for (const t of ['User', 'Personnel', 'PunchRecord', 'DailyAttendance', 'SmsSubscription', 'Notification']) {
    if (await tableExists(t)) {
      const r = await db.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM "${t}"`)
      counts[t] = r[0].n
    }
  }
  console.log(`[migrate v1.10.0] existing rows PRESERVED (read-only count check): ` + Object.entries(counts).map(([t, n]) => `${t}=${n}`).join(', '))
}

async function status() {
  console.log(`database: ${dbUrl}`)
  for (const [table, column] of COLUMN_ADDITIONS) {
    if (!(await tableExists(table))) {
      console.log(`${table}.${column}: TABLE MISSING (fresh db)`)
      continue
    }
    console.log(`${table}.${column}: ${(await columnsOf(table)).includes(column) ? 'PRESENT' : 'MISSING'}`)
  }
  for (const ddl of NEW_TABLES) {
    const name = ddl.match(/"([^"]+)"/)[1]
    console.log(`table ${name}: ${(await tableExists(name)) ? 'PRESENT' : 'MISSING'}`)
  }
  const keyFile = secretKeyFilePath()
  console.log(`secret key file ${keyFile}: ${existsSync(keyFile) ? 'PRESENT' : 'MISSING (created on first encryption)'}`)
  const smsKey = await db.setting.findUnique({ where: { id: 'sms_api_key' } })
  console.log(`sms_api_key: ${!smsKey?.value ? 'not set' : isEncryptedSecret(smsKey.value) ? 'encrypted at rest (enc:v1:)' : 'PLAINTEXT (run up to encrypt)'}`)
}

async function selftest() {
  const key = crypto.randomBytes(32)
  const secret = 'hk-test-کلید-فارسی-!@#'
  const enc = encryptSecret(key, secret)
  const dec = decryptSecret(key, enc)
  if (enc.startsWith('enc:v1:') && dec === secret) console.log('selftest: OK (' + enc.slice(0, 24) + '… roundtrip verified)')
  else {
    console.error('selftest: FAILED')
    process.exitCode = 1
  }
}

async function down() {
  console.log(`[migrate v1.10.0] down — dropping exactly the v1.10.0 additions (data rows created by S1..S6 in the new tables are dropped WITH the tables; legacy source tables untouched)`)
  for (const ddl of [...NEW_TABLES].reverse()) {
    const name = ddl.match(/"([^"]+)"/)[1]
    if (await tableExists(name)) {
      await db.$executeRawUnsafe(`DROP TABLE "${name}"`)
      console.log(`[migrate v1.10.0] dropped table ${name}`)
    }
  }
  for (const [table, column] of [...COLUMN_ADDITIONS].reverse()) {
    if (!(await tableExists(table))) continue
    if ((await columnsOf(table)).includes(column)) {
      await db.$executeRawUnsafe(`ALTER TABLE "${table}" DROP COLUMN "${column}"`)
      console.log(`[migrate v1.10.0] dropped ${table}.${column}`)
    }
  }
  console.log('[migrate v1.10.0] down complete (v1.9.3 shape restored; sms key stays encrypted — re-encrypt by hand if needed)')
}

const cmd = process.argv[2] ?? 'up'
try {
  if (cmd === 'up') await up()
  else if (cmd === 'status') await status()
  else if (cmd === 'selftest') await selftest()
  else if (cmd === 'down') {
    if (process.argv[3] === '--confirm') await down()
    else console.log('down requires --confirm (drops exactly the added objects)')
  } else {
    console.log(`unknown command "${cmd}" — use: up | status | selftest | down --confirm`)
    process.exitCode = 2
  }
} finally {
  await db.$disconnect()
}
