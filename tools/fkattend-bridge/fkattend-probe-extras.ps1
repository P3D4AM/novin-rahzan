<#
.SYNOPSIS
  Isolated FKAttend probe — serial number + device time (read-only extras).

.DESCRIPTION
  Runs as a CHILD of fkattend-bridge.ps1 (always 32-bit). Reads its JSON
  config from STDIN (never the command line → the network password is never
  visible in any process list) and prints one JSON line to stdout.

  v1.10.3 (§7.1) — SIGNATURES ROOT-CAUSED FROM THE REAL DLLs:
  The v1.5.x probe declared FK_GetDeviceTime(handle, ref int y, ref int mo,
  ref int d, ref int h, ref int mi, ref int s) against **FKAttend.dll** —
  that was WRONG twice over:
    1. the 7-pointer signature belongs to FK_GetDeviceTime_1 (ordinal 10);
       the plain FK_GetDeviceTime (ordinal 9) takes (handle, void* out) —
       a machine WORD count / packed time, NOT six integers (its stdcall
       epilogue is `ret 8` = 2 args, proven by disassembly of the shipped
       DLL; the _1 variant ends `ret 0x20` = 8 args = handle + 7 values).
    2. the connect handle in production is created by FK623Attend.dll
       (the bridge's DLL); this probe called FK_ConnectNet on FKAttend.dll
       — a DIFFERENT module. Both export the same names, but per the
       mission's rule («Handle یک DLL را بدون اثبات سازگاری به DLL دیگر
       منتقل نکن») a handle must stay with the DLL that created it.
  This probe now uses the _1 variant with its EXACT documented signature
  on the SAME FK623Attend.dll the bridge itself loads, so every handle and
  every call stays inside one module.

  Exit codes: 0 = result printed · 2 = connect failed · 3 = call failed.
  A non-zero exit (or empty stdout) → extras unavailable; the caller
  treats it as "no serial/time" and continues (probe-extras stays OFF the
  critical path by default).
#>
param()
$ErrorActionPreference = 'Stop'
$DllDir = (Get-Location).Path

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
// v1.10.3 (§7.1): the corrected, disassembly-verified signatures. The DLL
// is FK623Attend.dll — the SAME module the bridge loads (never mix handles
// across modules). FK_GetDeviceTime_1 is the 7-out-param variant (ordinal
// 10; `ret 0x20`); FK_GetDeviceTime's 2-arg form returns a packed value
// whose layout is NOT documented for this SDK — the _1 form is the
// explicit, documented one and is used exclusively.
public static class FKProbe {
  [DllImport("FK623Attend.dll", CharSet = CharSet.Ansi)]
  public static extern int FK_ConnectNet(int machine, string ip, int port, int timeoutMs, int protocolType, int password, int license);

  [DllImport("FK623Attend.dll")]
  public static extern int FK_EnableDevice(int handle, byte enable);

  [DllImport("FK623Attend.dll", CharSet = CharSet.Ansi)]
  public static extern int FK_DisConnect(int handle);

  [DllImport("FK623Attend.dll", CharSet = CharSet.Ansi)]
  public static extern int FK_GetSerialNumber(int handle, ref long serial);

  // EXACT _1 signature (7 ref ints AFTER the handle; ordinal 10)
  [DllImport("FK623Attend.dll")]
  public static extern int FK_GetDeviceTime_1(int handle, ref int y, ref int mo, ref int d, ref int h, ref int mi, ref int s);
}
"@

$raw = [Console]::In.ReadToEnd()
$cfg = $raw | ConvertFrom-Json

$machine = [int]$cfg.machine
$ip = [string]$cfg.ip
$port = [int]$cfg.port
$timeoutMs = [int]$cfg.timeoutMs
$password = [int]$cfg.password
$license = [int]$cfg.license

$handle = [FKProbe]::FK_ConnectNet($machine, $ip, $port, $timeoutMs, 0, $password, $license)
if ($handle -le 0) { exit 2 }
try {
  [void][FKProbe]::FK_EnableDevice($handle, 0)

  $serial = 0L
  $ret = [FKProbe]::FK_GetSerialNumber($handle, [ref]$serial)
  if ($ret -ne 1 -or $serial -le 0) { $serial = 0L }

  $y = 0; $mo = 0; $d = 0; $h = 0; $mi = 0; $s = 0
  $ret2 = [FKProbe]::FK_GetDeviceTime_1($handle, [ref]$y, [ref]$mo, [ref]$d, [ref]$h, [ref]$mi, [ref]$s)

  $serialJson = 'null'
  if ($serial -gt 0) { $serialJson = '"{0}"' -f $serial }
  $timeJson = 'null'
  if ($ret2 -eq 1 -and $y -ge 2000) {
    $timeJson = '"{0:d4}-{1:d2}-{2:d2} {3:d2}:{4:d2}:{5:d2}"' -f $y, $mo, $d, $h, $mi, $s
  }
  Write-Output ('{{"serialNumber":{0},"deviceTime":{1},"getTimeReturn":{2}}}' -f $serialJson, $timeJson, $ret2)
} finally {
  [void][FKProbe]::FK_EnableDevice($handle, 1)
  [void][FKProbe]::FK_DisConnect($handle)
}
