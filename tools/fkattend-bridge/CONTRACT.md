# FK623 Bridge — JSON API Contract (v2.2.0)

The x86 bridge (`fkattend-bridge.ps1`, 32-bit PowerShell + **FK623Attend.dll**)
is the ONLY component allowed to talk to the NP756+ through the vendor SDK
(architecture decision D2: x86 DLLs never load inside the x64 Node process).
Since **v1.5.0** the bridge is **supervised** by HozorPlus itself
(`src/lib/bridge-supervisor.ts`, doc: `docs/BRIDGE-SUPERVISION.md`): started
hidden, restarted on crash, stopped cleanly — the user never runs, sees or
configures it.

```
HozorPlus (x64 Node/Next, :3000)  ── bridge-supervisor (managed child)
    │  localhost HTTP + auto token (env, never argv)          │
    ▼                                                          ▼
FK623 Bridge (32-bit PowerShell, 127.0.0.1:8765..8775) ── FK623Attend.dll
                                                          │ TCP 4238
                                                          ▼
                                                   NP756+ (192.168.1.75)
```

## Conventions

* Endpoint: `http://127.0.0.1:<port>` — **localhost only**, bound by the bridge
  itself; the port is chosen by the supervisor (8765 + fallback when busy).
* Token: generated per launch by the supervisor (`crypto.randomBytes(32)`) and
  delivered to the child ONLY through the `FKBRIDGE_TOKEN` environment variable
  — never on the command line, never in a file, never in the UI, never in Git.
  Every request except `/ping` carries `x-bridge-token: <token>`; wrong/missing
  token → `401`. The custom header forces a browser preflight, which blocks
  cross-site (CSRF) calls from web pages — combined with the loopback bind
  there is no network-reachable unauthenticated surface.
* Requests are **serialized** by the single-threaded HTTP loop → one device
  operation at a time; the bridge is a natural per-device mutex.
* Responses: JSON, UTF-8. `ok:false` carries a Persian `error` + machine-readable
  `code` (`CONNECT_FAILED` | `ENABLE_FAILED` | `LOAD_FAILED` | `AUTH` | `METHOD`
  | `NOT_FOUND` | `BRIDGE_ERROR`).
* **The network password is REQUEST-ONLY**: used for the single FK_ConnectNet
  call, never echoed, logged or written anywhere.
* **Log-data read-only + one clock write**: no endpoint empties/deletes
  punch logs. The ONLY write operation is the device CLOCK
  (`/device/clock/set`, added v2.2.0) — it sets the clock and NOTHING else;
  no log-related SDK call exists on that path and punch records are never
  altered or deleted by any endpoint.
* Keypad re-enable (`FK_EnableDevice(handle, 1)`) + `FK_DisConnect` are guaranteed
  in `finally`; restore/disconnect failures are logged distinctly and reported.
* Exit codes: `0` clean stop · `1` wrong architecture · `2` script error ·
  `3` port already in use (supervisor retries on the next port) ·
  `4` FK623Attend.dll not found.

## Endpoints

### GET/POST /ping
**Unauthenticated liveness** (supervisor readiness probe). Returns the minimum:
`{ "ok": true, "pid": 4242 }` — no paths, no version, no dllDir.

### POST /health  (token required)
Status: `{ "ok": true, "version": "2.0.0", "dllDir": "C:\\...\\bin",
"uptimeSec": 120, "pid": 4242, "probeExtras": false }`

### POST /shutdown  (token required)
Graceful stop: `{ "ok": true }` then the listener stops and the process exits 0.

### POST /device/test  (token required)
**Read-only connection probe** — connect → (optional serial/time probe in a
CHILD process, off by default) → disconnect. Never locks the keypad, never
reads logs, never writes.

Request:
```json
{ "machine": 1, "ip": "192.168.1.75", "port": 4238, "timeoutMs": 5000,
  "protocolType": 0, "password": 0, "license": 1261 }
```
Response (success):
```json
{ "ok": true, "serialNumber": null, "deviceTime": null, "latencyMs": 2104,
  "meta": { "machine": 1, "ip": "192.168.1.75", "port": 4238, "timeoutMs": 5000, "license": 1261 } }
```
Response (failure → HTTP 200, `ok:false`):
```json
{ "ok": false, "error": "اتصال به دستگاه برقرار نشد (کد -1 ...) ...", "code": "CONNECT_FAILED" }
```

### POST /device/read-logs  (token required)
**Full log pull** — exactly the sequence recorded successful on the real device:
`FK_ConnectNet → FK_EnableDevice(0) [must return exactly 1, else reading never starts]
→ FK_LoadGeneralLogData(handle, 0) [must return exactly 1] → FK_GetGeneralLogData loop
(ret 1 = record, -7 = normal end) → FK_EnableDevice(1) + FK_DisConnect in finally`.

Same request shape as `/device/test`. Response (success):
```json
{ "ok": true,
  "serialNumber": null,
  "deviceTime": null,
  "latencyMs": 2871, "connectMs": 240,
  "endCode": -7,                 // -7 = normal end (observed on the real device)
  "endCodeAbnormal": false,      // true when the end code was UNEXPECTED — never silently "complete"
  "records": [
    { "enrollNumber": 1001, "verifyMode": 1, "inOutMode": 1,
      "timestamp": "2026-11-15 19:44:47" }
  ],
  "meta": { "machine": 1, "ip": "192.168.1.75", "port": 4238, "timeoutMs": 5000, "license": 1261 } }
```

