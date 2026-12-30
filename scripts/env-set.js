#!/usr/bin/env node
/**
 * HozorPlus v1.12.0 — generic .env KEY=VALUE setter (installer / settings).
 * =====================================================================
 * Usage:  node scripts/env-set.js KEY=VALUE [KEY=VALUE ...] [--env <path>]
 *         node scripts/env-set.js --get KEY [KEY ...] [--env <path>]
 * Exit:   0 ok / 2 usage / 1 io error
 *
 * Writes each key with scripts/lib/envfile.cjs (ATOMIC, every OTHER line
 * preserved verbatim, duplicates collapsed). Used by BOTH installers
 * (INSTALL.bat and the offline chain) to persist the port the user chose in
 * the wizard, and by the settings API — which calls this script as a child
 * process instead of importing the CJS module, so the Next.js standalone
 * bundle never has to trace a file that lives outside src/.
 *
 * --get prints `KEY=value` per requested key (a missing key prints an empty
 * value). Values of keys that were NOT requested are never printed — an
 * install's .env carries secrets.
 */
'use strict'
const path = require('path')
const { setEnvKey, readEnvFile } = require('./lib/envfile.cjs')

const root = path.resolve(__dirname, '..')
const argv = process.argv.slice(2)
const envIdx = argv.indexOf('--env')
const envPath = envIdx !== -1 && argv[envIdx + 1] ? path.resolve(argv[envIdx + 1]) : path.join(root, '.env')
const rest = argv.filter((a, i) => a !== '--env' && !(envIdx !== -1 && i === envIdx + 1))

if (rest[0] === '--get') {
  const keys = rest.slice(1).filter(Boolean)
  if (!keys.length) {
    console.error('usage: node scripts/env-set.js --get KEY [KEY ...] [--env <path>]')
    process.exit(2)
  }
  const env = readEnvFile(envPath)
  for (const k of keys) console.log(`${k}=${env[k] === undefined ? '' : env[k]}`)
  process.exit(0)
}

const pairs = rest.filter((a) => /^[A-Za-z_][A-Za-z0-9_.]*=/.test(a))

if (!pairs.length) {
  console.error('usage: node scripts/env-set.js KEY=VALUE [KEY=VALUE ...] [--env <path>]')
  process.exit(2)
}

try {
  for (const pair of pairs) {
    const eq = pair.indexOf('=')
    const r = setEnvKey(envPath, pair.slice(0, eq), pair.slice(eq + 1))
    console.log(`[env-set] ${r.key}=${r.value} (was: ${r.previous === null ? '<unset>' : r.previous})${r.changed ? '' : ' [unchanged]'}`)
  }
  console.log(`[env-set] written: ${envPath}`)
} catch (e) {
  console.error('[env-set] ERROR:', e.message)
  process.exit(1)
}
