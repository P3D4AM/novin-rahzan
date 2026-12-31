#!/usr/bin/env npx tsx
/**
 * v1.12.0 — the "machine B" half of the cross-machine package restore test.
 * =====================================================================
 * Run by scripts/test-backup-restore-full.ts as a CHILD PROCESS with its own
 * env (B's install root + B's DATABASE_URL + B's key paths) so module-level
 * caches (secret-box's key cache!) can never leak machine A state into B.
 *
 * Steps: fresh empty install (db push) → copy the package into B's
 * db\backups → stage (validate + safety + extract, WITH password) → boot
 * apply → verify EVERYTHING: counts, IDs, relations, users/roles, encrypted
 * setting decryptable with the key that TRAVELLED INSIDE the package,
 * certificate base64 intact, payroll rows intact, ledger, app_version stamp.
 *
 * Prints one JSON verdict line at the end:
 *   RESULT <json>  — { ok, checks: [{name, ok, detail}] }
 */
import { mkdirSync, copyFileSync, rmSync, existsSync, readFileSync } from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { PrismaClient } from '@prisma/client'
import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = process.env.MACHINE_B_TMP || '/tmp/machine-b-restore'
const DB_FILE = generateTestDatabasePath(TMP)
const DB_URL = sqliteUrl(DB_FILE)

process.env.DATABASE_URL = DB_URL
process.env.HOZORPLUS_ROOT = path.dirname(DB_FILE)
process.env.HOZORPLUS_SECRET_KEY_FILE = process.env.HOZOR_SECRET_KEY_FILE || path.join(path.dirname(DB_FILE), 'db', '.hozor-secret.key')

interface Check { name: string; ok: boolean; detail?: string }
const checks: Check[] = []
function check(name: string, ok: boolean, detail?: string) {
  checks.push({ name, ok, detail })
  console.log(`  ${ok ? '✔' : '✘'} ${name}${ok ? '' : ` — ${detail ?? ''}`}`)
}

async function main() {
  mkdirSync(TMP, { recursive: true })
  assertTestOwnedDatabasePath(DB_FILE, TMP)

  // fresh install: db push on B's own file
  const push = spawnSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: DB_URL }, encoding: 'utf8', timeout: 240000 })
  check('machine B: fresh database created (prisma db push)', push.status === 0, (push.stderr || '').slice(-200))

  const packageFile = String(process.env.PACKAGE_FILE || '')
  const password = String(process.env.PACKAGE_PASSWORD || '')
  const bDir = path.join(path.dirname(DB_FILE), 'backups')
  mkdirSync(bDir, { recursive: true })
  copyFileSync(packageFile, path.join(bDir, path.basename(packageFile)))

  const db = new PrismaClient()
  const before = await db.personnel.count()
  check('machine B starts EMPTY (0 personnel)', before === 0, String(before))

  // stage: validation + safety snapshot + extraction (with the password)
  const { stageDbRestore, applyPendingRestoreAtBoot, readPendingRestore } = await import('../src/lib/db-restore')
  const staged = await stageDbRestore(db, path.basename(packageFile), { by: 'machine-b', password })
  check('staged on machine B', !!readPendingRestore())
  check('the staged marker says a key travelled with the package', !!staged.pending.keyTmp && existsSync(staged.pending.keyTmp as string))

  await db.$disconnect()
  const outcome = applyPendingRestoreAtBoot()
  check('boot apply succeeded on machine B', outcome?.ok === true, outcome?.error)

  // give the fire-and-forget stamp/audit write a moment to flush
  await new Promise((r) => setTimeout(r, 500))

  const fresh = new PrismaClient()
  const count = await fresh.personnel.count()
  check('personnel count matches the source machine (2)', count === 2, String(count))
  const codes = (await fresh.personnel.findMany()).map((p) => p.personnelCode).sort()
  check('personnel IDs/codes preserved', JSON.stringify(codes) === JSON.stringify(['B-1', 'B-2']), codes.join(','))

  const users = await fresh.user.findMany()
  check('users survived with their role slugs (admin + operator)', users.length === 2 && users.some((u) => u.username === 'admin' && u.role === 'SUPER_ADMIN') && users.some((u) => u.username === 'operator' && u.role === 'operator'), JSON.stringify(users.map((u) => `${u.username}:${u.role}`)))
  const roles = await fresh.role.findMany()
  const opRole = roles.find((r) => r.slug === 'operator')
  check('custom role + its permission list survived', !!opRole && JSON.parse(opRole.permissionsJson).length === 2, opRole?.permissionsJson)

  const setting = await fresh.setting.findUnique({ where: { id: 'sms_api_key' } })
  check('the encrypted Setting row exists on B', !!setting)
  const { decryptSecret } = await import('../src/lib/secret-box')
  const dec = setting ? decryptSecret(setting.value) : null
  check('the encrypted setting DECRYPTS with the key that travelled in the package', dec === 'sms-key-فارسی-۱۲۳', String(dec))

  const cert = await fresh.leaveCertificateFile.findFirst()
  check('the leave certificate (base64 attachment) is byte-identical', cert?.dataBase64 === 'JVBERi0xLjQgsmFtcGxlLXB5dGhvbi1iaW5hcnk=' && cert?.fileName === 'گواهی-مرخصی.pdf', cert?.fileName)

  const punch = await fresh.punchRecord.findFirst({ include: { person: true } })
  check('punch → personnel relation intact', !!punch && punch.person.personnelCode === 'B-1', punch?.person.personnelCode)

  const payLines = await fresh.payrollLine.count()
  check('payroll lines survived', payLines === 2, String(payLines))

  const version = await fresh.setting.findUnique({ where: { id: 'app_version' } })
  check('app_version stamped in the restored database', version?.value === String(process.env.HOZORPLUS_VERSION || ''), String(version?.value))

  const auditApplied = await fresh.auditLog.findFirst({ where: { action: 'DB_RESTORE_APPLIED' } })
  check('DB_RESTORE_APPLIED audit row written INTO the restored database', !!auditApplied)

  const { readBackupOps } = await import('../src/lib/backup-ops')
  const ops = readBackupOps(10)
  check('machine B ledger recorded staged+applied', ops.some((o) => o.type === 'restore-applied' && o.status === 'ok') && ops.some((o) => o.type === 'restore-staged'), JSON.stringify(ops.map((o) => o.type)))
  await fresh.$disconnect()

  const ok = checks.every((c) => c.ok)
  console.log(`RESULT ${JSON.stringify({ ok, checks })}`)
  rmSync(path.dirname(DB_FILE), { recursive: true, force: true })
  process.exit(ok ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  console.log(`RESULT ${JSON.stringify({ ok: false, checks, fatal: String(e) })}`)
  process.exit(1)
})
void readFileSync
