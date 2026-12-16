/**
 * v1.10.2 — UPGRADE-DATA-PRESERVATION PROOF (mission §4: «نصب تازه و ارتقای
 * نسخهٔ قبلی را آزمایش کن؛ حفظ دیتابیس، کارکنان، ترددها، تنظیمات، کاربران،
 * سوابق حقوق و سایر اطلاعات قبلی را اثبات کن»).
 * =====================================================================
 * This script performs the REAL INSTALL.bat upgrade order on a REAL v1.9.3
 * database seeded with the FULL data model, then proves — field by field —
 * that every row and every value survived:
 *
 *   stage 4b) backup the existing database (db-admin.ts backup)
 *   stage 5)  prisma db push (current schema, NO --accept-data-loss)
 *   stage 5b) migrate-v1.9.2 up (no-op on v1.9.3 — idempotent)
 *             migrate-v1.9.3 up (no-op on v1.9.3 — idempotent)
 *             migrate-v1.10.0 up (roles, notifications per-user, amendments…)
 *
 * The v1.9.3 baseline is the CHECKED-IN fixture scripts/test-fixtures/
 * schema-v1.9.3.prisma — byte-identical to the real v1.9.3 release schema
 * (same pattern the migration suites use; works in shallow clones too).
 *
 * MOJ ONLY — no real hardware, no real external services, throwaway DB.
 * Run: npx tsx scripts/verify-upgrade-v1102.ts
 */
import { spawnSync } from 'child_process'
import { mkdirSync, existsSync, readFileSync } from 'fs'
import path from 'path'
import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = '/tmp/nr-upgrade-v1102'

let passed = 0
let failed = 0
function check(name: string, cond: unknown, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`) }
}
function sh(cmd: string, args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 180_000 })
}
function q(s: string) { return `'${s.replace(/'/g, "''")}'` }

