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
const fs = require('fs')
const os = require('os')

const root = path.resolve(__dirname, '..', '..')
const lockPath = path.join(os.tmpdir(), 'hozorplus-service.lock')

// ---------------------------------------------------------------- single instance
// §6.1: never run a second stack. The lock holds the PID of the running
// stack owner (service OR console); a live entry → exit 0 with a clear log
// line (the service wrapper will NOT restart-loop on this exit code).
function readLock() {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim()
    const pid = Number(raw)
    if (!Number.isInteger(pid) || pid <= 0) return null
    // liveness: signal 0 — works on Windows for own-user processes
    try { process.kill(pid, 0); return pid } catch { return null }
  } catch { return null }
}
const holder = readLock()
if (holder) {
  console.log(`[hozor-service] another HozorPlus stack is already running (pid ${holder}) — exiting without starting a second instance`)
  process.exit(0)
}
fs.writeFileSync(lockPath, String(process.pid))

const port = process.env.PORT || '3000'
const rtPort = process.env.RT_PORT || '3003'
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
  try { fs.unlinkSync(lockPath) } catch { /* ignore */ }
  setTimeout(() => process.exit(code == null ? 0 : code), 1200).unref()
}
process.on('SIGTERM', () => bye(0))
process.on('SIGINT', () => bye(0))
rt.on('exit', (code) => { console.error(`[hozor-service] realtime exited (${code})`); bye(code || 1) })
app.on('exit', (code) => { console.error(`[hozor-service] web server exited (${code})`); bye(code == null ? 1 : code) })
process.on('exit', () => { try { fs.unlinkSync(lockPath) } catch { /* ignore */ } })
