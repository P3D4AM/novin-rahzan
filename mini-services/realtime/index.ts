/**
 * HozorPlus realtime service — TypeScript twin of index.js (dev: `bun --hot`).
 * v1.10.1 (final-audit §6 — security): identical contract to index.js:
 * authenticated /emit (shared secret in db/.rt-secret) + signed-ticket
 * room-scoped socket delivery. See the long header comment in index.js.
 */
import { createServer } from 'http'
import { Server } from 'socket.io'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { randomBytes, createHmac, timingSafeEqual } from 'crypto'
import path from 'path'

const PORT = Number(process.env.RT_PORT || 3003)
const EMIT_PORT = Number(process.env.RT_EMIT_PORT || 3004)
const AUTH_GRACE_MS = Number(process.env.RT_AUTH_GRACE_MS || 15000)

function secretFilePath(): string {
  return process.env.RT_SECRET_FILE || path.join(process.cwd(), 'db', '.rt-secret')
}
function loadOrCreateSecret(): string {
  if (process.env.RT_SECRET && process.env.RT_SECRET.length >= 32) return process.env.RT_SECRET
  const file = secretFilePath()
  try {
    if (existsSync(file)) {
      const s = readFileSync(file, 'utf8').trim()
      if (s.length >= 32) return s
    }
    const fresh = randomBytes(32).toString('hex')
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, fresh + '\n', { mode: 0o600 })
    return fresh
  } catch (err) {
    console.error(`[realtime] cannot persist secret (${err instanceof Error ? err.message : err}) — using ephemeral secret`)
    return randomBytes(32).toString('hex')
  }
}
const RT_SECRET = loadOrCreateSecret()

function constantEq(a: string, b: string): boolean {
  const ba = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}
const b64url = (buf: Buffer) => Buffer.from(buf).toString('base64url')
interface TicketClaims { uid: string; exp: number; rooms: string[] }
function verifyTicket(raw: unknown): TicketClaims | null {
  try {
    const s = String(raw)
    const dot = s.lastIndexOf('.')
    if (dot <= 0) return null
    const payload = s.slice(0, dot)
    const sig = s.slice(dot + 1)
    const expect = b64url(createHmac('sha256', RT_SECRET).update(payload).digest())
    if (!constantEq(sig, expect)) return null
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<TicketClaims>
    if (!parsed?.uid || !Array.isArray(parsed.rooms)) return null
    if (!parsed.exp || Number(parsed.exp) < Date.now()) return null
    return parsed as TicketClaims
  } catch {
    return null
  }
}

const io = new Server(createServer(), {
  path: '/',
  cors: { origin: '*', methods: ['GET', 'POST'] },
  pingTimeout: 60000,
  pingInterval: 25000,
})

io.use((socket, next) => {
  const t = socket.handshake?.auth?.ticket
  if (typeof t === 'string') {
    const parsed = verifyTicket(t)
    if (parsed) {
      socket.data.rooms = parsed.rooms.filter((r: unknown) => typeof r === 'string' && r.length <= 128).slice(0, 600)
      socket.data.uid = parsed.uid
    }
  }
  next()
})

io.on('connection', (socket) => {
  const authTimeout = setTimeout(() => {
    if (!socket.data.uid) socket.disconnect(true)
  }, AUTH_GRACE_MS)
  socket.on('auth', (msg: { ticket?: string }) => {
    const parsed = verifyTicket(msg && msg.ticket)
    if (!parsed) {
      socket.emit('rt-auth-failed', { ok: false })
      return
    }
    socket.data.uid = parsed.uid
    socket.data.rooms = parsed.rooms.filter((r: unknown) => typeof r === 'string' && r.length <= 128).slice(0, 600)
    for (const room of socket.data.rooms) socket.join(room)
    clearTimeout(authTimeout)
    socket.emit('rt-auth-ok', { ok: true, rooms: socket.data.rooms.length })
  })
  socket.on('disconnect', () => clearTimeout(authTimeout))
})

function emitToRooms(rooms: unknown, event: string, payload: unknown): void {
  const targets = Array.isArray(rooms) ? rooms.filter((r: unknown) => typeof r === 'string' && r.length <= 128) : []
  if (!targets.length) return
  for (const room of targets) io.to(room as string).emit('rt', { event, payload, ts: Date.now() })
}

// internal HTTP endpoint used by Next.js API routes to broadcast events
const emitServer = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/emit') {
    const auth = String(req.headers.authorization || '')
    if (!constantEq(auth.replace(/^Bearer\s+/i, ''), RT_SECRET)) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
      return
    }
    let body = ''
    req.on('data', (chunk: Buffer) => (body += chunk))
    req.on('end', () => {
      try {
        const { event, payload, rooms } = JSON.parse(body)
        if (typeof event !== 'string' || !event) throw new Error('bad event')
        emitToRooms(rooms, event, payload ?? {})
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      } catch {
        res.writeHead(400)
        res.end('bad request')
      }
    })
    return
  }
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, clients: io.engine.clientsCount }))
    return
  }
  res.writeHead(404)
  res.end('not found')
})

emitServer.listen(EMIT_PORT, '127.0.0.1', () => {
  console.log(`[realtime] emit endpoint on 127.0.0.1:${EMIT_PORT} (authenticated)`)
})

io.listen(PORT)
console.log(`[realtime] socket.io listening on :${PORT} (tickets required — no anonymous listeners)`)
