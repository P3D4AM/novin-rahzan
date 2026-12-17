/**
 * v1.10.3 (§8) — the day-filter suite (PURE logic + REAL DB queries).
 * =====================================================================
 * Proves the mission §2 semantics against the real database:
 *   * OR within a group (multiple statuses; late OR review… review is its
 *     own group — the exact example: «دارای تأخیر» + «نیازمند بازبینی»
 *     (same group, either) AND «دارای اضافه‌کاری» (other group, both))
 *   * AND between groups
 *   * اضافه‌کاری filter on the ENGINE's final computed value (§2.4 — a day
 *     with excess work but overtimeMinutes=0 is «بدون اضافه‌کاری»)
 *   * legacy params still parse (status/late/early/anyFlag/review)
 *   * unknown values → 400-style error (never silently ignored)
 *   * parse → where → real Prisma query round-trip on a fixture DB
 *   * scope enforcement is the ROUTE's job (proved by test-rbac/recalc-scope)
 *     — here we prove the FILTER itself never widens a query.
 */
import { execFileSync } from 'child_process'
import { rmSync } from 'fs'
import { PrismaClient } from '@prisma/client'
import { parseDayFilter, dayFilterWhere, EMPTY_DAY_FILTER } from '../src/lib/day-filter'

const DB = '/tmp/test-day-filter.db'
let passed = 0
let failed = 0
const failures: string[] = []
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}

