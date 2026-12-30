@echo off
REM ===========================================================================
REM v1.9.2 -- DELAYED-EXPANSION-FREE installer + the STRICT DB state machine
REM           (the v1.9.2 completion of the v1.9.0/v1.9.1 audit fixes).
REM ===========================================================================
REM v1.9.0 started this file with `setlocal EnableDelayedExpansion`, which made
REM every path containing "!" silently corrupt (the marker is eaten while the
REM variable expands) -- a folder like C:\Ho!zor produced a broken DATABASE_URL,
REM a broken ROOT and a half-installed app. Persian (non-ASCII) paths corrupt
REM in a different way: the batch parser works in the console code page.
REM
REM v1.9.1 rules:
REM   * delayed expansion is DISABLED for the whole file -- "!", spaces and
REM     parentheses in the install path are safe everywhere
REM   * ROOT is extracted ONCE with delayed expansion off and frozen
REM   * no `!VAR!` remains: interactive prompts use goto-label flow instead
REM     of nested if-blocks (normal %VAR% expansion is exact there)
REM   * a path containing NON-ASCII characters (Persian, Arabic, ...) is
REM     detected and refused with a CLEAR message before anything is written
REM     -- cmd cannot run this batch reliably from such a folder; the user is
REM     told to move the folder (e.g. C:\HozorPlus) instead of getting a
REM     corrupted half-install
REM   * the file: DATABASE_URL is built by Node (scripts\dburl-from-path.mjs)
REM     with real UTF-8 percent-encoding -- the old batch string substitution
REM     only handled spaces and mangled "%" or "!" paths
REM ===========================================================================
setlocal DisableDelayedExpansion
title HozorPlus - Installer
rem v1.12.0: cd ONLY when the script folder really is the install root. A
rem truncated %~dp0 (observed: "D:\") used to drag the process to the drive
rem root, after which nothing could find package.json - and the "not found"
rem branch ended in a pause that waited forever on a hidden console.
if exist "%~dp0package.json" cd /d "%~dp0"

REM ---- v1.10.3: /UNATTENDED flag (the EXE installer runs the same batch) ----
REM The wizard-driven .exe installer invokes INSTALL.bat /UNATTENDED after
REM copying the tree: every interactive prompt takes its SAFE default
REM (existing data is KEPT, fresh DB starts EMPTY) so a silent install is
REM deterministic. Everything else - backup, migrations, build - is
REM identical to the interactive path.
set "UNATTENDED="
if /i "%~1"=="/UNATTENDED" set "UNATTENDED=1"

REM ---- v1.12.0: /PORT=<n> and /LAN=<0|1> (passed by the .exe installer) ----
REM The port is durable configuration: stage 6 writes it to .env, so the
REM launchers AND the Windows Service keep using it after a reboot. A
REM missing/invalid /PORT leaves the existing value (or 3000) untouched.
set "PORT_ARG="
set "LAN_ARG="
REM BOUNDED loop: a shift/goto loop must never be able to spin forever on a
REM silent runner (an unattended CI step has no console to unblock it). The
REM counter is the hard stop - %HOZOR_ARGN% is read on a SEPARATE line because
REM inside one parenthesized block it would expand before the set /a runs.
set /a HOZOR_ARGN=0
:parse_args
if "%~1"=="" goto args_parsed
set "ARG=%~1"
if /i "%ARG:~0,6%"=="/PORT=" set "PORT_ARG=%ARG:~6%"
if /i "%ARG:~0,5%"=="/LAN=" set "LAN_ARG=%ARG:~5%"
shift
set /a HOZOR_ARGN+=1
if %HOZOR_ARGN% GEQ 12 goto args_parsed
goto parse_args
:args_parsed
if defined PORT_ARG (
    echo   Install port: %PORT_ARG%  ^(web^) / port+3  ^(realtime^)
) else (
    echo   Install port: default ^(3000^) - an existing value is kept
)
echo.

REM ---- resolve install folder (parent of this script) ----
REM v1.12.0: %~dp0 can arrive TRUNCATED when the batch is started by another
REM program (observed on CI: "Install folder: D:\"). The script directory is
REM still the truth, so try it first; when package.json is not there, fall
REM back to the CURRENT directory - every launcher (START.bat, the service,
REM the installer step) starts the batch in the install root. Getting this
REM wrong used to end in a "package.json not found" + pause that waited
REM forever for a key press that never comes (a 70-minute silent hang).
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
rem NB: the three lines below are TOP-LEVEL on purpose - expanding %ROOT%
rem inside a parenthesized block is the v1.9.1 delayed-expansion bug that
rem this suite pins.
if exist "%ROOT%\package.json" goto :root_ok
if exist "%CD%\package.json" set "ROOT=%CD%"
:root_ok

REM ---- app version comes from package.json (single source of truth - never hardcode) ----
set "APPVER="
for /f "delims=" %%v in ('node -p "require('./package.json').version"') do set "APPVER=%%v"
if not defined APPVER set "APPVER=?"

echo ==========================================================
echo   HozorPlus  -  Attendance Management System  v%APPVER%
echo   Windows Installer
echo ==========================================================
echo.
echo   Install folder: %ROOT%
echo.

if not exist "%ROOT%\package.json" (
    echo [ERROR] package.json not found in this folder.
    echo         Extract the FULL zip archive first, then run INSTALL.bat.
    rem a pause here waits FOREVER on an unattended/hidden console
    if not defined UNATTENDED pause
    exit /b 1
)

echo   NOTE: a folder path WITHOUT spaces is recommended
echo         ^(e.g. C:\HozorPlus^). Internet is required once for setup.
echo.

REM ================== 1) Node.js ==================
echo [1/8] Checking Node.js and npm ...
where node >nul 2>nul
if errorlevel 1 (
    echo.
    echo   Node.js was not found on this computer.
    echo   Trying automatic installation with winget ...
    where winget >nul 2>nul
    if errorlevel 1 (
        echo.
        echo   [!] winget is not available either.
        echo       Please download and install Node.js LTS from:
        echo       https://nodejs.org
        echo       then run INSTALL.bat again.
        echo.
        if not defined UNATTENDED pause
        exit /b 1
    )
    winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
    where node >nul 2>nul
    if errorlevel 1 (
        echo.
        echo   [OK] Node.js was installed, but PATH needs a fresh console:
        echo        CLOSE this window and run INSTALL.bat once more.
        echo.
        if not defined UNATTENDED pause
        exit /b 0
    )
)

for /f "tokens=1 delims=." %%a in ('node -p process.versions.node') do set "NODEMAJ=%%a"
if %NODEMAJ% LSS 20 (
    echo   [!] Node.js v%NODEMAJ% detected - version 20 or newer is required.
    echo       Please update Node.js from https://nodejs.org and run again.
    if not defined UNATTENDED pause
    exit /b 1
)
for /f "delims=" %%v in ('node -v') do echo   [OK] Node.js %%v

REM ---- npm must be present too (ships with Node.js, but a broken PATH breaks it) ----
where npm >nul 2>nul
if errorlevel 1 (
    echo.
    echo   [ERROR] npm was not found on this computer.
    echo           npm ships with Node.js - if node works but npm does not,
    echo           your PATH is broken. Reinstall Node.js LTS from https://nodejs.org
    echo           then run INSTALL.bat again.
    echo.
    if not defined UNATTENDED pause
    exit /b 1
)
for /f "delims=" %%v in ('npm -v') do echo   [OK] npm %%v

REM ================== 1b) path-safety check ==================
REM NON-ASCII characters in the install path (Persian, Arabic, ...) cannot be
REM handled reliably by the Windows batch language: this file is parsed in the
REM console code page, so the path would corrupt somewhere in the 8 stages
REM below. Refuse LOUDLY before anything is written - never half-install.
REM v1.9.2 hotfix: the failure branches are GOTO LABELS, never nested
REM if-blocks. When %ROOT% expands INSIDE a parenthesized block and the path
REM contains ")" (e.g. "C:\Ho!zor Plus\Installer (E2e)"), that injected paren
REM CLOSES the block early and re-associates the "else" with the outer if -
REM so a PASSED check (exit 0) printed "could not be verified" and stopped
REM the install (proven on a real Windows runner - workflow scenario S10).
REM At top level %ROOT% expands exactly, like the "Install folder:" line above.
node -e "if(/[^\x20-\x7E]/.test(process.argv[1]||'')){console.error('NON_ASCII_PATH');process.exit(3)}" "%ROOT%"
if errorlevel 3 goto :pathfail_nonascii
if errorlevel 1 goto :pathfail_unknown

