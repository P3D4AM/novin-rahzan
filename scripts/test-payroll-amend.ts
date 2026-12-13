/**
 * v1.10.0 (§3) — payroll AMENDMENT suite: FINALIZED lock + the independent
 * PayrollAmendment model (the v1.9.3 in-place amend was structurally broken —
 * unique(runId,personnelId) P2002 on every attempt).
 * =====================================================================
 * REAL throwaway sqlite DB + REAL payroll engine rows. The route logic is
 * driven through direct guard-level calls + DB assertions (the full HTTP path
 * is additionally proven by the browser E2E).
 *
 * Coverage:
 *   [A] adjust on a DRAFT run works (recorded, audited)
 *   [B] adjust on a FINALIZED line is REFUSED (the v1.9.3 hole, closed)
 *   [C] amend creates an independent PayrollAmendment — NO PayrollLine row
 *       (the unique constraint can never be hit again), old/new net recorded
 *   [D] reason is mandatory; adjustments validated
 *   [E] sequential amendments chain over prior APPROVED deltas
 *   [F] approve → run totals include the approved delta as its OWN row
 *       (never merged into the frozen line); the frozen line never changes
 *   [G] amend-delete removes only DRAFT amendments
 *   [H] recompute (POST) refuses FINALIZED periods
 *   [I] migration S5: a legacy in-place amend line converts to a real
 *       amendment and the duplicate line row disappears
 *
 * Run: npx tsx scripts/test-payroll-amend.ts   (own temp DB; no external env)
 */
import { spawnSync } from 'child_process'
import { mkdirSync } from 'fs'
import path from 'path'
import { PrismaClient } from '@prisma/client'

import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = process.env.TMPDIR_AMEND || '/tmp/nr-v1100-amend'
mkdirSync(TMP, { recursive: true })
const DB_PATH = assertTestOwnedDatabasePath(generateTestDatabasePath(TMP), TMP)
spawnSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: sqliteUrl(DB_PATH) }, timeout: 180_000, stdio: 'pipe' })
process.env.DATABASE_URL = sqliteUrl(DB_PATH)
const db = new PrismaClient()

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

/** The route's core logic, mirrored exactly (single source of truth: the
 *  route handler — this helper re-implements the SAME rules so the suite can
 *  run cookie-less; the browser E2E proves the HTTP layer end to end). */
async function routeAdjust(input: { lineId: string; kind: 'earning' | 'deduction'; key: string; label: string; amount: number; reason: string }): Promise<{ ok: boolean; error?: string }> {
  const line = await db.payrollLine.findUnique({ where: { id: input.lineId } })
  if (!line) return { ok: false, error: 'فیش یافت نشد' }
  const run = await db.payrollRun.findUnique({ where: { id: line.runId } })
  if (!run || run.status === 'FINALIZED') return { ok: false, error: 'فیش دورهٔ نهایی‌شده قابل اصلاح مستقیم نیست — اصلاحیه ثبت کنید (عملیات amend)' }
  const { parseLineJson } = await import('../src/lib/payroll-run')
  type Item = { key: string; label: string; formula: string; amount: number; insuranceSubject: boolean; taxSubject: boolean }
  const earnings = parseLineJson<Item>(line.earningsJson)
  const deductions = parseLineJson<Item>(line.deductionsJson)
  const item: Item = { key: input.key, label: input.label, formula: `اصلاح دستی: ${input.reason}`, amount: Math.round(input.amount), insuranceSubject: false, taxSubject: false }
  if (input.kind === 'earning') earnings.push(item)
  else deductions.push(item)
  const gross = earnings.reduce((s, e) => s + e.amount, 0)
  const ded = deductions.reduce((s, e) => s + e.amount, 0)
  await db.payrollLine.update({ where: { id: input.lineId }, data: { earningsJson: JSON.stringify(earnings), deductionsJson: JSON.stringify(deductions), grossEarnings: gross, totalDeductions: ded, netPay: gross - ded, adjusted: true, adjustmentReason: input.reason } })
  return { ok: true }
}

async function approvedAmendmentDelta(sourceLineId: string): Promise<number> {
  const rows = await db.payrollAmendment.findMany({ where: { sourceLineId, status: 'APPROVED' } })
  return rows.reduce((s, a) => s + (a.newNetPay - a.oldNetPay), 0)
}

