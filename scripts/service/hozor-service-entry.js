#!/usr/bin/env node
/**
 * HozorPlus v1.10.3 (§6) — the WINDOWS SERVICE entry.
 * =====================================================================
 * This is the script the Windows service (created via node-windows/WinSW)
 * runs. It starts the SAME production stack scripts/start-windows.js runs
 * (realtime :3003 + Next standalone :3000) but WITHOUT opening a browser
 * and WITHOUT needing an interactive console:
 *
 *   - starts at boot, no user login required (the service runs it)
 *   - keeps running when the browser is closed
 *   - single instance: a PID/lock file prevents a second stack (service +
 *     START.bat) from double-running schedulers/workers — §6.1
 *   - controlled shutdown: WinSW stop → SIGTERM → children stopped in
 *     order, the scheduler stops accepting ticks, the DB is NOT touched
 *     mid-write (SQLite WAL keeps atomicity)
 *
 * The bridge supervisor (FKAttend x86) runs INSIDE the web server process
 * tree exactly as in console mode — nothing changes for the device stack.
 */
const { spawn } = require('child_process')
const path = require('path')

const root = path.resolve(__dirname, '..', '..')

// ---------------------------------------------------------------- single instance
// v1.10.3 fix (§4): the SHARED ATOMIC lock — one policy for the service AND
// the console launcher (scripts/service/single-instance.cjs). A live holder
// (either mode) → exit 0 WITHOUT starting a second stack (the service
// wrapper does not restart-loop on exit 0). A stale lock (crashed/killed
// holder) is atomically taken over — never honored blindly.
const { acquireSingleInstanceLock } = require('./single-instance.cjs')
const { readEnvFile, toPort } = require('../lib/envfile.cjs')
const lock = acquireSingleInstanceLock()
if (!lock.acquired) {
  console.log(`[hozor-service] another HozorPlus stack is already running (pid ${lock.ownerPid}) — exiting without starting a second instance`)
  process.exit(0)
}
const releaseLock = lock.release

// v1.12.0 (§3): the port is CONFIGURABLE and lives in the install's .env —
// the SAME resolution order as the console launcher (process.env override →
// .env → default), through the SAME shared module. The Windows Service does
// not inherit the user's shell environment, so .env is the only durable place
// a port chosen in the installer wizard can survive a reboot.
const fileEnv = readEnvFile(path.join(root, '.env'))
const port = String(toPort(process.env.PORT) || toPort(fileEnv.PORT) || 3000)
const rtPort = String(toPort(process.env.RT_PORT) || toPort(fileEnv.RT_PORT) || Number(port) + 3)
if (fileEnv.PORT && !toPort(fileEnv.PORT)) {
  console.error(`[hozor-service] WARNING: PORT="${fileEnv.PORT}" in .env is not a valid port — using ${port}`)
}
const dbPath = path.join(root, 'db', 'custom.db')
const dbUrl = `file:${dbPath.replace(/\\/g, '/')}`

const env = Object.assign({}, process.env, {
  NODE_ENV: 'production',
  PORT: port,
  HOSTNAME: process.env.HOSTNAME || '0.0.0.0',
  DATABASE_URL: dbUrl,
  HOZORPLUS_ROOT: root,
  // §6.3: when running as a service there is NO console window — the web
  // server must never try to open a browser (start-windows.js checks this).
  HOZORPLUS_SERVICE: '1',
  // v1.12.0: the one version the app, backups and restore stamps read (the
  // standalone server cannot read package.json — it is not bundled)
  HOZORPLUS_VERSION: (() => { try { return require(path.join(root, 'package.json')).version } catch { return '?' } })(),
})

const children = []
function tagged(buf, name) {
  for (const line of String(buf).split(/\r?\n/).filter(Boolean)) {
    process.stdout.write(line.startsWith('[') ? line + '\n' : `[${name}] ${line}\n`)
  }
}
function start(args, name) {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', (d) => tagged(d, name))
  child.stderr.on('data', (d) => tagged(d, name))
  children.push(child)
  return child
}

const appVersion = (() => {
  try { return require(path.join(root, 'package.json')).version } catch { return '?' }
})()
console.log(`[hozor-service] HozorPlus service stack v${appVersion} starting (web :${port}, realtime :${rtPort})`)

// the stack: realtime first (the web server's live features tolerate its
// absence briefly, but starting it first is the least surprising order),
// then the web server.
const rt = start([path.join('mini-services', 'realtime', 'index.js')], 'realtime')
const app = start([path.join('.next', 'standalone', 'server.js')], 'web')

// ---------------------------------------------------------------- shutdown (§6.1)
// WinSW stops the service by terminating the process TREE; we also handle
// SIGTERM/SIGINT explicitly for controlled shutdown (scheduler stops, the
// web server closes listeners, children get a graceful kill first).
let exiting = false
function bye(code) {
  if (exiting) return
  exiting = true
  console.log('[hozor-service] controlled shutdown ...')
  for (const child of children) {
    try { child.kill() } catch { /* ignore */ }
  }
  try { releaseLock() } catch { /* ignore */ }
  setTimeout(() => process.exit(code == null ? 0 : code), 1200).unref()
}
process.on('SIGTERM', () => bye(0))
process.on('SIGINT', () => bye(0))
// fix §2: a child dying instantly (port busy, missing file, bad env) is the
// top cause of "installed but never reaches RUNNING" — capture the child's
// LAST stderr lines and print them so the service log shows the real reason.
const lastErr = { realtime: [], web: [] }
function captureErr(name) {
  return (d) => { lastErr[name].push(String(d)); if (lastErr[name].length > 40) lastErr[name].shift() }
}
rt.stderr.on('data', captureErr('realtime'))
app.stderr.on('data', captureErr('web'))
function dumpErr(name, code) {
  const lines = lastErr[name].join('').split(/\r?\n/).filter(Boolean).slice(-12)
  if (lines.length) console.error(`[hozor-service] last ${name} stderr:\n  ${lines.join('\n  ')}`)
}
rt.on('exit', (code) => { console.error(`[hozor-service] realtime exited (${code})`); dumpErr('realtime', code); bye(code || 1) })
app.on('exit', (code) => { console.error(`[hozor-service] web server exited (${code})`); dumpErr('web', code); bye(code == null ? 1 : code) })
// a crash WITHOUT any child event (entry itself throwing) must still hit the
// service log — WinSW keeps stdout/err in the logpath
process.on('uncaughtException', (e) => { console.error('[hozor-service] UNCAUGHT', e && e.stack ? e.stack : e); bye(1) })
process.on('unhandledRejection', (e) => { console.error('[hozor-service] UNHANDLED', e); bye(1) })
process.on('exit', () => { try { releaseLock() } catch { /* ignore */ } })
