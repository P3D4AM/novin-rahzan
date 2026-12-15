#!/bin/bash
# Build HozorPlus-v1.10.0-Windows-Setup.zip from the develop HEAD (v1.10.0).
# Packaging process = exactly the one verified for the v1.6.0..v1.9.1 assets:
#   zip of the full git-tracked tree (all source + BAT files + SDK DLLs + docs),
#   no node_modules (INSTALL.bat runs npm install on the target machine),
#   single top-level folder HozorPlus-v1.10.0-Windows-Setup/.
# Then: SHA-256, structure listing, and a contents-vs-commit reconciliation.
set -euo pipefail

COMMIT="${ZIP_COMMIT:-$(git -C /home/z/my-project/.wt-develop rev-parse develop)}"  # v1.10.0 develop HEAD (overridable)
SRC=/home/z/my-project/.wt-develop                # the develop worktree
STAGE=/tmp/zipbuild
NAME=HozorPlus-v1.10.0-Windows-Setup
OUT=/home/z/my-project/download/${NAME}.zip

cd "$SRC"
# safety: the commit must be exactly the develop HEAD (local == remote when pushed)
[ "$(git rev-parse HEAD)" = "$COMMIT" ] || { echo "HEAD moved"; exit 1; }
[ "$(git rev-parse develop)" = "$COMMIT" ] || { echo "develop != target commit"; exit 1; }
# the worktree must be clean
DIRTY=$(git status --porcelain | wc -l)
[ "$DIRTY" -eq 0 ] || { echo "worktree not clean"; git status --porcelain; exit 1; }

rm -rf "$STAGE" "/tmp/${NAME}"; mkdir -p "$STAGE" "/tmp/${NAME}"
git archive --format=tar "$COMMIT" | tar -x -C "/tmp/${NAME}"

# git archive extracts no dir entries; recreate the empty dir the layout has
mkdir -p "/tmp/${NAME}/db"

mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"
cd /tmp && zip -r -q "$OUT" "${NAME}" -x '*/.DS_Store'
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
echo "=== contents-vs-commit reconciliation ==="
# every tracked file must be in the zip (db/.gitkeep + the recreated db dir), and vice versa
TRACKED=$(git -C "$SRC" ls-tree -r --name-only "$COMMIT" | wc -l)
echo "tracked files in commit: $TRACKED ; entries in zip (files): $(unzip -l "$OUT" | grep -E "${NAME}/" | grep -vE "/$" | grep -c "  ${NAME}/")"
# NOTE: grep -q closes the pipe after its first match, which under pipefail
# would mark MATCHING files as missing (unzip dies with SIGPIPE) — so the
# listing is captured ONCE and grepped as text.
LISTING=$(unzip -Z1 "$OUT")
MISSING=0
for f in $(git -C "$SRC" ls-tree -r --name-only "$COMMIT"); do
  grep -qxF "${NAME}/${f}" <<<"$LISTING" || { echo "MISSING FROM ZIP: $f"; MISSING=1; }
done
[ "$MISSING" -eq 0 ] && echo "all tracked files present in the zip"
echo ""
echo "=== version inside the package ==="
unzip -p "$OUT" "${NAME}/package.json" | grep '"version"'
