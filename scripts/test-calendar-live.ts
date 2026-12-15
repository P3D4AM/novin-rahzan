/**
 * v1.10.0-audit (§3) — LIVE provider check with HONEST outcome accounting.
 * =============================================================================
 * One of the THREE calendar test categories (the task's rules):
 *
 *   1. Unit/Mock  — scripts/test-calendar.ts (offline, fetch stubbed, logic
 *                   only; runs in CI on every push — never needs the network)
 *   2. Offline/Fallback — the same suite's sections G/J/L/M: provider outage
 *                   keeps the last valid data, an empty response is an error,
 *                   nothing is guessed
 *   3. Live provider  — THIS script: REAL network against the REAL
 *                   Persian-Calendar.com endpoints the provider uses.
 *
 * A network/availability failure is NEVER reported as a test success:
 *   exit 0  → SUCCESS            (provider reachable, every shape check passed)
 *   exit 1  → LOGIC_FAILURE       (provider reachable but the response shape
 *                                  failed our assertions — the provider module
 *                                  needs attention)
 *   exit 3  → INFRASTRUCTURE_FAILURE / SKIPPED_EXTERNAL_SERVICE
 *                                (the external service was unreachable from
 *                                  the runner — the LIVE verification was NOT
 *                                  performed this run; offline suites are
 *                                  unaffected). The last line of output is the
 *                                  machine-readable status:
 *                                  LIVE_CALENDAR_STATUS=…
 *
 * It never touches any database and never prints secrets.
 * Run: npx tsx scripts/test-calendar-live.ts   (workflow_dispatch/weekly CI or
 * manually by an operator with egress).
 */
import { persianCalendarProvider, ProviderUnavailableError } from '../src/lib/calendar/persian-calendar'
import { currentJalaliYear, defaultSyncYears } from '../src/lib/calendar/sync'

let passed = 0
let failed = 0
let unreachable = 0
const failures: string[] = []
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}
/** record that a live call could not even reach the provider */
function recordUnreachable(name: string, err: unknown) {
  unreachable++
  const msg = err instanceof ProviderUnavailableError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err)
  console.log(`  ◑ ${name} — EXTERNAL SERVICE UNREACHABLE (این بررسی اجرا نشد): ${msg.slice(0, 160)}`)
}
const isNetError = (err: unknown) =>
  err instanceof ProviderUnavailableError ||
  (err instanceof Error && /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network|abort/i.test(err.message))