REM ================== 1c) DATABASE_URL (built by Node - correct for every safe path) ==================
REM The old batch substitution (spaces only) mangled "%%" and could not handle
REM anything unusual. v1.9.2 hotfix 2: the helper now emits the RAW path
REM (forward slashes, NO percent-encoding) - Prisma does NOT percent-decode
REM file: URLs (proven against Prisma 6.19.2: an encoded URL creates a
REM literal "%21"-style junk directory at the drive root), so the URL must
REM BE the path. Batch-safe at every use site: the for /f capture expands a
REM for-variable (%%L - expanded AFTER block parsing, so spaces/parens/! in
REM the value cannot break a block), and both later uses are top-level
REM QUOTED lines (pinned by test-installer-bat.ts: no %DBURL% expansion
REM inside a parenthesized block).
set "DBURL="
for /f "usebackq delims=" %%L in (`node scripts\dburl-from-path.mjs "%ROOT%\db\custom.db"`) do set "DBURL=%%L"
if not defined DBURL (
    echo.
    echo   [ERROR] Could not build the database URL for this folder.
    goto :fail
)
set "DATABASE_URL=%DBURL%"

REM ================== 2) packages ==================
echo.
echo [2/8] Installing npm packages  ^(5-10 minutes, one time only^) ...
REM --ignore-scripts=false: even if the machine's npm policy disables install
REM scripts, the native dependencies (SWC, esbuild, sharp, Prisma engines) MUST
REM be allowed to install properly. The allowScripts field in package.json
REM (npm 11+) pre-approves exactly the reviewed packages that need install
REM scripts (see docs/INSTALLER-NPM-SCRIPTS.md).
call npm install --no-audit --no-fund --ignore-scripts=false
if errorlevel 1 (
    echo.
    echo   [ERROR] npm install failed ^(stage 2/8^).
    echo           Common causes: no internet connection, antivirus blocking
    echo           node_modules writes, or a locked folder. Fix the cause above
    echo           and run INSTALL.bat again.
    goto :fail
)

