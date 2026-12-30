'use strict'
/* =====================================================================
 * HozorPlus v1.12.0 — the SHARED .env reader/writer.
 * =====================================================================
 * ONE implementation for every consumer that must read or change the
 * installation's .env:
 *   * scripts/start-windows.js        (console launcher  → PORT / RT_PORT)
 *   * scripts/service/hozor-service-entry.js (the Windows Service entry)
 *   * scripts/env-set.js              (the installer's generic setter)
 *   * the Next.js server (via the settings API — src/lib/ports.ts)
 *
 * Why a separate module from scripts/env-ensure.js: env-ensure.js is the
 * DATABASE_URL writer with its own CLI contract (positional KEY=VALUE) and is
 * pinned by the structural test suite; the runtime needs a tiny dependency
 * free parser + an ATOMIC multi-key writer. Both live here so they can never
 * drift apart.
 *
 * HARD RULES
 *   * NEVER rewrites or reorders the lines it does not touch — an install's
 *     .env carries secrets the user typed by hand (SMS keys, Ideal API keys,
 *     device passwords). Only the requested key is changed.
 *   * Atomic: write to <file>.tmp then rename — a crash never leaves a
 *     half-written .env (same discipline as env-ensure.js).
 *   * Duplicate keys collapse to ONE line (first position wins).
 *   * A missing file is not an error: readEnvFile() returns {}.
 *
 * Parsing: KEY=VALUE per line, `#`/`;` comments skipped, `export ` prefix
 * tolerated, surrounding quotes stripped, CRLF tolerated. Values are returned
 * RAW (no interpolation) — exactly what the app needs for PORT/RT_PORT.
 */

/** Strip one layer of matching quotes and trailing inline whitespace. */
function unquote(v) {
  let s = v.trim()
  if (s.length >= 2) {
    const a = s[0]
    const b = s[s.length - 1]
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) {
      s = s.slice(1, -1)
      // the closing quote may be followed by an inline comment: "x" # note
      const cut = s.search(/\s+#/)
      if (cut !== -1) s = s.slice(0, cut)
    }
  }
  return s
}

/** KEY=VALUE → { key, value } | null (comments, blanks, junk → null). */
function parseLine(line) {
  let t = String(line).trim()
  if (!t || t.startsWith('#') || t.startsWith(';')) return null
  if (/^export\s+/.test(t)) t = t.replace(/^export\s+/, '')
  const eq = t.indexOf('=')
  if (eq <= 0) return null
  const key = t.slice(0, eq).trim()
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(key)) return null
  return { key, value: unquote(t.slice(eq + 1)) }
}

/** Parse every KEY=VALUE of an env file (missing file → {}). */
function readEnvFile(file) {
  const fs = require('fs')
  const out = {}
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return out // missing/unreadable is NOT an error for a reader
  }
  for (const line of text.split(/\r?\n/)) {
    const kv = parseLine(line)
    // FIRST occurrence wins (a duplicated key keeps its original value)
    if (kv && !(kv.key in out)) out[kv.key] = kv.value
  }
  return out
}

/**
 * Write KEY=VALUE into an env file, preserving every other line verbatim.
 * Returns { file, key, value, previous, changed }.
 */
function setEnvKey(file, key, value) {
  const fs = require('fs')
  const path = require('path')
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(String(key))) {
    throw new Error('invalid env key: ' + key)
  }
  const val = String(value)
  if (/[\r\n]/.test(val)) throw new Error('env value must not contain newlines')
  let lines = []
  try {
    lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
  } catch {
    lines = [] // new file
  }
  const out = []
  let previous = null
  let written = false
  for (const line of lines) {
    const kv = parseLine(line)
    if (kv && kv.key === key) {
      if (!written) {
        previous = kv.value
        out.push(key + '=' + val)
        written = true
      }
      continue // collapse duplicates
    }
    out.push(line)
  }
  if (!written) {
    // append after the last non-empty line, keeping one blank separator
    while (out.length && out[out.length - 1].trim() === '') out.pop()
    if (out.length) out.push('')
    out.push(key + '=' + val)
  }
  const text = out.join('\n').replace(/\n*$/, '\n')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, text, 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* best effort */ }
    throw err
  }
  return { file, key, value: val, previous, changed: previous !== val }
}

/** Remove KEY from an env file (no-op when absent). */
function deleteEnvKey(file, key) {
  const fs = require('fs')
  const path = require('path')
  let lines = []
  try {
    lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
  } catch {
    return { file, key, removed: false, previous: null }
  }
  const out = []
  let previous = null
  for (const line of lines) {
    const kv = parseLine(line)
    if (kv && kv.key === key) {
      if (previous === null) previous = kv.value
      continue
    }
    out.push(line)
  }
  if (previous === null) return { file, key, removed: false, previous: null }
  const tmp = file + '.tmp'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, out.join('\n').replace(/\n*$/, '\n'), 'utf8')
  fs.renameSync(tmp, file)
  return { file, key, removed: true, previous }
}

/**
 * Coerce a port-ish value into a valid TCP port, else null.
 * Used by BOTH launchers (startup) and the API (validation) — one rule.
 */
function toPort(value) {
  const n = Number(String(value == null ? '' : value).trim())
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null
  return n
}

module.exports = { readEnvFile, setEnvKey, deleteEnvKey, parseLine, toPort }
