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
# v1.12.0: the EXE name comes from package.json — the ONE source of truth.
# (it was hard-coded here, which also made the e2e "build the EXE" step
# compile a stale /DAppVersion and then "find" the previous step's file.)
APPVER="$(node -p "require('./package.json').version")"
NAME="HozorPlus-v${APPVER}-Windows-Setup"

cd "$SRC_ROOT"
# v1.10.3 fix (§2): the installer can be built from ANY pushed SHA (default:
# origin/develop HEAD) — building and TESTING before the merge is required.
# The RELEASE-safety rule still holds, differently: the recorded SHA of the
# built payload (below) is cross-checked at release time — the released exe
# must have been built from the SHA that main is tagged on (no drift).
git fetch origin --quiet
COMMIT_RESOLVED="$(git rev-parse "$COMMIT^{commit}")" || { echo "target '$COMMIT' is not a valid commit"; exit 1; }
COMMIT="$COMMIT_RESOLVED"
git cat-file -e "$COMMIT" 2>/dev/null || { echo "commit $COMMIT not present locally (fetch first)"; exit 1; }
# the payload source must be PUSHED (never a local-only commit)
for ref in origin/develop origin/main; do
  if git merge-base --is-ancestor "$COMMIT" "$ref" 2>/dev/null; then
    echo "payload SHA $COMMIT is reachable from $ref"
    FOUND_REF=1
    break
  fi
done
[ "${FOUND_REF:-0}" = "1" ] || { echo "REFUSING: commit $COMMIT is not pushed to origin/develop or origin/main"; exit 1; }
echo "=== building installer from SOURCE SHA: $COMMIT ==="
echo "$COMMIT" > "$SRC_ROOT/installer/.build-sha"

rm -rf "$STAGE"; mkdir -p "$STAGE"
git archive --format=tar "$COMMIT" | tar -x -C "$STAGE"
printf "source-sha=%s\n" "$COMMIT" > "$STAGE/installer/.build-sha"
# the lock is gitignored by design (the zip pipeline stages it from the tree);
# copy it when the staged commit is the checked-out HEAD so the EXE installs
# EXACTLY the reviewed dependency tree; otherwise CI falls back to npm install
if [ -f "$SRC_ROOT/package-lock.json" ] && [ "$(git -C "$SRC_ROOT" rev-parse HEAD)" = "$COMMIT" ]; then
  cp "$SRC_ROOT/package-lock.json" "$STAGE/package-lock.json"
  echo "staged the working-tree package-lock.json (commit == HEAD)"
fi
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
  'INSTALL.bat' 'START.bat' 'STOP.bat' 'package.json'
  'prisma/schema.prisma' 'next.config.ts' 'tsconfig.json'
  'scripts/build-with-lock.js' 'scripts/db-admin.ts' 'scripts/dburl-from-path.mjs'
  'scripts/env-ensure.js' 'scripts/verify-native.js' 'scripts/start-windows.js'
  'scripts/postbuild.js' 'scripts/lib/dburl.cjs'
  # v1.12.0: the launchers read the port from .env through these two
  'scripts/lib/envfile.cjs' 'scripts/env-set.js'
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
# fix-mission §1: ISCC may be given as a WINDOWS path (C:\Program Files (x86)\...)
# — git-bash splits backslashed multiword paths into several arguments, which
# ISCC rejects as "You may not specify more than one script filename". Convert
# the path to POSIX form first (cygpath) and verify the EXE really exists.
if [ -n "${ISCC:-}" ]; then
  ISCC_POSIX="$(cygpath -u "$ISCC" 2>/dev/null || echo "$ISCC")"
  if [ -x "$ISCC_POSIX" ]; then
    mkdir -p "$SRC_ROOT/download" "$SRC_ROOT/installer/stage-out"
    # EXACTLY ONE .iss argument, properly quoted.
    # CRITICAL: git-bash/MSYS rewrites arguments that LOOK like absolute paths
    # ("/DAppVersion=1.10.3" -> "D:/AppVersion=1.10.3"), which ISCC then sees
    # as a SECOND script filename. Fix: exclude ONLY the /D define from the
    # conversion (MSYS2_ARG_CONV_EXCL matches by prefix) and hand ISCC the
    # .iss path as a WINDOWS path (cygpath -w) — a POSIX path is invisible
    # to the native compiler.
    ISS_WIN="$(cygpath -w "$SRC_ROOT/installer/hozorplus.iss")"
    APPVER_ISS="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$SRC_ROOT/package.json" | head -1)"
    MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='/D' \
      "$ISCC_POSIX" "/DAppVersion=$APPVER_ISS" "$ISS_WIN"
    EXE_OUT="$SRC_ROOT/installer/stage-out/${NAME}.exe"
    if [ ! -s "$EXE_OUT" ]; then
      echo "FATAL: ISCC exited 0 but $EXE_OUT is missing/empty" >&2
      exit 1
    fi
    cp "$EXE_OUT" "$SRC_ROOT/download/"
    (cd "$SRC_ROOT/download" && sha256sum "${NAME}.exe" | tee "${NAME}.exe.sha256")
    echo "EXE built: download/${NAME}.exe ($(stat -c%s "$EXE_OUT") bytes)"
  else
    echo "ISCC set but not executable at '$ISCC' (posix: '$ISCC_POSIX') — stage only."
  fi
else
  echo "ISCC not set — stage only (the Windows runner builds the exe)."
fi