REM ================== 3) prisma client ==================
REM ORDER FIX (v1.8.1): the Prisma client MUST be generated BEFORE the native
REM verification runs - the verifier checks the generated client and the engine
REM file that `prisma generate` copies into it. The old order (verify before
REM generate) reported a healthy install as broken.
echo.
echo [3/8] Generating Prisma client ...
call npx prisma generate
if errorlevel 1 (
    echo.
    echo   [ERROR] Prisma Client generation failed ^(stage 3/8^).
    echo           The npx prisma generate output above contains the exact
    echo           cause ^(schema error, engine download failure, or disk
    echo           permission^). Fix THAT cause and run INSTALL.bat again.
    goto :fail
)

REM ================== 4) native + Prisma verification ==================
REM Full check of the platform's native dependencies: the Prisma query engine
REM file for THIS operating system (query_engine-windows.dll.node on Windows),
REM the generated client, esbuild, SWC and sharp. Every [X] line names the
REM EXACT missing item - there is no single generic fix message.
echo.
echo [4/8] Verifying native dependencies and Prisma ...
node scripts\verify-native.js
if errorlevel 1 (
    echo.
    echo   [ERROR] Native dependency verification failed ^(stage 4/8^).
    echo           The [X] lines above state the EXACT missing item and its
    echo           expected location. Fix that specific item and run
    echo           INSTALL.bat again - do NOT guess a generic npm policy fix.
    goto :fail
)

