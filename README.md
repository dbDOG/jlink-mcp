# jlink-mcp (Fork `0.8.0-fwdbg.2`)

**English** | [简体中文](README.zh-CN.md)

Source-only MIT fork of [Klievan/jlink-mcp](https://github.com/Klievan/jlink-mcp) (`v0.8.0`, commit `ad0c023946ee5400bf5a87f739bef0595cccef97`, `Copyright (c) 2026 The Sprk Factory`; modifications `Copyright (c) 2026 dbDOG`), maintained as the companion probe/GDB MCP server for [firmware-debug-agent](https://github.com/dbDOG/firmware-debug-agent).

> **Important: Build From Source — Do Not Use `npx -y jlink-mcp`**
>
> Running `npx -y jlink-mcp` installs the **upstream `v0.8.0` package (48 tools)** from npm, **not** this fork (`0.8.0-fwdbg.2`, **49 tools**).
>
> This fork is distributed **source-only on GitHub** (`"private": true`). **npm, MCP Registry, and prebuilt binary distributions are not provided.** Always build from source as shown below.

---

## What Changed Over Upstream `v0.8.0` (48 → 49 Tools)

Upstream `Klievan/jlink-mcp` provides the core SEGGER J-Link / OpenOCD / Black Magic MCP server, RTT streaming, CMSIS-SVD decoding, crash diagnosis, and GDB MI integration. This fork keeps that foundation intact and adds **6 targeted reliability and hardware-safety improvements** (full file-level details in [FORK_CHANGES.md](FORK_CHANGES.md)):

1. **Single-Shot GDB Server Startup & SEGGER `-log` Diagnostics** — `gdb_server_start` defaults to `maxAttempts=1` with unique non-overwriting SEGGER log filenames and surfaces `lastStartDiagnostics` in `gdb_server_status`.
2. **Explicit Exit Policies & Safe Detach** — `gdb_disconnect` / `gdb_server_stop` accept `exitPolicy` (`leave-halted` | `leave-running` | `reset`), enforce ordered teardown (`stop RTT -> halt & verify -> clear breakpoints -> safe DEMCR RMW -> optional monitor go -> $D detach -> quit`), skip `quit` on failed detach to prevent `$vKill`, and propagate `DisconnectHandoff`.
3. **Atomic Short-Halt Experiment (`gdb_short_halt_experiment`, 49th tool)** — Pre-warms GNU GDB MI before touching hardware, attaches cleanly, runs mandatory cleanup and `monitor go`, and measures real halt duration from SEGGER logs (`best-effort-soft-budget`).
4. **Safe Cortex-M `DEMCR` Read-Modify-Write Disarm** — Replaces unconditional `DEMCR = 0` with RMW on `0xE000EDFC`, clearing only `VC_CORERESET` (bit 0) while preserving `DEMCR.TRCENA` (bit 24), `MON_*`, and `DWT->CYCCNT`.
5. **Windows & Cross-Platform MI Async Interrupt** — Enables `set mi-async on` before `target remote`, interrupts via `<token>-exec-interrupt` on the same GDB PID and TCP connection, waits for a real `*stopped` event, and strictly forbids `ChildProcess.kill("SIGINT")` on Windows.
6. **No Silent Reconnect & Event-Driven `wait()`** — Eliminates silent GDB respawn, `JLinkExe` fallback, and false `"CPU halted"` reporting on crashes, dropped TCP links, or timeouts.

## Installing (Build From Source & Verify)

Prerequisites: **Node.js 18+**, **npm** (network required for `npm ci`), **SEGGER J-Link Software Pack**, and **Arm GNU GDB (`arm-none-eabi-gdb`)**.

Recommended sibling workspace layout when pairing with `firmware-debug-agent`:

```text
workspace/
├── firmware-debug-agent/
└── jlink-mcp/
```

From `workspace/`:

```powershell
# 1. Clone this fork (network required; planned GitHub URL)
git clone https://github.com/dbDOG/jlink-mcp.git
cd jlink-mcp

# 2. Install locked dependencies (network required) and compile TypeScript -> out/mcp/standalone.js
npm ci
npm run build
```

### Verify `initialize` Version & 49-Tool Contract

Run from `workspace/jlink-mcp/`. Sends `initialize`, sends `notifications/initialized`, requests `tools/list`, enforces a 10-second timeout, and exits `0` **only** when `version === "0.8.0-fwdbg.2"`, `toolCount === 49`, and `gdb_short_halt_experiment` is present.

**Windows PowerShell (5.1 / 7+):**

```powershell
@'
const { spawn } = require("child_process");
const p = spawn(process.execPath, ["out/mcp/standalone.js"], { stdio: ["pipe", "pipe", "pipe"] });
const timer = setTimeout(() => { console.error("FAIL: timeout after 10s"); p.kill(); process.exit(1); }, 10000);
let buf = "", stderr = "", version = null;
p.stderr.on("data", (d) => { stderr += d.toString(); });
p.on("error", (err) => { clearTimeout(timer); console.error("FAIL: spawn error:", err.message); process.exit(1); });
p.on("exit", (code) => { if (code !== 0 && code !== null) { clearTimeout(timer); console.error("FAIL: server exited with code", code, stderr); process.exit(1); } });
p.stdout.on("data", (d) => {
  buf += d.toString();
  const lines = buf.split(/\r?\n/);
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === 1 && msg.result) {
      version = msg.result.serverInfo && msg.result.serverInfo.version;
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    } else if (msg.id === 2 && msg.result) {
      clearTimeout(timer);
      const names = (msg.result.tools || []).map((t) => t.name);
      const ok = version === "0.8.0-fwdbg.2" && names.length === 49 && names.includes("gdb_short_halt_experiment");
      console.log(JSON.stringify({ ok, version, toolCount: names.length, hasShortHalt: names.includes("gdb_short_halt_experiment") }));
      p.kill();
      process.exit(ok ? 0 : 1);
    }
  }
});
p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify", version: "1.0.0" } } }) + "\n");
'@ | node -
```

**macOS / Linux (Bash):**

```bash
node - << 'EOF'
const { spawn } = require("child_process");
const p = spawn(process.execPath, ["out/mcp/standalone.js"], { stdio: ["pipe", "pipe", "pipe"] });
const timer = setTimeout(() => { console.error("FAIL: timeout after 10s"); p.kill(); process.exit(1); }, 10000);
let buf = "", stderr = "", version = null;
p.stderr.on("data", (d) => { stderr += d.toString(); });
p.on("error", (err) => { clearTimeout(timer); console.error("FAIL: spawn error:", err.message); process.exit(1); });
p.on("exit", (code) => { if (code !== 0 && code !== null) { clearTimeout(timer); console.error("FAIL: server exited with code", code, stderr); process.exit(1); } });
p.stdout.on("data", (d) => {
  buf += d.toString();
  const lines = buf.split(/\r?\n/);
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === 1 && msg.result) {
      version = msg.result.serverInfo && msg.result.serverInfo.version;
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    } else if (msg.id === 2 && msg.result) {
      clearTimeout(timer);
      const names = (msg.result.tools || []).map((t) => t.name);
      const ok = version === "0.8.0-fwdbg.2" && names.length === 49 && names.includes("gdb_short_halt_experiment");
      console.log(JSON.stringify({ ok, version, toolCount: names.length, hasShortHalt: names.includes("gdb_short_halt_experiment") }));
      p.kill();
      process.exit(ok ? 0 : 1);
    }
  }
});
p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify", version: "1.0.0" } } }) + "\n");
EOF
```

## MCP Client Configuration

See [mcp-config.json](mcp-config.json) for a local source-build template:

```json
{
  "mcpServers": {
    "jlink-mcp": {
      "command": "node",
      "args": ["<PATH_TO_WORKSPACE>/jlink-mcp/out/mcp/standalone.js"],
      "env": {
        "JLINK_INSTALL_DIR": "<SEGGER_JLINK_DIR>",
        "GDB_PATH": "<ARM_GNU_TOOLCHAIN_DIR>/bin/arm-none-eabi-gdb.exe",
        "JLINK_INTERFACE": "SWD",
        "JLINK_SPEED": "1000"
      }
    }
  }
}
```

### Pairing With `firmware-debug-agent`

This repository still contains upstream's bundled `skills/embedded-debugging/SKILL.md`. **When using `jlink-mcp` with `firmware-debug-agent`, register only the MCP server (`out/mcp/standalone.js`) and do not simultaneously enable `skills/embedded-debugging`**, to avoid Skill routing conflicts with `firmware-debug-workflow` and `firmware-debug-gdb`.

## Tools (49)

All 49 tools registered in [src/mcp/server.ts](src/mcp/server.ts) (48 upstream `v0.8.0` tools + `gdb_short_halt_experiment`). Click any group below to inspect each tool's hardware access and target-state / write impact.

<details>
<summary><strong>1. Discovery &amp; Runtime Configuration (8 tools)</strong></summary>

| Tool | Brief Purpose | Hardware Access | Alters Target State / Writes Target |
| --- | --- | --- | --- |
| `list_devices` | Scan connected debug probes on host (`ShowEmuList`) | Host USB probe query only | No |
| `check_setup` | Verify J-Link install, connected probe count, and runtime device config | Host USB probe query only | No |
| `search_devices` | Search J-Link supported MCU names (`ExpDevList`) | No (local J-Link DB) | No |
| `set_device` | Set target MCU name in MCP runtime memory | No | No |
| `set_serial_number` | Set debug probe serial number in MCP runtime memory | No | No |
| `set_svd_path` | Load CMSIS-SVD file for peripheral register decoding | No (local file) | No |
| `set_rtt_address` | Set `_SEGGER_RTT` control block hex address in runtime memory | No | No |
| `get_config` | Inspect current probe, device, serial, and server runtime config | No | No |

</details>

<details>
<summary><strong>2. GDB Server, GDB MI Session &amp; Short-Halt Experiment (10 tools)</strong></summary>

| Tool | Brief Purpose | Hardware Access | Alters Target State / Writes Target |
| --- | --- | --- | --- |
| `gdb_server_start` | Start `JLinkGDBServerCL` (`maxAttempts`, unique SEGGER `-log`) | Yes (SWD/JTAG attach) | Yes (halts CPU on attach; SEGGER `InitTarget()` runs) |
| `gdb_server_stop` | Stop owned GDB server and disconnect RTT with explicit `exitPolicy` | Yes (when stopping active session) | Yes (disarms debug regs; `leave-halted` / `leave-running` / deferred `reset`) |
| `gdb_server_status` | Return owned GDB server, RTT, telnet proxy, and `lastStartDiagnostics` | No (process/client status) | No |
| `gdb_connect` | Spawn GNU GDB MI (`set mi-async on` before `target remote`) and attach | Yes (auto-starts server if stopped) | Yes (attaches/halts target; optional ELF symbols only) |
| `gdb_load` | Load ELF symbols (`flash=false`) or program Flash via GDB `load` (`flash=true`) | Yes (GDB session) | Conditional (`flash=false`: may pause running CPU; `flash=true`: **writes Flash**) |
| `gdb_command` | Send raw GDB CLI/MI command over serialized MI queue | Yes (active GDB session) | Command-dependent (may run, step, halt, set breakpoints, or write memory) |
| `gdb_wait` | Event-driven wait for `*stopped` after `continue`/`step` with liveness checks | Yes (passive wait on GDB/TCP) | No (observes stop event) |
| `gdb_backtrace` | Capture symbolized call stack (`bt` / `bt full`) while halted | Yes (reads target stack/regs) | No (requires halted core) |
| `gdb_disconnect` | Detach GDB client cleanly (`$D`, safe `DEMCR` RMW, explicit `exitPolicy`) | Yes (active GDB session) | Yes (halts/clears breakpoints/disarms `DEMCR`; optional `monitor go`) |
| `gdb_short_halt_experiment` | Pre-warmed single-call short-Halt experiment with SEGGER `-log` timing (**49th fork tool**) | Yes (SWD attach/halt/resume) | Yes (temporary Halt + safe `DEMCR` RMW + `monitor go` + detach) |

</details>

<details>
<summary><strong>3. Target Inspection, Fault Diagnosis &amp; SVD Peripherals (9 tools)</strong></summary>

| Tool | Brief Purpose | Hardware Access | Alters Target State / Writes Target |
| --- | --- | --- | --- |
| `snapshot` | Capture core registers, fault registers, recent RTT, and stack dump | Yes (SWD/GDB or `JLinkExe`) | Yes (halts CPU; if GDB disconnected, `withPreflight` may trigger `JLinkExe` recovery) |
| `diagnose_crash` | Read and decode Cortex-M fault registers (`CFSR`/`HFSR`/`MMFAR`/`BFAR`) and exception frame | Yes (SWD/GDB) | Yes (calls `halt` before reading fault state) |
| `device_info` | Halt target and read core register summary | Yes (SWD/GDB or `JLinkExe`) | Yes (halts CPU) |
| `read_registers` | Read all CPU core registers | Yes (SWD/GDB) | Conditional (via GDB requires halted core; without GDB halts core) |
| `read_register` | Read one named CPU register | Yes (SWD/GDB) | Conditional (same as `read_registers`) |
| `read_memory` | Read 1–4096 bytes of target memory as hex dump | Yes (SWD/GDB) | Read-only RAM/Flash (caution: clear-on-read / pop-on-read MMIO) |
| `list_peripherals` | List peripheral names and base addresses from loaded SVD | No (host SVD file) | No |
| `read_peripheral` | Read and decode non-write-only SVD peripheral registers from target | Yes (SWD/GDB) | Read-only bus reads (caution: side-effect MMIO status/FIFO registers) |
| `decode_register` | Decode SVD register bit fields (from supplied `value` or live target read) | Conditional (No if `value` given; Yes if omitted) | No when `value` provided; bus read if omitted |

</details>

<details>
<summary><strong>4. CPU Execution, Breakpoints, Memory Write, Flash &amp; Raw Probe Control (11 tools)</strong></summary>

| Tool | Brief Purpose | Hardware Access | Alters Target State / Writes Target |
| --- | --- | --- | --- |
| `start_debug_session` | One-call GDB server start, RTT connect, and `resume` | Yes (SWD + RTT) | Yes (starts server, attaches, and **resumes** target) |
| `halt` | Halt running target CPU (MI `-exec-interrupt` on active GDB; no Windows `SIGINT`) | Yes (SWD/GDB) | Yes (halts CPU execution) |
| `resume` | Resume target CPU execution | Yes (SWD/GDB) | Yes (resumes CPU execution) |
| `reset` | Reset target MCU (`halt` optional, configurable reset `strategy`) | Yes (SWD/GDB) | Yes (**resets MCU**; destroys volatile fault/RAM context) |
| `step` | Single-step one CPU instruction | Yes (SWD/GDB) | Yes (advances CPU by one instruction) |
| `set_breakpoint` | Set address breakpoint (`break *0x...`) | Yes (GDB/SWD) | Yes (arms FPB/breakpoint; pair with `mem ... ro` to prevent FlashBP writes) |
| `clear_breakpoints` | Halt, delete GDB breakpoints, and disarm FPB/DWT via safe `DEMCR` RMW | Yes (SWD/GDB) | Yes (halts CPU and clears debug comparators while preserving `TRCENA`) |
| `write_memory` | Write a 32-bit word to target memory | Yes (SWD/GDB) | Yes (**writes target RAM / MMIO**) |
| `flash` | Program firmware image (`.hex`/`.bin`/`.elf`) into target Flash | Yes (SWD/J-Link) | Yes (**modifies target Flash**) |
| `erase` | Perform full-chip target Flash erase | Yes (SWD/J-Link) | Yes (**destructive full-chip Flash erase**) |
| `probe_command` | Execute raw `JLinkExe` Commander script commands | Yes (direct `JLinkExe`) | Command-dependent (bypasses GDB; may evict server, reset, or write Flash/RAM) |

</details>

<details>
<summary><strong>5. SEGGER RTT Streaming &amp; Control (7 tools)</strong></summary>

| Tool | Brief Purpose | Hardware Access | Alters Target State / Writes Target |
| --- | --- | --- | --- |
| `rtt_connect` | Connect to GDB server RTT telnet stream | Yes (via GDB server TCP) | Low impact (stop-mode RTT polling may briefly stall core on some targets) |
| `rtt_disconnect` | Close RTT telnet client connection | No (host TCP close) | No |
| `rtt_read` | Non-destructively read buffered RTT log lines | No (reads host ring buffer) | No |
| `rtt_search` | Filter/search host RTT buffer by level, module, or regex | No (host buffer) | No |
| `rtt_send` | Send string data to firmware over RTT down-channel | Yes (via RTT TCP -> target RAM) | Yes (writes RTT down-channel buffer in target RAM) |
| `rtt_status` | Inspect target `_SEGGER_RTT` control block and channel counters | Yes (reads target RAM if address known) | Read-only memory inspection |
| `rtt_clear` | Clear host-side RTT ring buffer | No (host buffer only) | No |

</details>

<details>
<summary><strong>6. RTT Telnet Proxy (4 tools)</strong></summary>

| Tool | Brief Purpose | Hardware Access | Alters Target State / Writes Target |
| --- | --- | --- | --- |
| `telnet_proxy_start` | Start local TCP relay forwarding RTT stream to external decoders | Local TCP relay (reads RTT port) | No |
| `telnet_proxy_stop` | Stop local RTT telnet proxy server | No (host TCP close) | No |
| `telnet_proxy_status` | Query telnet proxy listening state and client count | No | No |
| `telnet_proxy_read` | Read recent raw bytes buffered by telnet proxy | No (host buffer) | No |

</details>

## Verification Scope & Known Limitations

- **Offline tests (`[Offline Verified]`)**: `408/408` unit tests and `14/14` Windows GNU GDB loopback RSP integration tests reported passing in acceptance testing.
- **Hardware testing (`[Reference Bench Verified]`)**: Tested on a **single** Windows + ARM Cortex-M4 + J-Link SWD reference bench using historical internal test build `0.8.0-local.2-rc.1` (do not assume freshly rebuilt `0.8.0-fwdbg.2` artifacts are directly bench-tested until re-run on your own target).
- **Safety boundary**: Ordered teardown and `DEMCR` RMW reduce debugging hazards, but cannot guarantee safe recovery for every target device in all hardware or firmware conditions. Always isolate hazardous physical loads before halting, resetting, or flashing.
- **Not yet verified / limitations**: Other MCUs, probes (OpenOCD/Black Magic), Linux/macOS live hardware runs, `exitPolicy: "reset"` on hardware, and cross-process OS atomic probe mutexes across independent server instances or external IDEs.

## License, Package Identity & Reporting

- Upstream MIT copyright and license terms are preserved verbatim in [LICENSE](LICENSE) (`Copyright (c) 2026 The Sprk Factory`), with fork modifications under `Modifications Copyright (c) 2026 dbDOG`.
- Fork identity fields in `package.json` (`"private": true`), `server.json`, and `.claude-plugin/` use `dbDOG` (`io.github.dbDOG/jlink-mcp`) without impersonating upstream `Klievan`. Internal `"name": "jlink-mcp"` is retained strictly because `src/utils/version.ts` validates it at runtime.
- **Bug reports**: Use [GitHub Issues](https://github.com/dbDOG/jlink-mcp/issues) (no personal email is published).
- **Security reports**: Use GitHub **Private Vulnerability Reporting** on `https://github.com/dbDOG/jlink-mcp` (requires enabling the feature on the repository once hosted).
- Bundled runtime dependency notice (if you produce an `esbuild` bundle): includes `MIT`, `BSD-3-Clause` (`fast-uri`), `ISC` (`zod-to-json-schema`), and `BlueOak-1.0.0` (`sax`).

For full upstream documentation and historical changelog, see [CHANGELOG.md](CHANGELOG.md) and the upstream repository [Klievan/jlink-mcp](https://github.com/Klievan/jlink-mcp).
