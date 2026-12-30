/**
 * v1.12.0 — database RESTORE (Settings → Database → «بازیابی»).
 * =====================================================================
 * The app could take backups since v1.8 but never restore one: the only way
 * back was "stop the app, copy the file by hand, start it again". This module
 * closes that gap without ever touching a file the running app has open.
 *
 * WHY A RESTART — and why that is the CORRECT design, not a shortcut:
 * SQLite keeps the database file open for the lifetime of the process, and on
 * Windows a file that is open cannot be replaced. Every "restore while
 * running" scheme either corrupts the live connection or silently restores
 * into a file nobody reads. So the restore is staged, and applied at the NEXT
 * boot BEFORE Prisma opens the database (src/instrumentation.ts calls
 * applyPendingRestoreAtBoot() first thing):
 *
 *   [1] validate the chosen snapshot (inside db\backups, SQLite header,
 *       PRAGMA quick_check on a COPY — a corrupt backup is refused BEFORE
 *       anything is staged)
 *   [2] take a safety backup of the CURRENT database (VACUUM INTO) so the
 *       restore itself is reversible
 *   [3] write db\restore-pending.json and an AuditLog row
 *   [4] the UI restarts the stack (Windows Service restart, or the console
 *       window) — on boot the file is swapped and the marker cleared
 *
 * Nothing is ever deleted: the pre-restore snapshot stays in db\backups.
 */
import fs from 'fs'
import path from 'path'
import { PrismaClient } from '@prisma/client'
import type { PrismaClient as PrismaClientType } from '@prisma/client'
import { resolveSqliteFile, DbAdminError, backupDirOf } from './db-admin'

/* ------------------------------------------------------------------ */
/* Paths                                                               */
/* ------------------------------------------------------------------ */

export const RESTORE_PENDING = 'restore-pending.json'
export const RESTORE_LAST = 'restore-last.json'

export interface PendingRestore {
  backup: string
  bytes: number
  stagedAt: string
  by: string
  safetyBackup: string | null
  fromVersion: string | null
}

export interface RestoreOutcome {
  ok: boolean
  at: string
  backup?: string
  bytes?: number
  error?: string
  appliedBy: 'boot' | 'manual'
}

function dbFile(): string | null {
  return resolveSqliteFile(process.env.DATABASE_URL)
}

function dbDir(): string | null {
  const f = dbFile()
  return f ? path.dirname(f) : null
}

