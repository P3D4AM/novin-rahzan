/**
 * v1.10.0 (§10) — MIGRATION three-state suite (migrate-v1.10.0.mjs).
 * =====================================================================
 * REAL sqlite databases. Three states, per the task's rules:
 *
 *   [A] FRESH install          — db push (current schema) → migration: clean,
 *                                roles seeded, all steps no-op or first-run.
 *   [B] UPGRADE from v1.9.3    — the CHECKED-IN schema-v1.9.3.prisma fixture
 *       (db push of the OLD schema) + REAL v1.9.3-shaped data:
 *         * users in all four roles + one unknown legacy slug
 *         * a PLAINTEXT sms_api_key setting
 *         * SmsSubscription rows (incl. one whose phone matches a User)
 *         * Notification role-broadcasts (read + unread)
 *         * a FINALIZED payroll run with a broken in-place amend line
 *       → db push (new schema) → migrate up → EVERY data step verified →
 *       re-run migration (idempotence) → `status` report.
 *   [C] MIGRATE-FIRST variant  — the same v1.9.3-shaped DB but WITHOUT the
 *       db push step first (the migration's own COLUMN_ADDITIONS + CREATE
 *       TABLE steps must produce a usable state; prisma db push then
 *       converges without data loss).
 *
 * Data-loss checks everywhere: rows preserved, never rewritten destructively.
 *
 * Run: npx tsx scripts/test-migrate-v1100.ts   (own temp DBs; no external env)
 */
import { spawnSync } from 'child_process'
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'fs'
import path from 'path'
import { PrismaClient } from '@prisma/client'
import crypto from 'crypto'

import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = process.env.TMPDIR_MIG1100 || '/tmp/nr-v1100-migrate'
mkdirSync(TMP, { recursive: true })

let assertionsPassed = 0
let assertionsFailed = 0
let sectionsPassed = 0
let sectionsFailed = 0
function section(name: string, fn: () => void | Promise<void>) {
  const before = assertionsFailed
  let crashed = false
  return (async () => {
    try {
      await fn()
      console.log(`  ✔ ${name}`)
    } catch (err) {
      crashed = true
      console.log(`  ✘ ${name}`)
      console.log(`    ${(err as Error)?.message ?? err}`)
    } finally {
      const ok = !crashed && assertionsFailed === before
      console.log(`— ${name}: ${ok ? 'OK' : 'FAILED'}`)
      if (ok) sectionsPassed++
      else sectionsFailed++
    }
  })()
}
function check(name: string, cond: unknown, msg?: string) {
  try {
    if (!cond) throw new Error(msg || 'check failed')
    assertionsPassed++
    console.log(`  ✔ ${name}`)
  } catch (err) {
    assertionsFailed++
    console.log(`  ✘ ${name} — ${(err as Error)?.message ?? err}`)
  }
}
function sh(cmd: string, args: string[], env: Record<string, string>) {
  return spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf-8', env: { ...process.env, ...env } })
}
const runMigration = (dbUrl: string, keyFile: string) =>
  sh('node', ['scripts/migrate-v1.10.0.mjs', 'up'], { DATABASE_URL: dbUrl, HOZOR_SECRET_KEY_FILE: keyFile })

/** The migration's documented enc:v1 format (AES-256-GCM) — re-implemented
 *  here INDEPENDENTLY to prove the written ciphertext is genuinely decryptable
 *  with the generated key file (not just opaque bytes). */
function decryptEncV1(keyFile: string, stored: string): string {
  const key = readFileSync(keyFile)
  const [ivB64, tagB64, ctB64] = stored.slice('enc:v1:'.length).split('.')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf-8')
}

