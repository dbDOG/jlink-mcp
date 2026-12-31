# Fork Changes (`0.8.0-fwdbg.2`)

This repository is a source-only MIT fork derived from [Klievan/jlink-mcp](https://github.com/Klievan/jlink-mcp) (`v0.8.0`, commit `ad0c023946ee5400bf5a87f739bef0595cccef97`, `Copyright (c) 2026 The Sprk Factory`). Modifications are `Copyright (c) 2026 dbDOG`.

All upstream MIT license terms and copyright notices are preserved verbatim in [LICENSE](LICENSE).

## Summary of Changes Over Upstream `v0.8.0`

1. **Single-Shot GDB Server Startup & SEGGER `-log` Diagnostics** (`src/probe/segger-log.ts`, `src/probe/jlink.ts`, `src/mcp/server.ts`, `src/utils/process-manager.ts`):
   - Extended `gdb_server_start` with `{ maxAttempts?: 1..5, seggerLog?: boolean, logDir?: string }` (default `maxAttempts=1` for strict single-shot bringup and unique non-overwriting SEGGER log filenames).
   - Exposed `lastStartDiagnostics` and recent server output in `gdb_server_status`.
2. **Explicit Exit Policies & Graceful Detach** (`src/mcp/server.ts`, `src/gdb/gdb-client.ts`, `src/probe/backend.ts`, `src/probe/jlink.ts`):
   - Extended `gdb_disconnect` and `gdb_server_stop` with `{ exitPolicy?: "leave-halted" | "leave-running" | "reset", authorizeReset?: boolean, resetHalt?: boolean }`.
   - Enforces safe teardown ordering (`stop RTT -> halt & verify -> clear breakpoints -> safe debug-hardware disarm -> optional monitor go -> $D detach -> quit`), skips `quit` on failed detach to prevent `$vKill`/`$k`, propagates `DisconnectHandoff` between disconnect and server stop, keeps `exitPolicy: "reset"` deferred pending post-reset verification, and reports `finalMcuState: "unknown"` honestly when post-detach physical state is unobserved.
3. **Atomic Short-Halt Experiment (`gdb_short_halt_experiment`, 49th MCP Tool)**:
   - Pre-warms GNU GDB MI before touching hardware, starts a single-shot server with unique SEGGER `-log`, attaches immediately, optionally collects `minimal-core` state if soft budget reserve permits, runs mandatory cleanup + `monitor go` + clean `$D` detach/stop, and measures real `JLINK_Halt -> JLINK_Go/GoEx` duration from the SEGGER log (`timingGuarantee: "best-effort-soft-budget"`).
4. **Safe Cortex-M `DEMCR` Read-Modify-Write Disarm**:
   - Replaces unconditional `DEMCR = 0` write during debug-hardware disarm with strict Read-Modify-Write on `DEMCR` (`0xE000EDFC`), clearing **only** session-owned `VC_CORERESET` (bit 0) while strictly preserving `DEMCR.TRCENA` (bit 24), `MON_*` (bits 16–19), `DWT_CTRL.CYCCNTENA`, and `DWT_CYCCNT`.
   - Reports structured 4-stage `demcrState` (`preAttachRaw: "unknown"`, `beforeCleanup`, `writtenValue`, `afterCleanup`, `trcenaPreserved`, `dwtCyccntenaPreserved`).
5. **Windows & Cross-Platform Non-Destructive Async GDB Interrupt, No-Silent-Reconnect & Event-Driven `wait()`** (`src/gdb/gdb-client.ts`, `src/probe/jlink.ts`, `src/probe/backend.ts`, `src/mcp/server.ts`):
   - Enables `set mi-async on` **before** `target remote`, dispatches `continue` via `-exec-continue`, and interrupts running targets via out-of-band MI `<token>-exec-interrupt` on the same GDB PID and TCP connection, waiting for a real `*stopped` event (never treating `^done` alone as halted).
   - Strictly forbids `ChildProcess.kill("SIGINT")` on Windows (`win32`) where libuv calls `TerminateProcess`.
   - Eliminates silent GDB respawn, `JLinkExe` fallback, and false `"CPU halted"` reports in `halt()` / `ensureGdbSession()` / `gdb_command` when GDB crashes, loses remote connection, or times out.
   - Replaces `wait()` polling with event-driven process/session/remote liveness monitoring.
   - **Verification Status**: Offline verified via `408` unit tests and `14` Windows `arm-none-eabi-gdb` + loopback RSP stub scenarios; historical internal hardware-tested build `0.8.0-local.2-rc.1` passed single-bench Windows + ARM Cortex-M4 + J-Link SWD hardware verification. Other MCUs, probes, OS hosts, `exitPolicy: "reset"`, and freshly rebuilt `0.8.0-fwdbg.2` artifacts remain pending bench verification on the target environment.
6. **Official Fork Release Manifest Alignment (`0.8.0-fwdbg.2`)**:
   - Synchronized `package.json` (`"private": true`), `package-lock.json`, `server.json`, `.claude-plugin/plugin.json`, and `.claude-plugin/marketplace.json` to `0.8.0-fwdbg.2` and `dbDOG` (`io.github.dbDOG/jlink-mcp`) so dynamic `packageVersion()` (`src/utils/version.ts`) reports `0.8.0-fwdbg.2` during MCP `initialize` without impersonating upstream `Klievan`.
   - Internal npm package `"name": "jlink-mcp"` is retained strictly because `src/utils/version.ts` verifies `pkg.name === "jlink-mcp"`; `"private": true` blocks accidental npm publishing.
7. **Multi-MCP Instance Coexistence & Current Locking Boundary**:
   - Multiple `jlink-mcp` processes may coexist on one host. One physical probe/port must not be driven concurrently by multiple sessions.
   - **Limitation**: `jlink-mcp` does not implement a cross-process OS atomic probe mutex across independent server processes or external IDEs in this release; enforce single-probe exclusivity at the operator/preflight level.

## Building From Source

This repository distributes TypeScript source only (no `node_modules/`, `out/`, or precompiled binaries committed to Git). Do **not** install this fork via `npx -y jlink-mcp`.

```bash
npm ci
npm run lint
npm run build
```

> **Third-Party Bundled Dependency Notice**: If you redistribute a bundled `out/mcp/standalone.js` built via `esbuild.mjs`, note that runtime dependencies include `MIT`, `BSD-3-Clause` (`fast-uri`), `ISC` (`zod-to-json-schema`), and `BlueOak-1.0.0` (`sax`, which requires providing its license text or <https://blueoakcouncil.org/license/1.0.0>).
