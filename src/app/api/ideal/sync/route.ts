import { NextRequest, NextResponse } from 'next/server'
import { fail } from '@/lib/api'
import { requirePerm } from '@/lib/rbac'
import { runIdealSync } from '@/lib/ideal-adapter'

/**
 * v1.10.0 (§9) — trigger one Ideal sync attempt (ideal.sync). The run is
 * recorded honestly (SUCCESS/PARTIAL/FAILED) — with no configuration the
 * response is an HONEST failure naming exactly what is missing; nothing is
 * faked. Conflict policy is MANUAL: mismatches flip mappings to CONFLICT for
 * an admin decision and local overrides are never silently deleted.
 */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('ideal.sync')
    const outcome = await runIdealSync('MANUAL', { id: ctx.user.id, username: ctx.user.username })
    return NextResponse.json(outcome)
  } catch (err) {
    return fail(err)
  }
}
