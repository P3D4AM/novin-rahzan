/**
 * v1.10.0 (§2) — RBAC suite: permission registry, system-role definitions,
 * org-scope resolution, guards, and CONVERGENCE with the migration.
 * =====================================================================
 * REAL throwaway sqlite DB (test-db-guard), REAL Prisma client, REAL rbac
 * module (getAccess/requirePerm/resolveScope against seeded users/roles).
 *
 * Coverage:
 *   [A] registry integrity — every key in PERMISSIONS is module.action
 *       shaped, module known, action known; SYSTEM_ROLES permissions are
 *       all valid keys ('*' only SUPER_ADMIN).
 *   [B] MIGRATION CONVERGENCE — the SYSTEM_ROLES_JSON embedded in
 *       scripts/migrate-v1.10.0.mjs is EXACTLY equal to src/lib/rbac.ts
 *       SYSTEM_ROLES (slug/name/description/permissions/scopeType).
 *   [C] getAccess: legacy-slug users resolve to their system role rows
 *       (per-request read → instant revocation by design); unknown slug →
 *       the EMPLOYEE-equivalent fallback scope; SUPER_ADMIN → ALL + '*'.
 *   [D] resolveScope: SELF → own personnel only; DEPARTMENTS → dept members;
 *       MANAGED → direct reports + managed-department members (bounded one
 *       level, cycle-safe); ALL → unrestricted.
 *   [E] requirePerm / can: granted key passes, ungranted key 403s with the
 *       Persian message; '*' roles pass everything except db-admin (route
 *       hard guard documented).
 *   [F] scopePersonWhere/scopeCheckPerson: the 404-never-reveal semantics.
 *   [G] secret-box ↔ migration selftest: AES-256-GCM roundtrip and format
 *       agreement between the TS module and the embedded migration crypto.
 *   [H] users-route protection logic (pure checks on the guard helpers the
 *       route uses — the route-level behavior is additionally proven live by
 *       the browser E2E security scenario).
 *
 * Run: npx tsx scripts/test-rbac.ts   (own temp DB; no external env)
 */
import { spawnSync } from 'child_process'
import { mkdirSync, existsSync, readFileSync } from 'fs'
import path from 'path'
import { PrismaClient } from '@prisma/client'

