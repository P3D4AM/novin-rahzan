/**
 * v1.12.0 — "Database management" API (settings section) — the FULL
 * Backup & Restore cycle.
 * =====================================================================
 * GET  /api/db-admin  → status (path, counts, backups list incl. packages,
 *                       secret-box-key presence), restore state (pending +
 *                       last outcome) and the operations history (§11).
 * POST /api/db-admin  → { action: 'backup' | 'backup-package' | 'inspect'
 *                         | 'restore' | 'reset' | 'seed', confirm?, … }
 * POST /api/db-admin  → multipart/form-data: action='upload', file, password?
 *                       (a backup file chosen from ANYWHERE on the system —
 *                       mission §4: restore is not limited to files that
 *                       happen to live inside db\backups already).
 *
 * Access: SUPER_ADMIN only — a HARD rank guard, deliberately kept from
 * v1.10.0 §2: no custom role (not even one with '*') may reach raw database
 * tooling. UI restrictions are convenience only; every permission is
 * enforced here, server-side (mission §8).
 *
 * Destructive actions additionally require the exact confirmation phrase.
 * No password, secret or key material is ever echoed in a response, an
 * error, a log line or an audit row.
 */
import { NextRequest, NextResponse } from 'next/server'
import fs from 'fs'
import path from 'path'
import { db } from '@/lib/db'
import { requireRole, ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { dbStatus, dbBackup, dbWipeToEmpty, dbDemoSeed, DbAdminBusyError, DbAdminError, resolveSqliteFile, withDbAdminLock } from '@/lib/db-admin'
import { stageDbRestore, inspectBackupFile, createFullBackupPackage, readPendingRestore, readLastRestoreOutcome, backupsDir, RESTORE_PENDING } from '@/lib/db-restore'
import { readBackupOps, recordBackupOp } from '@/lib/backup-ops'
import { PACKAGE_MAGIC } from '@/lib/backup-package'

export async function GET() {
  try {
    await requireRole('SUPER_ADMIN')
    const status = await dbStatus(db)
    // v1.12.0: the restore state the UI needs — a staged restore waiting for a
    // restart, the outcome of the LAST one (success OR failure, once), and the
    // operations history (mission §11).
    return NextResponse.json({
      status,
      restore: { pending: readPendingRestore(), last: readLastRestoreOutcome() },
      ops: readBackupOps(25),
    })
  } catch (err) {
    return fail(err)
  }
}

/** Exact confirmation phrases — must match what the UI displays. */
const CONFIRM_PHRASES = {
  reset: 'پاک‌سازی',
  seed: 'نصب نمونه',
  restore: 'بازیابی',
} as const

/** Upload ceiling — a backup larger than this is refused up front (§8). */
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024

/** A safe file name for an uploaded backup: no separators, no traversal. */
function sanitizeUploadName(raw: string): string {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, '').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.startsWith('.')) {
    throw new ApiError(400, 'نام فایل پشتیبان معتبر نیست')
  }
  if (cleaned.length > 120) throw new ApiError(400, 'نام فایل پشتیبان بیش از حد طولانی است')
  return cleaned
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireRole('SUPER_ADMIN')

    /* ---------------- multipart: upload a backup file (§4) ---------------- */
    const contentType = String(req.headers.get('content-type') ?? '')
    if (contentType.includes('multipart/form-data')) {
      const declaredLength = Number(req.headers.get('content-length') ?? '0')
      if (declaredLength > MAX_UPLOAD_BYTES + 1024 * 1024) {
        throw new ApiError(413, 'فایل پشتیبان بزرگ‌تر از حد مجاز است (۲ گیگابایت)')
      }
      const form = await req.formData()
      if (String(form.get('action') ?? '') !== 'upload') {
        throw new ApiError(400, 'عملیات نامعتبر')
      }
      const file = form.get('file')
      if (!(file instanceof File) || file.size === 0) throw new ApiError(400, 'فایلی ارسال نشده است')
      if (file.size > MAX_UPLOAD_BYTES) throw new ApiError(413, 'فایل پشتیبان بزرگ‌تر از حد مجاز است (۲ گیگابایت)')
      const password = String(form.get('password') ?? '') || undefined
      const buf = Buffer.from(await file.arrayBuffer())

      // format detection by MAGIC BYTES, never by the file name the client sent
      const isPackage = buf.subarray(0, PACKAGE_MAGIC.length).equals(PACKAGE_MAGIC)
      const isSqlite = buf.subarray(0, 15).toString('latin1') === 'SQLite format 3'
      if (!isPackage && !isSqlite) {
        throw new ApiError(400, 'این فایل نه یک بستهٔ پشتیبان HozorPlus (.hpbak) است و نه یک Snapshot دیتابیس (.db)')
      }
      const ext = isPackage ? '.hpbak' : '.db'
      const bDir = backupsDir()
      if (!bDir) throw new ApiError(400, 'مسیر دیتابیس مشخص نیست')

      const safeName = sanitizeUploadName(file.name).replace(/\.(db|hpbak)$/i, '')
      const stamp = new Date()
      const p = (n: number) => String(n).padStart(2, '0')
      const storedName = `upload-${stamp.getUTCFullYear()}${p(stamp.getUTCMonth() + 1)}${p(stamp.getUTCDate())}-${p(stamp.getUTCHours())}${p(stamp.getUTCMinutes())}${p(stamp.getUTCSeconds())}-${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0')}-${safeName}${ext}`
      fs.mkdirSync(bDir, { recursive: true })
      const target = path.join(bDir, storedName)
      const tmp = path.join(bDir, `.${storedName}.tmp-${process.pid}`)
      fs.writeFileSync(tmp, buf)
      fs.renameSync(tmp, target)
      recordBackupOp({
        type: 'upload', file: storedName, bytes: buf.length, by: user.username, status: 'ok',
        durationMs: null, sourceVersion: null, safetyBackup: null, error: null,
      })
      const inspection = await inspectBackupFile(bDir, storedName, password)
      return NextResponse.json({ ok: true, action: 'upload', stored: { name: storedName, file: target, bytes: buf.length, kind: isPackage ? 'package' : 'snapshot' }, inspection })
    }

    /* ---------------- JSON actions ---------------- */
    const b = await req.json()
    const action = String(b?.action ?? '')

    if (action === 'backup') {
      // v1.12.0 (§7.1): serialized with every other db-admin operation — a
      // backup can never interleave with a restore staging (same lock).
      const backup = await withDbAdminLock(() => dbBackup(db, { reason: 'manual', by: user.username }))
      return NextResponse.json({ ok: true, action, backup })
    }

    if (action === 'backup-package') {
      // the FULL backup: database + Secret Box key (when present) + manifest.
      // A password is MANDATORY when the key exists — enforced server-side in
      // the package writer, never by the UI alone (mission §3/§8).
      const password = String(b?.password ?? '') || undefined
      const result = await createFullBackupPackage(db, { password, by: user.username, reason: 'manual package' })
      return NextResponse.json({ ok: true, action, backup: { path: result.path, bytes: result.bytes, includesSecretKey: result.includesSecretKey, encrypted: result.encrypted, appVersion: result.appVersion } })
    }

    if (action === 'inspect') {
      // read-only pre-restore validation (mission §4/§5): the UI shows this
      // verdict BEFORE the user confirms anything. Never stages.
      const bDir = backupsDir()
      if (!bDir) throw new ApiError(400, 'مسیر دیتابیس مشخص نیست')
      const password = String(b?.password ?? '') || undefined
      const inspection = await inspectBackupFile(bDir, String(b?.file ?? ''), password)
      return NextResponse.json({ ok: true, action, inspection })
    }

    if (action === 'reset') {
      if (b?.confirm !== CONFIRM_PHRASES.reset) {
        throw new ApiError(400, `برای پاک‌سازی، عبارت «${CONFIRM_PHRASES.reset}» را دقیقاً وارد کنید`)
      }
      const result = await dbWipeToEmpty(db, { reason: `reset by ${user.username}`, by: user.username })
      return NextResponse.json({ ok: true, action, backup: result.backup, wiped: result.wiped, auditId: result.auditId })
    }

    if (action === 'seed') {
      if (b?.confirm !== CONFIRM_PHRASES.seed) {
        throw new ApiError(400, `برای نصب اطلاعات نمونه، عبارت «${CONFIRM_PHRASES.seed}» را دقیقاً وارد کنید`)
      }
      const result = await dbDemoSeed(db, { reason: `seed by ${user.username}`, by: user.username })
      return NextResponse.json({ ok: true, action, backup: result.backup, wiped: result.wiped, seeded: result.seeded, auditId: result.auditId })
    }

    if (action === 'restore') {
      // v1.12.0: the missing half of «backup» — restore. The chosen file is
      // fully validated (snapshot: SQLite header + quick_check on a copy +
      // schema fingerprint; package: manifest + SHA256 + password + the same
      // deep checks on the extracted database), the CURRENT database is
      // snapshotted first (the restore is reversible), and
      // db\restore-pending.json is written. The swap itself happens at the
      // NEXT boot, when nothing has the file open — the response says so and
      // the UI offers the restart.
      if (b?.confirm !== CONFIRM_PHRASES.restore) {
        throw new ApiError(400, `برای بازیابی، عبارت «${CONFIRM_PHRASES.restore}» را دقیقاً وارد کنید`)
      }
      const password = String(b?.password ?? '') || undefined
      const staged = await stageDbRestore(db, String(b?.file ?? ''), { by: user.username, reason: `restore by ${user.username}`, password })
      return NextResponse.json({
        ok: true,
        action,
        pending: staged.pending,
        restartMode: staged.restartMode,
        restartRequired: true,
        inspection: staged.inspection,
        message: staged.message,
      })
    }

    if (action === 'cancel-restore') {
      // v1.12.0: cancel a STAGED restore before it fires on the next restart.
      // Non-destructive by construction (nothing has been swapped yet): the
      // pending marker and the staged key stash are simply removed.
      const dbPathFile = resolveSqliteFile(process.env.DATABASE_URL)
      if (!dbPathFile) throw new ApiError(400, 'مسیر دیتابیس مشخص نیست')
      const pending = readPendingRestore()
      if (!pending) return NextResponse.json({ ok: true, action, cancelled: false, message: 'بازیابی در انتظاری وجود ندارد' })
      const pendingPath = path.join(path.dirname(dbPathFile), RESTORE_PENDING)
      try { fs.unlinkSync(pendingPath) } catch { /* already gone */ }
      if (pending.keyTmp) { try { fs.unlinkSync(pending.keyTmp) } catch { /* already gone */ }
      }
      recordBackupOp({
        type: 'restore-failed', file: path.basename(pending.backup), bytes: null, by: user.username,
        status: 'failed', durationMs: null, sourceVersion: pending.sourceVersion ?? null,
        safetyBackup: pending.safetyBackup, error: 'لغو بازیابی توسط کاربر پیش از راه‌اندازی مجدد',
      })
      return NextResponse.json({ ok: true, action, cancelled: true, message: 'بازیابی لغو شد — هیچ داده‌ای تغییر نکرده است' })
    }

    throw new ApiError(400, 'عملیات نامعتبر')
  } catch (err) {
    if (err instanceof DbAdminBusyError || err instanceof DbAdminError) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    return fail(err)
  }
}
