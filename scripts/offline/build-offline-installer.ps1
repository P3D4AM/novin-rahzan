# =====================================================================
# HozorPlus v1.11.0 — build the OFFLINE installer payload + EXE.
# =====================================================================
# Runs on the CI WINDOWS runner (which has internet): every download
# happens HERE, at build time. The user's machine gets a fully offline
# payload. Steps:
#
#   1. npm ci                     (package-lock.json = the single truth)
#   2. prisma generate            (engines downloaded HERE, then bundled)
#   3. next build + postbuild      (the user NEVER builds anything)
#   4. transpile db-admin.ts -> scripts/db-admin.cjs (no tsx at install)
#   5. npm prune --omit=dev       (production node_modules only)
#   6. re-verify .prisma + engines survived the prune
#   7. stage the payload:
#        runtime\        - node.exe + npm + corepack (Windows x64)
#        .next\standalone- the prebuilt web server (postbuild already
#                          copied static/ public/ prisma/ engines INTO it)
#        node_modules\   - production deps with win32-x64 natives
#        prisma\ scripts\ (runtime only) tools\ mini-services\
#        package.json START.bat STOP.bat
#   8. ISCC installer\offline.iss -> HozorPlus-vX-Windows-Offline-Setup.exe
#
# Usage (from the repo root):
#   powershell -File scripts\offline\build-offline-installer.ps1 [-SkipDeps] [-SkipBuild]
# Env:
#   ISCC - full path to ISCC.exe (probed if unset)
param(
  [string]$Root = $PWD.Path,
  [switch]$SkipDeps,
  [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path $Root).Path
$Stage = Join-Path $Root 'installer\stage-offline'
$OutDir = Join-Path $Root 'download'
$Version = (Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json).version
$ExeName = "HozorPlus-v$Version-Windows-Offline-Setup.exe"

function Step($m) { Write-Host ""; Write-Host "=== $m ===" -ForegroundColor Cyan }

# ---------------------------------------------------------------- 1. deps
if (-not $SkipDeps) {
  Step "[1/8] npm ci (lockfile = the single dependency truth)"
  Push-Location $Root
  npm ci --no-audit --no-fund 2>&1 | Select-Object -Last 3 | Out-Host
  if ($LASTEXITCODE -ne 0) { Pop-Location; throw "npm ci failed" }
  Pop-Location
}

# ------------------------------------------------------ 2. prisma generate
if (-not $SkipBuild) {
  Step "[2/8] prisma generate (engines are downloaded HERE and bundled)"
  Push-Location $Root
  npx prisma generate 2>&1 | Select-Object -Last 2 | Out-Host
  if ($LASTEXITCODE -ne 0) { Pop-Location; throw "prisma generate failed" }
  Pop-Location

  # ------------------------------------------------- 3. next build + postbuild
  Step "[3/8] next build + postbuild (the user NEVER builds anything)"
  Push-Location $Root
  node scripts\build-with-lock.js 2>&1 | Select-Object -Last 3 | Out-Host
  if ($LASTEXITCODE -ne 0) { Pop-Location; throw "next build failed" }
  Pop-Location
}

# ------------------------------------- 4. bundle db-admin.ts -> .cjs
Step "[4/8] bundling scripts/db-admin.ts -> scripts/db-admin.cjs"
# db-admin.ts ALSO imports ../src/lib/db-admin (TypeScript) — a plain
# transpile would still leave a .ts import. BUNDLE the whole chain into
# ONE self-contained .cjs; @prisma/client stays external and resolves from
# node_modules at runtime. esbuild ships as a devDependency (via tsx) —
# MUST run BEFORE the prune.
$esbuild = Join-Path $Root 'node_modules\.bin\esbuild.cmd'
if (-not (Test-Path $esbuild)) { throw "esbuild not found (npm ci missing?)" }
# NB: the outfile MUST be one single quoted STRING — `--outfile=(Join-Path …)`
# gets split by PS into an EMPTY --outfile= plus the path as a SECOND input
# file ("Must use outdir when there are multiple input files").
$srcTs = Join-Path $Root 'scripts\db-admin.ts'
$outCjs = Join-Path $Root 'scripts\db-admin.cjs'
& $esbuild $srcTs "--outfile=$outCjs" --bundle --platform=node --target=node24 --external:@prisma/client --log-level=error
if ($LASTEXITCODE -ne 0) { throw "db-admin.ts bundle failed" }
$cjs = Get-Content (Join-Path $Root 'scripts\db-admin.cjs') -Raw
if ($cjs -notmatch "@prisma/client") { throw "bundled db-admin.cjs lost the prisma import?!" }
if ($cjs -notmatch "dbEnsureSuperAdmin|dbDemoSeed") { throw "bundled db-admin.cjs lost the src/lib chain?!" }

# ------------------------------------------------ 5. prune to production
Step "[5/8] npm prune --omit=dev (production node_modules only)"
Push-Location $Root
npm prune --omit=dev --no-audit --no-fund 2>&1 | Select-Object -Last 2 | Out-Host
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "npm prune failed" }
Pop-Location

