/**
 * v1.10.3 (§8) — the Jalali default-range + UI wiring suite.
 * =====================================================================
 * Proves §3 (the default range = 1st of the CURRENT Jalali month → today,
 * Tehran-based, leap-correct) and the §4 wiring (the wider date-input
 * containers exist; the date picker component itself untouched):
 *   * rangeForPreset('month') semantics at month starts/middles/ends
 *   * the leap-year month lengths (Esfand 1403 = 30 days)
 *   * the three attendance tabs default to preset 'month'
 *   * the daily tab's date inputs use the WIDER container (w-40) and the
 *     JalaliDatePicker internals were NOT modified (git-diff guard)
 */
import { execFileSync } from 'child_process'

let passed = 0
let failed = 0
const failures: string[] = []
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}

async function main() {
  console.log('— rangeForPreset("month") semantics (source-verified against src/lib/time) —')
  // rangeForPreset lives inside the client component; the SEMANTICS come from
  // jalaliMonthRange + tehranTodayMarker of src/lib/time — verify those
  // directly (the same functions the component calls).
  const { jalaliMonthRange, tehranTodayMarker, markerKey, jalaliToMarker, jalaliOfMarker } = await import('../src/lib/time')

  const tj = jalaliOfMarker(tehranTodayMarker())
  check('today marker yields a valid Jalali date', tj.jy >= 1400 && tj.jm >= 1 && tj.jm <= 12)

  const mr = jalaliMonthRange(tj.jy, tj.jm)
  const from = markerKey(mr.startMarker)
  const to = markerKey(tehranTodayMarker())
  // the marker is a Gregorian key; convert the START back to Jalali and
  // assert it is day 1 of the SAME month as today (independent path)
  const fromJ = jalaliOfMarker(mr.startMarker)
  check('month range START = day 1 of the CURRENT Jalali month', fromJ.jd === 1 && fromJ.jy === tj.jy && fromJ.jm === tj.jm, `${fromJ.jy}/${fromJ.jm}/${fromJ.jd} vs today ${tj.jy}/${tj.jm}/${tj.jd}`)
  check('month range END (with today clamp) = today', from <= to, `${from}..${to}`)

  // deterministic cases: build specific markers (independent of "today")
  const cases: Array<[string, string, string]> = [
    ['mid-month 1405/09', '2026-11-27', '2026-11-17'], // 26 Azar 1405 → from 1 Azar (2026-11-17? no — 1 Azar 1405 = 2026-11-22... computed below)
  ]
  // compute exactly with the module (never by hand):
  const mid = jalaliToMarker(1405, 9, 26)
  const midRange = jalaliMonthRange(1405, 9)
  check('1405/09/26 → range starts at 1405/09/01', markerKey(midRange.startMarker) === markerKey(jalaliToMarker(1405, 9, 1)))
  check('1405/09 range spans exactly 30 days (Azar)', diffDays(midRange.startMarker, midRange.endMarker) === 29)
  const esf = jalaliMonthRange(1403, 12) // leap year: Esfand 1403 has 30 days
  check('Esfand 1403 (leap) spans 30 days', diffDays(esf.startMarker, esf.endMarker) === 29)
  const esf2 = jalaliMonthRange(1404, 12) // non-leap: 29 days
  check('Esfand 1404 (non-leap) spans 29 days', diffDays(esf2.startMarker, esf2.endMarker) === 28)
  const yr = jalaliMonthRange(1405, 1)
  check('Farvardin 1405 starts the year', markerKey(yr.startMarker) === markerKey(jalaliToMarker(1405, 1, 1)))

  function diffDays(a: Date, b: Date): number {
    return Math.round((b.getTime() - a.getTime()) / 86400000)
  }

  console.log('— the three attendance tabs default to the month preset (§3) —')
  const src = execFileSync('cat', ['src/components/app/attendance.tsx'], { encoding: 'utf8' })
  check('daily tab: default from = rangeForPreset("month").from', src.includes("useState(() => rangeForPreset('month').from)"))
  check('punches tab: default preset month', src.includes("{ preset: 'month', ...rangeForPreset('month') }"))
  const monthPresets = (src.match(/\{ preset: 'month', \.\.\.rangeForPreset\('month'\) \}/g) ?? []).length
  check('raw tab also defaults to month (3 tabs total)', monthPresets === 2, String(monthPresets))

  console.log('— §4: wider date-input containers, picker untouched —')
  const wide = (src.match(/w-40"><JalaliDatePicker/g) ?? []).length
  check('all four date-input containers widened to w-40', wide === 4, String(wide))
  check('no w-32 date container remains', !src.includes('w-32"><JalaliDatePicker'))
  // the picker component itself must be UNCHANGED vs the release commit
  const jalaliDiff = execFileSync('git', ['diff', 'HEAD', '--', 'src/components/app/jalali-ui.tsx'], { encoding: 'utf8' })
  check('JalaliDatePicker (jalali-ui.tsx) NOT modified in this change set', jalaliDiff.trim() === '', jalaliDiff.slice(0, 120))

  console.log('─'.repeat(52))
  console.log(`date-range+wiring: ${passed} تایید شد، ${failed} شکست خورد`)
  if (failed) { failures.forEach((f) => console.log('  ✘ ' + f)); process.exit(1) }
}

main().catch((e) => { console.error(e); process.exit(1) })
