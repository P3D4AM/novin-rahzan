#!/usr/bin/env node
/**
 * HozorPlus — Windows / standalone launcher.
 * Starts, inside a single console:
 *   1. the realtime service  (socket.io on :3003, internal emit endpoint on 127.0.0.1:3004)
 *   2. the Next.js production web server (standalone build, :3000)
 * then opens the default browser. Closing this window (or Ctrl+C) stops both.
 *
 * v1.9.3 (§1.1): the DATABASE_URL is built by the SHARED module
 * scripts/lib/dburl.cjs — the exact same code the INSTALLER uses
 * (scripts/dburl-from-path.mjs). The old local builder percent-encoded
 * spaces (`%20`) while the installer wrote a RAW URL into .env, so an
 * install under e.g. C:\Ho!zor Plus\Installer (E2e) succeeded but the
 * LAUNCHER opened/created a DIFFERENT database (Prisma does not decode
 * file: URLs — proven in the v1.9.2 hotfix). Installer and launcher can
 * no longer diverge: one module, one rule (raw path, no encoding).
 */
const { spawn } = require('child_process')
const path = require('path')
const { dbUrlFromPath, nonAsciiPathError } = require('./lib/dburl.cjs')
const { readEnvFile, toPort } = require('./lib/envfile.cjs')

const root = path.resolve(__dirname, '..')
// v1.12.0 (§3): the web port is CONFIGURABLE — it comes from the install's
// .env (written by the installer wizard or Settings → Network) unless this
// process was started with an explicit PORT override. One shared rule for the
// console launcher, the service entry and the settings API (lib/envfile.cjs
// toPort), so a port the wizard accepted can never be rejected at boot.
const fileEnv = readEnvFile(path.join(root, '.env'))
const port = String(toPort(process.env.PORT) || toPort(fileEnv.PORT) || 3000)
// the realtime service follows the web port (3000 → 3003, 8080 → 8083) so two
// installs on different ports never fight over the same socket; RT_PORT in
// .env still overrides it explicitly.
const rtPort = String(toPort(process.env.RT_PORT) || toPort(fileEnv.RT_PORT) || Number(port) + 3)
if (fileEnv.PORT && !toPort(fileEnv.PORT)) {
  console.error(`[hozor] WARNING: PORT="${fileEnv.PORT}" in .env is not a valid port — using ${port}`)
}
const dbPath = path.join(root, 'db', 'custom.db')
const asciiErr = nonAsciiPathError(root)
if (asciiErr) {
  // refuse loudly BEFORE spawning anything — a non-ASCII root would corrupt
  // somewhere mid-boot (same rule the installer enforces at stage 1b).
  console.error(`[hozor] ${asciiErr}`)
  console.error(`[hozor] current folder: ${root}`)
  process.exit(1)
}
const dbUrl = dbUrlFromPath(dbPath)

const env = Object.assign({}, process.env, {
  NODE_ENV: 'production',
  PORT: port,
  HOSTNAME: process.env.HOSTNAME || '0.0.0.0',
  DATABASE_URL: dbUrl,
  // v1.5.0: explicit install root for the bridge supervisor — the standalone
  // server chdirs into .next/standalone, the SDK bridge lives at the root
  HOZORPLUS_ROOT: root,
  // v1.12.0: the one version the app, backups and restore stamps read (the
  // standalone server cannot read package.json — it is not bundled)
  HOZORPLUS_VERSION: (() => { try { return require(path.join(root, 'package.json')).version } catch { return '?' } })(),
})

// v1.10.3 fix (§4): single instance via the SHARED ATOMIC lock — the console
// launcher now ACQUIRES the lock (it previously only checked it, so a console
// start could run a second stack beside the service). One policy for both
// modes (scripts/service/single-instance.cjs): first starter owns it; a live
// holder (service OR another console) → this launcher only opens the browser;
// a stale lock (dead holder) is atomically taken over, never honored.
const { acquireSingleInstanceLock } = require('./service/single-instance.cjs')
const lock = acquireSingleInstanceLock()
if (!lock.acquired) {
  console.log('==========================================================')
  console.log('  HozorPlus is ALREADY RUNNING (pid ' + lock.ownerPid + ').')
  console.log('  Opening the web UI — to stop or restart the app use')
  console.log('  STOP.bat / the service controls in Settings.')
  console.log('==========================================================')
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', `http://localhost:${port}`], { detached: true, stdio: 'ignore' }).unref()
  } else {
    console.log(`[hozor] open http://localhost:${port} in your browser`)
  }
  process.exit(0)
}
const releaseLock = lock.release

const children = []

function tagged(buf, name) {
  const lines = String(buf).split(/\r?\n/).filter(Boolean)
  for (const line of lines) {
    // keep lines that are already tagged by the child service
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

// v1.8.0-dev (Phase 1): the runtime banner prints the REAL version from
// package.json — same single source of truth as INSTALL.bat, no drift.
const appVersion = (() => {
  try { return require(path.join(root, 'package.json')).version } catch { return '?' }
})()

console.log('==========================================================')
console.log(`  HozorPlus | حضور+  —  production server  v${appVersion}`)
console.log('----------------------------------------------------------')
console.log(`  Web UI    : http://localhost:${port}`)
console.log(`  Realtime  : socket.io on port ${rtPort}`)
console.log('  Database  : ' + dbUrl)
console.log('  Keep this window OPEN — closing it stops the app.')
console.log('==========================================================')

const rt = start([path.join('mini-services', 'realtime', 'index.js')], 'realtime')
const app = start([path.join('.next', 'standalone', 'server.js')], 'web')

// open the browser once the server has had time to boot
const timer = setTimeout(() => {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', `http://localhost:${port}`], {
        detached: true,
        stdio: 'ignore',
      }).unref()
    } else {
      console.log(`[hozor] open http://localhost:${port} in your browser`)
    }
  } catch {
    /* ignore */
  }
}, 5000)
if (typeof timer.unref === 'function') timer.unref()

let exiting = false
function bye(code) {
  if (exiting) return
  exiting = true
  console.log('\n[hozor] shutting down ...')
  for (const child of children) {
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }
  try { releaseLock() } catch { /* best effort */ }
  setTimeout(() => process.exit(code == null ? 0 : code), 500).unref()
}

process.on('SIGINT', () => bye(0))
process.on('SIGTERM', () => bye(0))
rt.on('exit', (code) => {
  console.error(`[hozor] realtime service exited (${code})`)
  bye(code || 1)
})
app.on('exit', (code) => {
  console.error(`[hozor] web server exited (${code})`)
  bye(code == null ? 1 : code)
})