# ------------------------------------ 6. .prisma + engines survived prune?
Step "[6/8] verifying the generated client + engines survived the prune"
if (-not (Test-Path (Join-Path $Root 'node_modules\.prisma\client'))) {
  # npm prune treats the generated client as extraneous and can remove it —
  # regenerate OFFLINE from the (bundled) engines before staging. The prisma
  # CLI is a production dependency, so this runs with the pruned node_modules.
  Write-Host "  .prisma was pruned - regenerating (offline, engines bundled) ..."
  & node (Join-Path $Root 'node_modules\prisma\build\index.js') generate --schema (Join-Path $Root 'prisma\schema.prisma') 2>&1 | Select-Object -Last 2 | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "prisma generate (post-prune) failed" }
}
$mustExist = @(
  'node_modules\.prisma\client',
  'node_modules\@prisma\engines'
)
foreach ($p in $mustExist) {
  if (-not (Test-Path (Join-Path $Root $p))) { throw "prune removed $p — the offline payload would be broken" }
}
$engines = Get-ChildItem (Join-Path $Root 'node_modules\@prisma\engines') -Filter 'schema-engine*' -ErrorAction SilentlyContinue
if (-not $engines) { throw "no schema-engine binary found — db push would need a download at install time" }
$queryEngine = Get-ChildItem (Join-Path $Root 'node_modules\.prisma\client') -Filter 'query_engine*' -ErrorAction SilentlyContinue
if (-not $queryEngine) { throw "no query engine binary found — the app would need a download at runtime" }
Write-Host ("  [OK] schema engine: " + $engines[0].Name + " / query engine: " + $queryEngine[0].Name)

# ------------------------------------------------------ 7. stage the payload
Step "[7/8] staging the offline payload"
if (Test-Path $Stage) { Remove-Item $Stage -Recurse -Force }
New-Item -ItemType Directory -Path $Stage | Out-Null

# 7a. the bundled Node.js runtime (from THIS runner's node install — the
# exact version CI validated the app with). node.exe + npm + corepack.
$nodeDir = Split-Path -Parent (Get-Command node).Source
$nodeVersion = (node -v)
New-Item -ItemType Directory -Path (Join-Path $Stage 'runtime') | Out-Null
foreach ($item in @('node.exe', 'npm', 'npm.cmd', 'npx.cmd', 'corepack', 'corepack.cmd', 'LICENSE')) {
  $src = Join-Path $nodeDir $item
  if (Test-Path $src) { Copy-Item $src (Join-Path $Stage 'runtime') -Recurse -Force }
}
"node=$nodeVersion`nplatform=win-x64`nbundled=$(Get-Date -Format o)" | Out-File (Join-Path $Stage 'runtime\RUNTIME-VERSION.txt') -Encoding utf8
Write-Host "  bundled runtime: $nodeVersion (from $nodeDir)"

# 7b. the prebuilt web server (standalone already contains static/,
# public/ and its own traced node_modules incl. the Prisma client)
New-Item -ItemType Directory -Path (Join-Path $Stage '.next') -Force | Out-Null
Copy-Item (Join-Path $Root '.next\standalone') (Join-Path $Stage '.next\standalone') -Recurse -Force

# 7c. production node_modules (pruned) — serves the launcher, service
# tool, prisma CLI, migrations and mini-services
Copy-Item (Join-Path $Root 'node_modules') (Join-Path $Stage 'node_modules') -Recurse -Force

# 7d. prisma schema (db push needs it at install time)
Copy-Item (Join-Path $Root 'prisma') (Join-Path $Stage 'prisma') -Recurse -Force