REM ================== 4b) backup the EXISTING database (upgrade safety) ==================
REM v1.9.3 (task 1.2/13): an UPGRADE (db file already present) takes a valid
REM backup BEFORE the schema is touched. GOTO-label flow on purpose - %ROOT%
REM must never expand inside a parenthesized block (a ")" in the install path
REM would close the block early - the v1.9.2 hotfix lesson).
if not exist "%ROOT%\db\custom.db" goto :skipbackup
REM v1.10.2 (REAL-upgrade fix): an existing db ALSO switches stages 5/5b to
REM MIGRATE-FIRST order (see the comment at stage 5). Batch-safe: plain set
REM outside any parenthesized block.
set "UPGRADE=1"
echo.
echo [4b/8] Backing up the existing database ^(upgrade safety^) ...
call npx tsx scripts\db-admin.ts backup
if errorlevel 1 (
    echo.
    echo   [ERROR] Database backup FAILED ^(stage 4b/8^).
    echo           The upgrade STOPS here - never continue without a valid
    echo           backup. Free disk space, close programs using db\custom.db
    echo           and run INSTALL.bat again. Your data was NOT changed.
    goto :fail
)
echo   [OK] Backup created inside db\backups
goto :afterbackup
:skipbackup
set "UPGRADE="
echo.
echo [4b/8] No existing database - fresh install, no backup needed.
:afterbackup

