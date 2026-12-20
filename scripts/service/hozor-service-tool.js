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
// v1.10.3 fix (§2): node-windows registers the service under the KEY
// '<id>' = name.replace(/[^\w]/g,'').toLowerCase()+'.exe' (the XML <id>);
// 'HozorPlus' is only the DISPLAY name. sc.exe needs the KEY (Get-Service
// matches display names, sc.exe does not — the tool's sc calls returned
// 1060 "service does not exist" against a healthy install).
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

  if (cmd === 'install') {
    if (!fs.existsSync(path.join(root, '.next', 'standalone', 'server.js'))) {
      fail('the app is not built yet (.next/standalone/server.js missing) — run the installer/build first')
    }
    svc.on('install', () => {
      svc.start()
      done(`service installed and started (${SERVICE_NAME})`)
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
  const q = (args) => execFileSync('sc.exe', args, { encoding: 'utf8', windowsHide: true })
  const stateOf = () => {
    const out = q(['query', SERVICE_KEY])
    const m = /STATE\s*:\s*\d+\s*:\s*(\S+)/.exec(out)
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
