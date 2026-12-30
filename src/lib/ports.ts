/**
 * v1.12.0 — server-side PORT / network helpers (Settings → Network).
 * =====================================================================
 * The effective port of a RUNNING server is always `process.env.PORT`: both
 * launchers (scripts/start-windows.js and the Windows Service entry) resolve
 * process.env → .env → 3000 with scripts/lib/envfile.cjs BEFORE spawning the
 * web server, so this module never has to parse .env just to answer "what
 * port am I on?".
 *
 * The CONFIGURED port (what the next restart will use) is different: it lives
 * in {root}\.env. This module reads/writes it through scripts/env-set.js as a
 * child process — the same code path the installers use — so the Next.js
 * standalone bundle never imports a CJS file from outside src/ (which the
 * output file tracing would have to follow into the install root).
 */
import { spawnSync } from 'child_process'
import net from 'net'
import os from 'os'
import path from 'path'

/** Root of the installation (both launchers set it; dev falls back to cwd). */
export function appRoot(): string {
  return process.env.HOZORPLUS_ROOT ?? process.cwd()
}

export function envFilePath(): string {
  return path.join(appRoot(), '.env')
}

/** Coerce a port-ish value into a valid TCP port, else null (same rule as scripts/lib/envfile.cjs toPort). */
export function toPort(value: unknown): number | null {
  const n = Number(String(value == null ? '' : value).trim())
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null
  return n
}

/** The port THIS server process is listening on (already resolved by the launcher). */
export function runningPort(): number {
  return toPort(process.env.PORT) ?? 3000
}

/** The realtime (socket.io) port of the running stack. */
export function runningRealtimePort(): number {
  return toPort(process.env.RT_PORT) ?? runningPort() + 3
}

/** True when the app runs as the Windows Service (restart is remotely triggerable). */
export function runningAsService(): boolean {
  return process.env.HOZORPLUS_SERVICE === '1'
}

/* ------------------------------------------------------------------ */
/* Configured port (the durable value in .env)                         */
/* ------------------------------------------------------------------ */

/** Run scripts/env-set.js with the BUNDLED runtime (process.execPath — never PATH). */
function envTool(args: string[]): { code: number; out: string } {
  const script = path.join(appRoot(), 'scripts', 'env-set.js')
  const r = spawnSync(process.execPath, [script, ...args, '--env', envFilePath()], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  })
  return { code: r.status ?? 1, out: String((r.stdout || '') + (r.stderr || '')).trim() }
}

/** The port the NEXT start will use (null when .env has no PORT → the default). */
export function configuredPort(): { port: number | null; raw: string; error: string | null } {
  const r = envTool(['--get', 'PORT'])
  if (r.code !== 0) return { port: null, raw: '', error: r.out || `env-set.js exit ${r.code}` }
  const line = r.out.split(/\r?\n/).find((l) => l.startsWith('PORT='))
  const raw = line ? line.slice('PORT='.length) : ''
  return { port: raw ? toPort(raw) : null, raw, error: null }
}

/** Persist PORT (and optionally RT_PORT) into .env. Returns the env-set summary. */
export function writeConfiguredPort(port: number, rtPort?: number | null): { ok: boolean; detail: string } {
  const args = [`PORT=${port}`]
  if (rtPort) args.push(`RT_PORT=${rtPort}`)
  const r = envTool(args)
  return { ok: r.code === 0, detail: r.out }
}

/* ------------------------------------------------------------------ */
/* Is the port free?                                                   */
/* ------------------------------------------------------------------ */

/**
 * Bind-test a TCP port on every interface. Resolves true when something is
 * ALREADY listening (so a port change would fail on restart). The current
 * port of this very process counts as "in use" — callers must compare first.
 */
export function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.unref()
    srv.once('error', () => resolve(true))
    srv.listen({ port, host: '0.0.0.0', exclusive: true }, () => {
      srv.close(() => resolve(false))
    })
  })
}

/* ------------------------------------------------------------------ */
/* LAN addresses (what another machine must type)                      */
/* ------------------------------------------------------------------ */

export interface LanAddress { name: string; address: string }

/** Non-internal IPv4 (and IPv6, flagged) addresses of this machine. */
export function lanAddresses(): LanAddress[] {
  const out: LanAddress[] = []
  const ifaces = os.networkInterfaces()
  for (const [name, list] of Object.entries(ifaces)) {
    for (const it of list ?? []) {
      if (it.internal) continue
      const fam = String(it.family).toLowerCase()
      // IPv6 URLs need brackets and confuse users — keep the UI to IPv4
      if (fam !== 'ipv4' && fam !== '4') continue
      out.push({ name, address: it.address })
    }
  }
  // stable order: the most common first (Ethernet/Wi-Fi), then the rest
  const rank = (n: string) => (/ethernet|wi-?fi|wlan|lan/i.test(n) ? 0 : 1)
  return out.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
}
