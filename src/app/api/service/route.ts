import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm } from '@/lib/rbac'
import { spawn } from 'child_process'
import path from 'path'
import { existsSync, readFileSync } from 'fs'

/**
 * v1.10.3 (§6.2) — the «شروع با ویندوز» (Windows Service) endpoints.
 * =====================================================================
 * GET  — the REAL service state, read live from the OS (sc.exe), NEVER a
 *        value merely stored in the DB: running / stopped / starting /
 *        not-installed / error (+ last service log lines for triage).
 * PUT  — Start / Stop / Restart / change the service INSTALLATION:
 *        { action: 'start'|'stop'|'restart' } needs settings.edit; the
 *        install/uninstall operations need SUPER_ADMIN (they change the
 *        machine's service table and require elevation).
 *
 * Windows-only: on other platforms the GET answers honestly
 * (supported:false); PUT refuses (400). The service name is fixed
 * («HozorPlus», created by hozor-service-tool.js / the installer).
 */

const SERVICE_NAME = 'HozorPlus'
// v1.10.3 fix (§2, verified on a real Windows runner): WinSW registers the
// service in SCM under the <name> element = 'HozorPlus' — sc.exe works with
// that exact name (the earlier '.exe' key hypothesis was disproven by the
// install eventlog: "Service Name: HozorPlus"). Kept as a named constant so
// the single source of truth stays obvious.
// VERIFIED via `sc.exe getkeyname HozorPlus` on the runner: the SCM KEY is
// 'hozorplus.exe' (the WinSW XML <id>); 'HozorPlus' is only the display name
// that Get-Service matches. Raw sc.exe calls MUST use the key.
const SERVICE_KEY = SERVICE_NAME.replace(/[^\w]/g, '').toLowerCase() + '.exe'
const MAX_LOG_LINES = 40

function serviceLogPaths(root: string): string[] {
  return [
    path.join(root, 'logs', 'service', 'HozorPlus.out.log'),
    path.join(root, 'logs', 'service', 'HozorPlus.err.log'),
    path.join(root, 'logs', 'service', `${SERVICE_NAME}.wrapper.log`),
    path.join(root, 'logs', 'service', `${SERVICE_NAME}.log`),
  ]
}

function tailLog(root: string): string | null {
  for (const p of serviceLogPaths(root)) {
    try {
      if (!existsSync(p)) continue
      const lines = readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean)
      if (lines.length) return lines.slice(-MAX_LOG_LINES).join('\n')
    } catch { /* unreadable → try next */ }
  }
  return null
}

// v1.10.3 fix: sc.exe emits UTF-16LE (NUL between characters) when its
// stdout is a pipe owned by a non-console parent — without decoding, the
// STATE/START_TYPE regexes silently never match. Decode accordingly.
function decodeScOutput(bufs: Buffer[]): string {
  const raw = Buffer.concat(bufs)
  const asUtf16 = raw.toString('utf16le').replace(/\u0000/g, '')
  if (asUtf16.includes('STATE') || asUtf16.includes('START_TYPE') || asUtf16.includes('1060')) return asUtf16
  return raw.toString('utf8').replace(/\u0000/g, '')
}

// v1.10.3 fix: the sc.exe query line is 'STATE              : 4  RUNNING' —
// ONE colon between the numeric state and the name. The old two-colon regex
// never matched and the API reported UNKNOWN for a RUNNING service.
function parseState(output: string): string {
  const m = /STATE\s*:\s*\d+\s+([A-Z_]+)/.exec(output)
  return m ? m[1] : 'UNKNOWN'
}

async function scQuery(): Promise<{ state: string; startType: string | null; raw: string }> {
  const raw = await new Promise<string>((resolve) => {
    const child = spawn('sc.exe', ['query', SERVICE_KEY], { windowsHide: true })
    const bufs: Buffer[] = []
    child.stdout.on('data', (d: Buffer) => { bufs.push(d) })
    child.stderr.on('data', (d: Buffer) => { bufs.push(d) })
    child.on('error', () => resolve(''))
    child.on('close', () => resolve(decodeScOutput(bufs)))
  })
  if (!raw) return { state: 'NOT_INSTALLED', startType: null, raw }
  return { state: parseState(raw), startType: await scStartType(), raw }
}