# 7e. the runtime scripts — an EXPLICIT include list (anything new must be
# added deliberately; dev/test/build scripts never ship)
New-Item -ItemType Directory -Path (Join-Path $Stage 'scripts') | Out-Null
$scriptIncludes = @(
  'start-windows.js',
  'dburl-from-path.mjs',
  'env-ensure.js',
  'env-set.js',
  'db-admin.cjs',
  'migrate-v1.9.2.mjs', 'migrate-v1.9.3.mjs', 'migrate-v1.10.0.mjs', 'migrate-v1.10.3.mjs'
)
foreach ($f in $scriptIncludes) { Copy-Item (Join-Path $Root "scripts\$f") (Join-Path $Stage "scripts\$f") -Force }
# v1.11.0 hotfix: scripts\lib\dburl.cjs is a TRANSITIVE dependency of BOTH
# staged consumers (dburl-from-path.mjs imports ./lib/dburl.cjs, and
# start-windows.js requires ./lib/dburl.cjs). It was missing from the staged
# payload — on a FRESH machine install-offline stage 3 died on
# ERR_MODULE_NOT_FOUND before the database was ever created (the CI upgrade
# job passed only because the pre-existing v1.10.3 checkout already had the
# file on disk). Only dburl.cjs ships — pinned-schema.ts is dev-only.
New-Item -ItemType Directory -Path (Join-Path $Stage 'scripts\lib') | Out-Null
Copy-Item (Join-Path $Root 'scripts\lib\dburl.cjs') (Join-Path $Stage 'scripts\lib\dburl.cjs') -Force
# v1.12.0: scripts\lib\envfile.cjs is the SECOND transitive dependency of the
# runtime — both launchers (start-windows.js and the service entry) read the
# port from .env through it, and scripts\env-set.js (the installer's port
# writer) requires it too. Same lesson as dburl.cjs: without it a fresh
# install would die at stage 6 with MODULE_NOT_FOUND.
Copy-Item (Join-Path $Root 'scripts\lib\envfile.cjs') (Join-Path $Stage 'scripts\lib\envfile.cjs') -Force
New-Item -ItemType Directory -Path (Join-Path $Stage 'scripts\offline') | Out-Null
Copy-Item (Join-Path $Root 'scripts\offline\install-offline.cjs') (Join-Path $Stage 'scripts\offline') -Force
New-Item -ItemType Directory -Path (Join-Path $Stage 'scripts\service') | Out-Null
foreach ($f in @('hozor-service-tool.js', 'hozor-service-entry.js', 'single-instance.cjs')) {
  Copy-Item (Join-Path $Root "scripts\service\$f") (Join-Path $Stage "scripts\service\$f") -Force
}

# 7f. FK bridge tools + mini-services + package.json + launchers + README
Copy-Item (Join-Path $Root 'tools') (Join-Path $Stage 'tools') -Recurse -Force
Copy-Item (Join-Path $Root 'mini-services') (Join-Path $Stage 'mini-services') -Recurse -Force
Copy-Item (Join-Path $Root 'package.json') (Join-Path $Stage 'package.json') -Force
Copy-Item (Join-Path $Root 'START.bat') (Join-Path $Stage 'START.bat') -Force
Copy-Item (Join-Path $Root 'STOP.bat') (Join-Path $Stage 'STOP.bat') -Force
# the shortcut/uninstall icon (offline.iss references {app}\installer\hozorplus.ico)
New-Item -ItemType Directory -Path (Join-Path $Stage 'installer') | Out-Null
Copy-Item (Join-Path $Root 'installer\hozorplus.ico') (Join-Path $Stage 'installer') -Force
foreach ($doc in @('README.md', 'LICENSE')) {
  $d = Join-Path $Root $doc
  if (Test-Path $d) { Copy-Item $d (Join-Path $Stage $doc) -Force }
}

# the payload provenance (the same discipline as build-installer-exe.sh)
$sha = git -C $Root rev-parse HEAD
"source-sha=$sha" | Out-File (Join-Path $Stage 'installer\.build-sha') -Encoding utf8

# payload reconciliation: install-offline.cjs checks EXACT paths at install
# time (stage [2/9]) — a missing item fails the install loudly, never
# silently. Also verify HERE so a broken build never reaches CI's install
# test:
foreach ($p in @(
  '.next\standalone\server.js',
  '.next\standalone\node_modules\.prisma\client',
  'node_modules\prisma\build\index.js',
  'node_modules\.prisma\client',
  'node_modules\@prisma\engines',
  'scripts\lib\dburl.cjs',
  'scripts\lib\envfile.cjs',
  'scripts\env-set.js',
  'scripts\offline\install-offline.cjs',
  'scripts\service\hozor-service-tool.js',
  'runtime\node.exe',
  'tools\fkattend-bridge\bin'
)) {
  if (-not (Test-Path (Join-Path $Stage $p))) { throw "MISSING from the offline payload: $p" }
}
Write-Host ("  payload staged at " + $Stage + " (" + [math]::Round((Get-ChildItem $Stage -Recurse -File | Measure-Object Length -Sum).Sum / 1MB, 1) + " MB)")