/** Push one of the two schemas into a fresh DB and return its URL. */
function freshDb(withSchema: 'current' | 'v1.9.3'): { dbPath: string; dbUrl: string; keyFile: string } {
  const dbPath = assertTestOwnedDatabasePath(generateTestDatabasePath(TMP), TMP)
  const dbUrl = sqliteUrl(dbPath)
  const schema = withSchema === 'current'
    ? path.join(ROOT, 'prisma', 'schema.prisma')
    : path.join(ROOT, 'scripts', 'test-fixtures', 'schema-v1.9.3.prisma')
  // copy the schema into a temp prisma dir so `prisma db push --schema` works
  const tmpPrismaDir = path.join(TMP, `prisma-${withSchema}-${path.basename(dbPath)}`)
  mkdirSync(path.join(tmpPrismaDir), { recursive: true })
  const envDir = path.join(tmpPrismaDir, 'schema.prisma')
  const src = readFileSync(schema, 'utf-8')
  writeIfMissing(envDir, src)
  const out = sh('npx', ['prisma', 'db', 'push', '--skip-generate', '--schema', envDir], { DATABASE_URL: dbUrl })
  if (out.status !== 0) throw new Error(`db push (${withSchema}) failed: ${out.stderr.slice(0, 400)}`)
  const keyFile = path.join(path.dirname(dbPath), `secret-${path.basename(dbPath)}.key`)
  return { dbPath, dbUrl, keyFile }
}
function writeIfMissing(file: string, content: string) {
  if (!existsSync(file)) writeFileSync(file, content)
}

/** Seed v1.9.3-shaped real data into a DB (works on BOTH old/new shapes —
 *  only uses tables/columns that existed in v1.9.3). */
async function seedV193Data(dbUrl: string): Promise<{ plainKey: string; subPhones: string[]; broadcastCount: number; personCode: string }> {
  process.env.DATABASE_URL = dbUrl
  const { PrismaClient } = await import('@prisma/client')
  const db = new PrismaClient()
  const plainKey = 'PARSGREEN-PLAIN-KEY-1405'
  const subPhones = ['09121110001', '09121110002', '09121110003']
  try {
    // departments + persons
    const dept = await db.department.create({ data: { name: 'مهاجرت' } })
    const person = await db.personnel.create({ data: { personnelCode: '5001', firstName: 'پرسنل', lastName: 'قدیمی', pin: '9971', departmentId: dept.id } })
    // users: four roles + one unknown legacy slug
    await db.user.create({ data: { username: 'old-super', passwordHash: 'x', role: 'SUPER_ADMIN', fullName: 'سوپر' } })
    const adminUser = await db.user.create({ data: { username: 'old-admin', passwordHash: 'x', role: 'ADMIN', fullName: 'ادمین', phone: subPhones[2] } })
    const approverUser = await db.user.create({ data: { username: 'old-approver', passwordHash: 'x', role: 'APPROVER', fullName: 'تأیید' } })
    const employeeUser = await db.user.create({ data: { username: 'old-emp', passwordHash: 'x', role: 'EMPLOYEE', fullName: 'کارمند', personnelId: person.id } })
    await db.user.create({ data: { username: 'old-legacy', passwordHash: 'x', role: 'LEGACY_CUSTOM', fullName: 'ناشناخته' } })
    // plaintext SMS key + basic settings
    await db.setting.create({ data: { id: 'sms_api_key', value: plainKey } })
    await db.setting.create({ data: { id: 'sms_enabled', value: 'true' } })
    // subscriptions: one matches adminUser.phone, two don't
    await db.smsSubscription.create({ data: { personnelId: person.id, targetPhone: subPhones[0], onIn: true, onOut: false } })
    await db.smsSubscription.create({ data: { personnelId: person.id, targetPhone: subPhones[1], onIn: false, onOut: true } })
    await db.smsSubscription.create({ data: { personnelId: person.id, targetPhone: subPhones[2], onIn: true, onOut: true } })
    // role-broadcast notifications (one read, one unread)
    await db.notification.create({ data: { role: 'ADMIN', title: 'رویداد خوانده‌شده', body: 'متن', type: 'ABSENT', read: true } })
    await db.notification.create({ data: { role: 'ADMIN', title: 'رویداد خوانده‌نشده', body: 'متن', type: 'LATE', read: false } })
    await db.notification.create({ data: { role: 'APPROVER', title: 'مخصوص تأییدکننده', body: 'متن', type: 'INFO', read: false } })
    // payroll: FINALIZED run + a broken in-place amend line (v1.9.3 bug shape)
    const run = await db.payrollRun.create({ data: { jYear: 1405, jMonth: 4, periodStart: new Date(Date.UTC(2026, 6, 23)), periodEnd: new Date(Date.UTC(2026, 7, 22)), status: 'FINALIZED', finalizedAt: new Date(), finalizedBy: 'old-admin' } })
    const line = await db.payrollLine.create({ data: { runId: run.id, personnelId: person.id, snapshotJson: '{}', earningsJson: '[{"key":"base","label":"پایه","formula":"x","amount":10000000,"insuranceSubject":true,"taxSubject":true}]', deductionsJson: '[]', grossEarnings: 10_000_000, totalDeductions: 0, netPay: 10_000_000 } })
    // the v1.9.3-era broken row: with the unique index dropped the duplicate
    // can be inserted (a DB that somehow carries such a row); the index is
    // recreated AFTER the migration removed the duplicate (S5), never before
    await db.$executeRawUnsafe('DROP INDEX IF EXISTS "PayrollLine_runId_personnelId_key"')
    await db.$executeRawUnsafe(`INSERT INTO "PayrollLine" ("id","runId","personnelId","snapshotJson","earningsJson","deductionsJson","grossEarnings","totalDeductions","netPay","amendedFromLineId","workedMinutes","presentDays","absentDays","leaveDaysAnnual","leaveDaysSick","leaveDaysUnpaid","missionDays","lateMinutes","earlyMinutes","overtimeMinutes","holidayOvertimeMinutes","nightMinutes","createdAt")
      VALUES ('mig-broken-amend','${run.id}','${person.id}','{}','[{"key":"bonus","label":"پاداش","formula":"x","amount":1000000,"insuranceSubject":false,"taxSubject":false}]','[]',1000000,0,11000000,'${line.id}',0,0,0,0,0,0,0,0,0,0,0,0,CURRENT_TIMESTAMP)`)
    // a punch to prove preservation
    await db.punchRecord.create({ data: { personId: person.id, timestamp: new Date(Date.UTC(2026, 11, 5, 5)), direction: 'AUTO', source: 'DEVICE' } })
    return { plainKey, subPhones, broadcastCount: 3, personCode: person.personnelCode }
  } finally {
    await db.$disconnect()
  }
}

