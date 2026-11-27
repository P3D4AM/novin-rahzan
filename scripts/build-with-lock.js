#!/usr/bin/env node
/**
 * Phase 1 (v1.8.0-dev) — serialized `npm run build` with a LIVE build lock.
 * v1.9.0 — WINDOWS SPAWN FIX (the defect the real installation exposed).
 * =====================================================================
 * INSTALL.bat runs `next build`; running two builds at once corrupts .next.
 * Rules implemented (installer defect list):
 *   * a lock file (.build-lock.json) records the WRAPPER's pid + start time
 *   * a second build while the holder is ALIVE → refused (exit 2) and the
 *     lock is NEVER touched
 *   * a lock whose holder is DEAD (leftover from a crashed run) → stale:
 *     renamed to .build-lock.stale-<ts> (evidence kept, never silently
 *     deleted) and the build proceeds
 *   * the lock is removed ONLY by its own holder after the child exits
 *
 * v1.9.0 WINDOWS FIX — why the old code broke on real Windows:
 *   spawning `npm.cmd` with { shell: false } throws EINVAL on every Node
 *   release carrying the CVE-2024-27980 hardening (Node ≥ 18.20.2 / 20.12.2 /
 *   21.7.3 — including the Node 20/24 the installer supports): Windows batch
 *   files (.cmd/.bat) may no longer be executed directly without a shell. The
 *   workaround used during the real-machine install (INSTALL.bat bypassing
 *   this wrapper with a direct `call npm run build`) is RETIRED — the lock
 *   guard is back in the installer and the wrapper now launches npm the
 *   supported way on EVERY platform:
 *     * win32  → %ComSpec% /d /s /c "npm.cmd run build …" via
 *                windowsVerbatimArguments (explicit, quoted, no shell
 *                interpretation of stray metacharacters)
 *     * unix   → direct spawn('npm', …) with shell:false (unchanged)
 *   Child-process hygiene: forward SIGINT/SIGTERM/SIGHUP to the child, then
 *   release the lock — no orphan build, no stuck lock. Arguments are
 *   validated against a strict whitelist (they are joined into a command
 *   string on Windows; anything unexpected is rejected instead of executed).
 *
 * Usage:  node scripts/build-with-lock.js [npm args…]   (default: run build)
 * Exit:   0 ok · 1 build/launch failure · 2 another build is running
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

const root = path.resolve(__dirname, '..')
const lockPath = path.join(root, '.build-lock.json')

function readLock() {
  try { return JSON.parse(fs.readFileSync(lockPath, 'utf-8')) } catch { return null }
}

function isAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } // EPERM = alive but protected
}

function isoNow() { return new Date().toISOString() }

function acquire() {
  const existing = readLock()
  if (existing && isAlive(existing.pid)) {
    console.error(`[build-lock] یک Build دیگر همین الان در حال اجراست (PID ${existing.pid}، شروع: ${existing.startedAt}).`)
    console.error('[build-lock] این اجرا متوقف شد؛ قفل دست نخورد. تا پایان Build دیگر منتظر بمانید.')
    process.exit(2)
  }
  if (existing) {
    const stale = path.join(root, `.build-lock.stale-${Date.now()}.json`)
    try { fs.renameSync(lockPath, stale) } catch {}
    console.warn(`[build-lock] قفل باقی‌مانده از اجرای قطع‌شده یافت شد (PID ${existing.pid}) — به ${path.basename(stale)} منتقل شد و Build ادامه می‌یابد.`)
  }
  const mine = { pid: process.pid, startedAt: isoNow(), command: 'npm run build' }
  fs.writeFileSync(lockPath, JSON.stringify(mine, null, 2) + '\n', 'utf-8')
  return mine
}

function release(mine) {
  const cur = readLock()
  if (cur && cur.pid === mine.pid) {
    try { fs.unlinkSync(lockPath) } catch {}
  }
}

/**
 * npm arguments are joined into ONE command string on Windows — accept ONLY
 * the safe vocabulary (flags, scoped names, paths). Anything else (spaces,
 * quotes, cmd metacharacters, …) is rejected BEFORE it can reach a shell.
 */
function validateArgs(args) {
  const ok = /^[@A-Za-z0-9_./:=,-]+$/
  for (const a of args) {
    if (!ok.test(a)) {
      console.error(`[build-lock] آرگومان نامعتبر رد شد: ${JSON.stringify(a)}`)
      process.exit(1)
    }
  }
}

/** Quote one cmd.exe token (embedded quotes doubled, spaced tokens quoted). */
function quoteWin(arg) {
  if (/[\s"^&|<>()!]/.test(arg)) return `"${arg.replace(/"/g, '""')}"`
  return arg
}

function main() {
  const args = process.argv.slice(2).filter((a) => a !== '--dry-run')
  const dryRun = process.argv.slice(2).includes('--dry-run') // test hook: no real npm build, just hold the lock briefly
  validateArgs(args)
  const mine = acquire()
  console.log(`[build-lock] قفل Build گرفته شد (PID ${mine.pid}) — شروع ${mine.startedAt}`)
  if (dryRun) {
    // hold the lock for a moment so concurrency tests can probe it, then release
    setTimeout(() => {
      release(mine)
      console.log('[build-lock] dry-run پایان یافت — قفل آزاد شد.')
      process.exit(0)
    }, 1500)
    return
  }

  let child
  if (process.platform === 'win32') {
    // The supported way to run a .cmd on hardened Node: cmd.exe with the full
    // command as ONE verbatim argument. `/s` keeps our surrounding quotes
    // intact; `/d` skips AutoRun scripts (deterministic environment).
    const comspec = process.env.comspec || process.env.ComSpec || 'cmd.exe'
    const command = ['npm.cmd', 'run', 'build', ...args].map(quoteWin).join(' ')
    child = spawn(comspec, ['/d', '/s', '/c', `"${command}"`], {
      cwd: root,
      stdio: 'inherit',
      windowsVerbatimArguments: true,
    })
  } else {
    child = spawn('npm', ['run', 'build', ...args], { cwd: root, stdio: 'inherit', shell: false })
  }

  let exiting = false
  const forward = (sig) => {
    if (exiting) return
    exiting = true
    try { child.kill(sig) } catch {}
    // give the child a moment to exit on the signal, then clean up ourselves
    const killer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
    }, 5000)
    killer.unref?.()
  }
  process.on('SIGINT', () => forward('SIGINT'))
  process.on('SIGTERM', () => forward('SIGTERM'))
  process.on('SIGHUP', () => forward('SIGTERM'))
  process.on('exit', () => {
    // last-resort hygiene: never leave the lock behind unless another build
    // legitimately owns it (isAlive check happens on the next run anyway —
    // this only removes OUR OWN lock)
    release(mine)
  })

  child.on('error', (e) => {
    console.error('[build-lock] اجرای npm ناموفق:', e.message)
    release(mine)
    process.exit(1)
  })
  child.on('close', (code) => {
    release(mine)
    console.log(`[build-lock] Build پایان یافت (کد ${code}) — قفل آزاد شد.`)
    process.exit(code ?? 1)
  })
}

main()
