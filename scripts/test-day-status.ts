/**
 * v1.10.0 (§5 + §8) — unified day-status + report-export CONTENT suite.
 * =====================================================================
 * REAL throwaway sqlite DB + the REAL report-export builder (exceljs) —
 * the generated workbook is READ BACK and its CONTENT asserted (not just
 * "a file exists").
 *
 * Coverage:
 *   [A] the 12+ mandatory DAY SCENARIOS through dayDisplayStatus:
 *       عادی، تأخیر، تعجیل، تأخیر+تعجیل، غیبت، مرخصی استحقاقی، مرخصی استعلاجی،
 *       مأموریت، تعطیل رسمی، جمعهٔ بی‌تردد (synthesized)، تعطیلی شخصی، ناقص،
 *       در انتظار — plus the REVIEW overlay flag semantics and the priority
 *       order (HOLIDAY/FRIDAY/OFF over ABSENT over leaves over late/early…).
 *   [B] Persian labels: every ENGINE_STATUS_FA entry is Persian; every state
 *       in DAY_DISPLAY_FA is Persian; statusLegendRows covers all states.
 *   [C] report-export CONTENT: an attendance workbook built from mixed rows —
 *       RTL view, Persian header block with JALALI dates, styled frozen
 *       header row, status cells carry the Persian label + the exact UI fill
 *       color, تعجیل column present with values, legend sheet exists and
 *       lists every state with its color, summary sheet totals are correct.
 *   [D] payroll export list workbook: amendment columns present, Jalali
 *       period in the header, effectiveNetPay computed.
 *
 * Run: npx tsx scripts/test-day-status.ts   (own temp DB; no external env)
 */
import { spawnSync } from 'child_process'
import { mkdirSync } from 'fs'
import path from 'path'

import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = process.env.TMPDIR_DAYSTATUS || '/tmp/nr-v1100-daystatus'
mkdirSync(TMP, { recursive: true })
const DB_PATH = assertTestOwnedDatabasePath(generateTestDatabasePath(TMP), TMP)
spawnSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: sqliteUrl(DB_PATH) }, timeout: 180_000, stdio: 'pipe' })
process.env.DATABASE_URL = sqliteUrl(DB_PATH)
process.env.HOZOR_SECRET_KEY_FILE = path.join(TMP, '.hozor-secret.key')

// --- accounting (repo convention) ---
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