async function main(): Promise<number> {
  const jy = currentJalaliYear()
  console.log(`\n━━━ سال جاری تقویمی: ${jy} (هدف پیش‌فرض همگام‌سازی: ${defaultSyncYears().join(' و ')})`)

  console.log('\n━━━ GET /api/holidays (تعطیلات رسمی سال جاری)')
  try {
    const year = await persianCalendarProvider.fetchYear(jy)
    check(`سال پژواک‌شده = سال درخواستی (${jy})`, year.jYear === jy)
    check('تعداد تعطیلات معقول است (≥ ۱۵ روز)', year.events.length >= 15, `n=${year.events.length}`)
    check('همهٔ رویدادها isHoliday=true دارند', year.events.every((e) => e.isHoliday))
    check('دسته‌ها در واژگان شناخته‌شده‌اند', year.events.every((e) => ['NATIONAL', 'RELIGIOUS', 'CULTURAL', 'INTERNATIONAL'].includes(e.category)))
    const estimateCount = year.events.filter((e) => e.estimate).length
    console.log(`  ℹ رویدادهای با پرچم تخمین قمری: ${estimateCount}`)
  } catch (err) {
    recordUnreachable('سال جاری (holidays)', err)
  }

  console.log('\n━━━ سال بعد (داده بودنش اختیاری است — گزارش می‌شود، شکست نیست)')
  try {
    const next = await persianCalendarProvider.fetchYear(jy + 1)
    check(`سال بعد (${jy + 1}) موجود است`, next.jYear === jy + 1, `n=${next.events.length}`)
  } catch (err) {
    if (isNetError(err)) recordUnreachable(`سال بعد (${jy + 1})`, err)
    else console.log(`  ℹ سال بعد هنوز در منبع نیست (رفتار شناخته‌شده): ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`)
  }

  console.log('\n━━━ GET /api/events (مناسبت‌های ماهانه)')
  let monthsChecked = 0
  let monthsAttempted = 0
  let occasionsTotal = 0
  let holidayFiltered = 0
  for (const m of [1, 4, 7, 11]) {
    try {
      const fetchMonth = persianCalendarProvider.fetchMonthOccasions
      if (!fetchMonth) { console.log(`  ℹ ماه ${m}: این منبع دادهٔ مناسبت ندارد`); continue }
      monthsAttempted++
      const month = await fetchMonth.call(persianCalendarProvider, jy, m)
      if (!month) { console.log(`  ℹ ماه ${m}: منبع «بدون داده» پاسخ داد`); continue }
      monthsChecked++
      occasionsTotal += month.events.length
      holidayFiltered += month.events.filter((e) => e.isHoliday).length
      check(`ماه ${m}: ساختار پاسخ معتبر است (${month.events.length} مناسبت)`, Array.isArray(month.events))
    } catch (err) {
      if (isNetError(err)) recordUnreachable(`ماه ${m} (events)`, err)
      else check(`ماه ${m} پاسخ معتبر داد`, false, err instanceof Error ? err.message.slice(0, 120) : String(err))
    }
  }
  if (monthsChecked > 0) {
    check('حداقل یک ماه پاسخ معتبر داد', true)
  } else if (monthsAttempted > 0) {
    // every monthly call was attempted but NOT ONE reached the service — that
    // is unavailability of the external service, not a logic failure
    recordUnreachable('بررسی ماهانهٔ مناسبت‌ها (هیچ ماهی پاسخ نداد)', new ProviderUnavailableError('پاسخی از سرویس بیرونی دریافت نشد', 'UNREACHABLE'))
  } else {
    console.log('  ℹ این منبع دادهٔ مناسبت‌های ماهانه ندارد — بررسی ماهانه اجرا نشد')
  }
  console.log(`  ℹ جمع مناسبت‌های ۴ ماه نمونه: ${occasionsTotal} (رویداد تعطیل‌دار داخل آن: ${holidayFiltered} — باید توسط Provider فیلتر شوند)`)

  console.log('\n══════════════════════════════════════════')
  console.log(`بررسی زندهٔ منبع: ${passed} تایید شد، ${failed} شکست منطقی، ${unreachable} دسترسی‌نشدنی`)
  if (failures.length) for (const f of failures) console.log('  ✘ ' + f)

  // ---- HONEST outcome resolution (never a hidden failure) ----
  if (failed > 0) {
    console.log('LIVE_CALENDAR_STATUS=LOGIC_FAILURE')
    console.log('نتیجه: شکست منطقی — منبع پاسخ داد اما ساختار پاسخ مطابق انتظار ماژول نیست (این یک نقص/تغییر سرویس است، نه قطعی زیرساخت).')
    return 1
  }
  if (unreachable > 0) {
    // NOTHING (or not everything) could be verified against the live service:
    // that is NOT a success — it is an explicit infrastructure outcome.
    console.log('LIVE_CALENDAR_STATUS=INFRASTRUCTURE_FAILURE')
    console.log('نتیجه: بررسی زندهٔ منبع بیرونی اجرا نشد / ناقص ماند — سرویس بیرونی در دسترس نبود (SKIPPED_EXTERNAL_SERVICE). این یک موفقیت تست نیست؛ رگرسیون‌های آفلاین (منطق تقویم) مستقل و سبز باقی می‌مانند.')
    return 3
  }
  console.log('LIVE_CALENDAR_STATUS=SUCCESS')
  console.log('نتیجه: منبع واقعی پاسخ داد و همهٔ بررسی‌های ساختاری تایید شد.')
  return 0
}

main().then((code) => {
  process.exit(code)
}).catch((e) => {
  console.error('LIVE CHECK CRASHED:', e)
  console.log('LIVE_CALENDAR_STATUS=LOGIC_FAILURE')
  process.exit(1)
})