REM ================== 5) database schema ==================
REM v1.10.2 (REAL-upgrade fix, proven by scripts/verify-upgrade-v1102.ts):
REM on an UPGRADE the old database still HAS rows when this stage starts,
REM and `prisma db push` REFUSES to add the new UNIQUE constraint
REM Notification^(userId, dedupeKey^) to a non-empty table without
REM --accept-data-loss (prisma warning: "If there are existing duplicate
REM values, this will fail"). The installer NEVER uses --accept-data-loss
REM (v1.10.1 removed it deliberately - with that flag a REAL data loss
REM would proceed silently). The versioned migrations are existence-guarded
REM and create that constraint themselves SAFELY (CREATE ... IF NOT EXISTS -
REM no data loss possible), so on an UPGRADE the migrations run FIRST and
REM the push afterwards converges with ZERO warnings ("Your database is
REM now in sync", exit 0). On a FRESH install the original order is kept
REM (push creates everything; the migrations are then clean no-ops - proven
REM by the CI fresh-install job on every push).
if not defined UPGRADE goto :pushfirst
echo.
echo [5/8] Upgrade detected: data migrations BEFORE schema convergence ...
goto :runmigrations
:pushfirst
echo.
echo [5/8] Creating SQLite database schema ...
if not exist "%ROOT%\db" mkdir "%ROOT%\db"
call npx prisma db push --skip-generate
if errorlevel 1 (
    echo.
    echo   [ERROR] Database schema creation failed ^(stage 5/8^).
    echo           The prisma db push output above contains the exact cause
    echo           ^(schema engine missing, locked .db file, bad DATABASE_URL^).
    goto :fail
)
:runmigrations

REM ================== 5b) data migrations (idempotent) ==================
REM v1.9.3 (task 1.2): the versioned data migrations run on EVERY install
REM AFTER the schema push and BEFORE build/start. Both are idempotent and
REM existence-guarded - on a fresh database they are clean no-ops; on an
REM upgraded database they complete exactly what is missing and log
REM examined/added/already-present counts (never a half-migrated state: a
REM failure stops the installer with a clear stage message).
echo.
echo [5b/8] Running data migrations ^(idempotent^) ...
node scripts\migrate-v1.9.2.mjs up
if errorlevel 1 (
    echo.
    echo   [ERROR] Data migration v1.9.2 failed ^(stage 5b/8^).
    echo           The migration output above names the exact cause. The
    echo           database backup from stage 4b is untouched - fix the cause
    echo           and run INSTALL.bat again.
    goto :fail
)
node scripts\migrate-v1.9.3.mjs up
if errorlevel 1 (
    echo.
    echo   [ERROR] Data migration v1.9.3 failed ^(stage 5b/8^).
    echo           The migration output above names the exact cause. The
    echo           database backup from stage 4b is untouched - fix the cause
    echo           and run INSTALL.bat again.
    goto :fail
)
node scripts\migrate-v1.10.0.mjs up
if errorlevel 1 (
    echo.
    echo   [ERROR] Data migration v1.10.0 failed ^(stage 5b/8^).
    echo           The migration output above names the exact cause. The
    echo           database backup from stage 4b is untouched - fix the cause
    echo           and run INSTALL.bat again.
    goto :fail
)
node scripts\migrate-v1.10.3.mjs up
if errorlevel 1 (
    echo.
    echo   [ERROR] Data migration v1.10.3 failed ^(stage 5b/8^).
    echo           The migration output above names the exact cause. The
    echo           database backup from stage 4b is untouched - fix the cause
    echo           and run INSTALL.bat again.
    goto :fail
)
REM v1.10.2: UPGRADE path only - converge the schema AFTER the migrations.
REM Flagless and warning-free: the migrations already added every risky
REM constraint safely, so the push has nothing left to warn about (proven
REM by scripts/verify-upgrade-v1102.ts - exit 0, "now in sync").
if not defined UPGRADE goto :afterschema
echo.
echo [5c/8] Converging the database schema after migrations ^(upgrade path^) ...
call npx prisma db push --skip-generate
if errorlevel 1 (
    echo.
    echo   [ERROR] Schema convergence failed ^(stage 5c/8^).
    echo           The prisma db push output above contains the exact cause.
    echo           The database backup from stage 4b is untouched - fix the
    echo           cause and run INSTALL.bat again.
    goto :fail
)
:afterschema

REM ================== 6) .env (PRESERVE existing variables) ==================
echo.
echo [6/8] Writing .env ^(existing variables and secrets are preserved^) ...
node scripts\env-ensure.js "DATABASE_URL=%DBURL%"
if errorlevel 1 (
    echo.
    echo   [ERROR] Writing .env failed ^(stage 6/8^).
    echo           Check disk permissions for the install folder.
    goto :fail
)
REM v1.12.0: the chosen port is durable configuration (see the /PORT block).
REM RT_PORT follows the web port (+3) so a second install on another port
REM never fights over the realtime socket. NB: %RT_PORT_ARG% is used on a
REM SEPARATE line - inside one parenthesized block it would expand empty.
if defined PORT_ARG set /a RT_PORT_ARG=%PORT_ARG%+3 2>nul
if defined PORT_ARG node scripts\env-set.js "PORT=%PORT_ARG%" "RT_PORT=%RT_PORT_ARG%"
if defined PORT_ARG if errorlevel 1 (
    echo   [ERROR] Writing PORT to .env failed ^(stage 6/8^).
    goto :fail
)