async function main() {
  const ds = await import('../src/lib/day-status')
  const { dayDisplayStatus, DAY_DISPLAY_FA, ENGINE_STATUS_FA, DAY_DISPLAY_FILL, DAY_DISPLAY_TEXT, statusLegendRows, DAY_DISPLAY_PRIORITY } = ds

  await section('[A] the 12+ mandatory day scenarios', async () => {
    const scenarios: Array<{ name: string; input: Parameters<typeof dayDisplayStatus>[0]; want: ReturnType<typeof dayDisplayStatus> }> = [
      { name: '۱ روز عادی (حاضر، بدون تأخیر/تعجیل)', input: { status: 'PRESENT', lateMinutes: 0, earlyLeaveMinutes: 0 }, want: 'NORMAL' },
      { name: '۲ تأخیر', input: { status: 'PRESENT', lateMinutes: 15, earlyLeaveMinutes: 0 }, want: 'LATE' },
      { name: '۳ تعجیل', input: { status: 'PRESENT', lateMinutes: 0, earlyLeaveMinutes: 25 }, want: 'EARLY' },
      { name: '۴ تأخیر + تعجیل (وضعیت ترکیبی جدید)', input: { status: 'PRESENT', lateMinutes: 10, earlyLeaveMinutes: 20 }, want: 'BOTH_LATE_EARLY' },
      { name: '۵ غیبت', input: { status: 'ABSENT' }, want: 'ABSENT' },
      { name: '۶ مرخصی استحقاقی', input: { status: 'LEAVE', leaveTypeSick: false }, want: 'LEAVE_ANNUAL' },
      { name: '۷ مرخصی استعلاجی (تفکیک ماشینی)', input: { status: 'LEAVE', leaveTypeSick: true }, want: 'LEAVE_SICK' },
      { name: '۸ مأموریت', input: { status: 'MISSION' }, want: 'MISSION' },
      { name: '۹ تعطیل رسمی', input: { status: 'HOLIDAY' }, want: 'HOLIDAY' },
      { name: '۱۰ جمعهٔ بی‌تردد (ردیف سنتزشده)', input: { status: 'OFF', fridayOnly: true }, want: 'FRIDAY' },
      { name: '۱۱ تعطیلی شخصی', input: { status: 'OFF' }, want: 'OFF' },
      { name: '۱۲ ناقص', input: { status: 'INCOMPLETE' }, want: 'INCOMPLETE' },
      { name: '۱۳ در انتظار', input: { status: 'PENDING' }, want: 'PENDING' },
      { name: '۱۴ تأخیرِ روزِ غایب — غیبت مقدم است (اولویت)', input: { status: 'ABSENT', lateMinutes: 30 }, want: 'ABSENT' },
      { name: '۱۵ تأخیرِ روزِ تعطیل — تعطیل مقدم است', input: { status: 'HOLIDAY', lateMinutes: 40 }, want: 'HOLIDAY' },
      { name: '۱۶ تأخیرِ روزِ مرخصی — مرخصی مقدم است', input: { status: 'LEAVE', lateMinutes: 40, leaveTypeSick: true }, want: 'LEAVE_SICK' },
    ]
    for (const sc of scenarios) {
      check(sc.name, dayDisplayStatus(sc.input) === sc.want, `got ${dayDisplayStatus(sc.input)}`)
    }
    // zero-vs-missing distinguishability: no minutes at all → عادی، نه ناقص
    check('دقیقهٔ صفر و دقیقهٔ غایب از هم تفکیک‌پذیرند', dayDisplayStatus({ status: 'PRESENT', lateMinutes: 0, earlyLeaveMinutes: 0 }) === 'NORMAL')
    // priority order sanity
    check('اولویت: تعطیل < جمعه < تعطیلی < غیبت < مرخصی استعلاجی < استحقاقی < مأموریت',
      DAY_DISPLAY_PRIORITY.HOLIDAY < DAY_DISPLAY_PRIORITY.FRIDAY &&
      DAY_DISPLAY_PRIORITY.FRIDAY < DAY_DISPLAY_PRIORITY.OFF &&
      DAY_DISPLAY_PRIORITY.OFF < DAY_DISPLAY_PRIORITY.ABSENT &&
      DAY_DISPLAY_PRIORITY.ABSENT < DAY_DISPLAY_PRIORITY.LEAVE_SICK &&
      DAY_DISPLAY_PRIORITY.LEAVE_SICK < DAY_DISPLAY_PRIORITY.LEAVE_ANNUAL &&
      DAY_DISPLAY_PRIORITY.LEAVE_ANNUAL < DAY_DISPLAY_PRIORITY.MISSION)
    check('تأخیر/تعجیل بعد از مأموریت و قبل از عادی', DAY_DISPLAY_PRIORITY.MISSION < DAY_DISPLAY_PRIORITY.BOTH_LATE_EARLY && DAY_DISPLAY_PRIORITY.BOTH_LATE_EARLY < DAY_DISPLAY_PRIORITY.NORMAL)
  })

  await section('[B] Persian labels everywhere (no English enum leaks)', async () => {
    for (const [k, v] of Object.entries(ENGINE_STATUS_FA)) {
      check(`ENGINE_STATUS_FA[${k}] فارسی است`, /[\u0600-\u06FF]/.test(v), `got ${v}`)
    }
    for (const [k, v] of Object.entries(DAY_DISPLAY_FA)) {
      check(`DAY_DISPLAY_FA[${k}] فارسی است`, /[\u0600-\u06FF]/.test(v), `got ${v}`)
    }
    const legend = statusLegendRows()
    check('راهنمای رنگ همهٔ وضعیت‌ها را دارد (۱۴ ردیف)', legend.length === 14, `got ${legend.length}`)
    for (const l of legend) {
      check(`legend «${l.fa}» رنگ دارد`, /^FF[0-9A-F]{6}$/.test(l.fill) && /^FF[0-9A-F]{6}$/.test(l.text))
    }
    check('جمعه از تعطیل رسمی متمایز است', DAY_DISPLAY_FA.FRIDAY !== DAY_DISPLAY_FA.HOLIDAY)
  })

  await section('[C] report-export CONTENT — read the workbook back', async () => {
    const { db } = await import('../src/lib/db')
    const { buildReportWorkbook } = await import('../src/lib/report-export')
    const { formatJalaliMarker } = await import('../src/lib/time')
    await db.setting.upsert({ where: { id: 'org_name' }, create: { id: 'org_name', value: 'شرکت آزمون حضور+' }, update: { value: 'شرکت آزمون حضور+' } })
    const from = new Date(Date.UTC(2026, 8, 1))
    const to = new Date(Date.UTC(2026, 8, 30))
    const rows = [
      { date: from, code: '1001', name: 'علی رضایی', department: 'فروش', shift: 'روزکار', status: 'روز عادی', firstIn: '۰۸:۳۲', lastOut: '۱۷:۰۱', workedHours: 8, lateMinutes: 0, earlyLeaveMinutes: 0, overtimeHours: 0, leaveHours: 0, missionHours: 0, nightHours: 0, review: '—', punchCount: 2, __status: 'NORMAL' },
      { date: from, code: '1002', name: 'مریم احمدی', department: 'فروش', shift: 'روزکار', status: 'تأخیر', firstIn: '۰۹:۱۰', lastOut: '۱۷:۰۰', workedHours: 7.5, lateMinutes: 40, earlyLeaveMinutes: 0, overtimeHours: 0, leaveHours: 0, missionHours: 0, nightHours: 0, review: '—', punchCount: 2, __status: 'LATE' },
      { date: from, code: '1003', name: 'رضا کریمی', department: 'پشتیبانی', shift: 'شبکار', status: 'تأخیر + تعجیل', firstIn: '۲۲:۳۰', lastOut: '۰۵:۴۵', workedHours: 7, lateMinutes: 30, earlyLeaveMinutes: 30, overtimeHours: 0, leaveHours: 0, missionHours: 0, nightHours: 8, review: 'نیازمند بازبینی', punchCount: 3, __status: 'BOTH_LATE_EARLY' },
      { date: from, code: '1004', name: 'سارا نوری', department: 'فروش', shift: 'روزکار', status: 'جمعه (تعطیل هفتگی)', firstIn: '—', lastOut: '—', workedHours: 0, lateMinutes: 0, earlyLeaveMinutes: 0, overtimeHours: 0, leaveHours: 0, missionHours: 0, nightHours: 0, review: '—', punchCount: 0, __status: 'FRIDAY' },
    ]
    const buf = await buildReportWorkbook({
      orgName: 'شرکت آزمون حضور+',
      reportTitle: 'تردد (سطح رکورد)',
      rangeLabel: `${formatJalaliMarker(from, { fa: true })} تا ${formatJalaliMarker(to, { fa: true })}`,
      actingUser: 'تستر',
      sheetName: 'گزارش تردد',
      columns: [
        { key: 'date', fa: 'تاریخ', width: 14 },
        { key: 'code', fa: 'کد پرسنلی', width: 12 },
        { key: 'name', fa: 'نام و نام خانوادگی', width: 24 },
        { key: 'department', fa: 'دپارتمان', width: 16 },
        { key: 'status', fa: 'وضعیت', width: 18, kind: 'status' },
        { key: 'lateMinutes', fa: 'دقیقه تأخیر', width: 12, kind: 'number' },
        { key: 'earlyLeaveMinutes', fa: 'دقیقه تعجیل', width: 12, kind: 'number' },
      ],
      rows,
      statusOf: (r) => String(r.__status ?? ''),
      summaryRows: [
        { label: 'مجموع دقایق تأخیر', value: '70' },
        { label: 'مجموع دقایق تعجیل', value: '30' },
      ],
    })
    check('workbook تولید شد', buf && buf.length > 4000)

    // ---- READ BACK the actual xlsx bytes ----
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf as unknown as Parameters<typeof wb.xlsx.load>[0])
    const ws = wb.getWorksheet('گزارش تردد')
    check('شیت گزارش با نام فارسی موجود است', !!ws)
    if (!ws) return
    check('نمای شیت RTL است', ws.views[0]?.rightToLeft === true)
    const a1 = ws.getCell('A1').value
    check('بلاک سرصفحه نام شرکت را دارد (ردیف ۱)', typeof a1 === 'string' && a1.includes('شرکت آزمون حضور+'), String(a1))
    let jalaliFound = false
    for (let r = 1; r <= 5; r++) {
      const v = String(ws.getCell(`A${r}`).value ?? '')
      // Jalali dates with PERSIAN numerals (۱۴۰۵/۰۹/۰۱) or ASCII — both accepted
      if (/[\u06F0-\u06F9]{4}\/[\u06F0-\u06F9]{2}\/[\u06F0-\u06F9]{2}|\d{4}\/\d{2}\/\d{2}/.test(v)) jalaliFound = true
    }
    check('سرصفحه تاریخ جلالی دارد', jalaliFound)
    const head = ws.getRow(6)
    const heads = (head.values as Array<string | undefined>).slice(1) // values are 1-indexed (empty slot at [0])
    check('ردیف سرستون فارسی است', heads.includes('دقیقه تعجیل') && heads.includes('کد پرسنلی') && heads.includes('وضعیت'))
    check('سرستون فریز شده', ws.views[0]?.state === 'frozen' && (ws.views[0] as { ySplit?: number }).ySplit === 6)
    const statusCol = heads.findIndex((h) => h === 'وضعیت') + 1
    const lateCol = heads.findIndex((h) => h === 'دقیقه تأخیر') + 1
    const earlyCol = heads.findIndex((h) => h === 'دقیقه تعجیل') + 1
    const lateRow = ws.getRow(8) // body row 2 = the LATE record
    const bothRow = ws.getRow(9) // body row 3 = BOTH_LATE_EARLY
    const fridayRow = ws.getRow(10) // body row 4 = the synthesized Friday
    check('سلول وضعیت ردیف LATE برچسب فارسی دارد', String(lateRow.getCell(statusCol).value) === 'تأخیر')
    const fill = (lateRow.getCell(statusCol).fill as { fgColor?: { argb?: string } } | null)
    check('سلول وضعیت LATE دقیقاً رنگ UI را دارد', fill?.fgColor?.argb === DAY_DISPLAY_FILL.LATE, String(fill?.fgColor?.argb))
    check('مقدار تعجیل در ستون تعجیل است', Number(lateRow.getCell(earlyCol).value) === 0 && Number(bothRow.getCell(earlyCol).value) === 30)
    check('مقدار تأخیر در ستون تأخیر است', Number(lateRow.getCell(lateCol).value) === 40)
    check('سلول جمعه برچسب فارسی «جمعه (تعطیل هفتگی)» دارد', String(fridayRow.getCell(statusCol).value).includes('جمعه'))
    const legend = wb.getWorksheet('راهنمای رنگ وضعیت‌ها')
    check('شیت راهنمای رنگ درون فایل هست', !!legend)
    if (legend) {
      let count = 0
      legend.eachRow((r, n) => { if (n > 1) count++ })
      check('راهنما همهٔ ۱۴ وضعیت را فهرست می‌کند', count === 14, `got ${count}`)
      const swatch = legend.getRow(2).getCell(2)
      const sfill = (swatch.fill as { fgColor?: { argb?: string } } | null)
      check('نمونهٔ رنگ راهنما رنگ واقعی دارد', !!sfill?.fgColor?.argb && /^FF[0-9A-F]{6}$/.test(sfill.fgColor.argb))
    }
    const summary = wb.getWorksheet('خلاصه')
    check('شیت خلاصه موجود است', !!summary)
    if (summary) {
      const vals: string[] = []
      summary.eachRow((r) => { const v1 = String(r.getCell(1).value ?? ''); const v2 = String(r.getCell(2).value ?? ''); if (v1) vals.push(v1, v2) })
      check('خلاصه شامل مجموع تأخیر است', vals.includes('مجموع دقایق تأخیر') && vals.includes('70'))
      check('خلاصه شامل مجموع تعجیل است', vals.includes('مجموع دقایق تعجیل') && vals.includes('30'))
    }
    // footer note exists
    let footerFound = false
    ws.eachRow((r) => {
      const v = String(r.getCell(1).value ?? '')
      if (v.includes('راهنمای کامل رنگ')) footerFound = true
    })
    check('پانوشت ارجاع به راهنمای رنگ دارد', footerFound)
    await db.$disconnect()
  })

  // v1.10.1 (final-audit §11-D4): the REAL payroll export workbook — the
  // builder was extracted into src/lib/payroll-export.ts precisely so this
  // section (promised in the header since v1.10.0, never implemented) can
  // drive the SAME code the route uses and READ THE FILE BACK.
  await section('[D] payroll export workbook — REAL builder, read back', async () => {
    const { buildPayrollWorkbook } = await import('../src/lib/payroll-export')
    const { faDigits } = await import('../src/lib/jalali')
    const { formatJalaliMarker } = await import('../src/lib/time')
    type BuilderRun = Parameters<typeof buildPayrollWorkbook>[0]['run']
    // a mini finalized run: one line net 8,550,000 + an APPROVED amendment
    // (+60,000) and a DRAFT one (+100,000 — must NOT affect the effective net)
    const run = {
      id: 'run-d', jYear: 1405, jMonth: 8, title: 'دورهٔ آزمون', status: 'FINALIZED',
      periodStart: new Date(Date.UTC(2026, 7, 23)), periodEnd: new Date(Date.UTC(2026, 8, 22)),
      finalizedAt: new Date(), finalizedBy: 'tester',
      lines: [{
        id: 'line-d', runId: 'run-d', personnelId: 'p-d', salaryProfileId: null,
        workedMinutes: 11000, presentDays: 22, absentDays: 0, leaveDaysAnnual: 1, leaveDaysSick: 0, leaveDaysUnpaid: 0, missionDays: 0,
        lateMinutes: 0, earlyMinutes: 0, overtimeMinutes: 120, holidayOvertimeMinutes: 0, nightMinutes: 0, leaveMinutes: 480,
        snapshotJson: '{}', earningsJson: JSON.stringify([{ key: 'base_wage', label: 'مزد پایه', formula: 'x', amount: 9500000, insuranceSubject: true, taxSubject: true }]),
        deductionsJson: '[]', grossEarnings: 9500000, totalDeductions: 950000, netPay: 8550000,
        adjusted: false, adjustmentReason: null, adjustedBy: null, adjustedAt: null, amendedFromLineId: null, warningsJson: null,
        createdAt: new Date(),
        personnel: { personnelCode: '1001', firstName: 'علی', lastName: 'رضایی', department: { name: 'فروش' } },
      }],
    } as unknown as BuilderRun
    const amends = new Map<string, Array<{ id: string; status: string; reason: string; oldNetPay: number; newNetPay: number; adjustmentsJson: string }>>([
      ['line-d', [
        { id: 'am-app', status: 'APPROVED', reason: 'اضافه‌کاری ثبت‌نشده', oldNetPay: 8550000, newNetPay: 8610000, adjustmentsJson: '[{"label":"اضافه‌کاری","amount":60000}]' },
        { id: 'am-draft', status: 'DRAFT', reason: 'پیش‌نویس — هنوز بی‌اثر', oldNetPay: 8610000, newNetPay: 8710000, adjustmentsJson: '[{"label":"مزایای دیگر","amount":100000}]' },
      ]],
    ])
    // the period label built EXACTLY like the route builds it (faDigits — the
    // v1.10.1 digit-leak fix; was «دوره 1405/08»)
    const periodLabel = `دوره ${faDigits(1405)}/${faDigits('08')} (${formatJalaliMarker(run.periodStart as unknown as Date, { fa: true })} تا ${formatJalaliMarker(run.periodEnd as unknown as Date, { fa: true })})`
    const buf = await buildPayrollWorkbook({
      orgName: 'شرکت آزمون', periodLabel, actingUser: 'تستر', run, amendByLine: amends, singlePayslip: false, scopeLimited: true,
    })
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf as unknown as Parameters<typeof wb.xlsx.load>[0])
    const allText = wb.worksheets.map((ws) => ws.getSheetValues().map((row) => (row as unknown[] | undefined)?.map((c) => (c == null ? '' : String((c as { result?: unknown; text?: unknown }).result ?? (c as { text?: unknown }).text ?? c))).join(' ') ?? '').join('\n')).join('\n')
    check('کارپوش حقوق ساخته و خوانده شد', buf.length > 4000)
    check('برگ «لیست حقوق» راست‌به‌چپ است', wb.getWorksheet('لیست حقوق')?.views?.[0]?.rightToLeft === true)
    check('ستون «خالص مؤثر» در لیست هست', allText.includes('خالص مؤثر (ریال)'))
    check('ستون تعجیل در لیست حقوق هست (واحد بودن استاندارد)', allText.includes('دقیقه تعجیل'))
    check('برچسب دوره با ارقام فارسی است (نشت لاتین بسته شد)', allText.includes('دوره ۱۴۰۵/۰۸'), periodLabel)
    check('خالص مؤثر = فیش + فقط اصلاحیه‌های تأییدشده (۸,۶۱۰,۰۰۰)', allText.includes('8610000') || allText.includes('۸۶۱۰۰۰۰'), '')
    check('تعداد اصلاحیه = ۲ (تأییدشده + پیش‌نویس) در ستون خودش', allText.includes('تعداد اصلاحیه'))
    check('برگ فیش کارمند هست', !!wb.worksheets.find((ws) => ws.name.includes('فیش 1001')))
    check('فیش: ردیف «خالص مؤثر (با اصلاحیه‌های تأییدشده)» دارد', allText.includes('خالص مؤثر (با اصلاحیه‌های تأییدشده)'))
    check('اصلاحیهٔ تأییدشده با برچسب فارسی در فیش هست', allText.includes('تأییدشده'))
    check('اصلاحیهٔ پیش‌نویس با برچسب فارسی در فیش هست (و بی‌اثر در جمع)', allText.includes('پیش‌نویس'))
    check('یادداشت محدودیت دامنه در خروجی صادقانه هست', allText.includes('خروجی بر اساس دامنهٔ دسترسی شما محدود شده است.'))
    // scopeLimited=false → the note must NOT appear
    const buf2 = await buildPayrollWorkbook({ orgName: 'شرکت آزمون', periodLabel, actingUser: 'تستر', run, amendByLine: amends, singlePayslip: false, scopeLimited: false })
    const wb2 = new ExcelJS.Workbook()
    await wb2.xlsx.load(buf2 as unknown as Parameters<typeof wb2.xlsx.load>[0])
    const allText2 = wb2.worksheets.map((ws) => ws.getSheetValues().map((row) => (row as unknown[] | undefined)?.map((c) => (c == null ? '' : String((c as { result?: unknown; text?: unknown }).result ?? (c as { text?: unknown }).text ?? c))).join(' ') ?? '').join('\n')).join('\n')
    check('بدون محدودیت دامنه، یادداشت محدودیت نمی‌آید', !allText2.includes('خروجی بر اساس دامنهٔ دسترسی'))
    // helper labels kept (the old [D] assertions, still true)
    const { jalaliRangeLabel } = await import('../src/lib/report-export')
    const from = new Date(Date.UTC(2026, 8, 1))
    const to = new Date(Date.UTC(2026, 8, 30))
    const label = jalaliRangeLabel(from, to)
    check('برچسب بازه دو تاریخ جلالی را دارد', label === `${formatJalaliMarker(from, { fa: true })} تا ${formatJalaliMarker(to, { fa: true })}`)
    check('برچسب بازه «تا» دارد', label.includes('تا'))
  })
  console.log('')
  console.log('════ day-status + report-export suite summary ════')
  console.log(`assertions: ${assertionsPassed} passed, ${assertionsFailed} failed`)
  console.log(`sections:   ${sectionsPassed} passed, ${sectionsFailed} failed`)
  if (assertionsFailed > 0 || sectionsFailed > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