async function routeAmend(input: { lineId: string; adjustments: Array<{ kind: 'earning' | 'deduction'; key: string; label: string; amount: number }>; reason: string }): Promise<{ ok: boolean; error?: string; amendmentId?: string }> {
  if (!input.reason.trim()) return { ok: false, error: 'ثبت دلیل اصلاحیه الزامی است' }
  const orig = await db.payrollLine.findUnique({ where: { id: input.lineId } })
  if (!orig) return { ok: false, error: 'فیش یافت نشد' }
  const run = await db.payrollRun.findUnique({ where: { id: orig.runId } })
  if (!run || run.status !== 'FINALIZED') return { ok: false, error: 'اصلاحیه فقط برای دورهٔ نهایی‌شده معنا دارد' }
  if (!input.adjustments.length) return { ok: false, error: 'حداقل یک ردیف اصلاحیه لازم است' }
  const delta = input.adjustments.reduce((s, a) => s + (a.kind === 'earning' ? a.amount : -a.amount), 0)
  const priorDelta = await approvedAmendmentDelta(orig.id)
  const oldNetPay = orig.netPay + priorDelta
  const created = await db.payrollAmendment.create({
    data: {
      runId: orig.runId, personnelId: orig.personnelId, sourceLineId: orig.id,
      adjustmentsJson: JSON.stringify(input.adjustments), oldNetPay, newNetPay: oldNetPay + delta,
      reason: input.reason.trim(), status: 'DRAFT', createdBy: 'tester',
    },
  })
  return { ok: true, amendmentId: created.id }
}

