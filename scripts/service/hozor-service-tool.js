#!/usr/bin/env node
/**
 * HozorPlus v1.10.3 (§6) — the Windows service MANAGEMENT tool.
 * =====================================================================
 * Runs ELEVATED (installer / a manager with admin rights) and manages the
 * real Windows service:
 *
 *   node scripts/service/hozor-service-tool.js install   <root>  — register + start
 *   node scripts/service/hozor-service-tool.js uninstall <root>  — stop + remove
 *   node scripts/service/hozor-service-tool.js status            — query state
 *   node scripts/service/hozor-service-tool.js start|stop|restart — control
 *
 * The service itself is registered via node-windows (WinSW wrapper):
 *   - name: HozorPlus (shows in services.msc / Programs and Features)
 *   - startup: AUTO_START (starts at boot, no login needed — §6.1)
 *   - account: LocalSystem by default (the minimum viable service account
 *     that can read the install dir + write logs; §6.3)
 *   - recovery: WinSW restarts the wrapper; the wrapper restarts the stack
 *     with backoff on crash (§6.3) — configured via the XML node-windows
 *     emits (stoptimeout + restart on failure).
 *   - logs: <root>\logs\service\*.log (reviewable — §6.3)
 *
 * Non-Windows / non-admin → clear errors, exit non-zero (never silent).
 */
const path = require('path')
const fs = require('fs')

const SERVICE_NAME = 'HozorPlus'
// v1.10.3 fix (§2, verified on a real Windows runner): WinSW registers the
// service in SCM under the <name> element = 'HozorPlus' (the install
// eventlog shows "Service Name: HozorPlus", binary
// scripts\service\daemon\hozorplus.exe). node-windows' INTERNAL
// svc.start() is still broken — it runs NET START "HozorPlus.exe" (the
// <id>), which does NOT match the registered name, so the service never
// actually starts after install. Every control path here uses the REAL
// SCM name via sc.exe / NET START explicitly.
// VERIFIED on the real runner via `sc.exe getkeyname HozorPlus`:
// Name = hozorplus.exe — the SCM KEY is the XML <id> ('<name>.exe'), while
// 'HozorPlus' is the DISPLAY name (Get-Service matches it; raw sc.exe does
// NOT). The diagnostics' direct `sc start hozorplus.exe` reached RUNNING,
// proving both the key and the service itself are correct.
const SERVICE_KEY = SERVICE_NAME.replace(/[^\w]/g, '').toLowerCase() + '.exe'

function fail(msg) {
  console.error(`[hozor-service] ERROR: ${msg}`)
  process.exit(1)
}

