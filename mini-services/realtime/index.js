#!/usr/bin/env node
/**
 * HozorPlus realtime service — plain-JS twin of index.ts.
 * Runs with plain `node` so the Windows launcher needs no extra tooling.
 *
 *   :3003  socket.io (browser realtime feed, path "/")
 *   :3004  internal HTTP emit endpoint, bound to 127.0.0.1 only —
 *          Next.js API routes POST { event, payload, rooms } here.
 *
 * v1.10.1 (final-audit §6 — security): the service is AUTHENTICATED end to
 * end. Previously io.emit() broadcast every punch (person name, time,
 * direction) and other users' notification bodies to ANY connected socket —
 * an unauthenticated full RBAC bypass — and /emit accepted events from any
 * local process. Now:
 *   * /emit requires `Authorization: Bearer <shared secret>` (the secret lives
 *     in db/.rt-secret, 0600, generated on first boot; both processes run on
 *     the same install root — no secret ever crosses the network).
 *   * A socket receives NOTHING until it presents a SIGNED, short-lived
 *     ticket (HMAC-SHA256 over {uid, exp, rooms}) issued by the app's
 *     /api/realtime/ticket — the app computes the user's REAL permissions and
 *     org scope at issue time and embeds the exact rooms the user may hear:
 *       u:<userId>   per-user events (their own notification bell)
 *       sys          generic system events (device-sync counts only)
 *       awvall       attendance viewers with UNRESTRICTED scope (live punch feed)
 *       p:<personId> attendance viewers whose scope covers exactly that person
 *   * Emits are room-targeted (io.to(room)) — never a global broadcast.
 *     Unauthenticated sockets are disconnected after a short grace window.
 */
const { createServer } = require('http')
const { Server } = require('socket.io')
const { readFileSync, writeFileSync, mkdirSync, existsSync } = require('fs')
const { randomBytes, createHmac, timingSafeEqual } = require('crypto')
const path = require('path')

const PORT = Number(process.env.RT_PORT || 3003)
const EMIT_PORT = Number(process.env.RT_EMIT_PORT || 3004)
const AUTH_GRACE_MS = Number(process.env.RT_AUTH_GRACE_MS || 15000)

/* ---- shared secret (generated once per install; 0600; never on the wire) --- */
function secretFilePath() {
  // v1.12.0: resolve EXACTLY like the Next side (src/lib/paths.ts) so the two
  // processes can never diverge again: RT_SECRET_FILE -> <HOZORPLUS_ROOT>\db
  // -> cwd\db (dev). The launcher/service pass HOZORPLUS_ROOT to every child.
  if (process.env.RT_SECRET_FILE) return process.env.RT_SECRET_FILE
  const root = String(process.env.HOZORPLUS_ROOT || '').trim()
  return path.join(root || process.cwd(), 'db', '.rt-secret')
}
function loadOrCreateSecret() {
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
    // No writable secret file (read-only dev sandbox): a process-local secret.
    // /emit from the app then also fails in that sandbox — realtime degrades to
    // "no events", never to "unauthenticated broadcast".
    console.error(`[realtime] cannot persist secret (${err.message}) — using ephemeral secret`)
    return randomBytes(32).toString('hex')
  }
}
const RT_SECRET = loadOrCreateSecret()

function constantEq(a, b) {
  const ba = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

/* ---- signed ticket verification (payload = base64url(JSON).base64url(HMAC)) -- */
function b64url(buf) { return Buffer.from(buf).toString('base64url') }
function verifyTicket(raw) {
  try {
    const dot = String(raw).lastIndexOf('.')
    if (dot <= 0) return null
    const payload = String(raw).slice(0, dot)
    const sig = String(raw).slice(dot + 1)
    const expect = b64url(createHmac('sha256', RT_SECRET).update(payload).digest())
    if (!constantEq(sig, expect)) return null
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    if (!parsed.uid || !Array.isArray(parsed.rooms)) return null
    if (!parsed.exp || Number(parsed.exp) < Date.now()) return null
    return parsed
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
  // handshake.auth.ticket may carry the ticket on the CONNECT frame too
  const t = socket.handshake && socket.handshake.auth && socket.handshake.auth.ticket
  if (t) {
    const parsed = verifyTicket(t)
    if (parsed) {
      socket.data.rooms = parsed.rooms.filter((r) => typeof r === 'string' && r.length <= 128).slice(0, 600)
      socket.data.uid = parsed.uid
    }
  }
  next()
})

io.on('connection', (socket) => {
  const authTimeout = setTimeout(() => {
    if (!socket.data.uid) socket.disconnect(true)
  }, AUTH_GRACE_MS)

  socket.on('auth', (msg) => {
    const parsed = verifyTicket(msg && msg.ticket)
    if (!parsed) {
      socket.emit('rt-auth-failed', { ok: false })
      return
    }
    socket.data.uid = parsed.uid
    socket.data.rooms = parsed.rooms.filter((r) => typeof r === 'string' && r.length <= 128).slice(0, 600)
    for (const room of socket.data.rooms) socket.join(room)
    clearTimeout(authTimeout)
    socket.emit('rt-auth-ok', { ok: true, rooms: socket.data.rooms.length })
  })

  socket.on('disconnect', () => clearTimeout(authTimeout))
})

/** Deliver an event to the requested rooms ONLY (never a global broadcast). */
function emitToRooms(rooms, event, payload) {
  const targets = Array.isArray(rooms) ? rooms.filter((r) => typeof r === 'string' && r.length <= 128) : []
  if (!targets.length) return // no eligible listener — the event dies here (safe default)
  for (const room of targets) io.to(room).emit('rt', { event, payload, ts: Date.now() })
}

const emitServer = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/emit') {
    // v1.10.1: the internal endpoint is authenticated with the shared secret
    const auth = String(req.headers.authorization || '')
    if (!constantEq(auth.replace(/^Bearer\s+/i, ''), RT_SECRET)) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
      return
    }
    let body = ''
    req.on('data', (chunk) => (body += chunk))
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
    res.end(JSON.stringify({ ok: true, clients: io.engine.clientsCount, authenticated: authedCount() }))
    return
  }
  res.writeHead(404)
  res.end('not found')
})

function authedCount() {
  let n = 0
  for (const [, s] of io.sockets.sockets) if (s.data && s.data.uid) n++
  return n
}

emitServer.listen(EMIT_PORT, '127.0.0.1', () => {
  console.log(`[realtime] emit endpoint on 127.0.0.1:${EMIT_PORT} (authenticated)`)
})

io.listen(PORT)
console.log(`[realtime] socket.io listening on :${PORT} (tickets required — no anonymous listeners)`)