/** The backups directory — the ONLY place a restore may read from. */
export function backupsDir(): string | null {
  const f = dbFile()
  return f ? backupDirOf(f) : null
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

const SQLITE_HEADER = 'SQLite format 3'

/**
 * Resolve a user-supplied backup name to an absolute path INSIDE db\backups.
 * Refuses traversal, absolute paths outside the folder and non-files: the
 * restore API must never become an arbitrary-file-read primitive.
 */
export function resolveBackupPath(backupDir: string, file: string): string {
  const name = String(file ?? '').trim()
  if (!name) throw new DbAdminError(400, 'نام فایل پشتیبان وارد نشده است')
  const base = path.resolve(backupDir)
  // a bare file name is the normal case; a full path is accepted only when it
  // already points inside the backups folder (the UI sends what status listed)
  const candidate = path.isAbsolute(name) ? path.resolve(name) : path.resolve(base, path.basename(name))
  if (path.dirname(candidate) !== base) {
    throw new DbAdminError(400, 'فایل پشتیبان باید داخل پوشهٔ db\\backups باشد')
  }
  if (!fs.existsSync(candidate)) throw new DbAdminError(404, 'فایل پشتیبان پیدا نشد')
  const st = fs.lstatSync(candidate)
  if (!st.isFile()) throw new DbAdminError(400, 'فایل پشتیبان معتبر نیست')
  if (!candidate.toLowerCase().endsWith('.db')) throw new DbAdminError(400, 'فایل پشتیبان باید یک فایل .db باشد')
  return candidate
}

/** Quick structural check of a SQLite file (header magic). */
export function assertSqliteFile(file: string): void {
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(16)
    fs.readSync(fd, buf, 0, 16, 0)
    if (buf.slice(0, SQLITE_HEADER.length).toString('latin1') !== SQLITE_HEADER) {
      throw new DbAdminError(400, 'فایل پشتیبان یک دیتابیس SQLite معتبر نیست')
    }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Full integrity check on a COPY of the snapshot (never on the original: a
 * check must not be able to damage the only good copy). Uses a throwaway
 * Prisma client on the copy — the same engine the app runs on, no extra
 * dependency, works fully offline.
 */
export async function assertRestorableSnapshot(backupFile: string): Promise<void> {
  assertSqliteFile(backupFile)
  const tmp = path.join(path.dirname(backupFile), `.restore-check-${process.pid}-${Date.now()}.db`)
  let client: PrismaClientType | null = null
  try {
    fs.copyFileSync(backupFile, tmp)
    client = new PrismaClient({ datasourceUrl: 'file:' + tmp.replace(/\\/g, '/') }) as PrismaClientType
    const rows = await client.$queryRawUnsafe<Array<{ quick_check?: unknown }>>('PRAGMA quick_check')
    const verdict = String(rows?.[0]?.quick_check ?? '')
    if (verdict !== 'ok') {
      throw new DbAdminError(400, `پشتیبان سالم نیست (quick_check: ${verdict || 'بدون پاسخ'}) — بازیابی انجام نشد`)
    }
    // a backup of a DIFFERENT schema (or an unrelated sqlite file) would boot
    // into a half-migrated app: the app's own tables must be present
    const tables = await client.$queryRawUnsafe<Array<{ name?: unknown }>>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='Setting'",
    )
    if (!tables?.length) {
      throw new DbAdminError(400, 'این فایل دیتابیسِ همین برنامه نیست (جدول Setting در آن پیدا نشد)')
    }
  } catch (err) {
    if (err instanceof DbAdminError) throw err
    throw new DbAdminError(400, 'بررسی سلامت پشتیبان ناموفق بود: ' + (err instanceof Error ? err.message : String(err)))
  } finally {
    if (client) await client.$disconnect().catch(() => undefined)
    try { fs.unlinkSync(tmp) } catch { /* already gone */ }
    for (const suffix of ['-wal', '-shm']) {
      try { fs.unlinkSync(tmp + suffix) } catch { /* none */ }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Stage                                                               */
/* ------------------------------------------------------------------ */

export interface StageRestoreResult {
  pending: PendingRestore
  restartMode: 'service' | 'console'
  message: string
}

/**
 * Validate + safety-backup + write the pending marker. The database itself is
 * NOT touched here — see the module header.
 */
export async function stageDbRestore(
  client: PrismaClientType,
  backupFile: string,
  opts: { by?: string; reason?: string },
): Promise<StageRestoreResult> {
  const dir = dbDir()
  const bDir = backupsDir()
  const live = dbFile()
  if (!dir || !bDir || !live) throw new DbAdminError(400, 'مسیر دیتابیس مشخص نیست')

  const source = resolveBackupPath(bDir, backupFile)
  await assertRestorableSnapshot(source)

  // [2] the CURRENT database is snapshotted first — a restore is a
  // destructive operation and must be reversible (same rule as wipe/seed)
  let safetyBackup: string | null = null
  if (fs.existsSync(live)) {
    const { dbBackup } = await import('./db-admin')
    const r = await dbBackup(client, { reason: opts?.reason ?? 'pre-restore safety snapshot' })
    safetyBackup = r.path
  }

  let fromVersion: string | null = null
  try {
    const row = await client.setting.findUnique({ where: { id: 'app_version' } })
    fromVersion = row?.value ?? null
  } catch { /* old schema / unreadable — informational only */ }

  const pending: PendingRestore = {
    backup: source,
    bytes: fs.statSync(source).size,
    stagedAt: new Date().toISOString(),
    by: opts?.by ?? 'unknown',
    safetyBackup,
    fromVersion,
  }
  fs.writeFileSync(path.join(dir, RESTORE_PENDING), JSON.stringify(pending, null, 2), 'utf8')
  try {
    await client.auditLog.create({
      data: {
        action: 'DB_RESTORE_STAGED',
        entity: 'Database',
        details: JSON.stringify({ backup: source, bytes: pending.bytes, safetyBackup, fromVersion, by: pending.by }),
      },
    })
  } catch { /* audit must never block the operation */ }

  const restartMode = process.env.HOZORPLUS_SERVICE === '1' ? 'service' : 'console'
  return {
    pending,
    restartMode,
    message:
      restartMode === 'service'
        ? 'پشتیبان آمادهٔ بازیابی است. سرویس را مجدداً راه‌اندازی کنید تا داده‌ها جایگزین شوند.'
        : 'پشتیبان آمادهٔ بازیابی است. پنجرهٔ برنامه را ببندید و دوباره با START.bat اجرا کنید.',
  }
}

/* ------------------------------------------------------------------ */
/* Apply at boot (synchronous, BEFORE Prisma connects)                  */
/* ------------------------------------------------------------------ */

/**
 * Called from src/instrumentation.ts on every server boot. When a restore is
 * pending it swaps the file — at this moment NOTHING has the database open,
 * which is the only safe instant to do it.
 */
export function applyPendingRestoreAtBoot(): RestoreOutcome | null {
  const dir = dbDir()
  const live = dbFile()
  if (!dir || !live) return null
  const pendingFile = path.join(dir, RESTORE_PENDING)
  if (!fs.existsSync(pendingFile)) return null

  const at = new Date().toISOString()
  let pending: PendingRestore | null = null
  const finish = (outcome: RestoreOutcome): RestoreOutcome => {
    try { fs.writeFileSync(path.join(dir, RESTORE_LAST), JSON.stringify(outcome, null, 2), 'utf8') } catch { /* best effort */ }
    try { fs.unlinkSync(pendingFile) } catch { /* already gone */ }
    return outcome
  }

  try {
    pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8')) as PendingRestore
    const bDir = backupsDir()
    if (!bDir) throw new Error('backups folder unknown')
    // re-validate at apply time: the file may have changed since staging
    const source = resolveBackupPath(bDir, pending.backup)
    assertSqliteFile(source)

    fs.mkdirSync(dir, { recursive: true })
    const tmp = live + '.restore-tmp'
    fs.copyFileSync(source, tmp)
    assertSqliteFile(tmp)
    // a WAL/SHM left from the previous run belongs to the OLD file — keeping
    // it would make SQLite replay a foreign journal over the restored data
    for (const suffix of ['-wal', '-shm']) {
      try { fs.unlinkSync(live + suffix) } catch { /* none */ }
    }
    fs.renameSync(tmp, live)
    const bytes = fs.statSync(live).size
    console.log(`[db-restore] database RESTORED from ${source} (${bytes} bytes)`)
    return finish({ ok: true, at, backup: source, bytes, appliedBy: 'boot' })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[db-restore] restore FAILED — the previous database is untouched:', message)
    return finish({ ok: false, at, backup: pending?.backup, error: message, appliedBy: 'boot' })
  }
}

/** The outcome of the LAST applied restore (shown once in the UI). */
export function readLastRestoreOutcome(): RestoreOutcome | null {
  const dir = dbDir()
  if (!dir) return null
  const f = path.join(dir, RESTORE_LAST)
  if (!fs.existsSync(f)) return null
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8')) as RestoreOutcome
  } catch {
    return null
  }
}

/** True when a restore is staged and waiting for the next restart. */
export function readPendingRestore(): PendingRestore | null {
  const dir = dbDir()
  if (!dir) return null
  const f = path.join(dir, RESTORE_PENDING)
  if (!fs.existsSync(f)) return null
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8')) as PendingRestore
  } catch {
    return null
  }
}
