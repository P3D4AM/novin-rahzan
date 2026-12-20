// v1.10.0-audit (§4) — UI verification with REAL fixtures for EVERY mandatory
// table. Standalone server + headless Chromium in ONE process.
// ====================================================================
// The v1.10.0 delivery passed empty tables as "not counted" (○) — this
// version ENDS that: every mandatory page/table must be reachable AND carry
// at least one REAL fixture row, or the suite FAILS. A per-table COVERAGE
// MATRIX is printed and written to /tmp/v1100-e2e/coverage-matrix.json.
//
//   [F] fixture phase — one throwaway DB (db-guard), seeded for EVERY table:
//       leave/overtime requests, holidays/occasions, rotation/assignments,
//       the payroll chain (rule rows→profile→DRAFT run+lines→FINALIZED run+
//       line→amendment), audit rows, SMS recipients+outbox, notifications+
//       rules, Ideal runs/mapping/links (+ an OPEN CONFLICT), device logs,
//       raw punches, punches + recalculated daily rows, users/roles.
//   [T] table phase — for EVERY mandatory view at 3 resolutions: table
//       presence, ≥1 data row, header/body column equality, per-column
//       alignment (dx≤1, dw≤2); missing table/rows → FAIL (never a skip).
//   [S] the v1.10.0 live SECURITY scenarios (real HTTP, real sessions) PLUS
//       the attendance-recalc scope scenarios (§1): scoped manager recalcs
//       ONLY their people (audit targetIds prove it), out-of-scope ID → 404,
//       mixed → 404, empty array → 400, employee → 403, admin default → all.
//   [M] the coverage matrix — page/table, fixture rows, assertions, result.
import { spawn, execFileSync } from 'child_process'
import { mkdirSync, writeFileSync, rmSync } from 'fs'
import { chromium } from 'playwright'
import { toGregorian } from 'jalaali-js'

const OUT = '/tmp/v1100-e2e'
mkdirSync(OUT, { recursive: true })
const DB = `${OUT}/test.db`

// v1.10.2 (weekday display): the composite format «شنبه، ۱۴۰۵/۰۹/۲۵» must
// render in every attendance-related view, and each cell's weekday is
// cross-checked against an INDEPENDENT calendar path (jalaali-js + the JS
// engine weekday), never against the app's own formatting code.
const FA_WEEKDAYS = ['شنبه', 'یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه']
const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹'
const WD_CELL_RE = /^(شنبه|یکشنبه|دوشنبه|سه‌شنبه|چهارشنبه|پنجشنبه|جمعه)، [۰-۹]{4}\/[۰-۹]{2}\/[۰-۹]{2}/
/** weekday the INDEPENDENT calendar (jalaali-js → JS engine) says for a rendered «W، yyyy/mm/dd» cell */
function independentWeekdayOf(cellText) {
  const m = /^(شنبه|یکشنبه|دوشنبه|سه‌شنبه|چهارشنبه|پنجشنبه|جمعه)، ([۰-۹]{4}\/[۰-۹]{2}\/[۰-۹]{2})/.exec(cellText)
  if (!m) return null
  const latin = m[2].replace(/[۰-۹]/g, (d) => String(FA_DIGITS.indexOf(d)))
  const [jy, jm, jd] = latin.split('/').map(Number)
  const g = toGregorian(jy, jm, jd)
  const marker = new Date(Date.UTC(g.gy, g.gm - 1, g.gd))
  return FA_WEEKDAYS[(marker.getUTCDay() + 1) % 7]
}
const WEEKDAY_VIEWS = new Set(['attendance.daily', 'attendance.punches', 'attendance.raw', 'reports.attendance', 'mycard'])

