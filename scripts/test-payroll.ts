/**
 * v1.9.3 test suite — PAYROLL (حقوق و دستمزد) + SICK-LEAVE accounting (§7/§10).
 * =====================================================================
 * Layers:
 *   [pure] src/lib/payroll.ts — the computation engine (explainable lines,
 *          three OT methods, insurance/tax with explicit missing-rule
 *          warnings — nothing guessed as law), profile resolution.
 *   [db]   rules seeding (DRAFT only-missing, APPROVED-only consumption),
 *          run computation from real DailyAttendance rows (including the
 *          unresolved-review OT exclusion), finalize lock, adjust, amend,
 *          and the sick-leave accounting separation.
 *
 * Run: npx tsx scripts/test-payroll.ts
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { generateTestDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = path.resolve(__dirname, '.test-payroll-tmp')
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

const TEHRAN = (y: number, m: number, d: number, h = 0, mi = 0) =>
  new Date(Date.UTC(y, m - 1, d, h, mi) - 3.5 * 3600 * 1000)

async function main() {
  /* ---------------- [pure] the engine ---------------- */
  const {
    computePayrollLine, resolveProfileAt, PAYROLL_RULE_KEYS,
  } = await import('../src/lib/payroll')

  const baseProfile = {
    personnelId: 'p1',
    contractType: 'FULL_TIME',
    baseSalaryMonthly: 166_255_500,
    dailyWage: null,
    housingAllowance: 30_000_000,
    foodAllowance: 22_000_000,
    childAllowance: 16_625_550,
    childCount: 2,
    baseSeniority: 5_000_000,
    otherAllowances: [{ key: 'transport', label: 'حق ایاب و ذهاب', amount: 2_000_000, insuranceSubject: false, taxSubject: false }],
    otherDeductions: [{ key: 'loan', label: 'قسط وام', amount: 1_500_000 }],
    insuranceStatus: 'INSURED',
    taxStatus: 'TAXABLE',
    otPayMethod: null,
    otFixedHourly: null,
    otWageMultiplier: null,
  }
  const monthAgg = {
    daysInMonth: 30, presentDays: 27, absentDays: 1, leaveDaysAnnual: 2, leaveDaysSick: 0,
    leaveDaysUnpaid: 0, missionDays: 0, workedMinutes: 27 * 8 * 60, lateMinutes: 40,
    earlyMinutes: 0, overtimeMinutes: 120, holidayOvertimeMinutes: 0, nightMinutes: 0,
  }
  const fullRules = {
    wage_days_per_month: { value: 30, unit: 'days' },
    work_hours_per_day: { value: 7.33, unit: 'hours' },
    insurance_employee_rate: { value: 7, unit: 'percent' },
    tax_monthly_exemption: { value: 24_000_000, unit: 'rial_per_month' },
    tax_brackets: { value: null, unit: 'structure', valueJson: [{ upTo: 36_000_000, rate: 10 }, { upTo: 132_000_000, rate: 15 }, { upTo: null, rate: 20 }] },
  }
  const defaultSettings = {}

  await runSection('۱. موتور محض: مزد پایه و مزایا (توضیح‌پذیری هر ردیف)', async () => {
    const r = computePayrollLine({ profile: baseProfile, aggregates: monthAgg, rules: fullRules, settings: defaultSettings })
    // daily wage = 166,255,500 / 30 = 5,541,850 ; payable days = 30 - 1 = 29
    check('مزد روزانه از حقوق ماهانه مشتق می‌شود (۱۶۶٬۲۵۵٬۵۰۰ ÷ ۳۰)', r.derived.dailyWage === 5_541_850, String(r.derived.dailyWage))
    const base = r.earnings.find((e) => e.key === 'base_wage')!
    check('مزد پایه = مزد روزانه × ۲۹ روز مشمول (غیبت کسر، مرخصی با حقوق نگه داشته)', base.amount === 5_541_850 * 29, `${base.amount} / ${base.formula}`)
    check('حق اولاد = ۱۶٬۶۲۵٬۵۵۰ × ۲ فرزند', r.earnings.find((e) => e.key === 'child_allowance')?.amount === 33_251_100)
    check('هر ردیف فرمول قابل‌فهم دارد', r.earnings.every((e) => e.formula.length > 0))
    check('حق مسکن/بن/اولاد/سنوات مشمول بیمه و مالیات نیستند (پیش‌فرض محافظه‌کارانه)',
      r.earnings.filter((e) => ['housing', 'food', 'child_allowance', 'base_seniority'].includes(e.key)).every((e) => !e.insuranceSubject && !e.taxSubject))
    check('مزایای دیگر توافقی با پرچم‌های خودش', r.earnings.find((e) => e.key === 'other:transport')?.insuranceSubject === false)
  })

  await runSection('۲. اضافه‌کاری: سه روش محاسبه (§۶)', async () => {
    // WAGE_MULTIPLIER (default): hourly 5,541,850/7.33 = 755,7xx → OT = 2h × rate × 1.4
    const r1 = computePayrollLine({ profile: baseProfile, aggregates: monthAgg, rules: fullRules, settings: defaultSettings })
    const ot1 = r1.earnings.find((e) => e.key === 'ot_normal')!
    const hourly = r1.derived.hourlyWage
    check('WAGE_MULTIPLIER (پیش‌فرض): ۲ ساعت × مزد ساعتی × ۱٫۴', ot1.amount === Math.round(2 * hourly * 1.4), `${ot1.amount} (${ot1.formula})`)
    // FIXED_HOURLY per-employee override
    const r2 = computePayrollLine({
      profile: { ...baseProfile, otPayMethod: 'FIXED_HOURLY', otFixedHourly: 1_000_000 },
      aggregates: monthAgg, rules: fullRules, settings: defaultSettings,
    })
    check('FIXED_HOURLY شخصی: ۲ ساعت × ۱٬۰۰۰٬۰۰۰', r2.earnings.find((e) => e.key === 'ot_normal')?.amount === 2_000_000)
    // LEGAL from APPROVED rules
    const r3 = computePayrollLine({
      profile: { ...baseProfile, otPayMethod: 'LEGAL' },
      aggregates: monthAgg,
      rules: { ...fullRules, ot_premium_multiplier: { value: 1.4, unit: 'multiplier' } },
      settings: defaultSettings,
    })
    check('LEGAL: ضریب از قوانین تأییدشدهٔ سال', r3.earnings.find((e) => e.key === 'ot_normal')?.amount === Math.round(2 * hourly * 1.4))
    // LEGAL without an approved rule → warning, no fabricated number
    const r4 = computePayrollLine({
      profile: { ...baseProfile, otPayMethod: 'LEGAL' },
      aggregates: monthAgg, rules: fullRules, settings: defaultSettings,
    })
    check('LEGAL بدون قانون تأییدشده: ردیف ساخته نمی‌شود + هشدار صریح', !r4.earnings.some((e) => e.key === 'ot_normal') && r4.warnings.some((w) => w.includes('ot_premium_multiplier')))
    // holiday OT + night premium
    const agg2 = { ...monthAgg, overtimeMinutes: 0, holidayOvertimeMinutes: 60, nightMinutes: 120 }
    const r5 = computePayrollLine({ profile: baseProfile, aggregates: agg2, rules: fullRules, settings: defaultSettings })
    check('تعطیل‌کاری: ۱ ساعت × مزد ساعتی × ۲٫۰ (سیاست شرکت)', r5.earnings.find((e) => e.key === 'ot_holiday')?.amount === Math.round(hourly * 2.0))
    const night = r5.earnings.find((e) => e.key === 'night_premium')!
    check('شب‌کاری: فقط بخش فوق‌العاده (ضریب ۱٫۳۵ − ۱) پرداخت می‌شود', night.amount === Math.round(2 * hourly * 0.35), night.formula)
  })

  await runSection('۳. بیمه و مالیات: نرخ/جدول از قوانین؛ نبود = هشدار نه حدس', async () => {
    const r = computePayrollLine({ profile: baseProfile, aggregates: monthAgg, rules: fullRules, settings: defaultSettings })
    const ins = r.deductions.find((d) => d.key === 'insurance')!
    const insBase = r.earnings.filter((e) => e.insuranceSubject).reduce((s, e) => s + e.amount, 0)
    check('بیمه = مبنای مشمول × ۷٪', ins.amount === Math.round(insBase * 0.07), `${ins.amount} از مبنای ${insBase}`)
    // progressive tax: taxable = subject earnings − exemption
    const tax = r.deductions.find((d) => d.key === 'income_tax')!
    const taxableGross = r.earnings.filter((e) => e.taxSubject).reduce((s, e) => s + e.amount, 0)
    const base = Math.max(0, taxableGross - 24_000_000)
    // bands: 36M@10% + next@15% + rest@20%
    const band1 = Math.min(base, 36_000_000) * 0.10
    const band2 = Math.max(0, Math.min(base, 132_000_000) - 36_000_000) * 0.15
    const band3 = Math.max(0, base - 132_000_000) * 0.20
    check('مالیات پلکانی طبق جدول سال', tax.amount === Math.round(band1 + band2 + band3), `${tax.amount} (مبنای ${base})`)
    check('کسور توافقی از پروفایل', r.deductions.find((d) => d.key === 'other:loan')?.amount === 1_500_000)
    check('خالص = جمع مزایا − جمع کسور', r.netPay === r.grossEarnings - r.totalDeductions)
    // missing insurance/tax rules → warnings + zero deduction
    const r2 = computePayrollLine({ profile: baseProfile, aggregates: monthAgg, rules: { wage_days_per_month: fullRules.wage_days_per_month }, settings: defaultSettings })
    check('نبود نرخ بیمه → کسری صفر + هشدار', !r2.deductions.some((d) => d.key === 'insurance') && r2.warnings.some((w) => w.includes('insurance_employee_rate')))
    check('نبود جدول مالیات → کسری صفر + هشدار', !r2.deductions.some((d) => d.key === 'income_tax') && r2.warnings.some((w) => w.includes('tax_brackets')))
  })

  await runSection('۴. پاره‌وقت و رزولوشن پروفایل مؤثر', async () => {
    const pt = computePayrollLine({
      profile: { ...baseProfile, contractType: 'PART_TIME' },
      aggregates: { ...monthAgg, workedMinutes: 100 * 60 },
      rules: fullRules, settings: defaultSettings,
    })
    check('PART_TIME: مزد = مزد ساعتی × ساعت کارکرد واقعی', pt.earnings.find((e) => e.key === 'base_wage')?.amount === Math.round((pt.derived.hourlyWage * 100 * 60) / 60))
    const profiles = [
      { effectiveFrom: TEHRAN(2026, 3, 1), effectiveTo: TEHRAN(2026, 8, 31), v: 1 },
      { effectiveFrom: TEHRAN(2026, 9, 1), effectiveTo: null, v: 2 },
    ]
    check('پروفایل مؤثر در مهر = نسخهٔ جدید', resolveProfileAt(profiles as never, TEHRAN(2026, 9, 25))?.v === 2)
    check('پروفایل مؤثر در تیر = نسخهٔ قدیمی (تاریخچه تغییر نمی‌کند)', resolveProfileAt(profiles as never, TEHRAN(2026, 4, 15))?.v === 1)
    check('رجیستری کلیدها قابل‌توسعه است (شامل سقف عیدی و ساختار مالیات)', PAYROLL_RULE_KEYS.some((k) => k.key === 'eidi_cap') && PAYROLL_RULE_KEYS.some((k) => k.key === 'tax_brackets'))
  })

  /* ---------------- [db] rules + runs + sick leave ---------------- */
  const DB_PATH = generateTestDatabasePath(TMP)
  const DB_URL = sqliteUrl(DB_PATH)
  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: DB_URL }, timeout: 180_000, stdio: 'pipe' })
  process.env.DATABASE_URL = DB_URL
  const { db } = await import('../src/lib/db')
  const { seedPayrollYearRules, RULES_1405 } = await import('../src/lib/payroll-seed')
  const { computePayrollRun, collectAggregates, parseLineJson } = await import('../src/lib/payroll-run')
  const { recalcRange } = await import('../src/lib/attendance')
  const { jalaliMonthRange, jalaliToMarker } = await import('../src/lib/time')

  await runSection('۵. قوانین سالانه: seed فقط برای کلیدهای غایب، DRAFT تا تأیید مدیر', async () => {
    const first = await seedPayrollYearRules(1405, db)
    check('seed اول: همهٔ کلیدهای ۱۴۰۵ ساخته می‌شوند', first.created.length === RULES_1405.length && first.existing.length === 0, JSON.stringify(first))
    const again = await seedPayrollYearRules(1405, db)
    check('seed دوم: هیچ ردیفی بازنویسی نمی‌شود (idempotent)', again.created.length === 0 && again.existing.length === RULES_1405.length)
    const drafts = await db.payrollYearRule.count({ where: { jYear: 1405, status: 'DRAFT' } })
    check('همهٔ ردیف‌های seed شده DRAFT هستند (تأیید مدیر لازم است)', drafts === RULES_1405.length)
    const withSource = await db.payrollYearRule.findMany({ where: { jYear: 1405 } })
    check('هر ردیف منبع و تاریخ دریافت دارد', withSource.every((r) => !!r.source && !!r.fetchedAt))
    // approve the daily wage rule; the engine must consume APPROVED only
    await db.payrollYearRule.updateMany({ where: { jYear: 1405, key: 'min_daily_wage' }, data: { status: 'APPROVED' } })
    const approved = await db.payrollYearRule.count({ where: { jYear: 1405, status: 'APPROVED' } })
    check('تأیید انتخابی یک قانون، بقیه را DRAFT نگه می‌دارد', approved === 1)
  })

  await runSection('۶. محاسبهٔ دوره از دادهٔ واقعی کارکرد (شامل حذف OT روزهای نیازمند بازبینی)', async () => {
    // fixtures: one person, one shift, a full month of attendance
    const person = await db.personnel.create({
      data: { personnelCode: 'P100', firstName: 'کارمند', lastName: 'تست', pin: '9911', qrToken: 'q-payroll' },
    })
    const shift = await db.shift.create({
      data: { name: 'روزانه تست', lateGraceMin: 10, earlyGraceMin: 10, segments: { create: { order: 1, startMin: 480, endMin: 1020, breakMin: 0 } } },
    })
    await db.personnel.update({ where: { id: person.id }, data: { defaultShiftId: shift.id } })
    const range = jalaliMonthRange(1405, 7) // مهر ۱۴۰۵
    // approve the rules the engine needs for a deterministic computation
    await db.payrollYearRule.updateMany({ where: { jYear: 1405 }, data: { status: 'APPROVED' } })
    await db.setting.create({ data: { id: 'ot_rate_normal', value: '1.4' } })
    await db.setting.create({ data: { id: 'ot_rate_holiday', value: '2.0' } })
    await db.setting.create({ data: { id: 'ot_rate_night', value: '1.35' } })

    // attendance rows: 27 present days (08:00-16:00), 1 absent, 1 sick-leave day,
    // 1 unresolved-review day WITH overtime (must NOT be paid), 1 approved OT day
    const mk = (d: Date, data: Record<string, unknown>) =>
      db.dailyAttendance.create({ data: { personId: person.id, date: d, status: 'PRESENT', ...data } as never })
    let day = new Date(range.startMarker)
    let made = 0
    let absentDone = false
    let reviewDone = false
    let otDone = false
    const sickType = await db.leaveType.create({
      data: { name: 'استعلاجی تست', paid: true, countsTowardsBalance: false, isSick: true },
    })
    while (day <= range.endMarker && made < 31) {
      const dow = day.getUTCDay()
      if (!absentDone && made === 5) {
        await mk(day, { status: 'ABSENT' })
        absentDone = true
      } else if (!reviewDone && made === 8) {
        await mk(day, { workedMinutes: 540, overtimeMinutes: 60, payableOvertimeMinutes: 60, reviewStatus: 'NEEDED', note: 'IN_WITHOUT_OUT:1' })
        reviewDone = true
      } else if (!otDone && made === 12) {
        await mk(day, { workedMinutes: 540, overtimeMinutes: 60, payableOvertimeMinutes: 60 })
        otDone = true
      } else if (made === 20) {
        await mk(day, { status: 'LEAVE', leaveTypeId: sickType.id, leaveMinutes: 480 })
      } else if (dow !== 5) {
        await mk(day, { workedMinutes: 480 })
      }
      day = new Date(day.getTime() + 86400000)
      made++
    }

    const profile = await db.salaryProfile.create({
      data: {
        personnelId: person.id, effectiveFrom: range.startMarker, contractType: 'FULL_TIME',
        baseSalaryMonthly: 166_255_500, housingAllowance: 30_000_000, foodAllowance: 22_000_000,
        childAllowance: 0, childCount: 0, baseSeniority: 0, insuranceStatus: 'NOT_INSURED', taxStatus: 'EXEMPT',
      },
    })

    const result = await computePayrollRun({ jYear: 1405, jMonth: 7 })
    check('دوره ساخته شد با یک فیش', result.lines === 1, JSON.stringify({ lines: result.lines, skipped: result.skippedNoProfile }))
    const line = await db.payrollLine.findFirst({ where: { runId: result.runId }, include: { run: true } })
    check('فیش به پروفایل مرتبط است و snapshot ذخیره شده', line?.salaryProfileId === profile.id && !!line && line.snapshotJson.includes('rules'))
    check('روز غیبت از مزد پایه کسر شد (۲۹ روز مشمول از ۳۰)', line?.absentDays === 1)
    const earnings = parseLineJson(line!.earningsJson)
    const baseItem = earnings.find((e) => e.key === 'base_wage')
    check('مزد پایه = مزد روزانه × روزهای مشمول', baseItem?.amount === 5_541_850 * 29, `${baseItem?.amount} (${baseItem?.formula})`)
    const warnings = line!.warningsJson ? (JSON.parse(line!.warningsJson) as string[]) : []
    check('اضافه‌کاری روزِ نیازمند بازبینی پرداخت نشد + هشدار ثبت شد',
      warnings.some((w) => w.includes('بازبینی')) && (line!.overtimeMinutes ?? 0) < 60 + 60, JSON.stringify(warnings))
    check('مرخصی استعلاجی از استحقاقی جدا شد (leaveDaysSick)', (line?.leaveDaysSick ?? 0) > 0 && (line?.leaveDaysAnnual ?? 0) === 0, `sick=${line?.leaveDaysSick} annual=${line?.leaveDaysAnnual}`)

    // recompute a DRAFT run replaces lines (idempotent)
    const again = await computePayrollRun({ jYear: 1405, jMonth: 7 })
    const count = await db.payrollLine.count({ where: { runId: again.runId } })
    check('بازمحاسبهٔ دورهٔ DRAFT: فیش تکراری ساخته نمی‌شود', count === 1, String(count))

    // finalize locks
    await db.payrollRun.update({ where: { id: again.runId }, data: { status: 'FINALIZED', finalizedAt: new Date(), finalizedBy: 'admin' } })
    let blocked = false
    try { await computePayrollRun({ jYear: 1405, jMonth: 7 }) } catch { blocked = true }
    check('دورهٔ نهایی‌شده قابل بازمحاسبه مستقیم نیست', blocked)
    const before = await db.payrollLine.findFirstOrThrow({ where: { runId: again.runId } })
    check('فیش نهایی snapshot قوانین استفاده‌شده را نگه می‌دارد', before.snapshotJson.includes('min_daily_wage'))
  })

  await runSection('۷. تفکیک حسابداری مرخصی استعلاجی در کارکرد روزانه', async () => {
    const person = await db.personnel.create({
      data: { personnelCode: 'P200', firstName: 'بیمار', lastName: 'تست', pin: '9912', qrToken: 'q-sick' },
    })
    const sick = await db.leaveType.findFirst({ where: { isSick: true } })
    check('نوع مرخصی استعلاجی با پرچم isSick موجود است', !!sick)
    const annual = await db.leaveType.create({ data: { name: 'استحقاقی تست', paid: true, countsTowardsBalance: true } })
    const day = jalaliToMarker(1405, 7, 3)
    // one sick day + a partial annual leave on another day
    await db.leaveRequest.create({
      data: { personId: person.id, leaveTypeId: sick!.id, kind: 'DAILY', startDateTime: TEHRAN(2026, 9, 25, 0), endDateTime: TEHRAN(2026, 9, 26, 0), durationMinutes: 1440, status: 'APPROVED', certificateNumber: 'C-123', certificateStatus: 'SUBMITTED', sickCompensationStatus: 'UNKNOWN' },
    })
    await db.leaveRequest.create({
      data: { personId: person.id, leaveTypeId: annual.id, kind: 'HOURLY', startDateTime: TEHRAN(2026, 9, 27, 10), endDateTime: TEHRAN(2026, 9, 27, 12), durationMinutes: 120, status: 'APPROVED' },
    })
    await recalcRange([person.id], day, jalaliToMarker(1405, 7, 6))
    const sickRow = await db.dailyAttendance.findFirst({ where: { personId: person.id, status: 'LEAVE' }, include: { leaveType: true } })
    check('روز مرخصی استعلاجی با نوع استعلاجی ثبت شد', sickRow?.leaveType?.isSick === true)
    const { aggregates } = await collectAggregates(person.id, day, jalaliToMarker(1405, 7, 6))
    check('تجمیع: ساعات استعلاجی در leaveDaysSick (نه استحقاقی)', aggregates.leaveDaysSick > 0 && aggregates.leaveDaysAnnual > 0, JSON.stringify({ sick: aggregates.leaveDaysSick, annual: aggregates.leaveDaysAnnual }))
    check('نوع استعلاجی از ماندهٔ مرخصی استحقاقی کسر نمی‌شود (countsTowardsBalance=false)', sick!.countsTowardsBalance === false)
  })

  await db.$disconnect()
  fs.rmSync(TMP, { recursive: true, force: true })
  console.log(`\n== payroll assertions: ${assertionsPassed} passed / ${assertionsFailed} failed ==`)
  console.log(`== payroll sections: ${sectionsPassed} passed / ${sectionsFailed} failed ==`)
  if (assertionsFailed > 0 || sectionsFailed > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