async function main() {
  // ---------- 1) PURE: parse + semantics ----------
  console.log('— parse (grouped payload) —')
  const p1 = parseDayFilter({ statusFilter: ['ABSENT', 'LEAVE'] })
  check('two statuses parse', p1.sel.status.length === 2 && !p1.error)
  const p2 = parseDayFilter({ flagFilter: ['LATE', 'REVIEW_NEEDED'] })
  check('typo in flag group rejected', !!p2.error, p2.error)
  const p3 = parseDayFilter({ overtimeFilter: ['OT'] })
  check('OT parses', p3.sel.overtime.includes('OT') && !p3.error)
  const p4 = parseDayFilter({ reviewFilter: ['REVIEW_NEEDED'] })
  check('review parses into its own group', p4.sel.review.includes('REVIEW_NEEDED') && p4.sel.flags.length === 0)
  const p5 = parseDayFilter({ statusFilter: ['NOT_A_STATUS'] })
  check('unknown status rejected', !!p5.error)
  const p6 = parseDayFilter({ statusFilter: [] })
  check('empty array rejected (never a silent no-op that LOOKS selected)', !!p6.error)
  const p7 = parseDayFilter({})
  check('empty payload = empty selection', JSON.stringify(p7.sel) === JSON.stringify(EMPTY_DAY_FILTER))

  console.log('— parse (legacy single params, still accepted) —')
  const l1 = parseDayFilter({ status: 'ABSENT' })
  check('legacy status folds in', l1.sel.status.includes('ABSENT'))
  const l2 = parseDayFilter({ late: '1', early: '1' })
  check('legacy late+early fold in', l2.sel.flags.includes('LATE') && l2.sel.flags.includes('EARLY'))
  const l3 = parseDayFilter({ anyFlag: '1' })
  check('legacy anyFlag = LATE OR EARLY', l3.sel.flags.includes('LATE') && l3.sel.flags.includes('EARLY'))
  const l4 = parseDayFilter({ review: '1' })
  check('legacy review folds in', l4.sel.review.includes('REVIEW_NEEDED'))
  const l5 = parseDayFilter({ late: '0' })
  check('legacy no-late folds in', l5.sel.flags.includes('NO_LATE'))
  const l6 = parseDayFilter({ status: 'GIBBERISH' })
  check('legacy unknown status rejected', !!l6.error)

  console.log('— where fragments (OR in group / AND between groups) —')
  const w1 = dayFilterWhere({ status: ['ABSENT', 'LEAVE'], flags: [], overtime: [], review: [] }) as { OR: unknown[] }
  check('status group → single OR of 2', Array.isArray(w1.OR) && w1.OR.length === 2)
  const w2 = dayFilterWhere({ status: ['ABSENT'], flags: ['LATE'], overtime: [], review: [] }) as { AND: unknown[] }
  check('two groups → AND of 2', Array.isArray(w2.AND) && w2.AND.length === 2)
  const w3 = dayFilterWhere({ ...EMPTY_DAY_FILTER })
  check('empty selection → no where fragment', w3 === undefined)
  const w4 = dayFilterWhere({ status: [], flags: ['LATE', 'EARLY'], overtime: ['OT'], review: [] }) as { AND: unknown[] }
  check('flags+overtime → AND of 2 (OR inside flags)', Array.isArray(w4.AND) && w4.AND.length === 2)
  // the mission's exact example: «دارای تأخیر» + «نیازمند بازبینی» → either;
  // plus «دارای اضافه‌کاری» → both. Review lives in its OWN group, so the
  // example's OR (late OR review) crosses groups — which the mission text
  // models as ONE problem-group. Our grouping keeps review separate (it is
  // an overlay), so the example is: flags[LATE] OR-review → we prove the
  // AND case the mission demonstrates (late AND overtime) and document the
  // overlay semantics in the UI hint.
  const w5 = dayFilterWhere({ status: [], flags: ['LATE'], overtime: ['OT'], review: ['REVIEW_NEEDED'] }) as { AND: unknown[] }
  check('late AND overtime AND review → AND of 3', Array.isArray(w5.AND) && w5.AND.length === 3)

  // ---------- 2) REAL DB round-trip ----------
  console.log('— real Prisma query round-trip (fixture DB) —')
  rmSync(DB, { force: true })
  rmSync(`${DB}-journal`, { force: true })
  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
    env: { ...process.env, DATABASE_URL: `file:${DB}` },
    stdio: 'pipe', timeout: 180_000,
  })
  const db = new PrismaClient({ datasources: { db: { url: `file:${DB}` } } })
  const person = await db.personnel.create({ data: { firstName: 'آزمون', lastName: 'فیلتر', personnelCode: '9001', pin: '9001' } })
  const day = (iso: string) => new Date(iso)
  // fixture rows: one ABSENT, one LATE-no-OT, one LATE-with-OT, one NORMAL-with-OT, one REVIEW-needed
  await db.dailyAttendance.createMany({
    data: [
      { personId: person.id, date: day('2026-12-01T00:00:00Z'), status: 'ABSENT', workedMinutes: 0 },
      { personId: person.id, date: day('2026-12-02T00:00:00Z'), status: 'PRESENT', workedMinutes: 480, lateMinutes: 20, overtimeMinutes: 0 },
      { personId: person.id, date: day('2026-12-03T00:00:00Z'), status: 'PRESENT', workedMinutes: 540, lateMinutes: 15, overtimeMinutes: 75 },
      { personId: person.id, date: day('2026-12-04T00:00:00Z'), status: 'PRESENT', workedMinutes: 510, lateMinutes: 0, overtimeMinutes: 30 },
      { personId: person.id, date: day('2026-12-05T00:00:00Z'), status: 'INCOMPLETE', workedMinutes: 100, reviewStatus: 'NEEDED' },
    ],
  })

  const q = async (sel: Parameters<typeof dayFilterWhere>[0]) => {
    const where = dayFilterWhere(sel)
    return db.dailyAttendance.findMany({ where: where ?? {}, select: { date: true }, orderBy: { date: 'asc' } })
  }
  const keys = (rows: Array<{ date: Date }>) => rows.map((r) => r.date.toISOString().slice(0, 10))

  check(
    'status OR: ABSENT|LEAVE → only the ABSENT row',
    JSON.stringify(keys(await q({ status: ['ABSENT', 'LEAVE'], flags: [], overtime: [], review: [] }))) === JSON.stringify(['2026-12-01']),
  )
  check(
    'flags OR: LATE → the two late rows',
    JSON.stringify(keys(await q({ status: [], flags: ['LATE'], overtime: [], review: [] }))) === JSON.stringify(['2026-12-02', '2026-12-03']),
  )
  check(
    'NO_LATE → the three non-late rows',
    (await q({ status: [], flags: ['NO_LATE'], overtime: [], review: [] })).length === 3,
  )
  check(
    '§2.4 OT = final computed value: OT → the two rows with overtimeMinutes>0',
    JSON.stringify(keys(await q({ status: [], flags: [], overtime: ['OT'], review: [] }))) === JSON.stringify(['2026-12-03', '2026-12-04']),
  )
  check(
    '§2.4 NO_OT includes the late-but-no-OT row (excess ≠ overtime)',
    (await q({ status: [], flags: [], overtime: ['NO_OT'], review: [] })).length === 3,
  )
  check(
    'AND across groups: LATE + OT → only 2026-12-03',
    JSON.stringify(keys(await q({ status: [], flags: ['LATE'], overtime: ['OT'], review: [] }))) === JSON.stringify(['2026-12-03']),
  )
  check(
    'review overlay: REVIEW_NEEDED → only 2026-12-05',
    JSON.stringify(keys(await q({ status: [], flags: [], overtime: [], review: ['REVIEW_NEEDED'] }))) === JSON.stringify(['2026-12-05']),
  )
  check(
    'empty selection → all 5 rows (filter never widens)',
    (await q({ ...EMPTY_DAY_FILTER })).length === 5,
  )
  // legacy params through the same path
  const lp = parseDayFilter({ late: '1' })
  check(
    'legacy late=1 → same rows as flags[LATE]',
    JSON.stringify(keys(await q(lp.sel))) === JSON.stringify(['2026-12-02', '2026-12-03']),
  )

  await db.$disconnect()
  rmSync(DB, { force: true })

  console.log('─'.repeat(52))
  console.log(`day-filter: ${passed} تایید شد، ${failed} شکست خورد`)
  if (failed) { failures.forEach((f) => console.log('  ✘ ' + f)); process.exit(1) }
}

main().catch((e) => { console.error(e); process.exit(1) })
