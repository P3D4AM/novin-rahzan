@echo off
REM ===========================================================================
REM CI helper (v1.9.0) — run INSTALL.bat NON-INTERACTIVELY on a windows runner
REM and propagate its real exit code. Used by .github/workflows/
REM installer-windows-e2e.yml; harmless to keep in the package (it never runs
REM on a user machine by itself).
REM
REM Usage:  install-run.bat [stdin-answer]
REM   no argument  -> stdin is nul: every set /p prompt takes its SAFE default
REM                    (undefined DBMODE -> empty database; undefined ASK ->
REM                    keep existing data) and every pause consumes EOF and
REM                    continues — a fully unattended install.
REM   "n" / "y"    -> that single line is piped as stdin (the first prompt
REM                    consumes it; later prompts hit EOF and take defaults).
REM Output is captured to install-run.log; the last 40 lines are echoed for
REM the CI log; the exit code of INSTALL.bat is returned unchanged.
REM ===========================================================================
setlocal
set "ANSWER=%~1"
if "%ANSWER%"=="" (
    cmd /c "INSTALL.bat < nul > install-run.log 2>&1"
) else (
    (echo %ANSWER%) | cmd /c "INSTALL.bat > install-run.log 2>&1"
)
set "CODE=%ERRORLEVEL%"
echo ================ INSTALL.bat output ^(tail^) ================
powershell -NoProfile -Command "if (Test-Path install-run.log) { Get-Content install-run.log -Tail 40 }"
echo =========================================================
echo INSTALL.bat exit code: %CODE%
endlocal & exit /b %CODE%