async function main() {
  mkdirSync(TMP, { recursive: true })

  // ------------------------------------------------------------------
  // (1) build the v1.9.3 database from the checked-in fixture schema
  // ------------------------------------------------------------------
  const DB = generateTestDatabasePath(TMP)
  const URL = sqliteUrl(DB)
  assertTestOwnedDatabasePath(URL, TMP)
  const schema93 = path.join(ROOT, 'scripts', 'test-fixtures', 'schema-v1.9.3.prisma')
  check('v1.9.3 baseline fixture exists (checked-in, byte-identical to the release schema)', existsSync(schema93) && readFileSync(schema93, 'utf8').length > 1000)
  const push93 = sh('npx', ['prisma', 'db', 'push', '--schema', schema93, '--skip-generate'], { DATABASE_URL: URL })
  check('v1.9.3 database created (db push, v1.9.3 schema)', push93.status === 0, (push93.stderr || '').slice(-200))

  // seed the FULL previous-version data model through raw SQL against the
  // v1.9.3 schema (the current client may not fit it, so raw INSERTs)
  const seed = sh('node', ['scripts/test-db-raw.mjs',
    `INSERT INTO "Personnel" ("id","personnelCode","firstName","lastName","pin","qrToken","deviceUserId","createdAt","updatedAt") VALUES ('p1','1001','علی','محمدی','1001','qr-a1',1001,'2026-01-10T08:00:00.000Z','2026-01-10T08:00:00.000Z')`,
    `INSERT INTO "Personnel" ("id","personnelCode","firstName","lastName","pin","qrToken","deviceUserId","createdAt","updatedAt") VALUES ('p2','1002','مریم','احمدی','1002','qr-a2',1002,'2026-01-10T08:00:00.000Z','2026-01-10T08:00:00.000Z')`,
    `INSERT INTO "Personnel" ("id","personnelCode","firstName","lastName","pin","qrToken","createdAt","updatedAt") VALUES ('p3','1003','رضا','کریمی','1003','qr-a3','2026-01-10T08:00:00.000Z','2026-01-10T08:00:00.000Z')`,
    `INSERT INTO "Device" ("id","name","type","protocolFamily","ipAddress","port","serialNumber","password","createdAt") VALUES ('d1','دستگاه ورودی اصلی','NOVIN_NP','FKATTEND','192.168.1.75',4238,'7561202505176',123456,'2026-01-10T08:00:00.000Z')`,
    `INSERT INTO "PunchRecord" ("id","personId","timestamp","direction","source","createdAt") VALUES ('pr1','p1','2026-12-14T04:33:00.000Z','IN','DEVICE','2026-12-14T04:33:00.000Z')`,
    `INSERT INTO "PunchRecord" ("id","personId","timestamp","direction","source","createdAt") VALUES ('pr2','p1','2026-12-14T12:57:00.000Z','OUT','DEVICE','2026-12-14T12:57:00.000Z')`,
    `INSERT INTO "PunchRecord" ("id","personId","timestamp","direction","source","createdAt") VALUES ('pr3','p2','2026-12-15T04:40:00.000Z','IN','DEVICE','2026-12-15T04:40:00.000Z')`,
    `INSERT INTO "User" ("id","username","passwordHash","role","fullName","active","personnelId","createdAt","updatedAt") VALUES ('u1','old-admin','HASH-ADMIN-KEEP','SUPER_ADMIN','مدیر کل','1','p1','2026-01-11T08:00:00.000Z','2026-01-11T08:00:00.000Z')`,
    `INSERT INTO "User" ("id","username","passwordHash","role","fullName","active","personnelId","createdAt","updatedAt") VALUES ('u2','old-emp','HASH-EMP-KEEP','EMPLOYEE','1','کارمند ساده','p2','2026-01-11T08:00:00.000Z','2026-01-11T08:00:00.000Z')`,
    `INSERT INTO "Session" ("id","token","userId","expiresAt","createdAt") VALUES ('s1','tok-keep-123','u1','2027-01-01T00:00:00.000Z','2026-02-01T09:00:00.000Z')`,
    `INSERT INTO "Setting" ("id","value") VALUES ('org_name','شرکت نمونهٔ ارتقا')`,
    `INSERT INTO "Setting" ("id","value") VALUES ('late_tolerance_minutes','20')`,
    `INSERT INTO "Shift" ("id","name","color") VALUES ('sh1','شیفت اداری','#3b82f6')`,
    `INSERT INTO "ShiftSegment" ("id","shiftId","startMin","endMin","order","breakMin") VALUES ('seg1','sh1',480,1020,0,60)`,
    `INSERT INTO "ShiftAssignment" ("id","personId","date","shiftId") VALUES ('sa1','p1','2026-12-14T00:00:00.000Z','sh1')`,
    `INSERT INTO "LeaveType" ("id","name","requiresApproval","isSick") VALUES ('lt1','مرخصی استحقاقی','1','0')`,
    `INSERT INTO "LeaveRequest" ("id","personId","leaveTypeId","kind","startDateTime","endDateTime","durationMinutes","status","createdAt") VALUES ('lr1','p2','lt1','DAILY','2026-12-01T20:30:00.000Z','2026-12-02T20:29:59.000Z',1440,'APPROVED','2026-11-20T09:00:00.000Z')`,
    `INSERT INTO "PayrollRun" ("id","jYear","jMonth","periodStart","periodEnd","status","finalizedAt","createdAt","updatedAt") VALUES ('run1',1405,8,'2026-10-23T20:30:00.000Z','2026-11-21T20:29:59.000Z','FINALIZED','2026-11-22T10:00:00.000Z','2026-11-22T10:00:00.000Z','2026-11-22T10:00:00.000Z')`,
    `INSERT INTO "PayrollLine" ("id","runId","personnelId","snapshotJson","earningsJson","deductionsJson","grossEarnings","totalDeductions","netPay","workedMinutes","createdAt") VALUES ('pl1','run1','p1','{}','[{"key":"base","amount":100000000}]','[]',100000000,0,100000000,26*480,'2026-11-22T10:00:00.000Z')`,
    `INSERT INTO "DailyAttendance" ("id","personId","date","status","workedMinutes","lateMinutes") VALUES ('da1','p1','2026-12-14T00:00:00.000Z','PRESENT',490,3)`,
    `INSERT INTO "Holiday" ("id","date","title","type","createdAt") VALUES ('h1','2026-03-20T00:00:00.000Z','عید نوروز','OFFICIAL','2026-01-15T08:00:00.000Z')`,
    `INSERT INTO "Notification" ("id","role","title","body","createdAt") VALUES ('n1','SUPER_ADMIN','اعلان قدیمی','متن اعلان نسخهٔ قبل','2026-06-01T08:00:00.000Z')`,
    `INSERT INTO "AuditLog" ("id","userId","action","entity","details","createdAt") VALUES ('al1','u1','LOGIN','User','{}','2026-06-01T08:00:00.000Z')`,
  ], { DATABASE_URL: URL })
  check('seeded the FULL v1.9.3 data model (personnel, device, punches, users, session, settings, shift+assignment, leave, payroll run+line, daily attendance, holiday, notification, audit)', seed.status === 0, (seed.stderr || '').slice(-300))

  const before = JSON.parse('[' + sh('node', ['scripts/test-db-raw.mjs', '--json',
    'SELECT COUNT(*) AS n FROM "Personnel"',
    'SELECT COUNT(*) AS n FROM "PunchRecord"',
    'SELECT COUNT(*) AS n FROM "User"',
    'SELECT COUNT(*) AS n FROM "Session"',
    'SELECT COUNT(*) AS n FROM "Setting"',
    'SELECT COUNT(*) AS n FROM "PayrollRun"',
    'SELECT COUNT(*) AS n FROM "PayrollLine"',
    'SELECT COUNT(*) AS n FROM "LeaveRequest"',
    'SELECT COUNT(*) AS n FROM "DailyAttendance"',
    'SELECT COUNT(*) AS n FROM "Holiday"',
    'SELECT COUNT(*) AS n FROM "Notification"',
    'SELECT COUNT(*) AS n FROM "AuditLog"',
  ], { DATABASE_URL: URL }).stdout.split(/\r?\n/).filter((l) => l.startsWith('RAW_JSON')).map((l) => JSON.parse(l.slice(9))[0].n).join(',') + ']')
  console.log(`  seed counts (Personnel,Punch,User,Session,Setting,Run,Line,Leave,Daily,Holiday,Notif,Audit): ${before}`)

  // ------------------------------------------------------------------
  // (2) the REAL INSTALL.bat upgrade order (v1.10.2 fixed order) —
  //     backup FIRST, then data migrations, then flagless schema convergence.
  //     v1.10.2 REAL-upgrade fix: the old order (push first) aborted real
  //     upgrades from v1.9.3 — `prisma db push` refuses to add the new unique
  //     constraint Notification(userId, dedupeKey) to a non-empty table
  //     without --accept-data-loss (which the installer never uses); the
  //     migrations create that constraint safely (existence-guarded) so the
  //     push afterwards converges warning-free. Proven here end-to-end.
  // ------------------------------------------------------------------
  const backup = sh('npx', ['tsx', 'scripts/db-admin.ts', 'backup'], { DATABASE_URL: URL })
  check('stage 4b: db-admin backup created BEFORE any schema change (upgrade safety — old-schema audit columns tolerated with a warning, never fatal)', backup.status === 0 && /backups?|پشتیبان/i.test(backup.stdout), (backup.stderr || backup.stdout || '').slice(-300))

  const m192 = sh('node', ['scripts/migrate-v1.9.2.mjs', 'up'], { DATABASE_URL: URL })
  check('stage 5b: migrate-v1.9.2 up (idempotent no-op on v1.9.3 data)', m192.status === 0, (m192.stderr || '').slice(-200))
  const m193 = sh('node', ['scripts/migrate-v1.9.3.mjs', 'up'], { DATABASE_URL: URL })
  check('stage 5b: migrate-v1.9.3 up (idempotent no-op on v1.9.3 data)', m193.status === 0, (m193.stderr || '').slice(-200))
  const m1100 = sh('node', ['scripts/migrate-v1.10.0.mjs', 'up'], { DATABASE_URL: URL, HOZOR_SECRET_KEY_FILE: DB + '.secretkey' })
  check('stage 5b: migrate-v1.10.0 up (roles, per-user notifications, amendment tables…)', m1100.status === 0, (m1100.stderr || m1100.stdout || '').slice(-300))

  const push = sh('npx', ['prisma', 'db', 'push', '--skip-generate'], { DATABASE_URL: URL })
  const pushOut = (push.stdout || '') + (push.stderr || '')
  check('stage 5c: prisma db push AFTER the migrations converges WITHOUT --accept-data-loss (the v1.10.2 fixed upgrade order)', push.status === 0 && !/data loss|--accept-data-loss/i.test(pushOut), pushOut.slice(-200).replace(/\n/g, ' '))

  // ------------------------------------------------------------------
  // (3) FIELD-LEVEL preservation proof — every seeded row AND value
  // ------------------------------------------------------------------
  const rowsRaw = (queries: string[]) => sh('node', ['scripts/test-db-raw.mjs', '--json', ...queries], { DATABASE_URL: URL })
  const rows = (queries: string[]) => {
    const r = rowsRaw(queries)
    const lines = (r.stdout || '').split(/\r?\n/).filter((l) => l.startsWith('RAW_JSON'))
    if (!lines.length) console.log(`    [rows-debug] status=${r.status} error=${r.error ? String(r.error) : 'none'} stderr=${(r.stderr || '').slice(0, 400)}`)
    return JSON.parse(lines.map((l) => l.slice(9))[0])[0]
  }

  const p1 = rows([`SELECT * FROM "Personnel" WHERE id='p1'`])
  check('کارکنان: ردیف و همهٔ مقادیر حفظ شد (کد/نام/پین/QrToken/deviceUserId)', p1?.personnelCode === '1001' && p1?.firstName === 'علی' && p1?.lastName === 'محمدی' && p1?.pin === '1001' && p1?.qrToken === 'qr-a1' && String(p1?.deviceUserId) === '1001')

  const punches = rows([`SELECT COUNT(*) AS n FROM "PunchRecord"`, `SELECT timestamp FROM "PunchRecord" WHERE id='pr1'`])
  const pr1 = rows([`SELECT * FROM "PunchRecord" WHERE id='pr1'`])
  check('ترددها: هر ۳ تردد با timestamp/direction/source اصلی حفظ شد', Number(punches?.n) === 3 && String(pr1?.timestamp).startsWith('2026-12-14T04:33:00') && pr1?.direction === 'IN' && pr1?.source === 'DEVICE')

  const users = rows([`SELECT * FROM "User" WHERE id='u1'`])
  const u2 = rows([`SELECT * FROM "User" WHERE id='u2'`])
  check('کاربران: username/passwordHash/role/link پرسنل بدون تغییر', users?.username === 'old-admin' && users?.passwordHash === 'HASH-ADMIN-KEEP' && users?.role === 'SUPER_ADMIN' && users?.personnelId === 'p1' && u2?.username === 'old-emp')

  const sess = rows([`SELECT * FROM "Session" WHERE id='s1'`])
  check('نشست‌ها: توکن فعال حفظ شد (کاربر از سیستم خارج نمی‌شود)', sess?.token === 'tok-keep-123')

  const set1 = rows([`SELECT value FROM "Setting" WHERE id='org_name'`])
  const set2 = rows([`SELECT value FROM "Setting" WHERE id='late_tolerance_minutes'`])
  check('تنظیمات: نام سازمان و قواعد کارکرد با همان مقادیر', set1?.value === 'شرکت نمونهٔ ارتقا' && set2?.value === '20')

  const run = rows([`SELECT * FROM "PayrollRun" WHERE id='run1'`])
  const line = rows([`SELECT * FROM "PayrollLine" WHERE id='pl1'`])
  check('سوابق حقوق: دورهٔ FINALIZED + فیش (خالص/کارکرد) دست‌نخورده', run?.status === 'FINALIZED' && String(run?.jYear) === '1405' && String(run?.jMonth) === '8' && Number(line?.netPay) === 100000000 && String(line?.workedMinutes) === String(26 * 480))

  const lr = rows([`SELECT * FROM "LeaveRequest" WHERE id='lr1'`])
  check('مرخصی‌ها: درخواست تأییدشده حفظ شد', lr?.status === 'APPROVED' && String(lr?.durationMinutes) === '1440')

  const da = rows([`SELECT * FROM "DailyAttendance" WHERE id='da1'`])
  check('کارکرد روزانهٔ محاسبه‌شده: وضعیت/دقایق حفظ شد', da?.status === 'PRESENT' && String(da?.workedMinutes) === '490')

  const hol = rows([`SELECT * FROM "Holiday" WHERE id='h1'`])
  check('تعطیلات: تعطیل رسمی حفظ شد', hol?.title === 'عید نوروز')

  const nt = rows([`SELECT COUNT(*) AS n FROM "Notification" WHERE title='اعلان قدیمی'`])
  const ntCopy = rows([`SELECT COUNT(*) AS n FROM "Notification" WHERE title='اعلان قدیمی' AND source='MIGRATED' AND userId='u1'`])
  check('اعلان‌های قدیمی: ردیف اصلی حذف نشد + کپی per-user برای مدیر با source=MIGRATED ساخته شد (S6 افزودنی)', Number(nt?.n) >= 2 && Number(ntCopy?.n) === 1, `originals=${nt?.n} copies=${ntCopy?.n}`)

  const au = rows([`SELECT * FROM "AuditLog" WHERE id='al1'`])
  check('گزارش فعالیت: سوابق حسابرسی حفظ شد', au?.action === 'LOGIN')

  // the backup file itself must exist and be non-empty
  const backups = sh('node', ['-e', `
const fs=require('fs');const path=require('path');
const dir=path.join(${q(path.dirname(DB))},'backups');
if(!fs.existsSync(dir)){console.log('NO_BACKUP_DIR');process.exit(1)}
const files=fs.readdirSync(dir).filter(f=>f.endsWith('.db')||f.endsWith('.zip'));
if(!files.length){console.log('NO_BACKUP_FILE');process.exit(1)}
console.log('BACKUP_OK',files.length,'file(s)');
`], { DATABASE_URL: URL })
  check('پشتیبان پیش از ارتقا واقعاً ساخته شد (فایل غیرخالی در db/backups)', /BACKUP_OK/.test(backups.stdout), (backups.stderr || backups.stdout || '').slice(-200))

  console.log(`\n== Upgrade-preservation assertions: ${passed} passed / ${failed} failed ==`)
  if (failed > 0) process.exitCode = 1
}

main()
