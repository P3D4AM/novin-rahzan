/**
 * v1.10.2 CI FIX — shared resolver for PINNED historical Prisma schemas
 * used as migration-baseline fixtures by the test suites.
 * =====================================================================
 * Root cause (ui-browser-e2e workflow run #17, Raw-import suite):
 * `actions/checkout@v4` clones with fetch-depth=1 by default, so NO
 * historical git object exists in CI. Suites that built their baseline
 * schema via `git show <pinned-commit>:prisma/schema.prisma` got an EMPTY
 * file there, `prisma db push` failed with "A datasource block is
 * missing", the seeded tables never existed, and the whole migration chain
 * cascaded to failure — killing the workflow before the browser E2E steps
 * could run.
 *
 * Resolution (the pattern test-attendance-db.ts already proved green in
 * CI): the pinned commit stays the SOURCE OF TRUTH wherever it resolves;
 * a CHECKED-IN byte-identical fixture stands in when it does not (shallow
 * CI clones), so the real upgrade-chain coverage runs in CI instead of
 * being skipped, weakened or faked. Whenever the pin DOES resolve, the
 * fixture is verified byte-identical (drift guard) — it can never silently
 * diverge from the pin, because full clones fail loudly on any mismatch.
 *
 * Fixtures live in scripts/test-fixtures/ and are regenerated with:
 *   git show <ref>:prisma/schema.prisma > scripts/test-fixtures/<file>
 */
import { spawnSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import path from 'path'

export interface PinnedSchema {
  /** the schema text to write to disk and push */
  text: string
  /** human-readable provenance — ALWAYS shown in the check label, never hidden */
  src: string
  /** true = the text came from the pinned commit itself (full clones) */
  fromPin: boolean
  /** when fromPin: byte-identity of the checked-in fixture vs the pin; null when the pin is unavailable */
  fixtureMatchesPin: boolean | null
}

export function resolvePinnedSchema(ROOT: string, ref: string, fixtureName: string): PinnedSchema {
  const pinned = spawnSync('git', ['show', `${ref}:prisma/schema.prisma`], { cwd: ROOT, encoding: 'utf8' })
  const fixturePath = path.join(ROOT, 'scripts', 'test-fixtures', fixtureName)
  const fixtureText = existsSync(fixturePath) ? readFileSync(fixturePath, 'utf-8') : ''
  const pinnedOk = pinned.status === 0 && pinned.stdout.trim().length > 1000
  if (pinnedOk) {
    return {
      text: pinned.stdout,
      src: `pinned ${ref}`,
      fromPin: true,
      fixtureMatchesPin: fixtureText === pinned.stdout,
    }
  }
  return {
    text: fixtureText,
    src: `${ref} unavailable in this clone (git show exit ${pinned.status}) → checked-in byte-identical fixture scripts/test-fixtures/${fixtureName}`,
    fromPin: false,
    fixtureMatchesPin: null,
  }
}