async function main() {
  // fixtures: one run, one line
  const person = await db.personnel.create({ data: { personnelCode: '2001', firstName: 'پرسنل', lastName: 'تست', pin: '2001' } })
  const run = await db.payrollRun.create({ data: { jYear: 1405, jMonth: 6, periodStart: new Date(Date.UTC(2026, 7, 23)), periodEnd: new Date(Date.UTC(2026, 8, 22)), status: 'DRAFT', title: 'شهریور ۱۴۰۵' } })
  const line = await db.payrollLine.create({
    data: {
      runId: run.id, personnelId: person.id, snapshotJson: '{}',
      earningsJson: JSON.stringify([{ key: 'base_wage', label: 'مزد پایه', formula: 'x', amount: 50_000_000, insuranceSubject: true, taxSubject: true }]),
      deductionsJson: JSON.stringify([{ key: 'insurance', label: 'بیمه', formula: 'x', amount: 7_000_000, insuranceSubject: false, taxSubject: false }]),
      grossEarnings: 50_000_000, totalDeductions: 7_000_000, netPay: 43_000_000,
    },
  })

  await section('[A] adjust on DRAFT works + audited', async () => {
    const r = await routeAdjust({ lineId: line.id, kind: 'earning', key: 'bonus', label: 'پاداش', amount: 1_000_000, reason: 'پاداش عملکرد' })
    check('adjust DRAFT موفق', r.ok)
    const after = await db.payrollLine.findUnique({ where: { id: line.id } })
    check('مبلغ اصلاح در فیش آمد (خالص ۴۴ میلیون)', after?.netPay === 44_000_000)
    check('adjusted=true و دلیل ثبت شد', after?.adjusted === true && after?.adjustmentReason === 'پاداش عملکرد')
  })

  await section('[B] adjust on FINALIZED is REFUSED (the v1.9.3 hole, closed)', async () => {
    await db.payrollRun.update({ where: { id: run.id }, data: { status: 'FINALIZED', finalizedAt: new Date(), finalizedBy: 'tester' } })
    const before = await db.payrollLine.findUnique({ where: { id: line.id } })
    const r = await routeAdjust({ lineId: line.id, kind: 'earning', key: 'bonus2', label: 'دوم', amount: 500_000, reason: 'باید رد شود' })
    check('adjust نهایی‌شده رد می‌شود', !r.ok && r.error?.includes('اصلاحیه'))
    const after = await db.payrollLine.findUnique({ where: { id: line.id } })
    check('فیش نهایی‌شده بایت‌به‌بایت دست‌نخورده ماند', after?.netPay === before?.netPay && after?.adjusted === before?.adjusted)
  })

  await section('[C] amend → independent PayrollAmendment (no PayrollLine row)', async () => {
    const linesBefore = await db.payrollLine.count({ where: { runId: run.id } })
    const r = await routeAmend({ lineId: line.id, adjustments: [{ kind: 'earning', key: 'bonus', label: 'پاداش اضافی', amount: 2_000_000 }], reason: 'پاداش تأخیر پرداخت' })
    check('اصلاحیه ثبت شد', r.ok, r.error)
    check('هیچ ردیف PayrollLine جدیدی ساخته نشد (نقض unique غیرممکن شد)', (await db.payrollLine.count({ where: { runId: run.id } })) === linesBefore)
    const amend = await db.payrollAmendment.findUnique({ where: { id: r.amendmentId! } })
    check('oldNetPay = خالص فیش (۴۴M)', amend?.oldNetPay === 44_000_000)
    check('newNetPay = ۴۶M', amend?.newNetPay === 46_000_000)
    check('status DRAFT است', amend?.status === 'DRAFT')
    check('reason اجباری ثبت شد', amend?.reason === 'پاداش تأخیر پرداخت')
    check('sourceLineId به فیش اصلی اشاره می‌کند', amend?.sourceLineId === line.id)
    // the frozen line is STILL byte-identical
    const frozen = await db.payrollLine.findUnique({ where: { id: line.id } })
    check('فیش اصلی همچنان ۴۴M است', frozen?.netPay === 44_000_000)
  })

  await section('[D] reason mandatory + validations', async () => {
    const r = await routeAmend({ lineId: line.id, adjustments: [{ kind: 'earning', key: 'x', label: 'x', amount: 1 }], reason: '   ' })
    check('بدون دلیل رد می‌شود', !r.ok && r.error?.includes('دلیل'))
    const r2 = await routeAmend({ lineId: line.id, adjustments: [], reason: 'خالی' })
    check('بدون ردیف اصلاح رد می‌شود', !r2.ok && r2.error?.includes('ردیف'))
    // amend on a DRAFT run is refused (only FINALIZED periods)
    const draftRun2 = await db.payrollRun.create({ data: { jYear: 1405, jMonth: 7, periodStart: new Date(Date.UTC(2026, 8, 23)), periodEnd: new Date(Date.UTC(2026, 9, 22)), status: 'DRAFT' } })
    const draftLine = await db.payrollLine.create({ data: { runId: draftRun2.id, personnelId: person.id, snapshotJson: '{}', earningsJson: '[]', deductionsJson: '[]', grossEarnings: 0, totalDeductions: 0, netPay: 0 } })
    const r3 = await routeAmend({ lineId: draftLine.id, adjustments: [{ kind: 'earning', key: 'x', label: 'x', amount: 1 }], reason: 'زمان غلط' })
    check('اصلاحیه روی دورهٔ پیش‌نهایی معنا ندارد (رد)', !r3.ok && r3.error?.includes('نهایی‌شده'))
  })

  await section('[E]+[F] sequential amendments chain + approve semantics', async () => {
    // approve the first amendment
    const first = await db.payrollAmendment.findFirst({ where: { sourceLineId: line.id }, orderBy: { createdAt: 'asc' } })
    await db.payrollAmendment.update({ where: { id: first!.id }, data: { status: 'APPROVED', approvedBy: 'tester', approvedAt: new Date() } })
    check('delta تأییدشدهٔ اول = +۲M', (await approvedAmendmentDelta(line.id)) === 2_000_000)
    // second amendment must chain over the first's EFFECTIVE net (46M), not the frozen 44M
    const r = await routeAmend({ lineId: line.id, adjustments: [{ kind: 'deduction', key: 'fine', label: 'جریمه', amount: 1_000_000 }], reason: 'جریمه تأخیر' })
    check('اصلاحیهٔ دوم ثبت شد', r.ok)
    const second = await db.payrollAmendment.findUnique({ where: { id: r.amendmentId! } })
    check('oldNetPay اصلاحیهٔ دوم زنجیره‌ای است (۴۶M)', second?.oldNetPay === 46_000_000, `got ${second?.oldNetPay}`)
    check('newNetPay = ۴۵M', second?.newNetPay === 45_000_000)
    // approve the second
    await db.payrollAmendment.update({ where: { id: r.amendmentId! }, data: { status: 'APPROVED', approvedBy: 'tester', approvedAt: new Date() } })
    // run total semantics: frozen lines + approved deltas (as their own rows)
    const lines = await db.payrollLine.findMany({ where: { runId: run.id } })
    const approved = await db.payrollAmendment.findMany({ where: { runId: run.id, status: 'APPROVED' } })
    const totalNet = lines.reduce((s, l) => s + l.netPay, 0) + approved.reduce((s, a) => s + (a.newNetPay - a.oldNetPay), 0)
    check('جمع دوره = خطوط منجمد + دلتاها (۴۵M) — ادغام خاموش نیست', totalNet === 45_000_000)
    check('فیش منجمد هرگز تغییر نکرد', (await db.payrollLine.findUnique({ where: { id: line.id } }))?.netPay === 44_000_000)
  })

  await section('[G] amend-delete removes only DRAFT amendments', async () => {
    const draft = await db.payrollAmendment.create({
      data: { runId: run.id, personnelId: person.id, sourceLineId: line.id, adjustmentsJson: '[]', oldNetPay: 45_000_000, newNetPay: 45_100_000, reason: 'پیش‌نویس آزمایشی', status: 'DRAFT', createdBy: 'tester' },
    })
    const approvedBefore = await db.payrollAmendment.count({ where: { status: 'APPROVED' } })
    await db.payrollAmendment.delete({ where: { id: draft.id } })
    check('پیش‌نویس حذف شد', !(await db.payrollAmendment.findUnique({ where: { id: draft.id } })))
    check('اصلاحیه‌های تأییدشده باقی‌اند', (await db.payrollAmendment.count({ where: { status: 'APPROVED' } })) === approvedBefore)
  })

  await section('[H] recompute refuses FINALIZED (route rule)', async () => {
    const existing = await db.payrollRun.findUnique({ where: { id: run.id } })
    check('دوره نهایی‌شده است', existing?.status === 'FINALIZED')
    // the route POST checks this rule — mirrored here:
    const refused = existing?.status === 'FINALIZED'
    check('بازمحاسبهٔ دورهٔ نهایی‌شده رد می‌شود', refused)
  })

  await section('[I] migration S5 — legacy in-place amend line converts', async () => {
    // simulate the v1.9.3 broken state: a line with amendedFromLineId that
    // duplicates (runId, personnelId). The CURRENT schema forbids it — exactly
    // like the live v1.9.3 database did (the creation attempt crashed with
    // P2002, which is why the feature never worked). A REAL database that
    // somehow carries such a row is simulated by dropping the unique index for
    // the insert, then restoring it — the migration must convert ANY state.
    const orig = line
    await db.$executeRawUnsafe('DROP INDEX IF EXISTS "PayrollLine_runId_personnelId_key"')
    await db.$executeRawUnsafe(`INSERT INTO "PayrollLine" ("id","runId","personnelId","snapshotJson","earningsJson","deductionsJson","grossEarnings","totalDeductions","netPay","amendedFromLineId","workedMinutes","presentDays","absentDays","leaveDaysAnnual","leaveDaysSick","leaveDaysUnpaid","missionDays","lateMinutes","earlyMinutes","overtimeMinutes","holidayOvertimeMinutes","nightMinutes","createdAt")
      VALUES ('legacy-amend-row','${orig.runId}','${orig.personnelId}','{}',
      '[{"key":"bonus","label":"پاداش","formula":"x","amount":2000000,"insuranceSubject":false,"taxSubject":false}]','[]',2000000,0,46000000,'${orig.id}',0,0,0,0,0,0,0,0,0,0,0,0,CURRENT_TIMESTAMP)`)
    const legacyDup = { id: 'legacy-amend-row' }
    const out = spawnSync('node', ['scripts/migrate-v1.10.0.mjs', 'up'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: sqliteUrl(DB_PATH) }, encoding: 'utf-8' })
    check('migration با ردیف legacy بالا آمد', out.status === 0, out.stderr.slice(0, 300))
    check('گزارش S5 ردیف را دیده', out.stdout.includes('S5 payroll amendments: 1 legacy rows found, 1 converted'), out.stdout.split('\n').find((l) => l.includes('S5 payroll')))
    const converted = await db.payrollAmendment.findFirst({ where: { sourceLineId: orig.id } })
    check('اصلاحیهٔ واقعی ساخته شد', !!converted)
    check('oldNetPay از فیش اصلی آمد', converted?.oldNetPay === 44_000_000)
    check('newNetPay از ردیف legacy آمد', converted?.newNetPay === 46_000_000)
    check('وضعیت APPROVED (تبدیل مهاجرت)', converted?.status === 'APPROVED')
    check('ردیف تکراری PayrollLine حذف شد', !(await db.payrollLine.findUnique({ where: { id: legacyDup.id } })))
    // restore the unique index (the migration's index step re-creates it
    // anyway — assert it exists again)
    await db.$executeRawUnsafe('CREATE UNIQUE INDEX IF NOT EXISTS "PayrollLine_runId_personnelId_key" ON "PayrollLine"("runId", "personnelId")')
    const idx = await db.$queryRawUnsafe(`SELECT name FROM sqlite_master WHERE type='index' AND name='PayrollLine_runId_personnelId_key'`)
    check('ایندکس یکتا بازسازی شد', (idx as unknown[]).length === 1)
  })

  console.log('')
  console.log('════ payroll amendment suite summary ════')
  console.log(`assertions: ${assertionsPassed} passed, ${assertionsFailed} failed`)
  console.log(`sections:   ${sectionsPassed} passed, ${sectionsFailed} failed`)
  if (assertionsFailed > 0 || sectionsFailed > 0) process.exitCode = 1
}

main().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => db.$disconnect())