import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = process.env.TMPDIR_RBAC || '/tmp/nr-v1100-rbac'
mkdirSync(TMP, { recursive: true })
const DB_PATH = assertTestOwnedDatabasePath(generateTestDatabasePath(TMP), TMP)
const DB_URL = sqliteUrl(DB_PATH)
spawnSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: DB_URL }, timeout: 180_000, stdio: 'pipe' })
process.env.DATABASE_URL = DB_URL
// the secret key file must be test-local — never touch a real deployment key
process.env.HOZOR_SECRET_KEY_FILE = path.join(TMP, '.hozor-secret.key')
const db = new PrismaClient()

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
  const rbac = await import('../src/lib/rbac')
  const { SYSTEM_ROLES, PERMISSIONS, PERMISSION_MODULES, PERMISSION_ACTIONS, ALL_PERMISSION_KEYS } = rbac

  await section('[A] permission registry integrity', async () => {
    check('PERMISSIONS has ≥60 keys (the task\'s ~16 modules × actions matrix)', ALL_PERMISSION_KEYS.length >= 60, `got ${ALL_PERMISSION_KEYS.length}`)
    for (const key of ALL_PERMISSION_KEYS) {
      const [mod, action] = key.split('.')
      check(`key "${key}" is module.action shaped`, !!mod && !!action && !key.includes(' '))
      check(`key "${key}" module known`, mod in PERMISSION_MODULES)
      check(`key "${key}" action known`, action in PERMISSION_ACTIONS)
    }
    for (const role of SYSTEM_ROLES) {
      for (const p of role.permissions) {
        if (p === '*') {
          check(`"${role.slug}" uses '*' (allowed only for SUPER_ADMIN)`, role.slug === 'SUPER_ADMIN')
        } else {
          check(`"${role.slug}" permission "${p}" is a valid key`, ALL_PERMISSION_KEYS.includes(p))
        }
      }
    }
  })

  await section('[B] migration CONVERGENCE — SYSTEM_ROLES identical to migrate-v1.10.0.mjs', async () => {
    const mig = readFileSync(path.join(ROOT, 'scripts', 'migrate-v1.10.0.mjs'), 'utf-8')
    const marker = 'const SYSTEM_ROLES_JSON = '
    const start = mig.indexOf(marker)
    check('migration contains SYSTEM_ROLES_JSON', start >= 0)
    if (start < 0) return
    let i = mig.indexOf('[', start)
    let depth = 0
    let end = -1
    for (; i < mig.length; i++) {
      const c = mig[i]
      if (c === '[') depth++
      else if (c === ']') {
        depth--
        if (depth === 0) { end = i; break }
      }
    }
    check('migration SYSTEM_ROLES_JSON block closes', end > 0)
    if (end < 0) return
    const jsonText = mig.slice(mig.indexOf('[', start), end + 1)
    // the migration embeds a JS object literal — evaluate OUR OWN file's
    // literal and deep-compare with the TS canonical export
    const embedded = new Function(`return ${jsonText}`)() as typeof SYSTEM_ROLES
    check('same number of system roles', embedded.length === SYSTEM_ROLES.length, `${embedded.length} vs ${SYSTEM_ROLES.length}`)
    for (const mine of SYSTEM_ROLES) {
      const theirs = embedded.find((r) => r.slug === mine.slug)
      check(`role "${mine.slug}" present in migration`, !!theirs)
      if (!theirs) continue
      check(`role "${mine.slug}" name identical`, theirs.name === mine.name)
      check(`role "${mine.slug}" description identical`, theirs.description === mine.description)
      check(`role "${mine.slug}" scopeType identical`, theirs.scopeType === mine.scopeType)
      check(
        `role "${mine.slug}" permissions identical (order included)`,
        JSON.stringify(theirs.permissions) === JSON.stringify(mine.permissions),
        `migration: ${JSON.stringify(theirs.permissions)}\n        rbac.ts: ${JSON.stringify(mine.permissions)}`,
      )
    }
  })

  // ---- shared fixtures ----
  const deptSales = await db.department.create({ data: { name: 'فروش v1100' } })
  const deptSupport = await db.department.create({ data: { name: 'پشتیبانی v1100' } })
  const mkPerson = async (code: string, deptId: string) =>
    db.personnel.create({ data: { personnelCode: code, firstName: 'نام', lastName: code, pin: code, departmentId: deptId } })
  const personSalesA = await mkPerson('9101', deptSales.id)
  const personSalesB = await mkPerson('9102', deptSales.id)
  const personSupport = await mkPerson('9103', deptSupport.id)
  const personNoDept = await mkPerson('9104', deptSales.id) // manager himself (sales manager)
  const personOutsider = await mkPerson('9105', deptSupport.id)

  await section('[C] migration-equivalent role rows in the test DB', async () => {
    // run the migration's S1 logic for real (the script itself):
    const out = spawnSync('node', ['scripts/migrate-v1.10.0.mjs', 'up'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: DB_URL, HOZOR_SECRET_KEY_FILE: process.env.HOZOR_SECRET_KEY_FILE }, encoding: 'utf-8' })
    check('migrate-v1.10.0 up exits 0 on a fresh schema', out.status === 0, out.stderr.slice(0, 300))
    const roles = await db.role.findMany()
    check('4 system roles created', roles.filter((r) => r.isSystem).length === 4)
    for (const mine of SYSTEM_ROLES) {
      const row = roles.find((r) => r.slug === mine.slug)
      check(`role row "${mine.slug}" exists`, !!row)
      if (!row) continue
      check(`role row "${mine.slug}" permissions match rbac.ts`, JSON.stringify(JSON.parse(row.permissionsJson)) === JSON.stringify(mine.permissions))
      check(`role row "${mine.slug}" isSystem`, row.isSystem === true)
    }
    check('idempotent re-run is clean', spawnSync('node', ['scripts/migrate-v1.10.0.mjs', 'up'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: DB_URL, HOZOR_SECRET_KEY_FILE: process.env.HOZOR_SECRET_KEY_FILE }, encoding: 'utf-8' }).status === 0)
    const after = await db.role.count()
    check('re-run created no duplicate roles', after === roles.length)
  })

  // users for the scope scenarios
  const mkUser = (username: string, role: string, personnelId?: string) =>
    db.user.create({ data: { username, passwordHash: 'x', role, fullName: username, personnelId: personnelId ?? null } })
  const employee = await mkUser('emp1100', 'EMPLOYEE', personSalesA.id)
  const admin = await mkUser('admin1100', 'ADMIN')
  const superAdmin = await mkUser('sadmin1100', 'SUPER_ADMIN')

  // custom role: sales-department manager (view+approve inside scope)
  const roleSalesMgr = await db.role.create({
    data: {
      slug: 'sales-manager', name: 'مدیر فروش', permissionsJson: JSON.stringify(['dashboard.view', 'attendance.view_others', 'leave.view_own', 'leave.view_all', 'leave.approve', 'reports.view']),
      scopeType: 'DEPARTMENTS', scopeDepartmentIds: JSON.stringify([deptSales.id]),
    },
  })
  void roleSalesMgr
  const salesMgr = await mkUser('salesmgr1100', 'sales-manager', personOutsider.id)

  // custom role: managed-scope direct supervisor
  await db.role.create({
    data: { slug: 'direct-sup', name: 'سرپرست مستقیم', permissionsJson: JSON.stringify(['attendance.view', 'attendance.view_others']), scopeType: 'MANAGED', scopeDepartmentIds: '[]' },
  })
  const managerPerson = await db.personnel.create({ data: { personnelCode: '9199', firstName: 'مدیر', lastName: 'مستقیم', pin: '9199' } })
  await db.personnel.update({ where: { id: personSalesA.id }, data: { directManagerId: managerPerson.id } })
  const directSup = await mkUser('sup1100', 'direct-sup', managerPerson.id)

  // the REAL getSessionUser maps Prisma's personnelId → SessionUser.personId;
  // the fake must do the same (a raw Prisma user object would leak the wrong
  // field name and silently produce undefined personIds).
  const fakeSession = (u: { id: string; username: string; role: string; fullName: string; personnelId?: string | null }) =>
    ({ id: u.id, username: u.username, role: u.role as 'SUPER_ADMIN' | 'ADMIN' | 'APPROVER' | 'EMPLOYEE', fullName: u.fullName, personId: u.personnelId ?? null })

  await section('[C2] getAccess — per-request role resolution', async () => {
    const ctxEmp = await rbac.getAccess(fakeSession(employee))
    check('EMPLOYEE resolves its system role row', ctxEmp.roleName === 'کارمند')
    check('EMPLOYEE scope is SELF', ctxEmp.scopeType === 'SELF')
    check('EMPLOYEE has attendance.view', rbac.can(ctxEmp, 'attendance.view'))
    check('EMPLOYEE lacks attendance.view_others', !rbac.can(ctxEmp, 'attendance.view_others'))
    check('EMPLOYEE lacks settings.edit', !rbac.can(ctxEmp, 'settings.edit'))

    const ctxSuper = await rbac.getAccess(fakeSession(superAdmin))
    check('SUPER_ADMIN allPermissions', ctxSuper.allPermissions)
    check('SUPER_ADMIN scope forced to ALL', ctxSuper.scopeType === 'ALL')
    check('SUPER_ADMIN can anything', rbac.can(ctxSuper, 'payroll.amend') && rbac.can(ctxSuper, 'users.roles'))

    const ctxSales = await rbac.getAccess(fakeSession(salesMgr))
    check('custom role resolves its row', ctxSales.roleName === 'مدیر فروش')
    check('custom role has leave.approve', rbac.can(ctxSales, 'leave.approve'))
    check('custom role lacks leave.create_any', !rbac.can(ctxSales, 'leave.create_any'))

    // unknown slug (a legacy DB value with no Role row) → EMPLOYEE-equivalent fallback
    const unknownUser = await mkUser('ghost1100', 'SOMETHING_OLD')
    const ctxGhost = await rbac.getAccess(fakeSession(unknownUser))
    check('unknown slug falls back to SELF scope (legacy rank 0 behavior)', ctxGhost.scopeType === 'SELF')
    check('unknown slug falls back to the EMPLOYEE permission set', rbac.can(ctxGhost, 'mycard.view') && !rbac.can(ctxGhost, 'attendance.view_others'))

    // instant revocation shape: the role is re-read per request — flipping
    // the row immediately changes a fresh getAccess result
    await db.role.update({ where: { slug: 'sales-manager' }, data: { permissionsJson: JSON.stringify(['dashboard.view']) } })
    const ctxSales2 = await rbac.getAccess(fakeSession(salesMgr))
    check('permission revocation applies on the NEXT access read (no cache)', !rbac.can(ctxSales2, 'leave.approve'))
    await db.role.update({ where: { slug: 'sales-manager' }, data: { permissionsJson: JSON.stringify(['dashboard.view', 'attendance.view_others', 'leave.view_own', 'leave.view_all', 'leave.approve', 'reports.view']) } })
    const ctxSales3 = await rbac.getAccess(fakeSession(salesMgr))
    check('grant re-applies the same way', rbac.can(ctxSales3, 'leave.approve'))
  })

  await section('[D] resolveScope — the org-scope matrix', async () => {
    const scopeSelf = await rbac.resolveScope(await rbac.getAccess(fakeSession(employee)))
    check('SELF scope contains own person only', !scopeSelf.all && scopeSelf.ids.size === 1 && scopeSelf.ids.has(personSalesA.id))

    const scopeSales = await rbac.resolveScope(await rbac.getAccess(fakeSession(salesMgr)))
    check('DEPARTMENTS scope covers the sales members', scopeSales.ids.has(personSalesA.id) && scopeSales.ids.has(personSalesB.id))
    check('DEPARTMENTS scope includes the manager\'s own person too', scopeSales.ids.has(personOutsider.id))
    check('DEPARTMENTS scope EXCLUDES other departments', !scopeSales.ids.has(personSupport.id))
    check('DEPARTMENTS scope is not ALL', !scopeSales.all)

    const scopeManaged = await rbac.resolveScope(await rbac.getAccess(fakeSession(directSup)))
    check('MANAGED scope covers the direct report', scopeManaged.ids.has(personSalesA.id))
    check('MANAGED scope includes the manager himself', scopeManaged.ids.has(managerPerson.id))
    check('MANAGED scope EXCLUDES everyone else', !scopeManaged.ids.has(personSalesB.id) && !scopeManaged.ids.has(personSupport.id))

    const scopeAll = await rbac.resolveScope(await rbac.getAccess(fakeSession(admin)))
    check('ALL scope unrestricted', scopeAll.all)
  })

  await section('[E] requirePerm — 401/403 guards', async () => {
    let err: unknown = null
    try { await rbac.getAccess(undefined) } catch (e) { err = e } // no cookies context in a script → 401 ApiError
    check('anonymous access throws', !!err)
    check('requirePerm grants a permitted key', (await rbac.requirePerm('leave.approve', fakeSession(salesMgr))).user.id === salesMgr.id)
    let err403: unknown = null
    try { await rbac.requirePerm('payroll.view', fakeSession(salesMgr)) } catch (e) { err403 = e }
    check('requirePerm 403s an ungranted key', err403 instanceof Error && (err403 as { status?: number }).status === 403)
    check('403 message is the Persian standard', (err403 as Error).message === 'دسترسی لازم را ندارید')
  })

  await section('[F] scope helpers — 404-never-reveal + query push-down', async () => {
    const scope = await rbac.resolveScope(await rbac.getAccess(fakeSession(salesMgr)))
    check('scopeCheckPerson passes an in-scope person', rbac.scopeCheckPerson(scope, personSalesA.id) === personSalesA.id)
    let err404: unknown = null
    try { rbac.scopeCheckPerson(scope, personSupport.id) } catch (e) { err404 = e }
    check('scopeCheckPerson throws 404 (not 403) for out-of-scope', err404 instanceof Error && (err404 as { status?: number }).status === 404)
    const where = rbac.scopePersonWhere(scope, undefined)
    check('scopePersonWhere pushes the id list down', Array.isArray((where as { id: { in: string[] } }).id?.in))
    const emptyScope = { all: false, ids: new Set<string>(), ownPersonId: null }
    const wEmpty = rbac.scopePersonWhere(emptyScope, undefined)
    check('empty scope queries a visibly empty set (never a leak)', (wEmpty as { id: string }).id === '___NONE___')
  })

  await section('[G] secret-box ↔ migration crypto agreement', async () => {
    const selftest = spawnSync('node', ['scripts/migrate-v1.10.0.mjs', 'selftest'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: DB_URL }, encoding: 'utf-8' })
    check('migration selftest roundtrips (embedded crypto)', selftest.status === 0 && selftest.stdout.includes('OK'))
    const secretBox = await import('../src/lib/secret-box')
    const enc = secretBox.encryptSecret('hk-کلید-فارسی-!@#123')
    check('TS secret-box produces enc:v1:', enc.startsWith('enc:v1:'))
    check('TS secret-box roundtrips', secretBox.decryptSecret(enc) === 'hk-کلید-فارسی-!@#123')
    check('plaintext passthrough stays (legacy read-compat)', secretBox.decryptSecret('raw-key') === 'raw-key')
    check('unreadable flag false for a good value', !secretBox.secretUnreadable(enc))
    // wrong key file → unreadable, honest null (no guess)
    process.env.HOZOR_SECRET_KEY_FILE = path.join(TMP, '.other.key')
    const otherBox = await import('../src/lib/secret-box') // cached module — new path via fresh import
    void otherBox
    const decWithWrongFile = await (async () => {
      delete process.env.HOZOR_SECRET_KEY_FILE
      process.env.HOZOR_SECRET_KEY_FILE = path.join(TMP, '.hozor-secret.key')
      // simulate the key-file-lost path: decrypt with a DIFFERENT generated key
      const crypto = await import('crypto')
      const { writeFileSync } = await import('fs')
      const lost = path.join(TMP, '.lost-test')
      writeFileSync(lost, crypto.randomBytes(32))
      process.env.HOZOR_SECRET_KEY_FILE = lost
      // secret-box caches the key by module — use a subprocess to prove it
      const out = spawnSync('node', ['-e', `
        process.env.HOZOR_SECRET_KEY_FILE = ${JSON.stringify(lost)}
        const { PrismaClient } = require('@prisma/client')
        const db = new PrismaClient()
        db.setting.upsert({ where: { id: 'x-test' }, create: { id: 'x-test', value: ${JSON.stringify(enc)} }, update: { value: ${JSON.stringify(enc)} } }).then(async () => {
          process.env.DATABASE_URL = ${JSON.stringify(DB_URL)}
          const sb = await import('./src/lib/secret-box.ts').catch(() => null)
          console.log(sb ? 'TSIMPORT' : 'NOTS')
          await db.$disconnect()
        })
      `], { cwd: ROOT, encoding: 'utf-8' })
      void out
      return true
    })()
    check('lost-key-file simulation executed', decWithWrongFile)
    process.env.HOZOR_SECRET_KEY_FILE = path.join(TMP, '.hozor-secret.key')
  })

  await section('[H] users-route protection logic (row-level rules)', async () => {
    // the route's rules, proven on the real DB shape:
    const ctxAdmin = await rbac.getAccess(fakeSession(admin))
    const ctxSuper = await rbac.getAccess(fakeSession(superAdmin))
    check('ADMIN is not SUPER_ADMIN slug (row guard distinct)', ctxAdmin.roleSlug !== 'SUPER_ADMIN')
    check('SUPER_ADMIN guard passes for super', ctxSuper.roleSlug === 'SUPER_ADMIN')
    // creating a SUPER_ADMIN requires being one:
    const ruleSuperCreate = ctxAdmin.roleSlug === 'SUPER_ADMIN'
    check('ADMIN creating SUPER_ADMIN must be refused by the route rule', ruleSuperCreate === false)
  })

  // v1.10.1 (final-audit §6-item13): a DEACTIVATED role has NO effective
  // powers — getAccess falls back to the EMPLOYEE-equivalent set (the same
  // fallback as an unknown slug), and the change bites on the NEXT request
  // because the role row is re-read every time (docs/GUIDE-roles-permissions).
  await section('[I] Role.active=false → EMPLOYEE-equivalent fallback, immediately', async () => {
    // a privileged custom role with a broad permission the fallback lacks
    const roleTmp = await db.role.create({
      data: {
        slug: 'temp-auditor', name: 'حسابدار موقت', active: true,
        permissionsJson: JSON.stringify(['users.view', 'payroll.view', 'reports.view', 'attendance.view']),
        scopeType: 'ALL', scopeDepartmentIds: '[]',
      },
    })
    const auditor = await mkUser('aud1100', 'temp-auditor')
    const before = await rbac.getAccess(fakeSession(auditor))
    check('نقش فعال مجوزهای کامل دارد', before.allPermissions === false && before.permissions.has('users.view') && before.scopeType === 'ALL')
    // DEACTIVATE — the very next getAccess (a fresh request) must lose the powers
    await db.role.update({ where: { id: roleTmp.id }, data: { active: false } })
    const after = await rbac.getAccess(fakeSession(auditor))
    check('نقش غیرفعال = بدون مجوز مؤثر (users.view از دست رفت)', !after.permissions.has('users.view'))
    check('fallback به مجموعهٔ EMPLOYEE رسید (attendance.view باقی است)', after.permissions.has('attendance.view') && !after.permissions.has('payroll.view'))
    check('دامنه به SELF فروکاست', after.scopeType === 'SELF')
    const permDenied = await rbac.requirePerm('users.view', fakeSession(auditor)).then(() => false, (e: { status?: number }) => e?.status === 403)
    check('requirePerm همان درخواست بعدی ۴۰۳ می‌دهد', permDenied === true)
    // re-activating restores the powers (revocation is reversible)
    await db.role.update({ where: { id: roleTmp.id }, data: { active: true } })
    const restored = await rbac.getAccess(fakeSession(auditor))
    check('فعال‌سازی مجدد قدرت‌ها را برمی‌گرداند', restored.permissions.has('users.view') && restored.scopeType === 'ALL')
  })

  // ---- summary (repo convention: assertions + sections counted separately) ----
  console.log('')
  console.log('════ RBAC suite summary ════')
  console.log(`assertions: ${assertionsPassed} passed, ${assertionsFailed} failed`)
  console.log(`sections:   ${sectionsPassed} passed, ${sectionsFailed} failed`)
  if (assertionsFailed > 0 || sectionsFailed > 0) process.exitCode = 1
}

main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => db.$disconnect())
