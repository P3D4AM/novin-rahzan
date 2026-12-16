#!/bin/bash
# Build HozorPlus-v1.10.2-Windows-Setup.zip from the FINAL MAIN commit (v1.10.2).
# =====================================================================
# Packaging = the pipeline verified for the v1.6.0..v1.10.1 assets, plus the
# v1.10.2 mission requirement: «فایل‌های توسعه، تست و غیرضروری وارد بستهٔ انتشار
# نشوند» — development/test/non-essential files are EXCLUDED from the release
# package by an EXPLICIT manifest (below), and the build then RECONCILES:
#   (1) every tracked file is either IN the zip or on the exclusion manifest;
#   (2) every file INSTALL.bat / START.bat / the npm scripts actually invoke
#       is present in the zip (the installer-required set);
#   (3) nothing untracked, secret, or database-shaped sneaks in.
# No node_modules (INSTALL.bat runs npm install on the target machine).
# Single top-level folder HozorPlus-v1.10.2-Windows-Setup/.
# Then: SHA-256, structure listing.
set -euo pipefail

COMMIT="${ZIP_COMMIT:-$(git -C /home/z/my-project/.wt-develop rev-parse main)}"
SRC=/home/z/my-project/.wt-develop                # the develop worktree
STAGE=/tmp/zipbuild
NAME=HozorPlus-v1.10.2-Windows-Setup
OUT=/home/z/my-project/download/${NAME}.zip

cd "$SRC"
# safety: the requested commit must be the tip of main AND develop on the REMOTE
# (origin) — the released tree is defined by what is pushed, and main must equal
# develop at release time. (The local `main` branch may be a stale sandbox
# branch in worktree setups — origin is the source of truth.)
git fetch origin --quiet
[ "$(git rev-parse origin/main)" = "$COMMIT" ] || { echo "target commit is not origin/main HEAD"; exit 1; }
[ "$(git rev-parse origin/develop)" = "$COMMIT" ] || { echo "origin/main != origin/develop (release requires identical branches)"; exit 1; }
[ "$(git rev-parse HEAD)" = "$COMMIT" ] || { echo "worktree HEAD moved"; exit 1; }
# the worktree must be clean
DIRTY=$(git status --porcelain | wc -l)
[ "$DIRTY" -eq 0 ] || { echo "worktree not clean"; git status --porcelain; exit 1; }

rm -rf "$STAGE" "/tmp/${NAME}"; mkdir -p "$STAGE" "/tmp/${NAME}"
git archive --format=tar "$COMMIT" | tar -x -C "/tmp/${NAME}"

# git archive extracts no dir entries; recreate the empty dir the layout has
mkdir -p "/tmp/${NAME}/db"

# ---------------------------------------------------------------------------
# v1.10.2 EXCLUSION MANIFEST — dev/test/non-essential files that must NOT ship.
# Every excluded path matches exactly one line here; anything else stays IN.
# ---------------------------------------------------------------------------
EXCLUDE_PATTERNS=(
  '.github/*'                                                    # CI workflows (dev infrastructure)
  'HozorPlus-v1.2.3-Windows-Setup.zip'                            # the ancient committed installer (non-essential artifact)
  'bun.lock'                                                     # dev-sandbox lockfile; INSTALL.bat uses npm
  'scripts/test-*'                                                # ALL test suites/drivers (ts/mjs/sh)
  'scripts/test-fixtures/*'                                      # migration-baseline fixtures (test-only)
  'scripts/seed-test-v192.mjs'                                   # test seeder
  'scripts/lib/pinned-schema.ts'                                 # test-only helper (lib/dburl.cjs IS shipped — installer uses it)
  'scripts/mock-*.js'                                            # device simulators (test-only)
  'scripts/build-zip-*.sh'                                       # release packaging tooling
  'scripts/publish-*.sh'                                         # release publishing tooling
  'scripts/release-body-*.md'                                    # release notes drafts
  'scripts/release-id.txt'                                       # release bookkeeping
  'scripts/measure-*'                                            # internal measurement tooling
  'scripts/re_ocx.py'                                            # internal reverse-engineering tool
  'scripts/re_ports.py'                                          # internal reverse-engineering tool
)
is_excluded() {
  local f="$1"
  for pat in "${EXCLUDE_PATTERNS[@]}"; do
    case "$f" in
      $pat) return 0 ;;
    esac
  done
  return 1
}

