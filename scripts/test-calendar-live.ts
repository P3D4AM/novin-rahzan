/**
 * v1.9.0 — LIVE provider check (REAL network; NOT part of the default battery).
 * =============================================================================
 * Runs ONLY in .github/workflows/calendar-live-check.yml (workflow_dispatch +
 * weekly) where egress is unrestricted, or manually by an operator:
 *   npx tsx scripts/test-calendar-live.ts
 *
 * Purpose: verify the REAL Persian-Calendar.com endpoints the provider uses —
 * especially /api/events (the occasions endpoint), which could not be
 * end-to-end verified from the development sandbox (its fetch tooling strips
 * query strings). This script is informational: it reports what the live API
 * answers TODAY and exits 0 unless the structure itself is broken (a changed
 * API shape the provider would need to adapt to).
 *
 * It never touches any database and never prints secrets.
 */
import { persianCalendarProvider, ProviderUnavailableError } from '../src/lib/calendar/persian-calendar'
import { currentJalaliYear, defaultSyncYears } from '../src/lib/calendar/sync'

let passed = 0
let failed = 0
const failures: string[] = []
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}

async function main() {
  const jy = currentJalaliYear()
  console.log(`\n━━━ سال جاری تقویمی: ${jy} (هدف پیش‌فرض همگام‌سازی: ${defaultSyncYears().join(' و ')})`)

  console.log('\n━━━ GET /api/holidays (تعطیلات رسمی سال جاری)')
  const year = await persianCalendarProvider.fetchYear(jy)
  check(`سال پژواک‌شده = سال درخواستی (${jy})`, year.jYear === jy)
  check('تعداد تعطیلات معقول است (≥ ۱۵ روز)', year.events.length >= 15, `n=${year.events.length}`)
  check('همهٔ رویدادها isHoliday=true دارند', year.events.every((e) => e.isHoliday))
  check('دسته‌ها در واژگان شناخته‌شده‌اند', year.events.every((e) => ['NATIONAL', 'RELIGIOUS', 'CULTURAL', 'INTERNATIONAL'].includes(e.category)))
  const estimateCount = year.events.filter((e) => e.estimate).length
  console.log(`  ℹ رویدادهای با پرچم تخمین قمری: ${estimateCount}`)

  console.log('\n━━━ سال بعد (داده بودنش اختیاری است — گزارش می‌شود، شکست نیست)')
  try {
    const next = await persianCalendarProvider.fetchYear(jy + 1)
    check(`سال بعد (${jy + 1}) موجود است`, next.jYear === jy + 1, `n=${next.events.length}`)
  } catch (err) {
    const msg = err instanceof ProviderUnavailableError ? `${err.code}: ${err.message}` : String(err)
    console.log(`  ℹ سال بعد هنوز در منبع نیست (رفتار شناخته‌شده): ${msg}`)
  }

  console.log('\n━━━ GET /api/events (مناسبت‌های ماهانه — endpointای که از sandbox قابل تأیید نبود)')
  let monthsChecked = 0
  let occasionsTotal = 0
  let holidayFiltered = 0
  for (const m of [1, 4, 7, 11]) {
    try {
      const fetchMonth = persianCalendarProvider.fetchMonthOccasions
      if (!fetchMonth) { console.log(`  ℹ ماه ${m}: این منبع دادهٔ مناسبت ندارد`); continue }
      const month = await fetchMonth.call(persianCalendarProvider, jy, m)
      if (!month) { console.log(`  ℹ ماه ${m}: منبع «بدون داده» پاسخ داد`); continue }
      monthsChecked++
      occasionsTotal += month.events.length
      holidayFiltered += month.events.filter((e) => e.isHoliday).length
      check(`ماه ${m}: ساختار پاسخ معتبر است (${month.events.length} مناسبت)`, Array.isArray(month.events))
    } catch (err) {
      check(`ماه ${m} پاسخ معتبر داد`, false, err instanceof Error ? err.message.slice(0, 120) : String(err))
    }
  }
  check('حداقل یک ماه پاسخ معتبر داد', monthsChecked > 0)
  console.log(`  ℹ جمع مناسبت‌های ۴ ماه نمونه: ${occasionsTotal} (رویداد تعطیل‌دار داخل آن: ${holidayFiltered} — باید توسط Provider فیلتر شوند)`)

  console.log('\n══════════════════════════════════════════')
  console.log(`بررسی زندهٔ منبع: ${passed} تایید شد، ${failed} شکست خورد`)
  if (failures.length) for (const f of failures) console.log('  ✘ ' + f)
  console.log('══════════════════════════════════════════')
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('LIVE CHECK CRASHED:', e)
  process.exit(1)
})