### POST /device/clock/get  (token required) — v2.2.0
**Read the device clock** — connect → `FK_GetDeviceTime_1` → disconnect.
Independent of log reads (own connection lifecycle; the single-threaded HTTP
loop serializes it against every other device operation). No keypad lock
(a pure read never locks, same rule as `/device/test`).

Request: same shape as `/device/test`.
Response (success):
```json
{ "ok": true,
  "deviceTime": "2026-12-17 14:03:55",   // EXACTLY as the device reported (device-local wall clock)
  "latencyMs": 812,
  "meta": { "machine": 1, "ip": "192.168.1.75", "port": 4238, "timeoutMs": 5000, "license": 1261 } }
```
Response (failure → HTTP 200, `ok:false`): `code` is
`CONNECT_FAILED` | `TIME_READ_FAILED` | `BRIDGE_ERROR`.

### POST /device/clock/set  (token required) — v2.2.0
**Set the device clock to a SERVER-computed time** — connect → keypad lock
(`FK_EnableDevice(handle,0)` must return 1, else the write never starts) →
`FK_SetDeviceTime_1` → restore + disconnect in `finally`. The bridge only
TRANSPORTS the six integer components; the reference clock is the HozorPlus
server (`Asia/Tehran`), never this machine's local clock. Logs are NEVER
cleared on this path (no log SDK call exists here).

Request:
```json
{ "machine": 1, "ip": "192.168.1.75", "port": 4238, "timeoutMs": 5000,
  "protocolType": 0, "password": 0, "license": 1261,
  "y": 2026, "mo": 12, "d": 17, "h": 14, "mi": 3, "s": 55 }
```
(all components validated server-side in the bridge: y 2000..2999, mo 1..12,
d 1..31, h 0..23, mi/s 0..59 — junk → `BAD_TIME`.)

Response (success):
```json
{ "ok": true, "setReturn": 1, "latencyMs": 1050, "meta": { ... } }
```
**The write's success is NOT a verified sync** — read-back verification and
the honest status model (SUCCESS / NO_CHANGE / FAILED / UNVERIFIED /
UNSUPPORTED) are owned by the caller (`src/lib/fk-clock.ts`), which always
re-reads the clock and compares with the reference before reporting SUCCESS.

Response (failure → HTTP 200, `ok:false`): `code` is
`CONNECT_FAILED` | `ENABLE_FAILED` | `BAD_TIME` | `TIME_SET_FAILED` | `BRIDGE_ERROR`.

#### Signatures (v2.2.0 — root-caused from the shipped DLLs)
`FK623Attend.dll` forwards ordinals 9/10/11/12 to `FKAttend.dll`
(import-by-ordinal, proven by parsing the PE import table). The bridge calls
the **_1 integer forms on the SAME FK623Attend.dll that owns the handle**
(a handle is never passed to another module):

```
FK_GetDeviceTime_1(handle, ref int y, ref int mo, ref int d, ref int h, ref int mi, ref int s)  // ordinal 10, ret 0x20
FK_SetDeviceTime_1(handle, int y, int mo, int d, int h, int mi, int s)                          // ordinal 12, ret 0x20
```

(The plain `FK_GetDeviceTime(handle, out …)`/`FK_SetDeviceTime(handle,
double OLE-DATE)` pair — ordinals 9/11, `ret 8`/`ret 0xc` — was identified
by disassembly but is deliberately NOT used: the packed/double layouts are
not documented for this SDK family; the `_1` forms are explicit integers.)

## The `workCode` rule (v2)

The confirmed `FK623Attend.dll` signature of `FK_GetGeneralLogData` returns
`enrollNumber / verifyMode / inOutMode / DateTime` — **no workCode**. The
bridge therefore emits records WITHOUT a `workCode` key, and HozorPlus treats
it as optional: `RawPunch.workCode` stays `''` and the raw payload omits the
key. **A fake value (e.g. a constant 0) is never fabricated.** (A bridge that
DOES return a workCode may include it; the field is optional on both sides.)

## Semantics on the HozorPlus side (src/lib/fkattend.ts)

* `timestamp` is Tehran wall clock → UTC via the shared DST-correct
  `tehranWallClockToUTC`, and kept verbatim in `RawPunch.punchTimeRaw`.
* `inOutMode`/`verifyMode` are stored RAW — the punch direction stays
  `UNKNOWN` until the vendor meaning is officially confirmed (never guessed).
* Idempotency: every record lands through the Phase-1 fingerprint dedupe —
  the recorded triple read of 2947 records imports nothing new on re-reads.

## Serial/time probes

`FK_GetSerialNumber` / `FK_GetDeviceTime` are NOT part of the recorded
successful call set → run (when explicitly enabled) in a crash-isolated child
process with the config piped via STDIN. Default in v2: **off** — out of the
critical connection path. **v2.2.0**: the probe's signatures were corrected
(`FK_GetDeviceTime_1` 7-ref-int form, on FK623Attend.dll — the v1.5.x probe
wrongly declared the 6-int form against FKAttend.dll); the production clock
operations use the dedicated `/device/clock/*` endpoints, not this probe.