echo "=== exclusions (dev/test/non-essential — NOT in the release package) ==="
EXCLUDED_LIST=/tmp/zipbuild-excluded.txt
: > "$EXCLUDED_LIST"
while IFS= read -r f; do
  if is_excluded "$f"; then
    echo "  - $f"
    echo "$f" >> "$EXCLUDED_LIST"
    rm -f "/tmp/${NAME}/$f"
  fi
done < <(git -C "$SRC" ls-tree -r --name-only "$COMMIT")
# empty dirs left behind by the exclusions (test-fixtures/, .github/) — remove
rmdir "/tmp/${NAME}/scripts/test-fixtures" 2>/dev/null || true
rm -rf "/tmp/${NAME}/.github"
EXCLUDED=$(wc -l < "$EXCLUDED_LIST")

mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"
cd /tmp && zip -r -q "$OUT" "${NAME}" -x '*/.DS_Store'
echo ""
echo "ZIP built: $OUT"
ls -la "$OUT"
sha256sum "$OUT" | tee "${OUT}.sha256"

echo ""
echo "=== structure (top level) ==="
unzip -l "$OUT" | awk '{print $4}' | grep -E "^${NAME}/[^/]+/?$" | sort | head -30
echo ""
echo "=== SDK DLLs included ==="
unzip -l "$OUT" | grep -E "tools/fkattend-bridge/bin" | awk '{print $4}'
echo ""
echo "=== reconciliation (1): every tracked file is IN the zip or ON the exclusion manifest ==="
LISTING=$(unzip -Z1 "$OUT")
MISSING=0
while IFS= read -r f; do
  if ! is_excluded "$f"; then
    grep -qxF "${NAME}/${f}" <<<"$LISTING" || { echo "MISSING FROM ZIP (not excluded, not present): $f"; MISSING=1; }
  fi
done < <(git -C "$SRC" ls-tree -r --name-only "$COMMIT")
[ "$MISSING" -eq 0 ] && echo "OK: all $(( $(git -C "$SRC" ls-tree -r --name-only "$COMMIT" | wc -l) - EXCLUDED )) shipped files present; $EXCLUDED dev/test files excluded by manifest"
echo ""
echo "=== reconciliation (2): the installer-required set is present ==="
# every script INSTALL.bat / START.bat / the npm build pipeline actually invokes
REQUIRED=(
  'scripts/build-with-lock.js' 'scripts/db-admin.ts' 'scripts/dburl-from-path.mjs'
  'scripts/env-ensure.js' 'scripts/verify-native.js' 'scripts/start-windows.js'
  'scripts/postbuild.js' 'scripts/lib/dburl.cjs'
  'scripts/migrate-v1.10.0.mjs' 'scripts/migrate-v1.9.2.mjs' 'scripts/migrate-v1.9.3.mjs'
  'scripts/migrate-v1.9.0-calendar.mjs' 'scripts/migrate-v1.8.0-phase4.mjs' 'scripts/migrate-v1.8.0-phase3.mjs'
  'scripts/migrate-v1.7.0-phase2-s3r2.mjs' 'scripts/migrate-v1.7.0-phase2-s3.mjs' 'scripts/migrate-v1.5.0-bridge-internal.mjs'
  'scripts/migrate-v1.4.0-phase2.mjs' 'scripts/migrate-v1.3.1-phase1-fixes.mjs' 'scripts/migrate-v1.3.0-phase1.mjs'
  'scripts/seed.ts' 'scripts/recalc.ts' 'scripts/protect-device-secrets.ts'
  'INSTALL.bat' 'START.bat' 'STOP.bat' 'package.json' 'prisma/schema.prisma' 'next.config.ts' 'tsconfig.json'
)
REQ_MISSING=0
for f in "${REQUIRED[@]}"; do
  grep -qxF "${NAME}/${f}" <<<"$LISTING" || { echo "REQUIRED BUT MISSING FROM ZIP: $f"; REQ_MISSING=1; }
done
[ "$REQ_MISSING" -eq 0 ] && echo "OK: all ${#REQUIRED[@]} installer/runtime-required files present"
echo ""
echo "=== reconciliation (3): no secrets, databases, or local state in the package ==="
unzip -Z1 "$OUT" | grep -E "\.secret|gh_token|\.env$|custom\.db$|FIRST-LOGIN|/\.next/|node_modules/" && { echo "LEAK DETECTED"; exit 1; } || echo "clean: no secrets, no databases, no build output, no node_modules"
echo ""
echo "=== version inside the package ==="
unzip -p "$OUT" "${NAME}/package.json" | grep '"version"'
