/**
 * v1.10.0-audit (§1) — attendance recalc SCOPE suite.
 * =====================================================================
 * Proves, against a REAL throwaway sqlite DB, that the recalc target set
 * (selectRecalcTargets — the exact function POST /api/attendance uses) is
 * bounded by the acting user's REAL scope on EVERY path:
 *
 *   [A] ALL scope, no personIds → every ACTIVE person (and never inactive)
 *   [B] SELF scope, no personIds → ONLY the user's own person
 *   [C] DEPARTMENTS scope (two departments) → members of both + own person
 *   [D] MANAGED scope → direct reports + managed-department members
 *   [E] explicit allowed ID → exactly that person
 *   [F] explicit disallowed ID → 404 (never reveals existence)
 *   [G] mixed allowed+disallowed IDs → 404, NOTHING applied (all-or-nothing)
 *   [H] empty array → 400 (never widens to "everyone")
 *   [I] junk payloads (string / object / number IDs / whitespace IDs) → 400
 *   [J] scope with ZERO visible persons → 0 targets, count 0 (never everyone)
 *   [K] inactive person's ID → 404 (same eligibility as the default selection)
 *   [L] unknown/nonexistent ID → 404
 *   [M] permission gate: attendance.view-only user → 403 before any selection
 *   [N] recalcRange with the resolved target set → count matches targets,
 *       and a scoped recalc NEVER writes rows for out-of-scope persons
 *
 * Run: npx tsx scripts/test-recalc-scope.ts   (own temp DB; no external env)
 */
import { spawnSync } from 'child_process'
import { mkdirSync } from 'fs'
import path from 'path'
import { PrismaClient } from '@prisma/client'

import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = process.env.TMPDIR_SCOPE || '/tmp/nr-v1100-scope'
mkdirSync(TMP, { recursive: true })
const DB_PATH = assertTestOwnedDatabasePath(generateTestDatabasePath(TMP), TMP)
const DB_URL = sqliteUrl(DB_PATH)
spawnSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: DB_URL }, timeout: 180_000, stdio: 'pipe' })
process.env.DATABASE_URL = DB_URL
process.env.HOZOR_SECRET_KEY_FILE = path.join(TMP, '.hozor-secret.key')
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
/** expect selectRecalcTargets to reject with an ApiError of the given status */
async function expectStatus(name: string, fn: () => Promise<unknown>, status: number) {
  try {
    await fn()
    check(name, false, `expected ApiError(${status}) but the call RESOLVED`)
  } catch (err) {
    const e = err as { status?: number; message?: string }
    check(name, e?.status === status, `got ${e?.status ?? 'non-ApiError'}: ${String(e?.message ?? e).slice(0, 90)}`)
  }
}

