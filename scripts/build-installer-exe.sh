#!/usr/bin/env bash
# =====================================================================
# HozorPlus v1.10.3 — stage the EXE installer payload + invoke ISCC.
# =====================================================================
# Mirrors scripts/build-zip-v1.10.2.sh's VERIFIED packaging discipline:
#   * source = git archive of the release commit (the released tree IS the
#     pushed tree — origin/main must equal origin/develop at HEAD)
#   * EXCLUSION MANIFEST: dev/test/non-essential files never ship
#   * reconciliation (1): every tracked file IN the stage or ON the manifest
#   * reconciliation (2): the installer-required set is present
#   * then (on Windows) ISCC builds the .exe; on Linux only the stage is
#     produced (CI's windows runner builds the exe from the same stage).
# Usage:
#   scripts/build-installer-exe.sh [commit]     (default: origin/main HEAD)
# Env:
#   ISCC (optional) — full path to Inno Setup's ISCC.exe; when set AND on
#   Windows, the exe is built into download/ too.
set -euo pipefail

SRC_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
COMMIT="${1:-$(git -C "$SRC_ROOT" rev-parse origin/main)}"
STAGE="$SRC_ROOT/installer/stage"
NAME="HozorPlus-v1.10.3-Windows-Setup"

cd "$SRC_ROOT"
# safety: the released tree is defined by what is pushed
git fetch origin --quiet
[ "$(git rev-parse origin/main)" = "$COMMIT" ] || { echo "target commit is not origin/main HEAD"; exit 1; }
[ "$(git rev-parse origin/develop)" = "$COMMIT" ] || { echo "origin/main != origin/develop (release requires identical branches)"; exit 1; }

rm -rf "$STAGE"; mkdir -p "$STAGE"
git archive --format=tar "$COMMIT" | tar -x -C "$STAGE"
mkdir -p "$STAGE/db"

# ---------------------------------------------------------------------------
# EXCLUSION MANIFEST — identical discipline to build-zip-v1.10.2.sh (dev/
# test/non-essential files stay OUT of the release payload).
# ---------------------------------------------------------------------------
EXCLUDE_PATTERNS=(
  '.github/*'
  'HozorPlus-v1.2.3-Windows-Setup.zip'
  'bun.lock'
  'scripts/test-*'
  'scripts/test-fixtures/*'
  'scripts/seed-test-v192.mjs'
  'scripts/lib/pinned-schema.ts'
  'scripts/mock-*.js'
  'scripts/build-zip-*.sh'
  'scripts/build-installer-exe.sh'
  'scripts/publish-*.sh'
  'scripts/release-body-*.md'
  'scripts/release-id.txt'
  'scripts/measure-*'
  'scripts/re_ocx.py'
  'scripts/re_ports.py'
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

echo "=== exclusions (dev/test/non-essential — NOT in the installer payload) ==="
EXCLUDED=0
while IFS= read -r f; do
  if is_excluded "$f"; then
    echo "  - $f"
    rm -f "$STAGE/$f"
    EXCLUDED=$((EXCLUDED + 1))
  fi
done < <(git -C "$SRC_ROOT" ls-tree -r --name-only "$COMMIT")
rmdir "$STAGE/scripts/test-fixtures" 2>/dev/null || true
rm -rf "$STAGE/.github"

# ---------------------------------------------------------------------------
# reconciliation (1): every tracked file IN the stage or ON the manifest
# ---------------------------------------------------------------------------
MISSING=0
while IFS= read -r f; do
  if ! is_excluded "$f"; then
    [ -e "$STAGE/$f" ] || { echo "MISSING FROM STAGE (not excluded, not present): $f"; MISSING=1; }
  fi
done < <(git -C "$SRC_ROOT" ls-tree -r --name-only "$COMMIT")
[ "$MISSING" -eq 0 ] && echo "OK: all $(( $(git -C "$SRC_ROOT" ls-tree -r --name-only "$COMMIT" | wc -l) - EXCLUDED )) payload files staged; $EXCLUDED dev/test files excluded by manifest"

# ---------------------------------------------------------------------------
# reconciliation (2): the installer-required set is present
# ---------------------------------------------------------------------------
REQUIRED=(
  'INSTALL.bat' 'START.bat' 'STOP.bat' 'package.json' 'package-lock.json'
  'prisma/schema.prisma' 'next.config.ts' 'tsconfig.json'
  'scripts/build-with-lock.js' 'scripts/db-admin.ts' 'scripts/dburl-from-path.mjs'
  'scripts/env-ensure.js' 'scripts/verify-native.js' 'scripts/start-windows.js'
  'scripts/postbuild.js' 'scripts/lib/dburl.cjs'
  'scripts/migrate-v1.10.0.mjs' 'scripts/migrate-v1.9.2.mjs' 'scripts/migrate-v1.9.3.mjs' 'scripts/migrate-v1.10.3.mjs'
  'scripts/migrate-v1.9.0-calendar.mjs' 'scripts/migrate-v1.8.0-phase4.mjs' 'scripts/migrate-v1.8.0-phase3.mjs'
  'scripts/migrate-v1.7.0-phase2-s3r2.mjs' 'scripts/migrate-v1.7.0-phase2-s3.mjs' 'scripts/migrate-v1.5.0-bridge-internal.mjs'
  'scripts/migrate-v1.4.0-phase2.mjs' 'scripts/migrate-v1.3.1-phase1-fixes.mjs' 'scripts/migrate-v1.3.0-phase1.mjs'
  'scripts/seed.ts' 'scripts/recalc.ts' 'scripts/protect-device-secrets.ts'
  'scripts/service/hozor-service-entry.js' 'scripts/service/hozor-service-tool.js'
  'mini-services/realtime/index.js'
  'tools/fkattend-bridge/fkattend-bridge.ps1' 'tools/fkattend-bridge/fkattend-probe-extras.ps1'
  'tools/fkattend-bridge/CONTRACT.md' 'tools/fkattend-bridge/START-BRIDGE.bat'
  'tools/fkattend-bridge/bin/FK623Attend.dll' 'tools/fkattend-bridge/bin/FKAttend.dll'
)
REQ_MISSING=0
for f in "${REQUIRED[@]}"; do
  [ -e "$STAGE/$f" ] || { echo "REQUIRED BUT MISSING FROM STAGE: $f"; REQ_MISSING=1; }
done
[ "$REQ_MISSING" -eq 0 ] && echo "OK: the installer-required set is present"

echo ""
echo "=== stage ready: $STAGE ==="
du -sh "$STAGE" || true

# ---------------------------------------------------------------------------
# exe build (Windows + ISCC available); otherwise the stage is the artifact
# ---------------------------------------------------------------------------
if [ -n "${ISCC:-}" ] && command -v "$ISCC" >/dev/null 2>&1; then
  mkdir -p "$SRC_ROOT/download" "$SRC_ROOT/installer/stage-out"
  "$ISCC" "/DAppVersion=1.10.3" "$SRC_ROOT/installer/hozorplus.iss"
  cp "$SRC_ROOT/installer/stage-out/${NAME}.exe" "$SRC_ROOT/download/"
  (cd "$SRC_ROOT/download" && sha256sum "${NAME}.exe" | tee "${NAME}.exe.sha256")
  echo "EXE built: download/${NAME}.exe"
else
  echo "ISCC not set/not executable here — stage only (the Windows runner builds the exe)."
fi