REM ================== 7) database init ==================
REM Phase 1 rules:
REM   * database content is detected from REAL row counts - NEVER from the
REM     file size (a small file is NOT an empty database)
REM   * an existing database is KEPT by default
REM   * reset/demo-seed requires explicit confirmation and takes a backup first
REM v1.9.0: the DB_STATE value is matched EXPLICITLY and an UNKNOWN state is
REM an ERROR - never treated as an empty database (that could seed over
REM existing data).
REM v1.9.1: the branch dispatch uses goto labels (NO delayed expansion) so a
REM path with "!" or the interactive answers work exactly the same.
REM v1.9.2 (DB state machine): NO_SCHEMA and NO_FILE are ERRORS, not fresh
REM states. Stage 5 (prisma db push) has already run by this point, so a
REM missing file or an unreadable schema means something is genuinely wrong
REM (corrupted / locked / incompatible database, or DATABASE_URL pointing
REM somewhere unexpected) - the installer STOPS with a clear message instead
REM of the old "treat it as a fresh database" (which could seed over data the
REM detector failed to read). ONLY EMPTY (schema present, no business rows)
REM offers the fresh-install choice, and its input is now VALIDATED: only
REM 1 / 2 / Enter are accepted; any other answer re-asks, and after 5
REM invalid answers the installer stops cleanly (no silent default).
echo.
echo [7/8] Initializing database ...
set "DB_STATE="
for /f "usebackq delims=" %%L in (`call npx tsx scripts\db-admin.ts status 2^>^&1 ^| findstr /B "DB_STATE="`) do set "%%L"
if not defined DB_STATE (
    echo   [ERROR] Database status could not be read.
    goto :fail
)
echo   Database state: %DB_STATE%

if "%DB_STATE%"=="DATA" goto :statedata
if "%DB_STATE%"=="EMPTY" goto :freshdb
if "%DB_STATE%"=="NO_SCHEMA" goto :noschema
if "%DB_STATE%"=="NO_FILE" goto :nofile
echo.
echo   [ERROR] Unknown database state: %DB_STATE%
echo           The installer only proceeds on a state it understands
echo           ^(DATA / EMPTY / NO_SCHEMA / NO_FILE^). Nothing was changed.
goto :fail

:noschema
echo.
echo   [ERROR] The database file exists but its schema could not be read
echo           ^(DB_STATE=NO_SCHEMA^). Stage 5 ^(prisma db push^) just ran
echo           successfully, so an unreadable schema at this point means a
echo           real problem: a corrupted, locked or incompatible database.
echo           The installer NEVER treats this state as an empty database -
echo           that could seed over data it failed to read. Nothing was
echo           changed by this stage.
echo           Fix: close any program using db\custom.db, restore a backup
echo           from db\backups, or delete the file manually only if you are
echo           SURE it contains nothing you need - then run INSTALL.bat again.
goto :fail

:nofile
echo.
echo   [ERROR] No database file exists even though stage 5 ^(prisma db push^)
echo           reported success ^(DB_STATE=NO_FILE^). The DATABASE_URL most
echo           likely points somewhere unexpected, or the file was removed
echo           in the middle of the installation. The installer stops here -
echo           it does NOT assume a fresh install on an unexplained state.
echo           Fix: check the .env file and the db folder, then run
echo           INSTALL.bat again.
goto :fail

:statedata
echo.
echo   An existing database was found ^(persons / punches / attendance^).
echo   Default: your data is KEPT - nothing is deleted.
if defined UNATTENDED (
    echo   [unattended] Keeping the existing data untouched.
    set "DBMODE=KEEP"
    goto :afterdb
)
set "ASK="
set /p "ASK=   Reset the database and load fresh DEMO data? [y/N]: "
if /i "%ASK%"=="y" (
    call npx tsx scripts\db-admin.ts seed --yes
    if errorlevel 1 goto :fail
    set "DBMODE=DEMO"
) else (
    echo   Keeping the existing data untouched.
    set "DBMODE=KEEP"
)
goto :afterdb

:freshdb
echo.
echo   Choose the initial database content:
echo     [1] Empty database  ^(recommended - schema ready, no sample data^)
echo     [2] Demo data       ^(sample organization for trying the software^)
if defined UNATTENDED (
    echo   [unattended] Empty database ^(the recommended default^).
    set "DBMODE=1"
    goto :dbempty
)
set "DBMODE="
set /p "DBMODE=   Enter 1 or 2 [default 1]: "
if not defined DBMODE set "DBMODE=1"
if "%DBMODE%"=="1" goto :dbempty
if "%DBMODE%"=="2" goto :dbdemo
REM v1.9.2: the answer is VALIDATED - anything except 1, 2 or Enter (empty)
REM re-asks the question; after 5 invalid answers the installer stops with
REM a clear error instead of silently running the default path.
echo.
echo   [!] The answer was not understood - enter 1 or 2, or press Enter
echo       for the recommended default ^(1 = empty database^).
set /a FRESH_INVALID=FRESH_INVALID+1
if %FRESH_INVALID% GEQ 5 (
    echo.
    echo   [ERROR] Too many invalid answers - the installer stops without
    echo           changing the database. Run INSTALL.bat again.
    goto :fail
)
goto :freshdb

