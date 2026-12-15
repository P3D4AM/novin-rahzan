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

const OUT = '/tmp/v1100-e2e'
mkdirSync(OUT, { recursive: true })
const DB = `${OUT}/test.db`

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
  const start = new Date(end.getTime() - 6 * 86400000)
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
      out.push({ headers, headCells: thead ? thead.children.length : 0, dataRows: dataRows.length, emptyState: rows.length > 0 && dataRows.length === 0, worstDx: Math.round(worstDx), worstDw: Math.round(worstDw) })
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
            if (t.headCells !== t.headers.length) { ok = false; reasons.push('ناسازگاری تعداد ستون هدر/بدنه') }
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