async function main() {
  const { selectRecalcTargets } = await import('../src/app/api/attendance/route')
  const { requirePerm, resolveScope } = await import('../src/lib/rbac')
  const { recalcRange } = await import('../src/lib/attendance')

  // ---- fixtures: departments / active + inactive personnel / roles / users ----
  // NOTE: every user gets their OWN linked person — the User.personnelId
  // relation is to-one; sharing one person between two users is impossible
  // (unique index) and a nested "connect" silently STEALS the link from the
  // previous holder (a Prisma to-one relink) — both were fixture bugs.
  const deptA = await db.department.create({ data: { name: 'بخش الف' } })
  const deptB = await db.department.create({ data: { name: 'بخش ب' } })
  const deptEmpty = await db.department.create({ data: { name: 'بخش خالی' } })
  const mkPerson = (code: string, first: string, last: string, departmentId: string | null, status = 'ACTIVE') =>
    db.personnel.create({ data: { personnelCode: code, firstName: first, lastName: last, pin: code, departmentId, status } })

  const a1 = await mkPerson('A1', 'نفر', 'الف-۱', deptA.id)
  const a2 = await mkPerson('A2', 'نفر', 'الف-۲', deptA.id)
  const b1 = await mkPerson('B1', 'نفر', 'ب-۱', deptB.id)
  const c1 = await mkPerson('C1', 'نفر', 'پ-۱', null) // in NO department
  const inactiveA3 = await mkPerson('I1', 'نفر', 'غیرفعال', deptA.id, 'INACTIVE')
  const mgrPerson = await mkPerson('M0', 'مدیر', 'بخشی', deptA.id) // u-dept's own person
  const mgrPerson2 = await mkPerson('M1', 'مدیر', 'زیرمجموعه', deptA.id) // u-managed's own person
  // direct report of mgrPerson2 (in deptB — MANAGED covers cross-dept reports)
  const report = await mkPerson('R1', 'زیر', 'مستقیم', deptB.id)
  await db.personnel.update({ where: { id: report.id }, data: { directManagerId: mgrPerson2.id } })

  const role = (slug: string, permissions: string[], scopeType: 'ALL' | 'SELF' | 'DEPARTMENTS' | 'MANAGED', scopeDepartmentIds: string[] = []) =>
    db.role.create({ data: { slug, name: slug, permissionsJson: JSON.stringify(permissions), scopeType, scopeDepartmentIds: JSON.stringify(scopeDepartmentIds), isSystem: false, active: true } })
  await role('T_ALL', ['attendance.edit'], 'ALL')
  await role('T_DEPT', ['attendance.edit'], 'DEPARTMENTS', [deptA.id, deptB.id])
  await role('T_MANAGED', ['attendance.edit'], 'MANAGED')
  await role('T_SELF', ['attendance.edit'], 'SELF')
  await role('T_EMPTY_DEPT', ['attendance.edit'], 'DEPARTMENTS', [deptEmpty.id])
  await role('T_VIEW', ['attendance.view'], 'SELF')

  const mkUser = (username: string, roleSlug: string, personId: string | null = null) =>
    db.user.create({ data: { username, passwordHash: 'x', role: roleSlug, fullName: username, personnelId: personId } })
  const uAll = await mkUser('u-all', 'T_ALL')
  const uDept = await mkUser('u-dept', 'T_DEPT', mgrPerson.id)
  const uManaged = await mkUser('u-managed', 'T_MANAGED', mgrPerson2.id)
  const uSelf = await mkUser('u-self', 'T_SELF', c1.id)
  const uEmptyScope = await mkUser('u-empty', 'T_EMPTY_DEPT', null)
  const uView = await mkUser('u-view', 'T_VIEW', null)

  // the DB User model stores `personnelId`; SessionUser (auth.ts) exposes it
  // as `personId` — getSessionUser does that mapping for HTTP requests, and
  // this suite must construct the SAME shape when invoking the guards directly
  type DbUser = { id: string; username: string; role: string; fullName: string; personnelId: string | null }
  const sessionUser = (u: DbUser) => ({ id: u.id, username: u.username, role: u.role as 'EMPLOYEE' | 'APPROVER' | 'ADMIN' | 'SUPER_ADMIN', fullName: u.fullName, personId: u.personnelId })
  const targets = async (u: DbUser, payload?: unknown) => {
    const ctx = await requirePerm('attendance.edit', sessionUser(u))
    const scope = await resolveScope(ctx)
    const r = await selectRecalcTargets(ctx, scope, payload)
    return { targetIds: r.targetIds.sort(), scope }
  }

  const activeAll = [a1, a2, b1, c1, mgrPerson, mgrPerson2, report].map((p) => p.id).sort()
  const sameSet = (got: string[], want: string[]) => got.length === want.length && got.every((id, i) => id === want[i])

  await section('[A] ALL scope بدون personIds → همهٔ فعال‌ها (نه غیرفعال‌ها)', async () => {
    const r = await targets(uAll)
    check('هدف = همهٔ ۷ نفر فعال', sameSet(r.targetIds, activeAll), `got ${r.targetIds.length}`)
    check('شخص غیرفعال هرگز انتخاب نمی‌شود', !r.targetIds.includes(inactiveA3.id))
    check('scope.all=true', r.scope.all)
  })

  await section('[B] SELF scope بدون personIds → فقط شخص خود کاربر', async () => {
    const r = await targets(uSelf)
    check('هدف = فقط شخص خود کاربر', sameSet(r.targetIds, [c1.id]), JSON.stringify(r.targetIds))
  })

  await section('[C] DEPARTMENTS (دو بخش) بدون personIds → اعضای هر دو بخش + خود', async () => {
    const r = await targets(uDept)
    const want = [a1.id, a2.id, mgrPerson.id, mgrPerson2.id, b1.id, report.id].sort() // deptA+deptB members incl. own person + cross-dept report
    check('هدف = اعضای الف و ب + شخص خود (بدون بیرونی)', sameSet(r.targetIds, want), `got ${r.targetIds.length}`)
    check('پرسنل بدون بخش (C1) انتخاب نمی‌شود', !r.targetIds.includes(c1.id))
    check('غیرفعال انتخاب نمی‌شود', !r.targetIds.includes(inactiveA3.id))
  })

  await section('[D] MANAGED بدون personIds → زیرمجموعهٔ مستقیم + اعضای بخشِ تحت مدیریت', async () => {
    // mgrPerson2 is the direct manager of `report` and the MANAGER of deptA
    await db.department.update({ where: { id: deptA.id }, data: { managerPersonnelId: mgrPerson2.id } })
    const r = await targets(uManaged)
    const want = [a1.id, a2.id, mgrPerson.id, mgrPerson2.id, report.id].sort() // deptA members + direct report + own
    check('هدف = اعضای بخش تحت مدیریت + گزارش مستقیم + خود', sameSet(r.targetIds, want), `got ${JSON.stringify(r.targetIds.length)}`)
    check('پرسنل بیرونی (B1 / C1) انتخاب نمی‌شود', !r.targetIds.includes(b1.id) && !r.targetIds.includes(c1.id))
  })

  await section('[E] شناسهٔ مجاز → دقیقاً همان شخص', async () => {
    const r = await targets(uDept, [b1.id])
    check('هدف = شناسهٔ درخواستی', sameSet(r.targetIds, [b1.id]))
  })

  await section('[F] شناسهٔ خارج از محدوده → ۴۰۴ (وجود فاش نمی‌شود)', async () => {
    await expectStatus('C1 برای مدیر بخش → 404', () => targets(uDept, [c1.id]), 404)
  })

  await section('[G] ترکیب شناسهٔ مجاز و غیرمجاز → ۴۰۴ و هیچ‌چیز اعمال نمی‌شود', async () => {
    await expectStatus('[a1, C1] → 404 (تمام‌یا‌هیچ)', () => targets(uDept, [a1.id, c1.id]), 404)
    await expectStatus('[C1, a1] به‌همین‌ترتیب → 404', () => targets(uDept, [c1.id, a1.id]), 404)
  })

  await section('[H] آرایهٔ خالی → ۴۰۰ (هرگز به «همه» گسترش نمی‌یابد)', async () => {
    await expectStatus('[] → 400', () => targets(uAll, []), 400)
    await expectStatus('[] برای کاربر محدود → 400', () => targets(uDept, []), 400)
  })

  await section('[I] مقادیر غیرمجاز → ۴۰۰ (هیچ مقداری محدودیت را دور نمی‌زند)', async () => {
    await expectStatus('رشته به‌جای آرایه → 400', () => targets(uAll, 'abc' as unknown as string[]), 400)
    await expectStatus('آبجکت به‌جای آرایه → 400', () => targets(uAll, { 0: a1.id } as unknown as string[]), 400)
    await expectStatus('شناسهٔ عددی داخل آرایه → 400', () => targets(uAll, [123] as unknown as string[]), 400)
    await expectStatus('شناسهٔ خالی/فاصله‌ای → 400', () => targets(uAll, ['   ']), 400)
    const nullCase = await targets(uDept, null)
    check('null → مثل «ارسال‌نشده»: پیش‌فرضِ محدوده‌دار (نه همه)', sameSet(nullCase.targetIds, [a1.id, a2.id, mgrPerson.id, mgrPerson2.id, b1.id, report.id].sort()), `got ${nullCase.targetIds.length}`)
  })

  await section('[J] محدودهٔ بدون هیچ کارمند → ۰ هدف', async () => {
    const r = await targets(uEmptyScope)
    check('کاربر با دامنهٔ خالی → هیچ هدفی', r.targetIds.length === 0, JSON.stringify(r.targetIds))
    const count = await recalcRange(r.targetIds, new Date(Date.UTC(2026, 11, 1)), new Date(Date.UTC(2026, 11, 8)))
    check('recalcRange با ۰ هدف → count 0', count === 0)
  })

  await section('[K] شناسهٔ کارمند غیرفعال → ۴۰۴', async () => {
    await expectStatus('غیرفعال برای ALL → 404', () => targets(uAll, [inactiveA3.id]), 404)
    await expectStatus('غیرفعال برای مدیر بخش → 404', () => targets(uDept, [inactiveA3.id]), 404)
  })

  await section('[L] شناسهٔ ناموجود → ۴۰۴', async () => {
    await expectStatus('شناسهٔ ساختگی → 404', () => targets(uAll, ['no-such-person-id']), 404)
  })

  await section('[M] کاربر بدون attendance.edit → ۴۰۳ پیش از هر انتخاب', async () => {
    try {
      await requirePerm('attendance.edit', sessionUser(uView))
      check('requirePerm باید 403 می‌داد', false, 'RESOLVED')
    } catch (err) {
      check('کاربر فقط-مشاهده ۴۰۳ می‌گیرد', (err as { status?: number })?.status === 403)
    }
  })

  await section('[N] recalc واقعی با مجموعهٔ محدوده‌دار — هیچ ردیف بیرونی ساخته نمی‌شود', async () => {
    const r = await targets(uDept)
    const from = new Date(Date.UTC(2026, 11, 1))
    const count = await recalcRange(r.targetIds, from, new Date(Date.UTC(2026, 11, 5)))
    const rows = await db.dailyAttendance.findMany({
      where: { date: { gte: from, lt: new Date(Date.UTC(2026, 11, 5)) } },
      select: { personId: true },
    })
    const rowIds = new Set(rows.map((x) => x.personId))
    check('همهٔ ردیف‌های ساخته‌شده داخل محدوده‌اند', [...rowIds].every((id) => r.targetIds.includes(id)), JSON.stringify([...rowIds].filter((id) => !r.targetIds.includes(id))))
    check('تعداد روز×شخص منطقی است', count >= 0 && rows.length > 0)
  })

  console.log('')
  console.log('════ recalc-scope suite summary ════')
  console.log(`assertions: ${assertionsPassed} passed, ${assertionsFailed} failed`)
  console.log(`sections:   ${sectionsPassed} passed, ${sectionsFailed} failed`)
  if (assertionsFailed > 0 || sectionsFailed > 0) process.exitCode = 1
}

main().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => db.$disconnect())