:dbempty
call npx tsx scripts\db-admin.ts ensure-admin
if errorlevel 1 goto :fail
set "DBMODE=EMPTY"
goto :afterdb

:dbdemo
call npx tsx scripts\db-admin.ts seed --yes
if errorlevel 1 goto :fail
set "DBMODE=DEMO"
goto :afterdb

:afterdb

REM ================== 7b) version stamp (upgrade awareness) ==================
REM v1.9.3 (task 13/14): record the installed version IN the database so the
REM NEXT upgrade can report what it is upgrading from. The PREV_VERSION line
REM printed by the CLI is captured and shown (top-level for /f capture -
REM batch-safe for every install path).
set "PREV_VERSION="
for /f "usebackq delims=" %%L in (`call npx tsx scripts\db-admin.ts stamp-version 2^>^&1 ^| findstr /B "PREV_VERSION="`) do set "%%L"
echo.
if not "%PREV_VERSION%"=="" echo   Upgraded from version: %PREV_VERSION%
echo   Installed version recorded: v%APPVER%

REM ================== 8) build (serialized, lock-guarded) ==================
echo.
echo [8/8] Building production bundle  ^(a few minutes^) ...
node scripts\build-with-lock.js
if errorlevel 1 (
    echo.
    echo   [ERROR] Production build failed ^(stage 8/8^).
    echo           The build output above contains the exact error.
    goto :fail
)

REM ================== done ==================
REM v1.10.1 (final-audit S12-item16): DESKTOP SHORTCUT - a .lnk pointing at
REM START.bat on the PUBLIC desktop, created via PowerShell WScript.Shell
REM (works on every Windows 10/11; %ROOT% may contain spaces, parentheses and
REM even '!' - the value is passed as a single quoted argument, and delayed
REM expansion is OFF for the whole file, so nothing re-parses it). Failure is
REM NON-FATAL (an isolated desktop must never fail the install) but reported.
set "LNKNAME=HozorPlus.lnk"
set "LNKPATH=%PUBLIC%\Desktop\%LNKNAME%"
if not defined PUBLIC set "LNKPATH=%USERPROFILE%\Desktop\%LNKNAME%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$d=[Environment]::GetFolderPath('Desktop'); $l=Join-Path $d 'HozorPlus.lnk'; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($l); $s.TargetPath='%ROOT%\START.bat'; $s.WorkingDirectory='%ROOT%'; $s.Description='HozorPlus - v%APPVER%'; $s.Save(); if (Test-Path $l) { exit 0 } else { exit 1 }" >nul 2>&1
if errorlevel 1 (
    echo   [NOTE] Could not create the desktop shortcut - start via START.bat.
) else (
    echo   Desktop shortcut created:  %LNKPATH%
)