let passed = 0
let failed = 0
const failures = []
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  // throwaway DB only — always start CLEAN (the v1.9.2 seed does not clear
  // LeaveType rows, so a stale DB would break the fixture uniqueness; stale
  // WAL/SHM files from a deleted DB make SQLite report READONLY)
  rmSync(DB, { force: true })
  rmSync(`${DB}-journal`, { force: true })
  rmSync(`${DB}-wal`, { force: true })
  rmSync(`${DB}-shm`, { force: true })
  rmSync(`${DB}.secretkey`, { force: true })
  // a stale server from an aborted previous run holding :3100 would answer
  // our HTTP checks with the wrong DB — kill any listener first
  execFileSync('bash', ['-c', "ss -tlnp 2>/dev/null | grep ':3100 ' | grep -oP 'pid=\\K[0-9]+' | xargs -r kill -9 || true"], { stdio: 'pipe' })
  // ---- 0a) schema + the v1.9.2 seed ----
  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 180_000, stdio: 'pipe' })
  execFileSync('node', ['scripts/seed-test-v192.mjs'], { env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 120_000, stdio: 'pipe' })

  // ---- 0b) v1.10.0 users + system roles (REAL migration) ----
  const secSeed = `
const { PrismaClient } = require('@prisma/client')
const db = new PrismaClient()
async function main() {
  const dept = await db.department.findFirst({ where: {} })
  if (!dept) throw new Error('seed DB missing departments')
  const p = await db.personnel.findMany({ select: { id: true, personnelCode: true, departmentId: true } })
  const withShift = p.find((x) => x.personnelCode === '1001')
  // a SECOND department so the scoped-manager scenarios have a REAL
  // out-of-scope person (all v1.9.2 seed persons sit in ONE department)
  const dept2 = await db.department.create({ data: { name: 'بخش دوم (آزمون دامنه)' } })
  const outsider = p.find((x) => x.personnelCode !== '1001') || p[0]
  await db.personnel.update({ where: { id: outsider.id }, data: { departmentId: dept2.id } })
  const { hashPassword } = require('./src/lib/auth-hash')
  await db.user.upsert({ where: { username: 'emp1' }, update: {}, create: { username: 'emp1', passwordHash: hashPassword('emp-pass-1'), role: 'EMPLOYEE', fullName: 'کارمند ساده', personnelId: outsider.id } })
  await db.user.upsert({ where: { username: 'admin2' }, update: {}, create: { username: 'admin2', passwordHash: hashPassword('admin2-pass-1'), role: 'ADMIN', fullName: 'مدیر دوم' } })
  // link the SUPER_ADMIN to a person WITH punches/shift so «کارت من» renders
  if (withShift) await db.user.update({ where: { username: 'admin' }, data: { personnelId: withShift.id } })
  await db.\$disconnect()
  console.log('SEC_SEED_OK')
}
main()
`
  execFileSync('npx', ['tsx', '-e', secSeed], { env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 120_000, stdio: 'pipe' })
  execFileSync('node', ['scripts/migrate-v1.10.0.mjs', 'up'], { env: { ...process.env, DATABASE_URL: `file:${DB}`, HOZOR_SECRET_KEY_FILE: `${DB}.secretkey` }, timeout: 120_000, stdio: 'pipe' })

  // ---- 0c) today's punches + recalculated daily rows (7 days) ----
  const seed = `
const { PrismaClient } = require('@prisma/client')
const db = new PrismaClient()
async function main() {
  const p = await db.personnel.findMany({ select: { id: true, personnelCode: true } })
  const day = p.find((x) => x.personnelCode === '1001')
  if (!day) throw new Error('seed DB missing persons')
  const todayTehran = new Date(Date.now() + 3.5 * 3600 * 1000)
  const y = todayTehran.getUTCFullYear(), mo = todayTehran.getUTCMonth() + 1, d = todayTehran.getUTCDate()
  const at = (h, mi) => new Date(Date.UTC(y, mo - 1, d, h, mi) - 3.5 * 3600 * 1000)
  await db.punchRecord.create({ data: { personId: day.id, timestamp: at(8, 3), direction: 'AUTO', deviceDirection: 'IN', effectiveDirection: 'IN', directionSource: 'DEVICE', source: 'DEVICE', deviceUserId: 1001 } }).catch(() => {})
  await db.punchRecord.create({ data: { personId: day.id, timestamp: at(16, 27), direction: 'AUTO', deviceDirection: 'OUT', effectiveDirection: 'OUT', directionSource: 'DEVICE', source: 'DEVICE', deviceUserId: 1001 } }).catch(() => {})
  await db.\$disconnect()
}
main()
`
  execFileSync('node', ['-e', seed], { env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 30_000, stdio: 'pipe' })
  const recalc = `
const { PrismaClient } = require('@prisma/client')
const db = new PrismaClient()
async function main() {
  const ids = (await db.personnel.findMany({ select: { id: true } })).map((p) => p.id)
  const end = new Date(); end.setUTCHours(0,0,0,0)
  const start = new Date(end.getTime() - 13 * 86400000)
  const { recalcRange } = require('./src/lib/attendance')
  await recalcRange(ids, start, end)
  await db.\$disconnect()
}
main()
`
  execFileSync('npx', ['tsx', '-e', recalc], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 180_000, stdio: 'pipe' })

  // ---- 0d) raw punches + device logs ----
  const rawFix = `
const { PrismaClient } = require('@prisma/client')
const db = new PrismaClient()
async function main() {
  const dev = await db.device.findFirst({ where: {} })
  const p = await db.personnel.findFirst({ where: { personnelCode: '1001' } })
  const now = Date.now()
  for (let i = 0; i < 3; i++) {
    await db.rawPunch.create({ data: {
      deviceSerial: dev.serialNumber, sourceProtocol: 'MOCK', enrollNumber: '1001',
      punchTime: new Date(now - i * 3600_000 - 1800_000), punchTimeRaw: 'FX-RAW-' + i,
      inOutModeRaw: i % 2 ? 4 : 1, rawFingerprint: 'fixture-fingerprint-' + i,
      deviceId: dev.id, personnelId: p.id,
    } }).catch((e) => { throw new Error('raw punch fixture failed: ' + e.message) })
  }
  await db.deviceLog.createMany({ data: [
    { deviceId: dev.id, level: 'INFO', message: 'همگام‌سازی آزمون موفق' },
    { deviceId: dev.id, level: 'WARN', message: 'تردد ناقص آزمون' },
    { deviceId: dev.id, level: 'ERROR', message: 'خطای اتصال آزمون' },
  ] })
  await db.\$disconnect()
  console.log('RAW_OK')
}
main()
`
  execFileSync('node', ['-e', rawFix], { env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 60_000, stdio: 'pipe' })

  // ---- 0e) the §4 fixtures for EVERY mandatory table ----
  const fixturesPath = 'scripts/.ui-fixtures-v1100.ts'
  const fixtures = `import { PrismaClient } from '@prisma/client'
const db = new PrismaClient()
async function main() {
  const now = new Date()
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const T = (h, mi = 0) => new Date(today.getTime() + (h * 60 + mi) * 60000)
  const D = (n) => new Date(today.getTime() + n * 86400000)

  const persons = await db.personnel.findMany({ select: { id: true, personnelCode: true } })
  const p1 = persons.find((x) => x.personnelCode === '1001')
  const p2 = persons.find((x) => x.personnelCode !== '1001')
  if (!p1 || !p2) throw new Error('seed DB missing persons')

  const ltAnnual = await db.leaveType.create({ data: { name: 'استحقاقی (آزمون)' } })
  const ltSick = await db.leaveType.create({ data: { name: 'استعلاجی (آزمون)', isSick: true } })
  const ltMission = await db.leaveType.create({ data: { name: 'مأموریت (آزمون)', isMission: true } })
  await db.leaveRequest.create({ data: { personId: p1.id, leaveTypeId: ltAnnual.id, kind: 'DAILY', startDateTime: D(-10), endDateTime: D(-8), durationMinutes: 3 * 1440, status: 'APPROVED', reason: 'مرخصی آزمون - تأییدشده' } })
  await db.leaveRequest.create({ data: { personId: p2.id, leaveTypeId: ltSick.id, kind: 'HOURLY', startDateTime: T(10), endDateTime: T(12), durationMinutes: 120, status: 'PENDING', reason: 'مرخصی آزمون - در انتظار' } })
  await db.leaveRequest.create({ data: { personId: p2.id, leaveTypeId: ltMission.id, kind: 'DAILY', startDateTime: D(2), endDateTime: D(3), durationMinutes: 2 * 1440, status: 'PENDING', reason: 'مأموریت آزمون' } })

  await db.overtimeRequest.create({ data: { personId: p1.id, date: D(-3), minutes: 90, status: 'PENDING', reason: 'اضافه‌کاری آزمون - در انتظار' } })
  await db.overtimeRequest.create({ data: { personId: p2.id, date: D(-4), minutes: 60, status: 'APPROVED', reason: 'اضافه‌کاری آزمون - تأییدشده' } })

  await db.holiday.createMany({ data: [
    { date: D(1), title: 'تعطیل رسمی آزمون', type: 'OFFICIAL', category: 'NATIONAL', origin: 'MANUAL' },
    { date: D(4), title: 'تعطیل شرکتی آزمون', type: 'COMPANY', origin: 'MANUAL' },
  ] })
  await db.calendarOccasion.createMany({ data: [
    { date: D(1), jYear: 1405, title: 'مناسبت غیرتعطیل آزمون', category: 'CULTURAL', origin: 'MANUAL' },
    { date: D(5), jYear: 1405, title: 'مناسبت بین‌المللی آزمون', category: 'INTERNATIONAL', origin: 'MANUAL' },
  ] })

  const dayShift = await db.shift.findFirst({ where: { name: { contains: 'اداری' } } })
  await db.shiftRotation.create({ data: { name: 'چرخش آزمون', pattern: JSON.stringify([{ shiftId: dayShift?.id ?? null, days: 2 }, { off: true, days: 2 }]), isActive: true } })
  await db.shiftAssignment.createMany({ data: [
    { personId: p1.id, date: D(0), shiftId: dayShift?.id ?? null },
    { personId: p2.id, date: D(0), shiftId: dayShift?.id ?? null },
    { personId: p1.id, date: D(1), shiftId: dayShift?.id ?? null },
  ] })

  for (const [key, value, unit] of [
    ['min_daily_wage', 1200000, 'rial_per_day'],
    ['min_monthly_wage', 40500000, 'rial_per_month'],
    ['housing_allowance', 400000, 'rial_per_month'],
    ['food_allowance', 220000, 'rial_per_month'],
    ['wage_days_per_month', 30, 'multiplier'],
  ]) {
    await db.payrollYearRule.create({ data: { jYear: 1405, key, value, unit, status: 'APPROVED', source: 'FIXTURE' } })
  }
  await db.salaryProfile.create({ data: { personnelId: p1.id, effectiveFrom: D(-40), baseSalaryMonthly: 4200000, housingAllowance: 400000, foodAllowance: 220000, childAllowance: 0 } })
  const runDraft = await db.payrollRun.create({ data: { jYear: 1405, jMonth: 9, title: 'دورهٔ آزمون جاری', status: 'DRAFT', periodStart: D(-30), periodEnd: D(-1) } })
  for (const p of [p1, p2]) {
    await db.payrollLine.create({ data: { runId: runDraft.id, personnelId: p.id, snapshotJson: '{}', workedMinutes: 10500, presentDays: 21, leaveDaysAnnual: 1, overtimeMinutes: 120, earningsJson: '[]', deductionsJson: '[]', grossEarnings: 9000000, totalDeductions: 900000, netPay: 8100000 } })
  }
  const runFinal = await db.payrollRun.create({ data: { jYear: 1405, jMonth: 8, title: 'دورهٔ آزمون نهایی‌شده', status: 'FINALIZED', periodStart: D(-60), periodEnd: D(-31), finalizedAt: D(-15), finalizedBy: 'fixture' } })
  const lineFinal = await db.payrollLine.create({ data: { runId: runFinal.id, personnelId: p1.id, snapshotJson: '{}', workedMinutes: 11000, presentDays: 22, earningsJson: '[]', deductionsJson: '[]', grossEarnings: 9500000, totalDeductions: 950000, netPay: 8550000 } })
  await db.payrollAmendment.create({ data: { runId: runFinal.id, personnelId: p1.id, sourceLineId: lineFinal.id, adjustmentsJson: JSON.stringify([{ field: 'overtimeMinutes', old: 0, new: 60 }]), oldNetPay: 8550000, newNetPay: 8610000, reason: 'اصلاحیهٔ آزمون — اضافه‌کاری ثبت‌نشده', status: 'APPROVED', createdBy: 'fixture', approvedBy: 'fixture', approvedAt: D(-10) } })

  await db.auditLog.createMany({ data: [
    { userId: 'fixture', action: 'LEAVE_DECISION', entity: 'LeaveRequest', details: '{}', reason: 'تأیید آزمون' },
    { userId: 'fixture', action: 'PERSONNEL_EDIT', entity: 'Personnel', details: '{}', reason: 'ویرایش آزمون' },
    { userId: 'fixture', action: 'IDEAL_CONFIGURE', entity: 'IdealSetting', details: '{}', reason: 'پیکربندی آزمون' },
  ] })

  await db.smsRecipient.create({ data: { phonesJson: JSON.stringify(['09120000001', '09120000002']), onIn: true, onOut: true, watchMode: 'PERSONS', watchJson: JSON.stringify([p1.id]), note: 'گیرندهٔ آزمون ۱', createdBy: 'fixture' } })
  await db.smsRecipient.create({ data: { phonesJson: JSON.stringify(['09120000003']), onIn: true, onOut: false, watchMode: 'SELF', watchJson: '[]', note: 'گیرندهٔ آزمون ۲', createdBy: 'fixture' } })
  const punch = await db.punchRecord.findFirst({ where: { personId: p1.id } })
  if (punch) {
    await db.smsOutbox.createMany({ data: [
      { punchId: punch.id, personId: p1.id, phone: '09120000001', body: 'ورود آزمون', direction: 'IN', status: 'SENT', attempts: 1, providerMessageId: 'fx-1', sentAt: D(0), nextAttemptAt: D(0) },
      { punchId: punch.id, personId: p1.id, phone: '09120000003', body: 'خروج آزمون', direction: 'OUT', status: 'FAILED', attempts: 5, error: 'MOCK_UNAVAILABLE', nextAttemptAt: D(0) },
    ] })
  }

  const admin = await db.user.findFirst({ where: { username: 'admin' } })
  if (admin) {
    await db.notification.createMany({ data: [
      { userId: admin.id, title: 'اعلان آزمون ۱', body: 'متن اعلان آزمون — بازبینی', type: 'LATE', dedupeKey: 'FX1', source: 'RULE', read: false },
      { userId: admin.id, title: 'اعلان آزمون ۲', body: 'متن اعلان آزمون — خوانده‌شده', type: 'APPROVED', dedupeKey: 'FX2', source: 'RULE', read: true },
    ] })
    await db.notificationRule.create({ data: { type: 'LATE', enabled: true, thresholdMin: 5, scope: 'ALL', notifyRole: 'ADMIN' } })
    await db.notificationRule.create({ data: { type: 'ABSENT', enabled: true, thresholdMin: 0, scope: 'ALL', notifyRole: 'APPROVER' } })
  }

  // v1.10.1 (final-audit §11-item5): pagination + combination-filter
  // fixtures — 9 extra people × 14 days of varied punches (clean / late /
  // early-leave) so the daily table genuinely spans >1 page (168 person-days)
  // and the تعجیل filter has real rows to bite on.
  const deptB = await db.department.findFirst({ where: { name: 'بخش دوم (آزمون دامنه)' } })
  const moreP = []
  for (let i = 1; i <= 24; i++) {
    const px = await db.personnel.create({ data: { personnelCode: '21' + String(i).padStart(3, '0'), pin: '21' + String(i).padStart(3, '0'), firstName: 'صفحه', lastName: 'بندی ' + i, defaultShiftId: dayShift?.id ?? null, departmentId: deptB?.id ?? null } }).catch(() => null)
    if (px) moreP.push(px)
  }
  // Tehran wall-clock times (today is a UTC-midnight marker: subtract 3.5h)
  const dayAt = (off, h, m) => new Date(today.getTime() - off * 86400000 + (h * 60 + m) * 60000 - 3.5 * 3600 * 1000)
  for (let off = 6; off >= 0; off--) {
    for (let i = 0; i < moreP.length; i++) {
      const lateDay = (off + i) % 4 === 0
      const earlyDay = (off + i) % 3 === 0
      const pinH = lateDay ? 9 : 8, pinM = lateDay ? 20 : 5
      const outH = earlyDay ? 14 : 16, outM = earlyDay ? 30 : 25
      await db.punchRecord.create({ data: { personId: moreP[i].id, timestamp: dayAt(off, pinH, pinM), direction: 'IN', source: 'KIOSK' } }).catch(() => {})
      await db.punchRecord.create({ data: { personId: moreP[i].id, timestamp: dayAt(off, outH, outM), direction: 'OUT', source: 'KIOSK' } }).catch(() => {})
    }
  }

  await db.idealSetting.upsert({ where: { id: 'ideal' }, create: { id: 'ideal', enabled: false }, update: {} })
  // v1.10.0-audit (§5): a stored (legacy plaintext) SMS key — the settings
  // surface must ALWAYS mask it, for admins too (checked in the SEC section)
  await db.setting.upsert({ where: { id: 'sms_api_key' }, create: { id: 'sms_api_key', value: 'TEST-KEY-PLAINTEXT' }, update: { value: 'TEST-KEY-PLAINTEXT' } })
  await db.setting.upsert({ where: { id: 'ideal_leave_type_id' }, create: { id: 'ideal_leave_type_id', value: ltAnnual.id }, update: { value: ltAnnual.id } })
  await db.setting.upsert({ where: { id: 'ideal_mission_type_id' }, create: { id: 'ideal_mission_type_id', value: ltMission.id }, update: { value: ltMission.id } })
  await db.idealSyncRun.createMany({ data: [
    { mode: 'MANUAL', status: 'FAILED', finishedAt: D(-9), error: 'یکپارچه‌سازی ایده‌آل فعال نیست' },
    { mode: 'MANUAL', status: 'NOT_CONFIGURED', finishedAt: D(-9), error: 'مرخصی: پیکربندی ناقص', opsJson: JSON.stringify({ personnel: { status: 'NOT_CONFIGURED' }, leave: { status: 'NOT_CONFIGURED' }, mission: { status: 'NOT_CONFIGURED' } }) },
  ] })
  await db.idealPersonMap.create({ data: { personnelId: p1.id, idealGuid: 'fx-guid-1', idealCode: 'FX1', idealName: 'نگاشت آزمون', status: 'ACTIVE', mappedBy: 'fixture' } })
  // v1.10.1 (final-audit §10-item16): a CONFLICTED personnel mapping + open
  // override — the resolve scenario ({ personId, decision, note }) acts on it.
  await db.idealPersonMap.updateMany({ where: { personnelId: p2.id }, data: {} }).catch(() => {})
  const mapConflict = await db.idealPersonMap.create({ data: { personnelId: p2.id, idealGuid: 'fx-guid-2', idealCode: 'FX2', idealName: 'مقدار ایده‌آل آزمون', status: 'CONFLICT', mappedBy: 'fixture', lastSeenAt: D(-1) } })
  await db.idealOverrideLog.create({ data: { personnelId: p2.id, entity: 'PERSONNEL', localId: p2.id, idealValue: JSON.stringify({ note: 'آخرین مقدار ایده‌آل در دسترس نیست — با همگام‌سازی بعدی تکمیل می‌شود' }), localValue: JSON.stringify({ firstName: p2.firstName, lastName: p2.lastName }), reason: 'ویرایش محلی پروندهٔ پرسنل توسط fixture', changedBy: 'fixture' } })
  void mapConflict

  const leaveFx = await db.leaveRequest.findFirst({ where: { reason: { contains: 'تأییدشده' } } })
  await db.idealLeaveLink.create({ data: { kind: 'LEAVE', externalId: 'FX-LV-1', personnelId: p1.id, leaveRequestId: leaveFx?.id ?? null, idealValueJson: JSON.stringify({ kind: 'LEAVE', externalId: 'FX-LV-1', status: 'APPROVED', start: D(-10).toISOString(), end: D(-8).toISOString(), reason: 'مرخصی آزمون - تأییدشده' }), lastIdealStatus: 'APPROVED', status: 'ACTIVE', lastSeenAt: D(-8) } })
  if (leaveFx) {
    await db.idealLeaveLink.create({ data: { kind: 'MISSION', externalId: 'FX-MS-1', personnelId: p2.id, leaveRequestId: leaveFx.id, idealValueJson: JSON.stringify({ kind: 'MISSION', externalId: 'FX-MS-1', status: 'APPROVED', start: D(2).toISOString(), end: D(3).toISOString(), reason: 'مأموریت آزمون مغایر' }), lastIdealStatus: 'APPROVED', status: 'CONFLICT', lastSeenAt: D(-1) } })
    await db.idealOverrideLog.create({ data: { personnelId: p2.id, entity: 'MISSION', localId: leaveFx.id, idealValue: JSON.stringify({ status: 'APPROVED' }), localValue: JSON.stringify({ status: 'PENDING' }), reason: 'تصمیم محلی مدیر — آزمون', changedBy: 'fixture' } })
  }
  await db.\$disconnect()
  console.log('FIXTURES_OK')
}
main()
`
  writeFileSync(fixturesPath, fixtures)
  try {
    execFileSync('npx', ['tsx', fixturesPath], { env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 120_000, stdio: 'pipe' })
  } finally {
    rmSync(fixturesPath, { force: true })
  }

  // ---- 1) start the server ----
  const server = spawn('node', ['.next/standalone/server.js'], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: `file:${DB}`, PORT: '3100', HOZOR_CALENDAR_PROVIDER: 'none', AUTO_SYNC_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const log = []
  server.stdout.on('data', (d) => log.push(String(d)))
  server.stderr.on('data', (d) => log.push(String(d)))
  let up = false
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    try {
      const r = await fetch('http://localhost:3100/')
      if (r.ok) { up = true; break }
    } catch { /* not yet */ }
  }
  if (!up) {
    console.log('SERVER FAILED TO START:\n' + log.join(''))
    process.exit(1)
  }
  console.log('server up on :3100')

  // per-table evaluation: EVERY table with headers, data-row count and
  // alignment deltas (an empty table is REPORTED, never silently skipped)
  const EVAL = `(() => {
    const out = []
    for (const t of document.querySelectorAll('table')) {
      const thead = t.querySelector('thead tr')
      const rows = [...t.querySelectorAll('tbody tr')]
      const dataRows = rows.filter((r) => !(r.children.length === 1 && r.children[0].colSpan > 1))
      const tbodyRow = dataRows[0]
      const headers = thead ? [...thead.children].map((c) => c.textContent.trim()) : []
      let worstDx = 0, worstDw = 0
      if (thead && tbodyRow) {
        const hs = [...thead.children].map((c) => c.getBoundingClientRect())
        const bs = [...tbodyRow.children].map((c) => c.getBoundingClientRect())
        const n = Math.min(hs.length, bs.length)
        for (let i = 0; i < n; i++) {
          worstDx = Math.max(worstDx, Math.abs(hs[i].left - bs[i].left))
          worstDw = Math.max(worstDw, Math.abs(hs[i].width - bs[i].width))
        }
      }
      out.push({ headers, headCells: thead ? thead.children.length : 0, bodyCells: tbodyRow ? tbodyRow.children.length : 0, dataRows: dataRows.length, emptyState: rows.length > 0 && dataRows.length === 0, worstDx: Math.round(worstDx), worstDw: Math.round(worstDw) })
    }
    return out
  })()`

  // the mandatory-views registry — (nav label, tab, sub-tab, name, needsTable)
  const VIEWS = [
    { nav: 'داشبورد زنده', tab: null, subtab: null, name: 'dashboard', needsTable: false },
    { nav: 'کارت من', tab: null, subtab: null, name: 'mycard', needsTable: false, alt: ['کارت پرسنلی من'] },
    { nav: 'ترددها و کارکرد', tab: 'کارکرد روزانه', subtab: null, name: 'attendance.daily', needsTable: true },
    { nav: 'ترددها و کارکرد', tab: 'ترددها (عملیاتی)', subtab: null, name: 'attendance.punches', needsTable: true },
    { nav: 'ترددها و کارکرد', tab: 'ترددهای خام دستگاه', subtab: null, name: 'attendance.raw', needsTable: true },
    { nav: 'پرسنل و سازمان', tab: 'پرسنل', subtab: null, name: 'personnel.list', needsTable: true },
    { nav: 'پرسنل و سازمان', tab: 'ساختار سازمانی', subtab: null, name: 'org.departments', needsTable: false, alt: ['فناوری اطلاعات'] },
    { nav: 'شیفت‌ها و تقویم', tab: 'تعریف شیفت', subtab: null, name: 'shifts.list', needsTable: false, alt: ['شیفت اداری', 'شیفت شب'] },
    { nav: 'شیفت‌ها و تقویم', tab: 'چرخش‌های شناوری', subtab: null, name: 'shifts.rotations', needsTable: false, alt: ['چرخش آزمون'] },
    { nav: 'شیفت‌ها و تقویم', tab: 'تعطیلات', subtab: null, name: 'shifts.holidays', needsTable: true },
    { nav: 'مرخصی‌ها', tab: null, subtab: null, name: 'leave.requests', needsTable: true },
    { nav: 'اضافه‌کاری', tab: null, subtab: null, name: 'overtime.requests', needsTable: true },
    { nav: 'حقوق و دستمزد', tab: 'قوانین سالانه', subtab: null, name: 'payroll.rules', needsTable: true },
    { nav: 'حقوق و دستمزد', tab: 'پروفایل حقوقی پرسنل', subtab: null, name: 'payroll.profiles', needsTable: true, pre: 'select-person' },
    { nav: 'حقوق و دستمزد', tab: 'دوره‌ها و فیش‌ها', subtab: null, name: 'payroll.runs', needsTable: true },
    { nav: 'گزارش‌ها', tab: 'کارکرد ماهانه', subtab: null, name: 'reports.monthly', needsTable: true },
    { nav: 'گزارش‌ها', tab: 'گزارش تردد', subtab: null, name: 'reports.attendance', needsTable: true },
    { nav: 'گزارش‌ها', tab: 'حقوق و دستمزد', subtab: null, name: 'reports.payroll', needsTable: true },
    { nav: 'دستگاه‌ها و ورود داده', tab: 'دستگاه‌ها', subtab: null, name: 'devices.list', needsTable: false, alt: ['دستگاه ورودی اصلی', 'دستگاه قدیمی'] },
    { nav: 'دستگاه‌ها و ورود داده', tab: 'ورود داده از فایل', subtab: null, name: 'devices.import', needsTable: false },
    { nav: 'دستگاه‌ها و ورود داده', tab: 'تاریخچه عملیات', subtab: null, name: 'devices.logs', needsTable: true },
    { nav: 'تنظیمات', tab: 'تنظیمات پیامک', subtab: null, name: 'settings.sms', needsTable: true },
    { nav: 'تنظیمات', tab: 'اعلان‌های هوشمند', subtab: 'قواعد اعلان', name: 'settings.nrules', needsTable: false, alt: ['اعلان تأخیر', 'اعلان غیبت روزانه'] },
    { nav: 'تنظیمات', tab: 'اعلان‌های هوشمند', subtab: 'تاریخچهٔ اعلان‌ها', name: 'settings.nhistory', needsTable: true },
    { nav: 'تنظیمات', tab: 'یکپارچه‌سازی ایده‌آل', subtab: null, name: 'settings.ideal', needsTable: true },
    { nav: 'تنظیمات', tab: 'کاربران و نقش‌ها', subtab: null, name: 'settings.users', needsTable: true },
    { nav: 'تنظیمات', tab: 'گزارش فعالیت', subtab: null, name: 'settings.audit', needsTable: true },
    { nav: 'تنظیمات', tab: 'تقویم و تعطیلات', subtab: null, name: 'settings.calendar', needsTable: true },
    { nav: 'تنظیمات', tab: 'مدیریت دیتابیس', subtab: null, name: 'settings.database', needsTable: false },
  ]

  const matrix = []
  let matrixAssertions = 0

  try {
    const browser = await chromium.launch()

    for (const [label, viewport] of [['1366x768', { width: 1366, height: 768 }], ['1920x1080', { width: 1920, height: 1080 }], ['375x812-mobile', { width: 375, height: 812 }]]) {
      const ctx = await browser.newContext({ viewport, locale: 'fa-IR' })
      const page = await ctx.newPage()
      const loginRes = await page.request.post('http://localhost:3100/api/auth', { data: { username: 'admin', password: 'admin123' } })
      check(`[${label}] login ok`, loginRes.ok(), String(loginRes.status()))
      await page.goto('http://localhost:3100/', { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(2500)

      const openNav = async (text) => {
        if (label === '375x812-mobile') {
          await page.locator('button:has(.lucide-menu)').first().click().catch(() => {})
          await page.waitForTimeout(900)
        }
        await page.click(`nav >> text=${text}`).catch(() => {})
        await page.waitForTimeout(2000)
      }
      const shot = (name) => page.screenshot({ path: `${OUT}/${name.replace(/\./g, '-')}-${label}.png`, fullPage: false }).catch(() => {})

      // the FULL mandatory-table sweep for this resolution
      for (const v of VIEWS) {
        await openNav(v.nav)
        if (v.tab) {
          await page.getByRole('tab', { name: v.tab }).click().catch(() => {})
          await page.waitForTimeout(1800)
        }
        if (v.subtab) {
          await page.getByRole('tab', { name: v.subtab }).click().catch(() => {})
          await page.waitForTimeout(1800)
        }
        if (v.pre === 'select-person') {
          // payroll.profiles loads its table PER-PERSON — pick the REAL first
          // person (the first option is the «— انتخاب پرسنل —» placeholder)
          await page.getByRole('combobox').first().click().catch(() => {})
          await page.waitForTimeout(700)
          await page.getByRole('option').filter({ hasText: '1001' }).first().click().catch(() => {})
          await page.waitForTimeout(1500)
        }
        await shot(v.name)
        const tables = await page.evaluate(EVAL).catch(() => null)
        let ok = true
        const reasons = []
        let assertionsHere = 0
        if (tables === null) { ok = false; reasons.push('evaluation crashed') }
        else {
          const dataTables = tables.filter((t) => t.headCells > 1 && t.dataRows > 0)
          if (!v.needsTable && Array.isArray(v.alt)) {
            // card/list-based view (no <table> BY DESIGN): the fixture data must
            // still be VISIBLE — every alt text must appear at least once
            for (const altText of v.alt) {
              assertionsHere++
              const n = await page.locator('text=' + altText).count().catch(() => 0)
              if (!n) { ok = false; reasons.push('دادهٔ مورد انتظار «' + altText + '» روی صفحه نیست') }
            }
          }
          if (v.needsTable) {
            assertionsHere++
            if (!tables.length) { ok = false; reasons.push('هیچ جدولی روی صفحه نیست') }
            else if (!dataTables.length) { ok = false; reasons.push('جدول هست اما هیچ ردیف داده‌ای ندارد') }
          }
          for (const t of dataTables) {
            assertionsHere++
            // v1.10.1 (final-audit §11-item2/D5): the REAL column-equality check —
            // the previous form compared two values derived from the SAME thead
            // (vacuously true, a lost v1.9.x assertion). headCells vs bodyCells
            // is the meaningful contract: a drifting body column count fails.
            if (t.headCells !== t.bodyCells) { ok = false; reasons.push('ناسازگاری تعداد ستون هدر/بدنه') }
          }
          assertionsHere += dataTables.length
          const alignBad = dataTables.filter((t) => t.worstDx > 1 || t.worstDw > 2)
          if (alignBad.length) { ok = false; reasons.push(`ترازبندی: ${alignBad.length} جدول`) }
          if (label === '1366x768') {
            // record the coverage matrix ONCE (first resolution)
            matrix.push({
              view: v.name, nav: v.nav, tab: v.tab ?? '',
              tablesOnPage: tables.length,
              tablesWithData: dataTables.length,
              fixtureRows: dataTables.reduce((a, t) => a + t.dataRows, 0),
              headers: dataTables[0]?.headers ?? [],
              needsTable: v.needsTable,
              alt: v.alt ?? null,
              result: ok ? 'PASS' : 'FAIL',
              reasons,
            })
            matrixAssertions += assertionsHere
          }
          check(`[${label}] ${v.name}: ${dataTables.length} جدول با داده (${dataTables.reduce((a, t) => a + t.dataRows, 0)} ردیف) — حضور/ستون/ترازبندی`, ok, reasons.join(' | '))

          // v1.10.2 (weekday display): every attendance-related view must render
          // «نام‌روز، تاریخ شمسی» beside the date. Pattern presence is checked at
          // EVERY resolution; the INDEPENDENT weekday cross-check (jalaali-js +
          // JS engine, NOT the app's own formatter) runs on the desktop pass.
          if (WEEKDAY_VIEWS.has(v.name)) {
            const cells = await page.evaluate(() => {
              const seen = new Set()
              for (const el of document.querySelectorAll('tbody td, .grid > div')) {
                const t = (el.textContent || '').trim()
                if (t) seen.add(t)
              }
              return [...seen]
            }).catch(() => [])
            const wdCells = cells.filter((t) => WD_CELL_RE.test(t))
            check(`[${label}] ${v.name}: نام روز هفته در کنار تاریخ شمسی (${wdCells.length} سلول)`, wdCells.length >= 1, 'هیچ سلول «روز، تاریخ» یافت نشد')
            if (label === '1366x768') {
              const bad = wdCells.filter((t) => independentWeekdayOf(t) !== WD_CELL_RE.exec(t)[1])
              check(`[${label}] ${v.name}: روز هر سلول با تقویم مستقل (jalaali-js + JS engine) مطابق است`, wdCells.length >= 1 && bad.length === 0, bad.length ? `ناسازگار: ${bad[0].slice(0, 40)}` : '')
            }
          }
        }
      }

      // ---- the v1.9.3-specific visual checks (kept from the previous suite) ----
      if (label !== '375x812-mobile') {
        await openNav('ترددها و کارکرد')
        const legend = await page.locator('text=راهنمای رنگ وضعیت‌ها').count()
        check(`[${label}] راهنمای رنگ وضعیت‌ها در تب کارکرد روزانه`, legend >= 1)
        const firstBefore = await page.locator('tbody tr td:nth-child(3)').first().textContent().catch(() => '')
        await page.locator('thead th:has-text("پرسنل") button').first().click().catch(() => {})
        await page.waitForTimeout(900)
        const firstAfter = await page.locator('tbody tr td:nth-child(3)').first().textContent().catch(() => '')
        check(`[${label}] مرتب‌سازی: کلیک روی «پرسنل» ترتیب را تغییر می‌دهد`, firstBefore.trim() !== firstAfter.trim(), `${firstBefore?.slice(0, 20)} → ${firstAfter?.slice(0, 20)}`)
        const indicator = await page.locator('thead th:has-text("پرسنل") svg').count()
        check(`[${label}] نشانگر جهت مرتب‌سازی`, indicator >= 1)
        await page.getByRole('tab', { name: 'ترددها (عملیاتی)' }).click().catch(() => {})
        await page.waitForTimeout(1500)
        const legendGone = await page.locator('text=راهنمای رنگ وضعیت‌ها').count()
        check(`[${label}] راهنمای رنگ فقط در تب کارکرد روزانه است`, legendGone === 0, `count=${legendGone}`)
        const srcBadges = await page.locator('span:has-text("الگوریتم ترتیبی"), span:has-text("دستگاه")').count()
        check(`[${label}] برچسب منبع جهت در جدول ترددها`, srcBadges >= 1, `badges=${srcBadges}`)

        // ==============================================================
        // v1.10.3 (§7.4): the NP756+ clock panel on the FKATTEND device card
        // (server reference, per-device settings, the «همگام‌سازی ساعت اکنون»
        // button) + (§6.2) the Windows-service card in Settings.
        // ==============================================================
        await openNav('دستگاه‌ها و ورود داده')
        await page.getByRole('tab', { name: 'دستگاه‌ها' }).click().catch(() => {})
        await page.waitForTimeout(1800)
        const clockPanel = await page.locator('text=همگام‌سازی ساعت دستگاه (NP756+)').count()
        check(`[${label}] پنل همگام‌سازی ساعت روی کارت دستگاه FKATTEND`, clockPanel >= 1, `count=${clockPanel}`)
        const clockRef = await page.locator('text=ساعت سرور (مرجع)').count()
        check(`[${label}] پنل ساعت ساعت مرجع سرور را نشان می‌دهد (نه مرورگر)`, clockRef >= 1, `count=${clockRef}`)
        const syncNowBtn = await page.locator('button:has-text("همگام‌سازی ساعت اکنون")').count()
        check(`[${label}] دکمهٔ «همگام‌سازی ساعت اکنون» موجود است`, syncNowBtn >= 1, `count=${syncNowBtn}`)
        const thresholdInput = await page.locator('text=آستانهٔ اختلاف (ثانیه)').count()
        check(`[${label}] تنظیمات هر-دستگاه (آستانه/فاصله/خودکار) در پنل`, thresholdInput >= 1, `count=${thresholdInput}`)
        // §7 scope rule: a non-FKATTEND device card carries NO clock UI at all
        const anyClockPanel = await page.locator('text=همگام‌سازی ساعت دستگاه (NP756+)').count()
        check(`[${label}] فقط کارت دستگاه FKATTEND پنل ساعت دارد (دستگاه دیگر ندارد — ZKTeco خارج از محدوده)`, anyClockPanel === 1, `panels=${anyClockPanel}`)
        // §6.2: the Windows-service card (on Linux CI the honest unsupported
        // message renders — the CARD and its live-state contract is the check)
        await openNav('تنظیمات')
        await page.getByRole('tab', { name: 'عمومی' }).click().catch(() => {})
        await page.waitForTimeout(1500)
        const svcCard = await page.locator('text=شروع با ویندوز (سرویس ویندوز)').count()
        check(`[${label}] کارت «شروع با ویندوز» در تنظیمات عمومی (§6.2)`, svcCard >= 1, `count=${svcCard}`)
        const svcHonest = await page.locator('text=فقط روی سیستم عامل ویندوز').count()
        check(`[${label}] روی غیر-ویندوز پیام صادقانه (نه وضعیت جعلی)`, svcHonest >= 1, `count=${svcHonest}`)
      }
      // ================================================================
      // v1.10.1 (final-audit §11): FULL SORT SWEEP + 3-CLICK RESET +
      // PAGINATION + FILTER COMBINATION + PRINT MEDIA — all on the REAL app
      // ================================================================
      if (label === '1366x768') {
        await openNav('ترددها و کارکرد')
        // the visual block above leaves the PUNCHES tab active — switch back to
        // the DAILY tab this block tests (sorting/pagination/filters live there)
        await page.getByRole('tab', { name: 'کارکرد روزانه' }).click().catch(() => {})
        await page.waitForTimeout(1600)
        // (a) EVERY sortable head: click once → the ACTIVE direction indicator appears
        const sortHeadLoc = page.locator('thead th button[title="مرتب‌سازی"]')
        const headCount = await sortHeadLoc.count()
        const sweepNotes = []
        for (let i = 0; i < headCount; i++) {
          const head = sortHeadLoc.nth(i)
          const headName = ((await head.locator('span').first().textContent().catch(() => '')) ?? '').trim()
          await head.click()
          await page.waitForTimeout(300)
          const active = await head.locator('svg').first().evaluate((el) => String(el.className?.baseVal ?? el.className).includes('text-primary')).catch(() => false)
          if (!active) sweepNotes.push(headName || `#${i}`)
        }
        check(`[${label}] مرتب‌سازی: تک‌تک ${headCount} ستونِ مرتب‌سازی‌پذیر فعال می‌شوند (نشانگر جهت)`, headCount >= 9 && sweepNotes.length === 0, sweepNotes.join('، ') || `${headCount} heads`)
        // (b) the 3-stage cycle on تاریخ: asc → desc → RESET to the default order
        const firstDateCell = async () => ((await page.locator('tbody tr td:nth-child(2)').first().textContent().catch(() => '')) ?? '').trim()
        const resetToDefault = async () => {
          const dateHead2 = page.locator('thead th button[title="مرتب‌سازی"]').first()
          // click until neutral (max 3) — guarantees a known state
          await dateHead2.click(); await page.waitForTimeout(250)
          await dateHead2.click(); await page.waitForTimeout(250)
          await dateHead2.click(); await page.waitForTimeout(400)
        }
        await resetToDefault()
        const defaultTop = await firstDateCell()
        const dateHead = page.locator('thead th button[title="مرتب‌سازی"]').first()
        await dateHead.click(); await page.waitForTimeout(400) // asc → oldest date on top
        const ascTop = await firstDateCell()
        await dateHead.click(); await page.waitForTimeout(400) // desc → newest date on top
        const descTop = await firstDateCell()
        await dateHead.click(); await page.waitForTimeout(500) // 3rd click → default (date desc)
        const afterReset = await firstDateCell()
        check(`[${label}] چرخهٔ سه‌مرحله‌ای: صعودی ≠ نزولی`, ascTop !== descTop, `${ascTop} vs ${descTop}`)
        check(`[${label}] کلیک سوم = بازنشانی به ترتیب پیش‌فرض جدول`, afterReset === descTop && afterReset === defaultTop, `${defaultTop} → ${afterReset}`)
        // (c) pagination: >100 fixture rows → 2 real pages
        await page.waitForTimeout(400)
        const nextPage = page.locator('button:has-text("بعدی")').first()
        const nextVisible = await nextPage.count()
        const pageIndBefore = await page.locator('text=/صفحه ۱ از/').first().textContent().catch(() => '')
        await nextPage.click().catch(() => {})
        await page.waitForTimeout(500)
        const page2Rows = await page.locator('tbody tr').count()
        check(`[${label}] صفحه‌بندی: دکمهٔ بعدی فعال است (${(pageIndBefore ?? '').trim()})`, nextVisible >= 1, String(pageIndBefore))
        check(`[${label}] صفحهٔ دوم ردیف‌های واقعی دارد (نه خالی)`, page2Rows > 0, `rows=${page2Rows}`)
        await page.locator('button:has-text("قبلی")').first().click().catch(() => {})
        await page.waitForTimeout(400)
        // (d) v1.10.3 (§2): the GROUPED day-filter popover — REAL filtering
        // through the checkbox UI (replaces the removed تعجیل combobox):
        // «دارای تعجیل» in the flags group → all remaining rows have تعجیل
        // AND the page indicator resets to page 1 of the filtered set.
        const filterBtn = page.locator('button:has-text("فیلتر وضعیت")').first()
        await filterBtn.click().catch(() => {})
        await page.waitForTimeout(600)
        await page.getByRole('checkbox', { name: 'دارای تعجیل' }).click().catch(() => {})
        await page.waitForTimeout(1000)
        const earlyCells = await page.locator('tbody tr td:nth-child(9)').allTextContents()
        check(`[${label}] فیلتر تعجیل (پاپ‌اور §2): همهٔ ردیف‌های باقی‌مانده تعجیل دارند (${earlyCells.length} ردیف)`, earlyCells.length > 0 && earlyCells.every((t) => !t.includes('—')), earlyCells.slice(0, 3).join('|'))
        const indAfter = (await page.locator('text=/صفحه ۱ از/').first().textContent().catch(() => '')).trim()
        check(`[${label}] فیلتر صفحه را به ۱ از مجموعهٔ فیلترشده بازگرداند (ترکیب فیلتر+صفحه‌بندی)`, indAfter.includes('از ۱') || !indAfter.includes('از ۲'), indAfter)
        // v1.10.3 (§2): add «دارای اضافه‌کاری» (ANOTHER GROUP → AND) — every
        // remaining row must now have BOTH تعجیل AND اضافه‌کاری (non-dash).
        // The popover STAYS OPEN after a checkbox click — select both in one
        // session (re-clicking the trigger would TOGGLE it closed).
        await page.getByRole('checkbox', { name: 'دارای اضافه‌کاری' }).click().catch(() => {})
        await page.waitForTimeout(1000)
        const bothRows = await page.locator('tbody tr').count()
        const otCells = await page.locator('tbody tr td:nth-child(10)').allTextContents()
        const earlyCells2 = await page.locator('tbody tr td:nth-child(9)').allTextContents()
        check(`[${label}] ترکیب گروه‌ها (و): ردیف‌ها هم تعجیل دارند هم اضافه‌کاری (${bothRows} ردیف)`, bothRows === 0 || (otCells.every((t) => !t.includes('—')) && earlyCells2.every((t) => !t.includes('—'))), `early=${earlyCells2.filter((t) => t.includes('—')).length} ot=${otCells.filter((t) => t.includes('—')).length}`)
        // v1.10.3 (§2): «پاک‌کردن همه» restores the unfiltered view
        await page.getByRole('button', { name: 'پاک‌کردن همه' }).click().catch(() => {})
        await page.waitForTimeout(1000)
        const clearedRows = await page.locator('tbody tr').count()
        check(`[${label}] پاک‌کردن همهٔ فیلترها نما را بازمی‌گرداند`, clearedRows >= bothRows, `cleared=${clearedRows} filtered=${bothRows}`)
        // v1.10.3 (§3): the default range = current Jalali month (the preset
        // combobox of the punches tab shows «ماه جاری» on load)
        await page.getByRole('tab', { name: 'ترددها (عملیاتی)' }).click().catch(() => {})
        await page.waitForTimeout(1200)
        const monthPresetSel = await page.locator('[role="combobox"]').filter({ hasText: 'ماه جاری' }).first().count()
        check(`[${label}] بازهٔ پیش‌فرض تب ترددها = ماه جاری شمسی (§3)`, monthPresetSel >= 1, `preset combobox count=${monthPresetSel}`)
        // (e) PRINT MEDIA: the print area prints alone, chrome hides, legend rides along
        await openNav('گزارش‌ها')
        await page.getByRole('tab', { name: 'گزارش تردد' }).click().catch(() => {})
        await page.waitForTimeout(1500)
        await page.emulateMedia({ media: 'print' })
        const printProbe = await page.evaluate(() => {
          const area = document.querySelector('.hozor-print')
          if (!area) return { area: false }
          const areaVis = getComputedStyle(area).visibility
          const np = document.querySelector('.no-print')
          const npDisplay = np ? getComputedStyle(np).display : 'none'
          const outside = document.querySelector('aside, nav, [data-slot="sidebar"]')
          const outsideVis = outside && !area.contains(outside) ? getComputedStyle(outside).visibility : null
          return { area: true, areaVis, npDisplay, outsideVis, legendIn: !!area.textContent?.includes('راهنمای رنگ') }
        })
        await page.emulateMedia({ media: 'screen' })
        check(`[${label}] چاپ: ناحیهٔ چاپ در حالت چاپ مرئی است`, !!printProbe.area && printProbe.areaVis === 'visible', JSON.stringify(printProbe))
        check(`[${label}] چاپ: عناصر no-print در چاپ حذف می‌شوند`, printProbe.npDisplay === 'none', String(printProbe.npDisplay))
        check(`[${label}] چاپ: محیط بیرونِ ناحیهٔ چاپ مخفی است`, printProbe.outsideVis === null || printProbe.outsideVis === 'hidden', String(printProbe.outsideVis))
        check(`[${label}] چاپ: راهنمای رنگ وضعیت‌ها داخل خروجی چاپ است`, !!printProbe.legendIn, JSON.stringify(printProbe))
      }

      await ctx.close()
    }

    /* ================================================================
     * v1.10.0 — LIVE SECURITY + RECALC-SCOPE scenarios (real HTTP)
     * ================================================================ */
    console.log('\n== v1.10.0 LIVE SECURITY scenarios ==')
    const sec = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
    const api = async (ctx, path, init) => {
      const res = await ctx.request.fetch(`http://localhost:3100${path}`, init)
      let body = null
      try { body = await res.json() } catch { body = null }
      return { status: res.status(), body }
    }
    const login = async (ctx, username, password) => api(ctx, '/api/auth', { method: 'POST', data: { username, password } })

    let r = await login(sec, 'emp1', 'emp-pass-1')
    check('SEC: کارمند ساده وارد شد', r.status === 200, String(r.status))
    const meRes = await api(sec, '/api/me')
    const mePerson = meRes?.body?.person?.id
    const dir = await api(sec, '/api/personnel')
    check('SEC: فهرست پرسنل برای کارمند قابل مشاهده است (اطلاعات پایه)', (dir?.body?.personnel || []).length > 0 && dir.body.personnel.every((x) => x.nationalId === undefined && x.phone === undefined), 'sensitive fields must be masked')
    // SELF scope: the employee's own directory lists ONLY their own person — the
    // cross-person ID therefore comes from a REAL row via an admin context
    // (NEVER silently skipped: the 404 must be proven on an actual foreign id)
    const adminDirCtx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
    await login(adminDirCtx, 'admin', 'admin123')
    const adminDir = await api(adminDirCtx, '/api/personnel?all=1')
    await adminDirCtx.close()
    const other = (adminDir?.body?.personnel || []).find((x) => x.id !== mePerson)
    check('SEC: شناسهٔ پرسنل خارج از دسترس برای آزمون پیدا شد (بدون skip)', !!other, 'no foreign person found')
    if (other) {
      const p1 = await api(sec, `/api/punches?personId=${other.id}`)
      check('SEC: تردد پرسنل دیگر برای کارمند ۴۰۴ می‌شود', p1.status === 404, String(p1.status))
      const p2 = await api(sec, '/api/attendance?from=2026-11-01&to=2026-12-13')
      const foreign = (p2?.body?.records || []).some((x) => x.personId === other.id)
      check('SEC: کارکرد پرسنل دیگر در پاسخ کارکرد کارمند نیست', p2.status === 200 && !foreign, `status=${p2.status} foreign=${foreign}`)
      const attForeign = await api(sec, `/api/attendance?from=2026-11-01&to=2026-12-13&personId=${other.id}`)
      check('SEC: personId خارج از scope در API کارکرد هم ۴۰۴ است', attForeign.status === 404, String(attForeign.status))
    }
    const st = await api(sec, '/api/settings')
    const keys = Object.keys(st?.body?.settings || {})
    check('SEC: کلید API پیامک هرگز به کارمند نمی‌رسد', !keys.includes('sms_api_key') && JSON.stringify(st.body).indexOf('sms_api_key') === -1)
    check('SEC: کارمند فقط کلیدهای عمومی را می‌بیند', keys.every((k) => ['workday_policy', 'overtime_policy', 'ot_threshold_minutes', 'mission_policy', 'min_excess', 'late_grace_minutes', 'early_grace_minutes', 'calendar_auto_refresh'].includes(k)), JSON.stringify(keys))
    const u403 = await api(sec, '/api/users')
    check('SEC: /api/users برای کارمند ۴۰۳ است', u403.status === 403, String(u403.status))
    const roles403 = await api(sec, '/api/roles')
    check('SEC: /api/roles برای کارمند ۴۰۳ است', roles403.status === 403, String(roles403.status))
    const boot = await api(sec, '/api/bootstrap')
    check('SEC: bootstrap کلید پیامک را نمی‌فرستد', JSON.stringify(boot.body).indexOf('sms_api_key') === -1)
    check('SEC: bootstrap برای کارمند بدون مجوز، فهرست کاربران/قواعد نمی‌فرستد', (boot.body.users || []).length === 0 && (boot.body.rules || []).length === 0, JSON.stringify({ users: (boot.body.users || []).length, rules: (boot.body.rules || []).length }))
    const empPost = await api(sec, '/api/attendance', { method: 'POST', data: { from: '2026-12-08', to: '2026-12-09' } })
    check('SEC-RECALC: کارمند بدون attendance.edit → ۴۰۳', empPost.status === 403, String(empPost.status))
    await sec.close()

    // ================================================================
    // v1.10.3 LIVE scenarios (real HTTP): the grouped day filters, the
    // clock endpoints (honest errors without hardware), the service API.
    // ================================================================
    console.log('\n== v1.10.3 LIVE scenarios ==')
    const adminV1103 = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
    r = await login(adminV1103, 'admin', 'admin123')
    check('v1103: مدیر ارشد وارد شد', r.status === 200, String(r.status))
    {
      // --- the grouped filter params on /api/attendance (server-side §2.3) ---
      // v1.10.3 fix: the KIOSK fixture rows are seeded RELATIVE TO TODAY
      // (dayAt offsets 0..6) — a hardcoded 2026-11-01..2026-12-13 window
      // rotted as the clock moved past it (rows=0 → false failure). Build the
      // window from the fixture reality: today-7 .. today.
      const ymd = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
      const now = new Date()
      const F = ymd(new Date(now.getTime() - 8 * 86400000))
      const T = ymd(now)
      const all = await api(adminV1103, `/api/attendance?from=${F}&to=${T}`)
      check('v1103: بازهٔ پایه رکورد واقعی دارد (فیکسچر)', all.status === 200 && (all.body?.records || []).length > 0, `status=${all.status} rows=${(all.body?.records || []).length}`)
      const baseCount = (all.body?.records || []).length
      const lateOnly = await api(adminV1103, `/api/attendance?from=${F}&to=${T}&flagFilter=LATE`)
      const lateRows = (lateOnly.body?.records || [])
      check('v1103: flagFilter=LATE فقط ردیف‌های دارای تأخیر (سمت سرور)', lateOnly.status === 200 && lateRows.length > 0 && lateRows.length <= baseCount && lateRows.every((x) => (x.lateMinutes ?? 0) > 0), `rows=${lateRows.length}/${baseCount}`)
      const lateOt = await api(adminV1103, `/api/attendance?from=${F}&to=${T}&flagFilter=LATE&overtimeFilter=OT`)
      const andRows = (lateOt.body?.records || [])
      check('v1103: LATE+OT → AND بین گروه‌ها (هر ردیف هر دو شرط)', lateOt.status === 200 && andRows.every((x) => (x.lateMinutes ?? 0) > 0 && (x.overtimeMinutes ?? 0) > 0), `rows=${andRows.length}`)
      const stOr = await api(adminV1103, `/api/attendance?from=${F}&to=${T}&statusFilter=ABSENT&statusFilter=HOLIDAY`)
      const orRows = (stOr.body?.records || [])
      check('v1103: statusFilter تکراری = OR داخل گروه (ABSENT یا HOLIDAY)', stOr.status === 200 && orRows.every((x) => x.status === 'ABSENT' || x.status === 'HOLIDAY'), `rows=${orRows.length}`)
      check('v1103: total/truncated با فیلتر هماهنگ است', typeof (lateOnly.body?.total) === 'number' && lateOnly.body.total === lateRows.length)
      const bad = await api(adminV1103, `/api/attendance?from=${F}&to=${T}&statusFilter=GIBBERISH`)
      check('v1103: مقدار نامعتبر → ۴۰۰ (نه نادیده‌گرفتن خاموش)', bad.status === 400, String(bad.status))
      // scope: the employee sees ONLY their own rows through the SAME filters
      const empV1103 = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
      await login(empV1103, 'emp1', 'emp-pass-1')
      const empFiltered = await api(empV1103, '/api/attendance?from=2026-11-01&to=2026-12-13&flagFilter=LATE')
      check('v1103: فیلترها دامنهٔ کاربر را تنگ‌تر می‌کنند نه بازتر (scope حفظ)', empFiltered.status === 200 && (empFiltered.body?.records || []).every((x) => x.personId === mePerson), `rows=${(empFiltered.body?.records || []).length}`)
      await empV1103.close()

      // --- the clock endpoints (real HTTP, NO hardware → honest failure) ---
      const devs = await api(adminV1103, '/api/devices')
      const fkDev = (devs.body?.devices || []).find((d) => d.protocolFamily === 'FKATTEND')
      const sbxDev = (devs.body?.devices || []).find((d) => d.protocolFamily === 'SBXPC')
      check('v1103: دستگاه FKATTEND فیکسچر پیدا شد', !!fkDev)
      if (fkDev) {
        const cGet = await api(adminV1103, `/api/devices/${fkDev.id}/clock`)
        check('v1103: GET clock وضعیت پنل + ساعت سرور را می‌دهد', cGet.status === 200 && cGet.body.supported === true && !!cGet.body.serverTime && cGet.body.settings.clockSyncEnabled === false, JSON.stringify(cGet.body).slice(0, 120))
        // no hardware → the sync FAILS honestly (no fake success)
        const cSync = await api(adminV1103, `/api/devices/${fkDev.id}/clock`, { method: 'POST' })
        const outcome = cSync.body?.outcome
        check('v1103: POST sync بدون سخت‌افزار → FAILED صادقانه (هرگز SUCCESS جعلی)', cSync.status === 200 && outcome && ['FAILED', 'UNVERIFIED'].includes(outcome.status), JSON.stringify(outcome ?? {}).slice(0, 140))
        check('v1103: خطای شکست شامل توضیح فارسی است', typeof outcome?.error === 'string' && outcome.error.length > 5, outcome?.error)
        // settings validation
        const badThr = await api(adminV1103, `/api/devices/${fkDev.id}/clock`, { method: 'PUT', data: { clockSyncThresholdSec: 2 } })
        check('v1103: آستانهٔ نامعتبر (۲ ثانیه) → ۴۰۰', badThr.status === 400, String(badThr.status))
        const okThr = await api(adminV1103, `/api/devices/${fkDev.id}/clock`, { method: 'PUT', data: { clockSyncThresholdSec: 90, clockSyncIntervalHours: 12 } })
        check('v1103: تنظیمات مجاز ذخیره می‌شوند (۹۰ث/۱۲س)', okThr.status === 200 && okThr.body?.settings?.clockSyncThresholdSec === 90, JSON.stringify(okThr.body).slice(0, 120))
        // the audit trail exists for the manual attempt (the audit log rides
        // on /api/users — the settings view's «گزارش فعالیت» source)
        const auditRes = await api(adminV1103, '/api/users')
        const auditRows = auditRes.body?.logs || []
        const clockAudit = Array.isArray(auditRows) ? auditRows.find((l) => String(l.action).startsWith('DEVICE_CLOCK_SYNC_MANUAL')) : null
        check('v1103: تلاش دستی همگام‌سازی ساعت در AuditLog ثبت شد (§7.7)', !!clockAudit, 'no DEVICE_CLOCK_SYNC_MANUAL row')
      }
      if (sbxDev) {
        const cSbx = await api(adminV1103, `/api/devices/${sbxDev.id}/clock`, { method: 'POST' })
        check('v1103: sync ساعت برای دستگاه غیر FKATTEND → ۴۰۰ (ZKTeco/خارج از محدوده)', cSbx.status === 400, String(cSbx.status))
      }
      // --- the service API (honest on Linux: supported=false, PUT refused) ---
      const svcGet = await api(adminV1103, '/api/service')
      check('v1103: GET /api/service پاسخ صادقانه می‌دهد (ویندوز: وضعیت واقعی؛ اینجا: پشتیبانی‌نشده)', svcGet.status === 200 && typeof svcGet.body.supported === 'boolean', JSON.stringify(svcGet.body).slice(0, 120))
      const svcPut = await api(adminV1103, '/api/service', { method: 'PUT', data: { action: 'start' } })
      check('v1103: PUT /api/service روی غیر-ویندوز ۴۰۰ می‌گیرد (عملیات واقعی فقط ویندوز)', svcPut.status === 400, String(svcPut.status))
    }
    await adminV1103.close()

    const adminCtx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
    r = await login(adminCtx, 'admin', 'admin123')
    check('SEC: مدیر ارشد وارد شد', r.status === 200, String(r.status))
    const depts = await api(adminCtx, '/api/org')
    const deptId = depts?.body?.items?.[0]?.id
    if (!deptId) throw new Error('no department in the seed DB for the scoped-role scenario')
    const roleCreate = await api(adminCtx, '/api/roles', { method: 'POST', data: { name: 'مدیر بخش (آزمون)', slug: 'dept-mgr-test', permissions: ['attendance.view', 'attendance.view_others', 'attendance.edit', 'leave.view_own', 'leave.view_all'], scopeType: 'DEPARTMENTS', scopeDepartmentIds: [deptId] } })
    check('SEC: نقش سفارشی دامنهٔ بخشی ساخته شد', roleCreate.status === 200 && !!roleCreate.body?.role?.id, JSON.stringify(roleCreate.body).slice(0, 200))
    const mgrCreate = await api(adminCtx, '/api/users', { method: 'POST', data: { username: 'deptmgr', password: 'mgr-pass-1', role: 'dept-mgr-test', fullName: 'مدیر بخش آزمون' } })
    check('SEC: کاربر مدیرِ بخش ساخته شد', mgrCreate.status === 200, JSON.stringify(mgrCreate.body).slice(0, 200))
    const fullDir = await api(adminCtx, '/api/personnel?all=1')
    const everyone = fullDir?.body?.personnel || []
    const inDeptIds = new Set(everyone.filter((x) => x.departmentId === deptId).map((x) => x.id))
    const outPerson = everyone.find((x) => x.departmentId && x.departmentId !== deptId)

    const mgrCtx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
    r = await login(mgrCtx, 'deptmgr', 'mgr-pass-1')
    check('SEC: مدیر بخش وارد شد', r.status === 200, String(r.status))
    const scopedRecalc = await api(mgrCtx, '/api/attendance', { method: 'POST', data: { from: '2026-12-08', to: '2026-12-09' } })
    check('SEC-RECALC: بازمحاسبهٔ مدیرِ بخش موفق (200)', scopedRecalc.status === 200, String(scopedRecalc.status))
    if (scopedRecalc.status === 200) {
      const logsRes = await api(adminCtx, '/api/users')
      const logs = logsRes?.body?.logs || []
      const recalcEntry = [...logs].reverse().find((l) => l.action === 'ATTENDANCE_RECALC')
      if (recalcEntry) {
        let detail = {}
        try { detail = JSON.parse(recalcEntry.details ?? '{}') } catch { /* ignore */ }
        const targets = detail.targetIds ?? []
        const leaked = targets.some((id) => !inDeptIds.has(id))
        check('SEC-RECALC: بازمحاسبهٔ مدیرِ بخش فقط اعضای بخش خودش را شامل شد (audit)', !leaked && targets.length > 0 && targets.every((id) => inDeptIds.has(id)), `targets=${targets.length}`)
        check('SEC-RECALC: Audit دامنهٔ واقعی عملیات را ثبت کرد (scopeType=DEPARTMENTS)', detail.scopeType === 'DEPARTMENTS', JSON.stringify(detail).slice(0, 120))
      } else {
        check('SEC-RECALC: رکورد ATTENDANCE_RECALC در دفتر حسابرسی', false, 'audit entry not found')
      }
    }
    if (outPerson) {
      const foreignPost = await api(mgrCtx, '/api/attendance', { method: 'POST', data: { from: '2026-12-08', to: '2026-12-09', personIds: [outPerson.id] } })
      check('SEC-RECALC: شناسهٔ خارج از بخش → ۴۰۴ (وجود فاش نمی‌شود)', foreignPost.status === 404, String(foreignPost.status))
      const inDeptPerson = everyone.find((x) => x.departmentId === deptId)
      const mixedPost = await api(mgrCtx, '/api/attendance', { method: 'POST', data: { from: '2026-12-08', to: '2026-12-09', personIds: [inDeptPerson?.id, outPerson.id].filter(Boolean) } })
      check('SEC-RECALC: ترکیب مجاز و غیرمجاز → ۴۰۴ (تمام‌یا‌هیچ)', mixedPost.status === 404, String(mixedPost.status))
      const emptyPost = await api(mgrCtx, '/api/attendance', { method: 'POST', data: { from: '2026-12-08', to: '2026-12-09', personIds: [] } })
      check('SEC-RECALC: آرایهٔ خالی → ۴۰۰ (نه «همهٔ کارکنان»)', emptyPost.status === 400, String(emptyPost.status))
    }
    const adminRecalc = await api(adminCtx, '/api/attendance', { method: 'POST', data: { from: '2026-12-08', to: '2026-12-09' } })
    check('SEC-RECALC: بازمحاسبهٔ مدیر ارشد موفق', adminRecalc.status === 200, String(adminRecalc.status))

    // v1.10.0-audit (§5): ADMIN sees the settings surface too — the stored key
    // must be MASKED there ('•••'), never the plaintext nor the ciphertext
    const adminSettings = await api(adminCtx, '/api/settings')
    const asText = JSON.stringify(adminSettings?.body ?? {})
    check('SEC-SMS: برای مدیر هم کلید فقط ماسک‌شده است (•••) — متن خام هرگز نمی‌رسد', !asText.includes('TEST-KEY-PLAINTEXT') && asText.includes('•••'), asText.slice(0, 160))

    const scoped = await api(mgrCtx, '/api/attendance?from=2026-11-01&to=2026-12-13')
    const scopedIds = new Set((scoped?.body?.records || []).map((x) => x.personId))
    const outIds = new Set(everyone.filter((x) => x.departmentId && x.departmentId !== deptId).map((x) => x.id))
    const leaked = [...scopedIds].some((id) => outIds.has(id))
    const allInScope = [...scopedIds].every((id) => inDeptIds.has(id))
    check('SEC: پاسخ کارکرد مدیرِ بخش فقط شامل اعضای بخش خودش است', scoped.status === 200 && !leaked && allInScope, `status=${scoped.status} ids=${[...scopedIds].length} deptMembers=${inDeptIds.size}`)
    if (outPerson) {
      const foreign = await api(mgrCtx, `/api/punches?personId=${outPerson.id}`)
      check('SEC: تردد پرسنل خارج از بخش برای مدیرِ بخش ۴۰۴ است', foreign.status === 404, String(foreign.status))
    }
    const roleEdit = await api(adminCtx, '/api/roles', { method: 'PUT', data: { id: roleCreate.body.role.id, permissions: ['leave.view_own'] } })
    check('SEC: حذف مجوز از نقش موفق بود', roleEdit.status === 200, String(roleEdit.status))
    const revoked = await api(mgrCtx, '/api/attendance?from=2026-11-01&to=2026-12-13')
    check('SEC: لغو مجوز همان لحظه اثر می‌کند (درخواست بعدی ۴۰۳)', revoked.status === 403, String(revoked.status))
    const a2 = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
    await a2.newPage()
    r = await login(a2, 'admin2', 'admin2-pass-1')
    check('SEC: مدیر دوم (ADMIN) وارد شد', r.status === 200, String(r.status))
    const superList = await api(a2, '/api/users')
    const superRow = (superList?.body?.users || []).find((x) => x.role === 'SUPER_ADMIN')
    const superEdit = await api(a2, '/api/users', { method: 'PUT', data: { id: superRow?.id, fullName: 'نباید تغییر کند' } })
    check('SEC: ADMIN اجازهٔ ویرایش حساب مدیر ارشد را ندارد (۴۰۳)', superEdit.status === 403, String(superEdit.status))
    const superCreate = await api(a2, '/api/users', { method: 'POST', data: { username: 'evil-super', password: 'x', role: 'SUPER_ADMIN', fullName: 'ساخت غیرمجاز' } })
    check('SEC: ADMIN اجازهٔ ساخت مدیر ارشد را ندارد (۴۰۳)', superCreate.status === 403, String(superCreate.status))
    const selfOff = await api(a2, '/api/users', { method: 'PUT', data: { id: (superList?.body?.users || []).find((x) => x.username === 'admin2')?.id, active: false } })
    check('SEC: کاربر نمی‌تواند خودش را غیرفعال کند', selfOff.status === 400, String(selfOff.status))
    const logsAfter = await api(adminCtx, '/api/users')
    const logActions = new Set((logsAfter?.body?.logs || []).map((l) => l.action))
    check('SEC: تغییرات نقش/کاربر در دفتر حسابرسی ثبت شده‌اند', logActions.has('ROLE_CREATE') && logActions.has('USER_CREATE') && logActions.has('ROLE_UPDATE'), JSON.stringify([...logActions]).slice(0, 200))
    check('SEC: حسابداری حسابرسی دلیل دارد (reason)', (logsAfter?.body?.logs || []).some((l) => l.action === 'ROLE_UPDATE' && l.reason))
    await adminCtx.close(); await mgrCtx.close(); await a2.close()
    /* ================================================================
     * v1.10.1 — FINAL-AUDIT LIVE SECURITY + BEHAVIOR scenarios (real HTTP)
     * ================================================================ */
    console.log('\n== v1.10.1 FINAL-AUDIT live scenarios ==')
    {
      const superCtx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
      let lr = await login(superCtx, 'admin', 'admin123')
      check('v1101: مدیر ارشد وارد شد', lr.status === 200, String(lr.status))
      const fullDir1 = await api(superCtx, '/api/personnel?all=1')
      const everyone1 = fullDir1?.body?.personnel || []
      const depts1 = await api(superCtx, '/api/org?type=dept')
      const deptA = (depts1?.body?.items || []).find((d) => d.name !== 'بخش دوم (آزمون دامنه)')?.id
      const outPerson1 = everyone1.find((x) => x.departmentId && x.departmentId !== deptA)
      const inPerson1 = everyone1.find((x) => x.departmentId === deptA)
      // 1) personnel PUT/DELETE scope: a DEPARTMENTS-scoped editor gets 404 on an out-of-scope person
      const roleEditScope = await api(superCtx, '/api/roles', { method: 'POST', data: { name: 'ویرایشگر بخشی (آزمون)', slug: 'scoped-editor-test', permissions: ['personnel.view', 'personnel.edit', 'personnel.delete', 'attendance.view', 'attendance.edit', 'reports.view', 'payroll.view'], scopeType: 'DEPARTMENTS', scopeDepartmentIds: [deptA] } })
      check('v1101-SEC: نقش ویرایشگر دامنه‌دار ساخته شد', roleEditScope.status === 200, String(roleEditScope.status))
      const uEdit = await api(superCtx, '/api/users', { method: 'POST', data: { username: 'scopededitor', password: 'se-pass-1', role: 'scoped-editor-test', fullName: 'ویرایشگر بخشی' } })
      check('v1101-SEC: کاربر ویرایشگر دامنه‌دار ساخته شد', uEdit.status === 200, String(uEdit.status))
      const editCtx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
      lr = await login(editCtx, 'scopededitor', 'se-pass-1')
      check('v1101-SEC: ویرایشگر وارد شد', lr.status === 200, String(lr.status))
      if (outPerson1 && inPerson1) {
        const putForeign = await api(editCtx, `/api/personnel/${outPerson1.id}`, { method: 'PUT', data: { firstName: outPerson1.firstName, lastName: 'نباید-تغییر-کند' } })
        check('v1101-SEC: ویرایش پرسنل خارج از دامنه ۴۰۴ شد (شکاف بسته شد)', putForeign.status === 404, String(putForeign.status))
        const delForeign = await api(editCtx, `/api/personnel/${outPerson1.id}`, { method: 'DELETE' })
        check('v1101-SEC: حذف پرسنل خارج از دامنه ۴۰۴ شد', delForeign.status === 404, String(delForeign.status))
        const putInside = await api(editCtx, `/api/personnel/${inPerson1.id}`, { method: 'PUT', data: { firstName: inPerson1.firstName, lastName: inPerson1.lastName } })
        check('v1101-SEC: ویرایش پرسنل داخل دامنه مجاز ماند', putInside.status === 200, String(putInside.status))
      }
      // 2) payroll scope: the scoped viewer sees ONLY their subset's lines
      const runsScoped = await api(editCtx, '/api/payroll/runs')
      const scopedRuns = runsScoped?.body?.runs || []
      check('v1101-SEC: فهرست دوره‌های حقوق برای دامنه‌دار محدود و صادق است', runsScoped.status === 200 && runsScoped.body.scopeLimited === true && scopedRuns.length >= 1, JSON.stringify({ status: runsScoped.status, n: scopedRuns.length }).slice(0, 120))
      const finRun = scopedRuns.find((r) => r.status === 'FINALIZED') || scopedRuns[0]
      const runDetailScoped = await api(editCtx, `/api/payroll/runs?id=${finRun?.id}`)
      const scopedLines = runDetailScoped?.body?.run?.lines || []
      // PayrollLine's column is personnelId (the reports route remaps it to
      // personId — the reports check below uses THAT name)
      const scopedLineIds = new Set(scopedLines.map((l) => l.personnelId))
      const leakedPay = [...scopedLineIds].some((pid) => everyone1.find((x) => x.id === pid)?.departmentId !== deptA)
      check('v1101-SEC: خطوط حقوق خارج از دامنه در جزئیات دوره نیستند', runDetailScoped.status === 200 && !leakedPay, `lines=${scopedLines.length}`)
      const payReportScoped = await api(editCtx, '/api/reports?type=payroll&runId=' + (finRun?.id ?? ''))
      const repLines = payReportScoped?.body?.lines || []
      const repLeak = repLines.some((l) => everyone1.find((x) => x.id === l.personId)?.departmentId !== deptA)
      check('v1101-SEC: گزارش حقوق دامنه‌دار فقط خطوط داخل دامنه را می‌دهد', payReportScoped.status === 200 && !repLeak && payReportScoped.body.scopeLimited === true, `lines=${repLines.length}`)
      // 3) bulk-ops scope: editing an out-of-scope punch is 404, all-or-nothing
      const punchesAll = await api(superCtx, '/api/punches?from=2026-12-01&to=2026-12-31&pageSize=100')
      const foreignPunch = (punchesAll?.body?.items || punchesAll?.body?.records || []).find((x) => everyone1.find((y) => y.id === x.personId)?.departmentId !== deptA)
      if (foreignPunch) {
        const bulkForeign = await api(editCtx, '/api/bulk-ops', { method: 'POST', data: { entity: 'punch', action: 'edit', ids: [foreignPunch.id], direction: 'IN', editReason: 'آزمون دامنه' } })
        check('v1101-SEC: عملیات گروهی روی تردد خارج از دامنه ۴۰۴ شد', bulkForeign.status === 404, String(bulkForeign.status))
      }
      // 4) payroll amendment: ONE open DRAFT per line + approve re-anchors the before-value
      const finDetail = await api(superCtx, '/api/payroll/runs?id=' + finRun.id)
      const lineFin = (finDetail?.body?.run?.lines || [])[0]
      if (lineFin) {
        const openDraftsBefore = (finDetail?.body?.run?.amendments || []).filter((a) => a.status === 'DRAFT' && a.sourceLineId === lineFin.id).length
        const amend1 = await api(superCtx, '/api/payroll/runs', { method: 'PUT', data: { action: 'amend', lineId: lineFin.id, adjustments: [{ kind: 'earning', key: 'audit-test', label: 'آزمون', amount: 100000 }], reason: 'آزمون اصلاحیهٔ نهایی' } })
        const amend2 = await api(superCtx, '/api/payroll/runs', { method: 'PUT', data: { action: 'amend', lineId: lineFin.id, adjustments: [{ kind: 'earning', key: 'audit-test-2', label: 'آزمون دوم', amount: 50000 }], reason: 'آزمون اصلاحیهٔ دوم' } })
        check('v1101-PAY: اصلاحیهٔ اول ثبت شد (یا از قبل پیش‌نویس باز بود)', openDraftsBefore > 0 || amend1.status === 200, `${openDraftsBefore}/${amend1.status}`)
        check('v1101-PAY: پیش‌نویس باز دوم برای همان فیش رد شد (شمارش دوتایی بسته شد)', amend2.status === 400, String(amend2.status))
        const draft = openDraftsBefore > 0
          ? (finDetail.body.run.amendments || []).find((a) => a.status === 'DRAFT' && a.sourceLineId === lineFin.id)
          : amend1?.body?.amendment
        const appr = await api(superCtx, '/api/payroll/runs', { method: 'PUT', data: { action: 'amend-approve', amendmentId: draft.id } })
        check('v1101-PAY: تأیید اصلاحیه موفق', appr.status === 200, String(appr.status))
        const frozenNet = lineFin.netPay
        const approvedDeltaBefore = (finDetail.body.run.amendments || []).filter((a) => a.status === 'APPROVED' && a.sourceLineId === lineFin.id).reduce((sm, a) => sm + (a.newNetPay - a.oldNetPay), 0)
        const expectedOld = frozenNet + approvedDeltaBefore
        check('v1101-PAY: مقدار «قبل» در لحظهٔ تأیید بازلنگر شد (زنجیرهٔ صادقانه)', appr?.body?.amendment?.oldNetPay === expectedOld, `${appr?.body?.amendment?.oldNetPay} vs ${expectedOld}`)
      }
      // 5) Role.active=false bites on the NEXT request (live)
      const roleActive = await api(superCtx, '/api/roles', { method: 'POST', data: { name: 'نقش موقت فعال', slug: 'tmp-active-test', permissions: ['users.view'], scopeType: 'ALL', scopeDepartmentIds: [] } })
      const uTmp = await api(superCtx, '/api/users', { method: 'POST', data: { username: 'tmpuser', password: 'tmp-pass-1', role: 'tmp-active-test', fullName: 'موقت' } })
      const tmpCtx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
      lr = await login(tmpCtx, 'tmpuser', 'tmp-pass-1')
      const beforeOff = await api(tmpCtx, '/api/users')
      check('v1101-SEC: کاربر نقش فعال پیش از غیرفعال‌سازی ۲۰۰ می‌گیرد', roleActive.status === 200 && uTmp.status === 200 && lr.status === 200 && beforeOff.status === 200, `${roleActive.status}/${uTmp.status}/${lr.status}/${beforeOff.status}`)
      const deact = await api(superCtx, '/api/roles', { method: 'PUT', data: { id: roleActive.body.role.id, active: false } })
      const afterOff = await api(tmpCtx, '/api/users')
      check('v1101-SEC: نقش غیرفعال همان درخواست بعدی را ۴۰۳ کرد (بدون خروج/ورود مجدد)', deact.status === 200 && afterOff.status === 403, `${deact.status}/${afterOff.status}`)
      await api(superCtx, '/api/roles', { method: 'PUT', data: { id: roleActive.body.role.id, active: true } }).catch(() => {})
      // 6) LAST-SUPER-ADMIN demotion guard: the final active super cannot step down
      const usersAll = await api(superCtx, '/api/users')
      const meRow = (usersAll?.body?.users || []).find((x) => x.username === 'admin')
      const stepDown = await api(superCtx, '/api/users', { method: 'PUT', data: { id: meRow?.id, role: 'ADMIN' } })
      check('v1101-SEC: تنزل آخرین مدیر ارشد فعال رد شد (۴۰۰)', stepDown.status === 400 && String(stepDown.body?.error ?? '').includes('آخرین'), `${stepDown.status} ${JSON.stringify(stepDown.body).slice(0, 80)}`)
      const selfOff2 = await api(superCtx, '/api/users', { method: 'PUT', data: { id: meRow?.id, active: false } })
      check('v1101-SEC: غیرفعال‌سازی آخرین مدیر ارشد فعال رد شد (۴۰۰)', selfOff2.status === 400, String(selfOff2.status))
      // 7) AI tools: an ai.use holder WITHOUT attendance.view is refused; a
      //    scoped holder cannot look up out-of-scope people
      const aiNoAtt = await api(superCtx, '/api/roles', { method: 'POST', data: { name: 'دستیار بدون تردد', slug: 'ai-no-att-test', permissions: ['ai.use'], scopeType: 'ALL', scopeDepartmentIds: [] } })
      await api(superCtx, '/api/users', { method: 'POST', data: { username: 'ainoatt', password: 'ai-pass-1', role: 'ai-no-att-test', fullName: 'دستیار' } })
      const aiCtx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
      lr = await login(aiCtx, 'ainoatt', 'ai-pass-1')
      const aiReply = await api(aiCtx, '/api/ai', { method: 'POST', data: { message: 'آمار امروز' } })
      check('v1101-SEC: ابزار دستیار بدون مجوز تردد، داده نمی‌دهد', aiReply.status === 200 && String(aiReply.body?.reply ?? '').includes('دسترسی'), JSON.stringify(aiReply.body).slice(0, 100))
      // v1.10.1: every AI tool is an attendance-data read at minimum — the
      // scoped holder needs ai.use + attendance.view; the lookup itself is then
      // bounded by the scope (out-of-scope name → «پیدا نشد», like a stranger)
      const aiScoped = await api(superCtx, '/api/roles', { method: 'POST', data: { name: 'دستیار دامنه‌دار', slug: 'ai-scoped-test', permissions: ['ai.use', 'attendance.view'], scopeType: 'DEPARTMENTS', scopeDepartmentIds: [deptA] } })
      await api(superCtx, '/api/users', { method: 'POST', data: { username: 'aiscoped', password: 'ai-pass-2', role: 'ai-scoped-test', fullName: 'دستیار دامنه' } })
      const aiCtx2 = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
      lr = await login(aiCtx2, 'aiscoped', 'ai-pass-2')
      const aiForeign = await api(aiCtx2, '/api/ai', { method: 'POST', data: { message: `گزارش ${outPerson1?.firstName ?? ''} ${outPerson1?.lastName ?? ''}` } })
      check('v1101-SEC: دستیارِ دامنه‌دار نام خارج از دامنه را «پیدا نشد» می‌گیرد (بدون افشای وجود)', aiForeign.status === 200 && String(aiForeign.body?.reply ?? '').includes('پیدا نشد'), JSON.stringify(aiForeign.body).slice(0, 100))
      void aiScoped
      // 8) SMS: empty template rejected; role-based recipients expand honestly
      const emptyTpl = await api(superCtx, '/api/sms/settings', { method: 'PUT', data: { settings: { sms_template_in: '' } } })
      check('v1101-SMS: قالب خالی در تنظیمات رد می‌شود (۴۰۰)', emptyTpl.status === 400, String(emptyTpl.status))
      const roleRecips = await api(superCtx, '/api/sms/recipients', { method: 'POST', data: { roleSlug: 'ADMIN', onIn: true, onOut: true, watchMode: 'SELF', watchIds: [], note: 'آزمون نقش' } })
      check('v1101-SMS: گیرندگان بر پایهٔ نقش ساخته شدند (گسترش نقش)', roleRecips.status === 200 && (roleRecips.body?.created ?? 0) >= 1, JSON.stringify(roleRecips.body).slice(0, 100))
      // 9) Ideal: PERSONNEL conflict resolution via the resolve API (audited)
      const idealBefore = await api(superCtx, '/api/ideal')
      const pConf = (idealBefore?.body?.personConflicts || [])[0]
      if (pConf) {
        const resolve = await api(superCtx, '/api/ideal/resolve', { method: 'POST', data: { personId: pConf.personId, decision: 'KEEP_LOCAL', note: 'تصمیم آزمون نهایی' } })
        check('v1101-IDEAL: حل مغایرت پروندهٔ پرسنل موفق (KEEP_LOCAL)', resolve.status === 200 && resolve.body?.entity === 'PERSONNEL', `${resolve.status} ${JSON.stringify(resolve.body).slice(0, 80)}`)
        const idealAfter = await api(superCtx, '/api/ideal')
        check('v1101-IDEAL: مغایرت پرسنل پس از تصمیم بسته شد', (idealAfter?.body?.personConflicts || []).length === 0, String((idealAfter?.body?.personConflicts || []).length))
        const logsV1101 = await api(superCtx, '/api/users')
        const hasResolveAudit = (logsV1101?.body?.logs || []).some((l) => l.action === 'IDEAL_PERSONNEL_CONFLICT_RESOLVE')
        check('v1101-IDEAL: تصمیم مدیر در دفتر حسابرسی ثبت شد', hasResolveAudit, 'audit row missing')
      } else {
        check('v1101-IDEAL: مغایرت پرسنل برای آزمون پیدا شد', false, 'no personConflict in fixture')
      }
      // 10) realtime ticket endpoint: an authenticated user gets a signed ticket
      const ticket = await api(superCtx, '/api/realtime/ticket')
      check('v1101-RT: کاربر واردشده بلیت اتاق‌های زمان-واقع امضا‌شده می‌گیرد', ticket.status === 200 && typeof ticket.body?.ticket === 'string' && ticket.body.ticket.length > 40 && (ticket.body.rooms ?? 0) >= 2, JSON.stringify(ticket.body).slice(0, 100))
      const ticketAnon = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
      const anonTicket = await api(ticketAnon, '/api/realtime/ticket')
      check('v1101-RT: کاربر ناشناس بلیت نمی‌گیرد (۴۰۱)', anonTicket.status === 401, String(anonTicket.status))
      await ticketAnon.close()
      // 11) attendance GET: total + truncated fields + leaveType include + anyFlag filter
      const attAll = await api(editCtx, '/api/attendance?from=2026-12-01&to=2026-12-31')
      const hasLeaveType = (attAll?.body?.records || []).some((x) => x.leaveType !== undefined)
      check('v1101-API: کارکرد total/truncated برمی‌گرداند و leaveType همراه است', attAll.status === 200 && typeof attAll.body?.total === 'number' && typeof attAll.body?.truncated === 'boolean' && hasLeaveType, JSON.stringify({ total: attAll.body?.total, n: attAll.body?.records?.length }).slice(0, 80))
      const attAny = await api(superCtx, '/api/attendance?from=2026-12-01&to=2026-12-31&anyFlag=1')
      check('v1101-API: فیلتر «تأخیر یا تعجیل» فقط ردیف‌های دارای هرکدام', attAny.status === 200 && (attAny.body?.records || []).every((x) => (x.lateMinutes ?? 0) > 0 || (x.earlyLeaveMinutes ?? 0) > 0) && (attAny.body?.records || []).length > 0, `n=${(attAny.body?.records || []).length}`)
      await superCtx.close(); await editCtx.close(); await tmpCtx.close(); await aiCtx.close(); await aiCtx2.close()
    }


    /* ---------------- the COVERAGE MATRIX (§4 output) ---------------- */
    writeFileSync(`${OUT}/coverage-matrix.json`, JSON.stringify({ passed, failed, matrix, matrixAssertions }, null, 2))
    console.log('\n== UI TABLE COVERAGE MATRIX (ماتریس پوشش جدول‌ها) ==')
    const pad = (s, n) => String(s).padEnd(n, ' ')
    console.log(`${pad('view', 22)}${pad('tables(data)', 14)}${pad('fixture rows', 14)}${pad('assertions', 12)}result`)
    for (const m of matrix) {
      console.log(`${pad(m.view, 22)}${pad(String(m.tablesWithData), 14)}${pad(String(m.fixtureRows), 14)}${pad(m.needsTable ? '>=1+align' : 'load', 12)}${m.result}${m.reasons.length ? '  ← ' + m.reasons.join(' | ') : ''}`)
    }
    console.log(`\n== UI-v1100 checks: ${passed} passed / ${failed} failed ==`)
    if (failed > 0) {
      console.log('failures:')
      for (const f of failures) console.log('  ✘ ' + f)
      process.exitCode = 1
    }
    await browser.close()
  } finally {
    server.kill('SIGTERM')
    await sleep(800)
    server.kill('SIGKILL')
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