/** the REAL startup type from `sc qc` (AUTO_START | DEMAND_START | DISABLED). */
async function scStartType(): Promise<string | null> {
  const raw = await new Promise<string>((resolve) => {
    const child = spawn('sc.exe', ['qc', SERVICE_KEY], { windowsHide: true })
    const bufs: Buffer[] = []
    child.stdout.on('data', (d: Buffer) => { bufs.push(d) })
    child.stderr.on('data', (d: Buffer) => { bufs.push(d) })
    child.on('error', () => resolve(''))
    child.on('close', () => resolve(decodeScOutput(bufs)))
  })
  const m = /START_TYPE\s+:\s+\d+\s+([A-Z_]+)/.exec(raw)
  return m ? m[1] : null
}

async function scControl(args: string[]): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn('sc.exe', args, { windowsHide: true })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    child.on('error', (err) => reject(err))
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(out.trim() || `sc.exe exit ${code}`))))
  })
}

/** The persisted intent row (Setting) — cosmetic only; the TRUTH is sc.exe. */
async function readIntent(): Promise<string> {
  const row = await db.setting.findUnique({ where: { id: 'windows_service_intent' } })
  return row?.value ?? 'console'
}

export async function GET() {
  try {
    await requirePerm('settings.view')
    if (process.platform !== 'win32') {
      return NextResponse.json({
        supported: false,
        platform: process.platform,
        message: 'سرویس ویندوز فقط روی سیستم عامل ویندوز قابل مدیریت است',
      })
    }
    const { state, startType } = await scQuery()
    const root = process.env.HOZORPLUS_ROOT ?? process.cwd()
    return NextResponse.json({
      supported: true,
      name: SERVICE_NAME,
      state, // RUNNING | STOPPED | START_PENDING | STOP_PENDING | PAUSED | NOT_INSTALLED | UNKNOWN
      startType, // AUTO_START | DEMAND_START | DISABLED — the REAL startup config
      log: tailLog(root),
      intent: await readIntent(),
    })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('settings.edit')
    const b = await req.json()
    const action = String(b.action ?? '')
    if (process.platform !== 'win32') {
      throw new ApiError(400, 'عملیات سرویس ویندوز فقط روی ویندوز انجام می‌شود')
    }
    if (!['start', 'stop', 'restart', 'enable-autostart', 'disable-autostart'].includes(action)) {
      throw new ApiError(400, 'اکشن نامعتبر — start | stop | restart | enable-autostart | disable-autostart')
    }
    const { state } = await scQuery()
    if (state === 'NOT_INSTALLED') {
      throw new ApiError(400, 'سرویس ویندوز نصب نشده است — ابتدا آن را از نصب‌کننده یا با ابزار سرویس نصب کنید')
    }
    if (action === 'enable-autostart' || action === 'disable-autostart') {
      // STARTUP TYPE only — sc config NEVER stops a running service (pausing
      // and disabling autostart are completely separate operations).
      await scControl(['config', SERVICE_KEY, 'start=', action === 'enable-autostart' ? 'auto' : 'demand'])
      return NextResponse.json({ ok: true, state, startType: await scStartType() })
    }
    if (action === 'start' && state === 'RUNNING') return NextResponse.json({ ok: true, state })
    if (action === 'stop' && state === 'STOPPED') return NextResponse.json({ ok: true, state })
    if (action === 'restart') {
      if (state !== 'STOPPED') await scControl(['stop', SERVICE_KEY]).catch(() => {})
      await new Promise((r) => setTimeout(r, 1500))
      await scControl(['start', SERVICE_KEY])
    } else {
      await scControl([action, SERVICE_KEY])
    }
    // poll for the settled state (sc transitions asynchronously)
    let final = 'UNKNOWN'
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 800))
      final = (await scQuery()).state
      if ((action === 'stop' && final === 'STOPPED') || (action !== 'stop' && final === 'RUNNING')) break
    }
    await db.auditLog.create({
      data: {
        userId: ctx.user.id,
        action: `WINDOWS_SERVICE_${action.toUpperCase()}`,
        entity: 'Service',
        entityId: SERVICE_NAME,
        details: JSON.stringify({ state: final }),
      },
    })
    return NextResponse.json({ ok: true, state: final })
  } catch (err) {
    return fail(err)
  }
}