REM ================== 6b) LAN access (v1.12.0) ==================
REM The app binds 0.0.0.0, so the firewall is the only gate. PowerShell is
REM used (objects, not netsh text: netsh output is LOCALIZED). NON-FATAL: a
REM domain policy may forbid it and the app still works on this machine.
if "%LAN_ARG%"=="1" if defined PORT_ARG set /a RT_PORT_ARG=%PORT_ARG%+3 2>nul
if "%LAN_ARG%"=="1" if defined PORT_ARG powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-NetFirewallRule -DisplayName 'HozorPlus*' -ErrorAction SilentlyContinue ^| Remove-NetFirewallRule -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName 'HozorPlus Web' -Direction Inbound -Protocol TCP -LocalPort %PORT_ARG% -Action Allow -Profile Any ^| Out-Null; New-NetFirewallRule -DisplayName 'HozorPlus Realtime' -Direction Inbound -Protocol TCP -LocalPort %RT_PORT_ARG% -Action Allow -Profile Any ^| Out-Null" >nul 2>&1
if "%LAN_ARG%"=="1" if defined PORT_ARG if errorlevel 1 (
    echo   [NOTE] Could not create the firewall rules - LAN access stays blocked.
    echo          Enable it later from Settings ^> Network ^(run as administrator^).
)
if "%LAN_ARG%"=="1" if defined PORT_ARG if not errorlevel 1 echo   Firewall: inbound TCP %PORT_ARG% ^(%RT_PORT_ARG% realtime^) allowed for LAN access.
echo.
echo ==========================================================
echo   INSTALLATION COMPLETE  -  HozorPlus v%APPVER%
echo ==========================================================
echo.
echo   1.  Double-click  START.bat  to run the application
if defined PORT_ARG (
    echo   2.  The browser opens at  http://localhost:%PORT_ARG%
) else (
    echo   2.  The browser opens at  http://localhost:3000
)
if "%LAN_ARG%"=="1" if defined PORT_ARG echo   2b. LAN: http://THIS-PC-IP:%PORT_ARG%  ^(firewall rule created^)
if "%DBMODE%"=="DEMO" (
    echo   3.  Demo login:  admin / admin123      ^(more in README.md^)
) else if "%DBMODE%"=="EMPTY" (
    echo   3.  First login: open the file  db\FIRST-LOGIN.txt
    echo       ^(a random admin password was generated for you^)
) else (
    echo   3.  Login with your existing user accounts ^(data was preserved^)
)
echo.
echo   To stop the app: close the server window or run STOP.bat
echo   On first run Windows Firewall may ask for permission -
echo   click "Allow access" if you want LAN access from other PCs.
echo.
echo   Novin Pardaz devices ^(NP756+, NP746, NP770 ...^):
echo     - register the device here with its SERIAL NUMBER
echo     - on the device: Communication menu -> Server address = THIS PC's IP
echo       Server port = 5005   ^(allow port 5005 in Windows Firewall^)
echo     - attendance logs then stream in automatically, real-time.
echo.
echo   NP756+ via the official FK623 SDK ^(recommended, read-only^):
echo     - the 7 vendor SDK DLLs ^(FK623Attend.dll + companions^) are
echo       PRE-INSTALLED in  tools\fkattend-bridge\bin  - nothing to copy.
echo     - just add the device ^(IP + port 4238 + network password^).
echo       The connection service starts and manages itself - no scripts,
echo       no windows, no tokens. See README.md for details.
echo.
if not defined UNATTENDED pause
exit /b 0

REM ================== path-safety failure labels (v1.9.2 hotfix) ==================
REM Top-level echo of %ROOT% is paren-safe: the "Install folder:" banner at the
REM top of this file already proves the path echoes exactly from any folder.
:pathfail_unknown
echo.
echo   [ERROR] The install folder path could not be verified.
echo.
if not defined UNATTENDED pause
exit /b 1

:pathfail_nonascii
echo.
echo   [ERROR] The install folder path contains non-English characters:
echo           %ROOT%
echo.
echo           The Windows command interpreter cannot run the installer
echo           from such a folder - the path would be corrupted and the
echo           installation would fail halfway.
echo.
echo           FIX: move the extracted folder to a simple English path,
echo           for example:   C:\HozorPlus
echo           then run INSTALL.bat again. Nothing was changed yet.
if not defined UNATTENDED pause
exit /b 1

:fail
echo.
echo   [ERROR] Installation failed. See the messages above.
echo   Common fixes:
echo     - check your internet connection
echo     - extract to a short path without spaces ^(C:\HozorPlus^)
echo     - make sure Node.js 20+ is installed ^(node -v^)
echo     - if a previous installation is RUNNING, close it first
if not defined UNATTENDED pause
exit /b 1
