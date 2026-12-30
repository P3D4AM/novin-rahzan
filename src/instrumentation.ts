/**
 * Next.js server instrumentation — runs once per server process (dev & prod).
 *
 * 1. Starts the Novin Pardaz (NP-series) device push gateway on port 5005 so
 *    devices like NP756+ can connect and stream attendance logs in real time.
 * 2. Starts the device sync scheduler (v1.4.0 addendum P2): a server-side
 *    loop that re-reads device settings from the DB on every tick and pulls
 *    new punches from every enabled device with an interval configured —
 *    serialized per device, restart-safe, with failure hold-off. See
 *    src/lib/scheduler.ts.
 * 3. Registers the FKAttend bridge supervisor (v1.5.0): shutdown hooks so no
 *    orphaned x86 bridge child ever survives the server, plus a NON-BLOCKING
 *    warm start when an enabled FKATTEND device exists (doc:
 *    docs/BRIDGE-SUPERVISION.md). The user never starts/stop/sees the bridge.
 *
 * Set EBIO_DISABLED=1 to turn the gateway off, or EBIO_PORT=<n> to change the
 * listening port. Set AUTO_SYNC_DISABLED=1 to turn the scheduler off.
 * FKBRIDGE_DISABLED=1 keeps the bridge supervisor off (tests/CI).
 * CALENDAR_SYNC_DISABLED=1 turns the calendar background jobs off (tests/CI).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  // never inside `next build` prerendering
  if (process.env.NEXT_PHASE === 'phase-production-build') return
  const g = globalThis as { __hozorplus_ebio_started?: boolean }
  if (g.__hozorplus_ebio_started) return
  g.__hozorplus_ebio_started = true

  // v1.12.0: apply a staged database RESTORE before ANYTHING opens the
  // database. Settings → Database stages the restore (validate + safety
  // snapshot + db\restore-pending.json) and the user restarts the stack; this
  // is the one instant at which the SQLite file is closed, so the swap is
  // safe. It must run before the scheduler/bridge below issue their first
  // query. A failure keeps the previous database and records the reason.
  try {
    const { applyPendingRestoreAtBoot } = await import('./lib/db-restore')
    applyPendingRestoreAtBoot()
  } catch (err) {
    console.error('[db-restore] pending restore check failed:', err)
  }

  try {
    const { startEbioGateway } = await import('./lib/ebio')
    startEbioGateway()
  } catch (err) {
    console.error('[ebio] failed to start device gateway:', err)
  }

  if (process.env.AUTO_SYNC_DISABLED !== '1') {
    try {
      const { startDeviceScheduler } = await import('./lib/scheduler')
      // singleton — a second call (hot reload) returns the existing handle
      startDeviceScheduler()
    } catch (err) {
      console.error('[scheduler] failed to start device sync scheduler:', err)
    }
  }

  // v1.5.0 — bridge supervision: hooks are always registered (cheap, and they
  // guarantee no orphaned bridge even if no FKATTEND device exists yet); the
  // warm start only happens when an enabled FKATTEND device is configured.
  try {
    const { registerBridgeShutdownHooks, ensureBridge, hasFkAttendDevice } = await import('./lib/bridge-supervisor')
    registerBridgeShutdownHooks()
    if (process.env.FKBRIDGE_DISABLED !== '1' && (await hasFkAttendDevice())) {
      void ensureBridge().catch((err) => {
        console.error('[bridge] warm start failed:', (err as Error)?.message)
      })
    }
  } catch (err) {
    console.error('[bridge] supervisor wiring failed:', err)
  }

  // v1.9.0 — Persian calendar background jobs: a best-effort bootstrap sync
  // when the current Jalali year has no provider data yet (a fresh install
  // gets its calendar automatically), plus a weekly refresh of current+next
  // year. Manual rows are always protected; failures never break the app.
  try {
    const { startCalendarScheduler } = await import('./lib/calendar/scheduler')
    startCalendarScheduler()
  } catch (err) {
    console.error('[calendar] scheduler wiring failed:', (err as Error)?.message)
  }
}