# ------------------------------------------------ 7g. staged-payload SMOKE
# v1.11.0 hotfix guard: the staged scripts must be IMPORT-COMPLETE, not just
# present. dburl-from-path.mjs is executed BY install-offline at install time
# (stage 3) and imports ./lib/dburl.cjs — run the STAGED copy, with a SPACED
# dummy path, under the runner's node right now: a missing transitive
# dependency fails the BUILD instead of the user's install. Also syntax-check
# every staged script (node --check) so a truncated file can never ship.
Step "[7g/8] staged-payload smoke (import-complete + syntax)"
$dummyDb = Join-Path $Stage 'db\custom.db'
$smoke = & node (Join-Path $Stage 'scripts\dburl-from-path.mjs') $dummyDb 2>&1
if ($LASTEXITCODE -ne 0 -or "$smoke" -notmatch '^file:') {
  throw "STAGED dburl-from-path.mjs smoke FAILED (exit=$LASTEXITCODE): $smoke — the staged scripts are not import-complete"
}
Write-Host ("  [OK] staged dburl smoke: " + ($smoke | Select-Object -First 1))
# v1.12.0: env-set.js is EXECUTED at install time (stage 6 writes PORT/RT_PORT
# into .env) and requires ./lib/envfile.cjs — smoke the STAGED copy with a
# throwaway .env so a broken import fails the build, not the user's install.
$smokeEnv = Join-Path $Stage 'db\.env-smoke'
$smokeSet = & node (Join-Path $Stage 'scripts\env-set.js') 'PORT=8080' 'RT_PORT=8083' --env $smokeEnv 2>&1
if ($LASTEXITCODE -ne 0) { throw "STAGED env-set.js smoke FAILED (exit=$LASTEXITCODE): $smokeSet — the staged scripts are not import-complete" }
$smokeGet = & node (Join-Path $Stage 'scripts\env-set.js') --get 'PORT' 'RT_PORT' --env $smokeEnv 2>&1
if ("$smokeGet" -notmatch 'PORT=8080' -or "$smokeGet" -notmatch 'RT_PORT=8083') { throw "STAGED env-set.js --get smoke FAILED: $smokeGet" }
Remove-Item $smokeEnv -Force -ErrorAction SilentlyContinue
Write-Host '  [OK] staged env-set smoke: PORT/RT_PORT round-trip'
$stageNode = Join-Path $Stage 'runtime\node.exe'
foreach ($f in @(
  'scripts\lib\dburl.cjs', 'scripts\lib\envfile.cjs', 'scripts\offline\install-offline.cjs',
  'scripts\start-windows.js', 'scripts\env-ensure.js', 'scripts\env-set.js',
  'scripts\service\hozor-service-tool.js', 'scripts\service\hozor-service-entry.js',
  'scripts\service\single-instance.cjs'
)) {
  $full = Join-Path $Stage $f
  # node --check works for .cjs; the .js service scripts are CJS too — check via the staged runtime
  & $stageNode --check $full 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "STAGED $f failed node --check — truncated/broken payload" }
}
Write-Host '  [OK] all staged entry-point scripts parse under the bundled runtime'

# ---------------------------------------------------------------- 8. ISCC
Step "[8/8] ISCC -> $ExeName"
$iscc = $env:ISCC
if (-not $iscc) {
  foreach ($cand in @("${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "${env:ProgramFiles}\Inno Setup 6\ISCC.exe")) {
    if (Test-Path $cand) { $iscc = $cand; break }
  }
}
if (-not $iscc) { $iscc = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source }
if (-not $iscc) { throw "ISCC.exe not found (choco install innosetup)" }
# NB: Inno's /F (OutputBaseFilename override) takes the name WITHOUT the
# extension — ISCC appends .exe itself (/F$name.exe produced name.exe.exe).
$ExeBase = "HozorPlus-v$Version-Windows-Offline-Setup"
& $iscc (Join-Path $Root 'installer\offline.iss') "/DAppVersion=$Version" "/DStageDir=$Stage" "/O$OutDir" "/F$ExeBase" 2>&1 | Select-Object -Last 4 | Out-Host
if ($LASTEXITCODE -ne 0) { throw "ISCC failed" }
$exe = Join-Path $OutDir $ExeName
if (-not (Test-Path $exe)) { throw "exe not produced at $exe" }
$size = (Get-Item $exe).Length
$hash = (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower()
"$hash  $ExeName" | Out-File (Join-Path $OutDir "$ExeName.sha256") -Encoding ascii
Write-Host ""
Write-Host "OFFLINE INSTALLER BUILT: $ExeName"
Write-Host ("  size : " + [math]::Round($size / 1MB, 1) + " MB ($size bytes)")
Write-Host "  sha256: $hash"
Write-Host "  runtime: $nodeVersion"
