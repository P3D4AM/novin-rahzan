#!/usr/bin/env node
/**
 * HozorPlus v1.10.3 (fix §4) — the SHARED single-instance lock.
 * =====================================================================
 * One policy for BOTH launch modes (console START.bat and the Windows
 * service): the FIRST stack to start OWNS the lock; the other mode refuses
 * to start a second stack (no duplicate schedulers/workers — mission rule).
 *
 * Atomicity: the lock file is created with flag 'wx' (fails if it exists)
 * inside a try — two processes racing at the same millisecond cannot both
 * win. Stale safety: an EXISTING lock is only honored when its PID is ALIVE
 * (process.kill(pid, 0) probe — a leftover file from a crashed/killed
 * process is never treated as proof of a running instance); a stale lock is
 * REPLACED atomically (rename over) by the new owner.
 *
 * The holder cleans the lock on normal exit (best-effort unlink; a stale
 * file left by SIGKILL is harmless — the liveness probe ignores it).
 */
'use strict'
const fs = require('fs')
const path = require('path')

// v1.10.3 fix (§2/SVC3 — the EADDRINUSE second-stack bug): the lock used to
// live in os.tmpdir(), which is PER-USER — the Windows service runs as
// LocalSystem (C:\Windows\Temp / systemprofile temp) while the console
// launcher runs as the logged-in user (their own temp). Two different lock
// files meant the launcher NEVER saw the service's live lock, started a
// second stack and died on EADDRINUSE :3003. The lock must live at the APP
// ROOT — the one path shared by BOTH contexts (LocalSystem has full access;
// the user owns the install dir). Resolved from this module's own location,
// never from cwd (the standalone server chdirs into .next/standalone).
const LOCK_PATH = path.join(path.resolve(__dirname, '..', '..'), '.hozorplus-service.lock')

/** Is a process with this pid alive? (signal-0 probe; own pid counts) */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return err.code === 'EPERM' }
}

/**
 * Try to ACQUIRE the single-instance lock.
 * Returns:
 *   { acquired: true, release(): void, ownerPid: <ours> }
 *   { acquired: false, ownerPid: <live holder pid> }
 * Never throws (a broken/unreadable lock is treated as stale and replaced).
 */
function acquireSingleInstanceLock() {
  // fast path: no lock at all
  try {
    const fh = fs.openSync(LOCK_PATH, 'wx') // atomic create-if-missing
    fs.writeSync(fh, String(process.pid))
    fs.closeSync(fh)
    return { acquired: true, ownerPid: process.pid, release: makeReleaser(process.pid) }
  } catch (err) {
    if (err.code !== 'EEXIST') {
      // unreadable/dir missing/etc — attempt a replace via rename (atomic)
      return replaceStale()
    }
    // lock EXISTS → is its holder alive?
    let holderPid = NaN
    try { holderPid = Number(fs.readFileSync(LOCK_PATH, 'utf8').trim()) } catch { /* unreadable → stale */ }
    if (isPidAlive(holderPid) && holderPid !== process.pid) {
      return { acquired: false, ownerPid: holderPid }
    }
    return replaceStale()
  }

  function replaceStale() {
    // stale (dead holder / our own leftover / junk): atomically rename it
    // aside, then create a fresh one. The rename makes the takeover atomic
    // against a racing reader (it either sees the old file or none).
    const junk = `${LOCK_PATH}.stale-${process.pid}-${Date.now()}`
    try { fs.renameSync(LOCK_PATH, junk) } catch { /* already gone */ }
    try { fs.unlinkSync(junk) } catch { /* best effort */ }
    try {
      const fh = fs.openSync(LOCK_PATH, 'wx')
      fs.writeSync(fh, String(process.pid))
      fs.closeSync(fh)
      return { acquired: true, ownerPid: process.pid, release: makeReleaser(process.pid) }
    } catch {
      // lost the race to another taker → report who won if readable
      try {
        const other = Number(fs.readFileSync(LOCK_PATH, 'utf8').trim())
        return { acquired: false, ownerPid: other }
      } catch {
        return { acquired: false, ownerPid: NaN }
      }
    }
  }
}

function makeReleaser(ourPid) {
  let released = false
  return function release() {
    if (released) return
    released = true
    try {
      // only remove OUR lock — never another holder's file (pid check on disk)
      const onDisk = Number(fs.readFileSync(LOCK_PATH, 'utf8').trim())
      if (onDisk === ourPid) fs.unlinkSync(LOCK_PATH)
    } catch { /* best effort */ }
  }
}

/** Read the current holder WITHOUT acquiring (for status display). */
function readLockHolder() {
  try {
    const pid = Number(fs.readFileSync(LOCK_PATH, 'utf8').trim())
    return isPidAlive(pid) ? pid : null
  } catch { return null }
}

module.exports = { acquireSingleInstanceLock, readLockHolder, isPidAlive, LOCK_PATH }