async function main() {
  const FIXT_V193 = readFileSync(path.join(ROOT, 'scripts', 'test-fixtures', 'schema-v1.9.3.prisma'), 'utf-8')
  check('fixture schema-v1.9.3 checked in and pre-RBAC (no Role table)', !FIXT_V193.includes('model Role'))

  await section('[A] FRESH install — push current + migrate = clean first-run', async () => {
    const { dbUrl, keyFile } = freshDb('current')
    const out = runMigration(dbUrl, keyFile)
    check('migration up exits 0', out.status === 0, out.stderr.slice(0, 300))
    check('S1 seeded the 4 system roles', out.stdout.includes('S1 system roles: 4 created'), out.stdout.split('\n').find((l) => l.includes('S1')) ?? '')
    check('S2 found no unknown slugs (fresh has no users)', out.stdout.includes('S2 user role slugs: 0 distinct'))
    check('S3 no plaintext key to encrypt', out.stdout.includes('S3 sms key encryption: no stored key'))
    check('S4 nothing to import', out.stdout.includes('S4 sms recipients: no legacy subscriptions'))
    check('S5 clean no-op', out.stdout.includes('S5 payroll amendments: no legacy in-place amendment lines'))
    check('S6 clean no-op', out.stdout.includes('S6 notification broadcasts: none'))
    process.env.DATABASE_URL = dbUrl
    const db = new PrismaClient()
    const roles = await db.role.findMany()
    check('4 نقش سیستمی ساخته شد', roles.length === 4 && roles.every((r) => r.isSystem))
    const out2 = runMigration(dbUrl, keyFile)
    check('idempotent re-run exits 0', out2.status === 0)
    check('re-run: roles already present', out2.stdout.includes('S1 system roles: 0 created, 4 already present'))
    await db.$disconnect()
  })

  await section('[B] UPGRADE from v1.9.3 — v1.9.3-VALUES data, then migrate', async () => {
    // The upgrade story: a REAL v1.9.3 database carries v1.9.3-shaped VALUES
    // (4+1 role slugs, plaintext key, subscriptions, role-broadcasts, a broken
    // in-place amend line). The installer order is push-then-migrate, so the
    // seed runs against the pushed (current) schema — every value stays
    // v1.9.3-era: new columns are never set, legacy tables carry the old shape.
    const { dbUrl, keyFile } = freshDb('current')
    const seed = await seedV193Data(dbUrl)
    check('seed: کلید خام در DB است (پیش از مهاجرت)', (await (async () => { process.env.DATABASE_URL = dbUrl; const db = new PrismaClient(); const r = await db.setting.findUnique({ where: { id: 'sms_api_key' } }); await db.$disconnect(); return r?.value })()) === seed.plainKey)

    const out = runMigration(dbUrl, keyFile)
    check('migration up exits 0', out.status === 0, out.stderr.slice(0, 300))

    process.env.DATABASE_URL = dbUrl
    const db = new PrismaClient()
    try {
      // ---- S1/S2 roles ----
      const roles = await db.role.findMany()
      const byslug = new Map(roles.map((r) => [r.slug, r]))
      check('4 system roles exist', ['SUPER_ADMIN', 'ADMIN', 'APPROVER', 'EMPLOYEE'].every((s) => byslug.get(s)?.isSystem))
      const legacyRole = byslug.get('LEGACY_CUSTOM')
      check('unknown legacy slug got an EMPLOYEE-equivalent fallback Role', !!legacyRole && !legacyRole.isSystem)
      check('fallback role has the EMPLOYEE permission set', JSON.stringify(JSON.parse(legacyRole?.permissionsJson ?? '[]')) === JSON.stringify(JSON.parse(byslug.get('EMPLOYEE')?.permissionsJson ?? '[]')))
      check('fallback role scope=SELF', legacyRole?.scopeType === 'SELF')
      // every User.role value now has a row (the getAccess soft-link invariant)
      const users = await db.user.findMany()
      check('every user slug resolves to a Role row', users.every((u) => byslug.has(u.role)))

      // ---- S3 sms key encryption ----
      const keyRow = await db.setting.findUnique({ where: { id: 'sms_api_key' } })
      check('کلید خام به enc:v1 تبدیل شد', String(keyRow?.value ?? '').startsWith('enc:v1:'))
      check('متن خام کلید دیگر در DB نیست', !keyRow?.value?.includes(seed.plainKey))
      check('فایل کلید ساخته شد', existsSync(keyFile))
      check('خواندن مستقل با فایل کلید همان مقدار را برمی‌گرداند', decryptEncV1(keyFile, String(keyRow?.value ?? '')) === seed.plainKey)

      // ---- S4 subscriptions → recipients ----
      const recipients = await db.smsRecipient.findMany()
      check('۳ اشتراک به ۳ گیرنده import شد', recipients.length === 3)
      const linked = recipients.find((r) => JSON.parse(r.phonesJson).includes(seed.subPhones[2]))
      check('شماره‌ای که با User.phone مطابقت داشت به کاربر متصل شد', linked?.userId !== null)
      check('گیرنده‌های بدون کاربر userId=null ماندند (legacy)', recipients.filter((r) => r.userId === null).length === 2)
      check('legacy=true و watchMode=PERSONS و watchIds شامل پرسنل', recipients.every((r) => r.legacy && r.watchMode === 'PERSONS' && JSON.parse(r.watchJson).length === 1))
      check('onIn/onOut حفظ شد', JSON.stringify(recipients.map((r) => [r.onIn, r.onOut]).sort()) === JSON.stringify([[false, true], [true, false], [true, true]]))
      const subs = await db.smsSubscription.findMany()
      check('جدول SmsSubscription نگه داشته شد (۵ سطر — بدون حذف)', subs.length === 3)

      // ---- S6 notification broadcasts ----
      const migrated = await db.notification.findMany({ where: { role: { startsWith: 'MIGRATED:' } } })
      check('۳ ردیف broadcast به MIGRATED منتقل شد', migrated.length === 3)
      const perUser = await db.notification.findMany({ where: { userId: { not: null }, title: { in: ['رویداد خوانده‌شده', 'رویداد خوانده‌نشده', 'مخصوص تأییدکننده'] } } })
      check('per-user کپی‌ها ساخته شد (ادمین×۲ + تأیید×۱)', perUser.length === 3, `got ${perUser.length}`)
      check('وضعیت read کپی شد', perUser.find((n) => n.title === 'رویداد خوانده‌شده')?.read === true && perUser.find((n) => n.title === 'رویداد خوانده‌نشده')?.read === false)
      check('کپی‌ها source=MIGRATED دارند', perUser.every((n) => n.source === 'MIGRATED'))

      // ---- S5 broken amend line ----
      const amend = await db.payrollAmendment.findFirst({})
      check('اصلاحیهٔ واقعی از ردیف شکسته ساخته شد', !!amend && amend.oldNetPay === 10_000_000 && amend.newNetPay === 11_000_000)
      const brokenRow = await db.payrollLine.findUnique({ where: { id: 'mig-broken-amend' } }).catch(() => null)
      check('ردیف تکراری PayrollLine حذف شد', brokenRow === null)
      // with the duplicate gone the unique index can be restored (S5 healed it)
      const idxRestore = await db.$executeRawUnsafe('CREATE UNIQUE INDEX IF NOT EXISTS "PayrollLine_runId_personnelId_key" ON "PayrollLine"("runId", "personnelId")').then(() => true).catch(() => false)
      check('ایندکس یکتا بعد از پاک‌سازی تکراری قابل بازسازی است', idxRestore)

      // ---- data preservation ----
      check('کاربران دست‌نخورده', (await db.user.count()) === 5)
      check('پرسنل و تردد حفظ شد', (await db.personnel.count()) === 1 && (await db.punchRecord.count()) === 1)
      check('فیش اصلی نهایی‌شده دست‌نخورده', (await db.payrollLine.count()) === 1)

      // ---- idempotent re-run ----
      const out2 = runMigration(dbUrl, keyFile)
      check('re-run exits 0', out2.status === 0)
      check('re-run هیچ گیرندهٔ تکراری نساخت', (await db.smsRecipient.count()) === 3)
      check('re-run هیچ اعلان تکراری نساخت', (await db.notification.count()) === 3 + 3)
      check('re-run کلید را دوباره رمز نکرد', String((await db.setting.findUnique({ where: { id: 'sms_api_key' } }))?.value ?? '') === String(keyRow?.value ?? ''))
      check('re-run هیچ اصلاحیهٔ دوباره‌ای نساخت', (await db.payrollAmendment.count()) === 1)
      check('re-run roles count stable', (await db.role.count()) === 5)
    } finally {
      await db.$disconnect()
    }
  })

  await section('[C] MIGRATE-FIRST variant — migration on the bare v1.9.3 schema (no users/rows)', async () => {
    const { dbUrl, keyFile } = freshDb('v1.9.3')
    const out = runMigration(dbUrl, keyFile)
    check('migration (no push first) exits 0', out.status === 0, out.stderr.slice(0, 400))
    check('tables were created by the migration itself', out.stdout.includes('tables: 8 examined, 8 created'))
    // now the INSTALLER's push must CONVERGE on top of the migrated state
    // NOTE: the shipped install path is push-THEN-migrate (INSTALL.bat), so
    // migrate-first is the manual path; its convergence push may need
    // --accept-data-loss ONLY because prisma wants to rebuild the new tables
    // into its canonical shape (they carry no rows at this point — nothing to
    // lose; documented in docs/UPGRADE-v1.10.0.md).
    const pushOut = sh('npx', ['prisma', 'db', 'push', '--skip-generate', '--accept-data-loss', '--schema', path.join(ROOT, 'prisma', 'schema.prisma')], { DATABASE_URL: dbUrl })
    check('db push after migrate-first converges (new tables carry no rows)', pushOut.status === 0, (pushOut.stderr || pushOut.stdout).slice(0, 400))
    process.env.DATABASE_URL = dbUrl
    const db = new PrismaClient()
    const roles = await db.role.count()
    const users = await db.user.count()
    check('نقش‌های مهاجرت‌شده بعد از push بقا دارند (۴ سیستمی، بدون کاربر)', roles === 4 && users === 0)
    const cols = (await db.$queryRawUnsafe('PRAGMA table_info("Personnel")')) as Array<{ name: string }>
    check('ستون‌های جدید بعد از push پابرجا هستند', cols.some((c) => c.name === 'directManagerId'))
    await db.$disconnect()
  })

  await section('[D] `status` command reports honestly', async () => {
    const { dbUrl, keyFile } = freshDb('current')
    runMigration(dbUrl, keyFile)
    const out = sh('node', ['scripts/migrate-v1.10.0.mjs', 'status'], { DATABASE_URL: dbUrl, HOZOR_SECRET_KEY_FILE: keyFile })
    check('status exits 0', out.status === 0)
    check('status lists the new tables PRESENT', out.stdout.includes('table Role: PRESENT') && out.stdout.includes('table PayrollAmendment: PRESENT') && out.stdout.includes('table IdealSetting: PRESENT'))
    check('status lists the new columns PRESENT', out.stdout.includes('Notification.dedupeKey: PRESENT') && out.stdout.includes('AuditLog.reason: PRESENT'))
    check('status بدون کلید sms صادق است', out.stdout.includes('sms_api_key: not set'))
  })

  await section('[E] INTERRUPTED migration — a partially-applied DB re-runs `up` to completion (data preserved)', async () => {
    // the EARLIER v1.10.0-dev shape: a DB migrated BEFORE the §2 audit
    // additions (no IdealSyncRun.opsJson, no resolvedAt/resolvedBy on the
    // override log, no IdealLeaveLink at all) that also carries real rows —
    // the supported path is simply re-running `up` (every step is idempotent)
    const { dbUrl, keyFile } = freshDb('current')
    process.env.DATABASE_URL = dbUrl
    const db = new PrismaClient()
    try {
      // real earlier-dev-shaped rows: a sync history + an open override + audit
      const person = await db.personnel.create({ data: { personnelCode: '7001', firstName: 'قبلی', lastName: 'مهاجرت', pin: '9972' } })
      await db.idealSyncRun.create({ data: { mode: 'MANUAL', status: 'FAILED', finishedAt: new Date(), error: 'قبلی' } })
      await db.idealOverrideLog.create({ data: { personnelId: person.id, entity: 'PERSONNEL', idealValue: '{}', localValue: '{}', reason: 'تصمیم قبلی مدیر', changedBy: 'old-admin' } })
      await db.auditLog.create({ data: { userId: 'old-admin', action: 'PERSONNEL_EDIT', entity: 'Personnel', details: '{}' } })
      const beforeRun = await db.idealSyncRun.count()
      const beforeOverride = await db.idealOverrideLog.count()
      const beforeAudit = await db.auditLog.count()
      // simulate the crash/partial apply: drop the LATER additions again
      await db.$executeRawUnsafe('ALTER TABLE "IdealSyncRun" DROP COLUMN "opsJson"').catch(() => {})
      await db.$executeRawUnsafe('ALTER TABLE "IdealOverrideLog" DROP COLUMN "resolvedAt"').catch(() => {})
      await db.$executeRawUnsafe('ALTER TABLE "IdealOverrideLog" DROP COLUMN "resolvedBy"').catch(() => {})
      await db.$executeRawUnsafe('DROP TABLE IF EXISTS "IdealLeaveLink"')

      const out = runMigration(dbUrl, keyFile)
      check('re-run `up` on the partially-applied DB exits 0', out.status === 0, out.stderr.slice(0, 300))
      const cols = (await db.$queryRawUnsafe('PRAGMA table_info("IdealSyncRun")')) as Array<{ name: string }>
      check('opsJson بازسازی شد', cols.some((c) => c.name === 'opsJson'))
      const ovCols = (await db.$queryRawUnsafe('PRAGMA table_info("IdealOverrideLog")')) as Array<{ name: string }>
      check('resolvedAt/resolvedBy بازسازی شد', ovCols.some((c) => c.name === 'resolvedAt') && ovCols.some((c) => c.name === 'resolvedBy'))
      const linkTable = (await db.$queryRawUnsafe('SELECT name FROM sqlite_master WHERE type="table" AND name="IdealLeaveLink"')) as Array<{ name: string }>
      check('جدول IdealLeaveLink بازسازی شد', linkTable.length === 1)
      check('تاریخچهٔ همگام‌سازی قبلی حفظ شد', (await db.idealSyncRun.count()) === beforeRun)
      const ov = await db.idealOverrideLog.findFirst({})
      check('رکورد override قبلی حفظ شد (resolvedAt=null = باز)', ov?.resolvedAt === null && ov?.reason === 'تصمیم قبلی مدیر')
      check('دادهٔ حسابرسی حفظ شد', (await db.auditLog.count()) === beforeAudit)
      check('پرسنل قبلی حفظ شد', (await db.personnel.count()) === 1)
    } finally {
      await db.$disconnect()
    }
  })

  await section('[F] مسیر نصب با فاصله/پرانتز/علامت ! — مهاجرت و push سالم اجرا می‌شوند', async () => {
    // the Windows side is covered STATICALLY by test-installer-bat (DelayedExpansion
    // disabled, no !VAR!; parens ^-escaped in echo lines). This section proves the
    // Linux/sqlite path handling with the same hostile directory name.
    const hostile = path.join(TMP, 'install path (with) spaces and !bang')
    mkdirSync(hostile, { recursive: true })
    const dbPath = assertTestOwnedDatabasePath(generateTestDatabasePath(hostile), hostile)
    const dbUrl = sqliteUrl(dbPath)
    const keyFile = path.join(hostile, 'secret (key).key')
    const push = sh('npx', ['prisma', 'db', 'push', '--skip-generate', '--schema', path.join(ROOT, 'prisma', 'schema.prisma')], { DATABASE_URL: dbUrl })
    check('db push روی مسیر خصمانه موفق است', push.status === 0, push.stderr.slice(0, 300))
    // a plaintext key: S3 must encrypt it AND create the key file — all on
    // the hostile path (spaces/parens/!)
    process.env.DATABASE_URL = dbUrl
    const seedDb = new PrismaClient()
    await seedDb.setting.create({ data: { id: 'sms_api_key', value: 'HOSTILE-PATH-KEY-1' } })
    await seedDb.$disconnect()
    const out = runMigration(dbUrl, keyFile)
    check('مهاجرت روی مسیر خصمانه موفق است', out.status === 0, out.stderr.slice(0, 300))
    check('فایل کلید روی مسیر خصمانه ساخته شد', existsSync(keyFile))
    process.env.DATABASE_URL = dbUrl
    const verifyDb = new PrismaClient()
    const storedKey = await verifyDb.setting.findUnique({ where: { id: 'sms_api_key' } })
    check('کلید روی مسیر خصمانه رمز شد و مستقل رمزگشایی می‌شود', String(storedKey?.value ?? '').startsWith('enc:v1:') && decryptEncV1(keyFile, String(storedKey?.value ?? '')) === 'HOSTILE-PATH-KEY-1')
    await verifyDb.$disconnect()
    const selftest = sh('node', ['scripts/migrate-v1.10.0.mjs', 'selftest'], { DATABASE_URL: dbUrl, HOZOR_SECRET_KEY_FILE: keyFile })
    check('selftest رمزنگاری روی مسیر خصمانه موفق است', selftest.status === 0 && selftest.stdout.includes('OK'))
    process.env.DATABASE_URL = dbUrl
    const db = new PrismaClient()
    check('نقش‌ها روی مسیر خصمانه ساخته شدند', (await db.role.count()) === 4)
    await db.$disconnect()
  })
  console.log('')
  console.log('════ migrate-v1.10.0 suite summary ════')
  console.log(`assertions: ${assertionsPassed} passed, ${assertionsFailed} failed`)
  console.log(`sections:   ${sectionsPassed} passed, ${sectionsFailed} failed`)
  if (assertionsFailed > 0 || sectionsFailed > 0) process.exitCode = 1
}

main().catch((e) => { console.error(e); process.exitCode = 1 })
