/**
 * v1.9.2 test suite — device DIRECTION semantics + the full raw→operational
 * chain, against the EVIDENCE extracted from the vendor's own software
 * (docs/DIRECTION-PROTOCOLS.md — enumGLogIOMode, GetIdTerafic, the SBXPC
 * OCX signature and the 918/918 "IN" real-device log).
 * =====================================================================
 * Two layers:
 *   [pure] src/lib/direction.ts mappings, the workday closing rule
 *          (attributePunchWorkday) and pairing regression guards — no db.
 *   [db]   the REAL ingest pipeline (ingestRawPunches) with FKATTEND and
 *          SBXPC records: RawPunch.direction + PunchRecord.deviceDirection
 *          + PunchRecord.direction (engine AUTO for direction-less clocks)
 *          — the RawPunch→PunchRecord→(API row)→UI chain's storage layer.
 *
 * Run: npx tsx scripts/test-direction.ts
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { generateTestDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = path.resolve(__dirname, '.test-direction-tmp')
fs.mkdirSync(TMP, { recursive: true })

let assertionsPassed = 0
let assertionsFailed = 0
let sectionsPassed = 0
let sectionsFailed = 0
let currentSectionFailed = false

function section(t: string) {
  console.log(`\n━━━ ${t}`)
  currentSectionFailed = false
}
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { assertionsPassed++; console.log(`  ✔ ${name}`) }
  else {
    assertionsFailed++; currentSectionFailed = true
    console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`)
  }
}
async function runSection(t: string, body: () => Promise<void>) {
  section(t)
  try { await body() } catch (err) {
    currentSectionFailed = true
    console.log(`  ✘ SECTION CRASHED: ${(err as Error)?.stack ?? err}`)
  }
  if (currentSectionFailed) sectionsFailed++
  else sectionsPassed++
}

const TEHRAN = (y: number, m: number, d: number, h = 0, mi = 0) => {
  // build the instant via the app's own tz helper semantics: Tehran wall
  // clock → UTC (fixed +03:30 — no DST since 2022)
  return new Date(Date.UTC(y, m - 1, d, h, mi) - 3.5 * 3600 * 1000)
}

async function main() {
  // =====================================================================
  // [pure] direction.ts — the vendor's own enum/text semantics
  // =====================================================================
  const {
    fkInOutModeToDirection, ebioAttendStatToDirection, rtlogDirection, deviceDirectionFa,
  } = await import('../src/lib/direction')
  const { rawDirectionFor } = await import('../src/lib/raw-import')
  const { attributePunchWorkday } = await import('../src/lib/workday')
  const { pairPunches } = await import('../src/lib/pairing')
  const { dayMarkerOf, markerKey } = await import('../src/lib/time')

  await runSection('۱. FKATTEND inOutMode — enum خود سازنده (enumGLogIOMode)', async () => {
    check('LOG_MODE_IO = 0 → نامشخص (بدون جهت)', fkInOutModeToDirection(0) === null)
    check('LOG_MODE_IN1 = 1 → IN (خوانندهٔ ورود ۱)', fkInOutModeToDirection(1) === 'IN')
    check('LOG_MODE_IN2 = 2 → IN', fkInOutModeToDirection(2) === 'IN')
    check('LOG_MODE_IN3 = 3 → IN', fkInOutModeToDirection(3) === 'IN')
    check('LOG_MODE_OUT1 = 4 → OUT (خوانندهٔ خروج ۱)', fkInOutModeToDirection(4) === 'OUT')
    check('LOG_MODE_OUT2 = 5 → OUT', fkInOutModeToDirection(5) === 'OUT')
    check('LOG_MODE_OUT3 = 6 → OUT', fkInOutModeToDirection(6) === 'OUT')
    check('خارج از enum (7, -1, 255) → نامشخص — جهت ساختگی تولید نمی‌شود',
      fkInOutModeToDirection(7) === null && fkInOutModeToDirection(-1) === null && fkInOutModeToDirection(255) === null)
    check('null/undefined/NaN → نامشخص',
      fkInOutModeToDirection(null) === null && fkInOutModeToDirection(undefined) === null && fkInOutModeToDirection(Number.NaN) === null)
    // the REAL device evidence: the NP756+ reports 1 (IN) for every punch —
    // 918/918 in the vendor's own runtime log (logRealTimeDevice1.txt)
    check('دادهٔ واقعی دستگاه: مقدار ۱ (همهٔ ۹۱۸ تردد ثبت‌شده) → IN', fkInOutModeToDirection(1) === 'IN')
  })

  await runSection('۲. EBIO AttendStat — نگاشت متن خود سازنده (GetIdTerafic)', async () => {
    check('"Duty On" → IN (شروع شیفت)', ebioAttendStatToDirection('Duty On') === 'IN')
    check('"Duty Off" → OUT (پایان شیفت)', ebioAttendStatToDirection('Duty Off') === 'OUT')
    check('"Overtime On" → IN (شروع اضافه‌کاری)', ebioAttendStatToDirection('Overtime On') === 'IN')
    check('"Overtime Off" → OUT (پایان اضافه‌کاری)', ebioAttendStatToDirection('Overtime Off') === 'OUT')
    check('"In" → OUT (بیرون رفتن — semantic خود سازنده: In→1025→BreakOn)', ebioAttendStatToDirection('In') === 'OUT')
    check('"Out" → IN (رفتن به عقب — Out→1281→BreakOff)', ebioAttendStatToDirection('Out') === 'IN')
    check('حروف کوچک/بزرگ بی‌اهمیت است ("duty on")', ebioAttendStatToDirection('duty on') === 'IN')
    check('فاصله‌های اطراف trim می‌شوند ("  Duty Off  ")', ebioAttendStatToDirection('  Duty Off  ') === 'OUT')
    check('مقادیر عددی (0/1/2/5) → نامشخص — سازنده هم عددی را نمی‌شناسد؛ نگاشت حدسی v1.9.0 بازنشسته شد',
      ebioAttendStatToDirection('0') === null && ebioAttendStatToDirection('1') === null &&
      ebioAttendStatToDirection('2') === null && ebioAttendStatToDirection('5') === null)
    check('متن ناشناخته/null/خالی → نامشخص',
      ebioAttendStatToDirection('something') === null && ebioAttendStatToDirection(null) === null && ebioAttendStatToDirection('') === null && ebioAttendStatToDirection(undefined) === null)
  })

  await runSection('۳. RTLOG (آینده) + rawDirectionFor + برچسب فارسی', async () => {
    check('rtlog "in" → IN، "out" → OUT (نگاشت خود سازنده)', rtlogDirection('in', 0) === 'IN' && rtlogDirection('out', 0) === 'OUT')
    check('rtlog عددی طبق enum FK (io_mode=4 → OUT)', rtlogDirection(null, 4) === 'OUT')
    check('rtlog بدون هیچ داده → نامشخص', rtlogDirection(null, null) === null)
    check('rawDirectionFor: FKATTEND با inOutMode 1 → IN', rawDirectionFor('FKATTEND', 1) === 'IN')
    check('rawDirectionFor: FKATTEND با inOutMode 4 → OUT', rawDirectionFor('FKATTEND', 4) === 'OUT')
    check('rawDirectionFor: FKATTEND با 0 → null (نامشخص)', rawDirectionFor('FKATTEND', 0) === null)
    check('rawDirectionFor: SBXPC همیشه null (پروتکل بایت جهت ندارد — بررسی جداگانه)', rawDirectionFor('SBXPC', 1) === null && rawDirectionFor('SBXPC', 0) === null)
    check('rawDirectionFor: CSV_REFERENCE/MOCK → null', rawDirectionFor('CSV_REFERENCE', 1) === null && rawDirectionFor('MOCK', 4) === null)
    check('deviceDirectionFa: IN→ورود، OUT→خروج، null→نامشخص', deviceDirectionFa('IN') === 'ورود' && deviceDirectionFa('OUT') === 'خروج' && deviceDirectionFa(null) === 'نامشخص')
  })

  // =====================================================================
  // [pure] the v1.9.2 workday closing rule (night-shift fix ②)
  // =====================================================================
  await runSection('۴. تخصیص روز کاری — قانون پایانیِ تردد بدون جهت (اصلاح شیفت شب)', async () => {
    // a night shift assigned to Sat 2026-11-21: 22:00 → Sun 06:00
    const night = { segments: [{ startMin: 22 * 60, endMin: 6 * 60 }] }
    const sat = new Date(Date.UTC(2026, 10, 21)) // marker day
    const shiftForDay = (d: Date) => (markerKey(d) === markerKey(sat) ? night : null)

    // WILD punch at Sun 06:00 EXACTLY at the window end → SATURDAY (the fix)
    const wildEnd = attributePunchWorkday(TEHRAN(2026, 11, 22, 6, 0), shiftForDay, 'AUTO')
    check('تردد بدون جهت در ۰۶:۰۰ دقیقاً پایان پنجره → شنبه (اصلاح v1.9.2)',
      markerKey(wildEnd.workday) === markerKey(sat) && wildEnd.viaShift === true,
      JSON.stringify({ workday: wildEnd.workday.toISOString().slice(0, 10), viaShift: wildEnd.viaShift, reason: wildEnd.reason }))
    // same for MISSING direction (undefined)
    const wildEnd2 = attributePunchWorkday(TEHRAN(2026, 11, 22, 6, 0), shiftForDay, undefined)
    check('جهت غایب (undefined) همین‌طور → شنبه', markerKey(wildEnd2.workday) === markerKey(sat))
    // OUT punch at the same instant → SATURDAY (the pre-existing rule, unchanged)
    const outEnd = attributePunchWorkday(TEHRAN(2026, 11, 22, 6, 0), shiftForDay, 'OUT')
    check('تردد OUT در همان لحظه → شنبه (قانون قبلی حفظ شده)', markerKey(outEnd.workday) === markerKey(sat) && outEnd.viaShift)
    // IN punch at 06:00 with NO window starting there → the closing rule does
    // NOT apply to IN punches: an IN opens a session, it never closes one
    const inEnd = attributePunchWorkday(TEHRAN(2026, 11, 22, 6, 0), shiftForDay, 'IN')
    check('تردد IN در ۰۶:۰۰ → روز تقویمی (قانون نیم‌باز IN دست‌نخورده)', markerKey(inEnd.workday) === markerKey(new Date(Date.UTC(2026, 10, 22))) && !inEnd.viaShift)

    // ambiguity: a WILD at 06:00 when a DAY shift also starts exactly at
    // 06:00 on Sunday → the starting window wins (documented tie-break,
    // unchanged): the punch may be opening the next shift, not closing the
    // night — the closing rule only applies when NOTHING else claims it.
    const sunDay = { segments: [{ startMin: 6 * 60, endMin: 14 * 60 }] }
    const sunMarker = new Date(Date.UTC(2026, 10, 22))
    const doubleShiftForDay = (d: Date) => (markerKey(d) === markerKey(sat) ? night : markerKey(d) === markerKey(sunMarker) ? sunDay : null)
    const wildAmb = attributePunchWorkday(TEHRAN(2026, 11, 22, 6, 0), doubleShiftForDay, 'AUTO')
    check('تردد بدون جهت ۰۶:۰۰ وقتی شیفت بعدی هم ۰۶:۰۰ شروع می‌شود → پنجرهٔ شروع‌کننده (یکشنبه) — بدون رگرسیون',
      markerKey(wildAmb.workday) === markerKey(sunMarker) && wildAmb.viaShift)

    // a WILD punch at 06:05 (PAST the exact end) → calendar-day fallback (unchanged)
    const wildPast = attributePunchWorkday(TEHRAN(2026, 11, 22, 6, 5), shiftForDay, 'AUTO')
    check('تردد بدون جهت ۰۶:۰۵ (بعد از پایان) → روز تقویمی (fallback مستند، بی‌تغییر)',
      markerKey(wildPast.workday) === markerKey(new Date(Date.UTC(2026, 10, 22))) && !wildPast.viaShift && wildPast.reason === 'OUT_OF_WINDOW')

    // a WILD punch INSIDE the window (02:30) → Saturday (unchanged)
    const wildMid = attributePunchWorkday(TEHRAN(2026, 11, 22, 2, 30), shiftForDay, 'AUTO')
    check('تردد بدون جهت ۰۲:۳۰ داخل پنجره → شنبه (قانون قبلی)', markerKey(wildMid.workday) === markerKey(sat) && wildMid.viaShift)
  })

  // =====================================================================
  // [pure] pairing regression guards — the engine semantics are UNCHANGED
  // =====================================================================
  await runSection('۵. محافظ رگرسیون جفت‌بندی (معناشناسی موتور دست‌نخورده)', async () => {
    const d = (h: number, m = 0) => TEHRAN(2026, 11, 21, h, m)
    // all-IN day (what a naive device-direction injection would produce):
    // the engine keeps AUTO for direction-less clocks, so this shape only
    // appears for REAL directioned sources; the guard pins the semantics.
    const allIn = pairPunches([
      { timestamp: d(8), direction: 'IN', source: 'KIOSK' },
      { timestamp: d(17), direction: 'IN', source: 'KIOSK' },
    ])
    check('روز همه-IN: جفت ساخته نمی‌شود (DUPLICATE_IN) — جهت‌آگاهی موتور حفظ است',
      allIn.pairs.length === 0 && allIn.anomalies.some((a) => a.reason === 'DUPLICATE_IN'))
    // all-AUTO (device direction-less) day: positional pairing works
    const allAuto = pairPunches([
      { timestamp: d(8), direction: 'AUTO', source: 'DEVICE' },
      { timestamp: d(17), direction: 'AUTO', source: 'DEVICE' },
    ])
    check('روز همه-AUTO (دستگاه): جفت‌بندی ترتیبی = ۵۴۰ دقیقه کارکرد',
      allAuto.pairs.length === 1 && allAuto.workedMinutes === 540 &&
      allAuto.firstIn !== null && allAuto.lastOut !== null)
    // mixed IN/OUT day: direction-aware pairing works
    const mixed = pairPunches([
      { timestamp: d(8), direction: 'IN', source: 'KIOSK' },
      { timestamp: d(17), direction: 'OUT', source: 'KIOSK' },
    ])
    check('روز IN/OUT واقعی: جفت جهت‌آگاه = ۵۴۰ دقیقه', mixed.pairs.length === 1 && mixed.workedMinutes === 540)
    // night pair across midnight (AUTO): 22:00 → 06:00 = 480
    const night = pairPunches([
      { timestamp: TEHRAN(2026, 11, 21, 22, 0), direction: 'AUTO', source: 'DEVICE' },
      { timestamp: TEHRAN(2026, 11, 22, 6, 0), direction: 'AUTO', source: 'DEVICE' },
    ])
    check('جفت شبِ بدون جهت: ۲۲:۰۰ → ۰۶:۰۰ = ۴۸۰ دقیقه (سمت firstIn/lastOut درست)',
      night.pairs.length === 1 && night.workedMinutes === 480 &&
      night.pairs[0].inAt.getTime() === TEHRAN(2026, 11, 21, 22, 0).getTime() &&
      night.pairs[0].outAt.getTime() === TEHRAN(2026, 11, 22, 6, 0).getTime())
  })

  // =====================================================================
  // [db] the REAL ingest chain: RawPunch + PunchRecord projection
  // =====================================================================
  const DB_URL = sqliteUrl(generateTestDatabasePath(TMP))
  const push = (() => {
    try {
      return { status: 0, stdout: execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
        cwd: ROOT, encoding: 'utf-8', env: { ...process.env, DATABASE_URL: DB_URL }, timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'],
      }) }
    } catch (e) {
      const err = e as { status?: number; stderr?: string }
      return { status: err.status ?? 1, stdout: '', stderr: err.stderr ?? '' }
    }
  })()
  check('پایگاه‌دادهٔ آزمون با db push ساخته شد', push.status === 0, (push.stdout || '').slice(-200))

  if (push.status === 0) {
    process.env.DATABASE_URL = DB_URL
    const { db } = await import('../src/lib/db')
    const { ingestRawPunches } = await import('../src/lib/raw-import')

    await runSection('۶. زنجیرهٔ واقعی ingest — FKATTEND (دستگاه واقعی کاربر)', async () => {
      const person = await db.personnel.create({ data: { personnelCode: '2001', pin: '1234', firstName: 'کاربر', lastName: 'دستگاه', deviceUserId: 2001 } })
      const t = (h: number, m: number) => TEHRAN(2026, 11, 21, h, m)
      // a realistic NP756+ day via the FK bridge: inOutMode=1 for EVERY punch
      // (the 918/918 real-device evidence) + one OUT-reader record (4)
      const res = await ingestRawPunches([
        { enrollNumber: '2001', punchTime: t(8, 2), punchTimeRaw: '2026-11-21 08:02:00', inOutModeRaw: 1, verifyModeRaw: 1 },
        { enrollNumber: '2001', punchTime: t(13, 10), punchTimeRaw: '2026-11-21 13:10:00', inOutModeRaw: 1, verifyModeRaw: 1 },
        { enrollNumber: '2001', punchTime: t(17, 5), punchTimeRaw: '2026-11-21 17:05:00', inOutModeRaw: 1, verifyModeRaw: 1 },
        { enrollNumber: '2001', punchTime: t(19, 0), punchTimeRaw: '2026-11-21 19:00:00', inOutModeRaw: 4, verifyModeRaw: 1 },
      ], { deviceId: null, deviceSerial: '7561202505176', sourceProtocol: 'FKATTEND' })

      check('ingest: ۴ رکورد خام جدید', res.newCount === 4, `newCount=${res.newCount}`)
      const raws = await db.rawPunch.findMany({ where: { deviceSerial: '7561202505176' }, orderBy: { punchTime: 'asc' } })
      check('RawPunch.direction برای رکوردهای inOutMode=1 → IN (گزارش دستگاه، نگاشت مستند)',
        raws.length === 4 && raws.filter((r) => r.inOutModeRaw === 1).every((r) => r.direction === 'IN'))
      check('RawPunch.direction برای رکورد inOutMode=4 → OUT', raws.find((r) => r.inOutModeRaw === 4)?.direction === 'OUT')
      check('مقادیر خام دست‌نخورده حفظ شده‌اند (inOutModeRaw)', raws.map((r) => r.inOutModeRaw).join(',') === '1,1,1,4')

      const punches = await db.punchRecord.findMany({ where: { personId: person.id }, orderBy: { timestamp: 'asc' } })
      check('پروژهٔ عملیاتی: ۴ تردد ساخته شد (تطبیق با deviceUserId)', punches.length === 4, `n=${punches.length}`)
      check('PunchRecord.direction = AUTO برای همه (معناشناسی موتور: بدون جهت → جفت‌بندی ترتیبی)',
        punches.every((p) => p.direction === 'AUTO'))
      check('PunchRecord.deviceDirection = IN برای رکوردهای inOutMode=1 (گزارش دستگاه برای نمایش)',
        punches.length === 4 && punches.slice(0, 3).every((p) => p.deviceDirection === 'IN'))
      check('PunchRecord.deviceDirection = OUT برای رکورد inOutMode=4', punches[3]?.deviceDirection === 'OUT')

      // the day computes through the REAL engine with the direction-less
      // clock semantics: positional pairing, 08:02→17:05 = 543 minutes
      const { recalcRange } = await import('../src/lib/attendance')
      await recalcRange([person.id], new Date(Date.UTC(2026, 10, 21)), new Date(Date.UTC(2026, 10, 21)))
      const row = await db.dailyAttendance.findUnique({ where: { personId_date: { personId: person.id, date: new Date(Date.UTC(2026, 10, 21)) } } })
      // positional pairing over the 4 direction-less punches:
      // session 1 = 08:02→13:10 (308) + session 2 = 17:05→19:00 (115) = 423
      check('روز واقعی دستگاه همه-IN: جفت‌بندی ترتیبی — firstIn=۰۸:۰۲ و lastOut=۱۹:۰۰',
        row !== null && row.firstIn !== null && row.lastOut !== null &&
        row.firstIn.getTime() === t(8, 2).getTime() && row.lastOut.getTime() === t(19, 0).getTime(),
        JSON.stringify({ firstIn: row?.firstIn, lastOut: row?.lastOut }))
      check('کارکرد = ۴۲۳ دقیقه (نشست ۰۸:۰۲→۱۳:۱۰ = ۳۰۸ + نشست ۱۷:۰۵→۱۹:۰۰ = ۱۱۵) — جهتِ گزارش‌شدهٔ دستگاه (همه IN) موتور را نمی‌شکند',
        row !== null && row.workedMinutes === 423, `worked=${row?.workedMinutes}`)
      check('بدون کد ناهنجاری DUPLICATE_IN (جهت IN گزارش‌شده وارد موتور نشده است)',
        row !== null && !(row.note ?? '').includes('DUPLICATE_IN'), row?.note ?? '')
    })

    await runSection('۷. زنجیرهٔ واقعی ingest — SBXPC (بدون بایت جهت)', async () => {
      const person2 = await db.personnel.create({ data: { personnelCode: '2002', pin: '2222', firstName: 'دوم', lastName: 'کلاسیک', deviceUserId: 2002 } })
      const t = (h: number, m: number) => TEHRAN(2026, 11, 22, h, m)
      const res = await ingestRawPunches([
        { enrollNumber: '2002', punchTime: t(8, 0), punchTimeRaw: '2026-11-22 08:00:00', inOutModeRaw: 0, verifyModeRaw: 9 },
        { enrollNumber: '2002', punchTime: t(16, 30), punchTimeRaw: '2026-11-22 16:30:00', inOutModeRaw: 0, verifyModeRaw: 9 },
      ], { deviceId: null, deviceSerial: 'SBXPC-LEGACY-01', sourceProtocol: 'SBXPC' })

      check('ingest SBXPC: ۲ رکورد', res.newCount === 2)
      const raws = await db.rawPunch.findMany({ where: { deviceSerial: 'SBXPC-LEGACY-01' } })
      check('RawPunch.direction = UNKNOWN برای SBXPC (پروتکل جهت ندارد — بررسی جداگانهٔ v1.9.2)',
        raws.length === 2 && raws.every((r) => r.direction === 'UNKNOWN'))
      const punches = await db.punchRecord.findMany({ where: { personId: person2.id } })
      check('PunchRecord.direction = AUTO و deviceDirection = null (نامشخص صادقانه)',
        punches.length === 2 && punches.every((p) => p.direction === 'AUTO' && p.deviceDirection === null))
    })

    await db.$disconnect()
  }

  // cleanup
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* best effort */ }
}

main().catch((err) => {
  console.error('suite crashed:', err)
  process.exitCode = 1
})

process.on('exit', () => {
  console.log(`\n== direction assertions: ${assertionsPassed} passed / ${assertionsFailed} failed ==`)
  console.log(`== direction sections: ${sectionsPassed} passed / ${sectionsFailed} failed ==`)
  if (assertionsFailed > 0 || sectionsFailed > 0) process.exitCode = 1
})
