/**
 * Phase 1 (v1.8.0-dev) — "Database management" API (settings section).
 * =====================================================================
 * GET  /api/db-admin  → status (path, counts, last backup, backups list)
 * POST /api/db-admin  → { action: 'backup' | 'reset' | 'seed', confirm }
 *
 * Access: SUPER_ADMIN only ("only the senior admin or an explicitly
 * authorized role"). Destructive actions additionally require the exact
 * confirmation phrase — the multi-stage UI shows what will be deleted and
 * what is preserved BEFORE the phrase is typed.
 *
 * All heavy lifting is in src/lib/db-admin.ts (backup-first, transactional,
 * audit-logged, concurrency-locked). No secrets ever appear in responses,
 * logs or audit details.
 */
import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireRole, ApiError } from '@/lib/auth'
// NOTE (v1.10.0 §2): db-admin stays a HARD rank guard — requireRole('SUPER_ADMIN')
// deliberately — no custom role (not even one with '*') may reach raw database
// tooling. This is the one place the legacy rank check is intentionally kept.
import { fail } from '@/lib/api'
import { dbStatus, dbBackup, dbWipeToEmpty, dbDemoSeed, DbAdminBusyError, DbAdminError } from '@/lib/db-admin'
import { stageDbRestore, readPendingRestore, readLastRestoreOutcome } from '@/lib/db-restore'

export async function GET() {
  try {
    await requireRole('SUPER_ADMIN')
    const status = await dbStatus(db)
    // v1.12.0: the restore state the UI needs — a staged restore waiting for a
    // restart, and the outcome of the LAST one (success OR failure, once).
    return NextResponse.json({ status, restore: { pending: readPendingRestore(), last: readLastRestoreOutcome() } })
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

export async function POST(req: NextRequest) {
  try {
    const user = await requireRole('SUPER_ADMIN')
    const b = await req.json()
    const action = String(b?.action ?? '')

    if (action === 'backup') {
      const backup = await dbBackup(db, { reason: 'manual' })
      return NextResponse.json({ ok: true, action, backup })
    }

    if (action === 'reset') {
      if (b?.confirm !== CONFIRM_PHRASES.reset) {
        throw new ApiError(400, `برای پاک‌سازی، عبارت «${CONFIRM_PHRASES.reset}» را دقیقاً وارد کنید`)
      }
      const result = await dbWipeToEmpty(db, { reason: `reset by ${user.username}` })
      return NextResponse.json({ ok: true, action, backup: result.backup, wiped: result.wiped, auditId: result.auditId })
    }

    if (action === 'seed') {
      if (b?.confirm !== CONFIRM_PHRASES.seed) {
        throw new ApiError(400, `برای نصب اطلاعات نمونه، عبارت «${CONFIRM_PHRASES.seed}» دقیقاً وارد کنید`)
      }
      const result = await dbDemoSeed(db, { reason: `seed by ${user.username}` })
      return NextResponse.json({ ok: true, action, backup: result.backup, wiped: result.wiped, seeded: result.seeded, auditId: result.auditId })
    }

    if (action === 'restore') {
      // v1.12.0: the missing half of «backup» — restore. The snapshot is
      // validated (inside db\backups, SQLite header, quick_check on a copy),
      // the CURRENT database is snapshotted first, and db\restore-pending.json
      // is written. The swap itself happens at the NEXT boot, when nothing has
      // the file open (src/lib/db-restore.ts) — the response says so and the
      // UI offers the restart.
      if (b?.confirm !== CONFIRM_PHRASES.restore) {
        throw new ApiError(400, `برای بازیابی، عبارت «${CONFIRM_PHRASES.restore}» را دقیقاً وارد کنید`)
      }
      const staged = await stageDbRestore(db, String(b?.file ?? ''), { by: user.username, reason: `restore by ${user.username}` })
      return NextResponse.json({
        ok: true,
        action,
        pending: staged.pending,
        restartMode: staged.restartMode,
        restartRequired: true,
        message: staged.message,
      })
    }

    throw new ApiError(400, 'عملیات نامعتبر')
  } catch (err) {
    if (err instanceof DbAdminBusyError || err instanceof DbAdminError) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    return fail(err)
  }
}