function main() {
  const [cmd, rootArg] = process.argv.slice(2)
  if (!['install', 'uninstall', 'status', 'start', 'stop', 'restart', 'enable-autostart', 'disable-autostart'].includes(cmd)) {
    console.log('usage: hozor-service-tool.js <install|uninstall|status|start|stop|restart|enable-autostart|disable-autostart> [installRoot]')
    process.exit(1)
  }
  if (process.platform !== 'win32') {
    // status must work cross-platform for TESTS (the suite proves the tool's
    // logic on Linux with a stub); real service ops refuse clearly.
    if (cmd === 'status') {
      console.log(JSON.stringify({ ok: false, platform: process.platform, state: 'UNSUPPORTED_PLATFORM', message: 'Windows Service فقط روی ویندوز قابل مدیریت است' }))
      return
    }
    fail(`Windows Service operations require Windows (current: ${process.platform})`)
  }

  const { Service } = require('node-windows')
  const root = path.resolve(rootArg || process.cwd())
  const logDir = path.join(root, 'logs', 'service')
  fs.mkdirSync(logDir, { recursive: true })

  const svc = new Service({
    name: SERVICE_NAME,
    description: 'HozorPlus — سامانهٔ مدیریت حضور و غیاب (وب + دریافت تردد + زمان‌بند)',
    script: path.join(root, 'scripts', 'service', 'hozor-service-entry.js'),
    // §6.1: start at boot, no login; §6.3: controlled stop window
    startmode: 'auto',
    stoptimeout: '30',
    logpath: logDir,
    // logs rotate by size so a long-running service never fills the disk
    logging: { mode: 'roll-by-size', sizeThreshold: 5 * 1024 * 1024, keepFiles: 5 },
    env: {
      name: 'HOZORPLUS_ROOT',
      value: root,
    },
    workingdirectory: root,
  })

  const done = (msg) => { console.log(`[hozor-service] ${msg}`); process.exit(0) }

  // v1.10.3 fix (TWO layers, both proven on the runner):
  //   1. THE regex bug: the sc.exe query line is
  //        'STATE              : 4  RUNNING'
  //      — ONE colon between the numeric state and the name, not two. The
  //      old two-colon regex NEVER matched — every status read returned
  //      UNKNOWN while the service was verifiably RUNNING. This alone was
  //      the whole 'UNKNOWN' mystery; the encoding layer below is kept only
  //      as hardening.
  //   2. Encoding hardening: sc.exe may pipe UTF-16LE (NUL between chars)
  //      when the parent is not a console. Decode BOTH ways and keep the
  //      readable one, so parsing works under either encoding.
  // NOTE: defined BEFORE the cmd branches — the install/uninstall branches
  // return early, and their ASYNC callbacks would otherwise hit an
  // uninitialized (TDZ) binding below.
  const scDecode = (buf) => {
    const utf16 = buf.toString('utf16le').replace(/\u0000/g, '')
    if (/STATE|START_TYPE|SERVICE_NAME|1060|FAILED/.test(utf16)) return utf16
    const utf8 = buf.toString('utf8').replace(/\u0000/g, '')
    if (/STATE|START_TYPE|SERVICE_NAME|1060|FAILED/.test(utf8)) return utf8
    return utf16
  }

  if (cmd === 'install') {
    if (!fs.existsSync(path.join(root, '.next', 'standalone', 'server.js'))) {
      fail('the app is not built yet (.next/standalone/server.js missing) — run the installer/build first')
    }
    svc.on('install', () => {
      // node-windows' own start() is broken for this registration (NET START
      // "<id>.exe" ≠ the registered name) — start via sc.exe with the REAL
      // SCM name, then WAIT for RUNNING (the wrapper needs a few seconds to
      // spawn the stack). Never report success on a service that never ran.
      const { execFileSync } = require('child_process')
      const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
      // node-windows fires 'install' after a fixed sleep(2) — the async WinSW
      // registration may STILL be in flight (observed on the runner: sc start
      // got 1060 three seconds BEFORE the install eventlog entry). Poll SCM
      // for the service to actually exist before touching it.
      const scOut = (args) => scDecode(execFileSync('sc.exe', args, { windowsHide: true }))
      let registered = false
      for (let i = 0; i < 15; i++) {
        sleepSync(2000)
        try {
          scOut(['query', SERVICE_KEY])
          registered = true
          break
        } catch { /* not registered yet */ }
      }
      if (!registered) {
        fail('service did not appear in SCM within 30s of install (async WinSW registration)')
      }
      try {
        scOut(['start', SERVICE_KEY])
      } catch (e) {
        // "already running" is fine; anything else is fatal
        const out = String((e.stdout || '') + (e.stderr || '') + (e.message || ''))
        if (!/1062|already|running/i.test(out)) {
          fail(`sc start after install failed: ${out.trim().split('\n')[0]}`)
        }
      }
      // wait for RUNNING (up to 120s — the stack boots node, realtime, web;
      // the observed boot is fast but SCM's START_PENDING can outlast 60s on a
      // cold runner). Log each poll so a failure always shows WHY.
      let state = 'UNKNOWN'
      let lastQueryErr = ''
      for (let i = 0; i < 60; i++) {
        sleepSync(2000)
        try {
          const q = scOut(['query', SERVICE_KEY])
          const m = /STATE\s*:\s*\d+\s+([A-Z_]+)/.exec(q)
          if (m) state = m[1]
          lastQueryErr = ''
        } catch (e) {
          lastQueryErr = String((e.stdout || '') + (e.stderr || '') + (e.message || '')).trim().split('\n')[0]
        }
        if (state === 'RUNNING') break
      }
      if (state !== 'RUNNING') {
        // dump the stack's own log — it boots fast, so if SCM still disagrees
        // the reason is in here (or in the last sc query error)
        try {
          const logDir = path.join(root, 'logs', 'service')
          const files = fs.readdirSync(logDir).filter((f) => f.endsWith('.log'))
          for (const f of files) {
            const tail = fs.readFileSync(path.join(logDir, f), 'utf8').split(/\r?\n/).slice(-15).join('\n')
            console.log(`--- ${f} (tail) ---\n${tail}`)
          }
        } catch { /* no logs — the stack never even started writing */ }
        fail(`service installed but never reached RUNNING (state=${state}${lastQueryErr ? `, last sc error: ${lastQueryErr}` : ''})`)
      }
      done(`service installed, started and RUNNING (${SERVICE_NAME})`)
    })
    svc.on('alreadyinstalled', () => fail('the service is already installed — uninstall first (or use restart)'))
    svc.on('error', (e) => fail(`service install failed: ${e && e.message ? e.message : e}`))
    svc.install()
    return
  }

  if (cmd === 'uninstall') {
    svc.on('uninstall', () => done('service stopped and removed'))
    svc.on('alreadyuninstalled', () => done('service was not installed (nothing to do)'))
    svc.on('error', (e) => fail(`service uninstall failed: ${e && e.message ? e.message : e}`))
    svc.uninstall()
    return
  }

  // status/start/stop/restart go through sc.exe directly (no WinSW event
  // dance needed) — deterministic output for the UI/API to parse.
  const { execFileSync } = require('child_process')
  const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  const q = (args) => scDecode(execFileSync('sc.exe', args, { windowsHide: true }))
  const stateOf = () => {
    const out = q(['query', SERVICE_KEY])
    const m = /STATE\s*:\s*\d+\s+([A-Z_]+)/.exec(out)
    return m ? m[1] : 'UNKNOWN'
  }
  if (cmd === 'status') {
    let state = 'NOT_INSTALLED'
    let startType = null
    try {
      state = stateOf()
      const qc = q(['qc', SERVICE_KEY])
      const m = /START_TYPE\s+:\s+\d+\s+([A-Z_]+)/.exec(qc)
      startType = m ? m[1] : null // AUTO_START | DEMAND_START | DISABLED
    } catch { state = 'NOT_INSTALLED' }
    console.log(JSON.stringify({ ok: true, name: SERVICE_NAME, state, startType }))
    return
  }
  if (cmd === 'enable-autostart' || cmd === 'disable-autostart') {
    // STARTUP TYPE only — this NEVER stops a running service (the mission
    // rule: pausing the service must not be confused with disabling autostart)
    try {
      q(['config', SERVICE_KEY, 'start=', cmd === 'enable-autostart' ? 'auto' : 'demand'])
      const qc = q(['qc', SERVICE_KEY])
      const m = /START_TYPE\s+:\s+\d+\s+([A-Z_]+)/.exec(qc)
      done(`${cmd} done — startup type: ${m ? m[1] : 'UNKNOWN'}`)
    } catch (e) {
      fail(`${cmd} failed: ${e && e.message ? e.message : e}`)
    }
    return
  }
  try {
    if (cmd === 'start') q(['start', SERVICE_KEY])
    if (cmd === 'stop') q(['stop', SERVICE_KEY])
    if (cmd === 'restart') { try { q(['stop', SERVICE_KEY]) } catch { /* not running */ }; sleepSync(1500); q(['start', SERVICE_KEY]) }
    let state = 'UNKNOWN'
    for (let i = 0; i < 15; i++) {
      state = stateOf()
      const stable = (cmd === 'stop' && state === 'STOPPED') || ((cmd === 'start' || cmd === 'restart') && state === 'RUNNING')
      if (stable) break
      sleepSync(800) // sc transitions asynchronously — poll until settled
    }
    done(`${cmd} done — state: ${stateOf()}`)
  } catch (e) {
    fail(`${cmd} failed: ${e && e.message ? e.message : e}`)
  }
}

main()
