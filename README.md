# jlink-mcp

**English** | [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/badge/fork-v0.8.0--fwdbg.2-4f46e5.svg)](https://github.com/dbDOG/jlink-mcp/releases)
[![Upstream Base](https://img.shields.io/badge/upstream-Klievan%2Fjlink--mcp%20v0.8.0-64748b.svg)](https://github.com/Klievan/jlink-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-16a34a.svg)](LICENSE)
[![Node.js 18+](https://img.shields.io/badge/node-18%2B-339933.svg)](https://nodejs.org/en/download)

**Purpose-built companion J-Link & GDB MCP server for [dbDOG/firmware-debug-agent](https://github.com/dbDOG/firmware-debug-agent).**

This repository is a source-only MIT fork of [Klievan/jlink-mcp](https://github.com/Klievan/jlink-mcp) (`v0.8.0`, commit `ad0c023946ee5400bf5a87f739bef0595cccef97`, `Copyright (c) 2026 The Sprk Factory`; fork modifications `Copyright (c) 2026 dbDOG`). It extends upstream's 48-tool foundation to **49 tools** with reliability and hardware-safety improvements for AI-driven ARM Cortex-M debugging.

> **Build From Source — Do Not Use `npx -y jlink-mcp`**
>
> Running `npx -y jlink-mcp` installs the **upstream `v0.8.0` npm package (48 tools)**, not this fork (`0.8.0-fwdbg.2`, **49 tools**).
> This fork is distributed **source-only on GitHub** (`"private": true`); no npm package or prebuilt binary is published.

## Why This Fork (Upstream `v0.8.0` → `0.8.0-fwdbg.2`)

| Area | Upstream `Klievan/jlink-mcp` (`v0.8.0`) | This Fork (`0.8.0-fwdbg.2`) |
| --- | --- | --- |
| **Registered MCP Tools** | 48 tools | **49 tools** (adds `gdb_short_halt_experiment`) |
| **Cortex-M `DEMCR` Disarm** | Writes `DEMCR = 0` | Safe read-modify-write on `0xE000EDFC` (clears only `VC_CORERESET`, preserves `TRCENA` & `DWT->CYCCNT`) |
| **Session Teardown** | Implicit detach / quit | Explicit `exitPolicy` (`leave-halted` \| `leave-running` \| `reset`), ordered `$D` detach without `$vKill`, `DisconnectHandoff` |
| **GDB Server Startup** | Multi-retry / shared log | Single-shot (`maxAttempts=1`), unique SEGGER `-log` files, `lastStartDiagnostics` |
| **Windows MI Interrupt** | `SIGINT` signaling | `set mi-async on` + `<token>-exec-interrupt` on active GDB PID, waits for real `*stopped` |
| **Fault / Drop Handling** | Silent respawn / `JLinkExe` fallback | Event-driven `wait()`; reports honest `UNKNOWN` on crashes or dropped TCP links |

Full file-level diff details are documented in [FORK_CHANGES.md](FORK_CHANGES.md).

## Installing

Prerequisites: **Node.js 18+**, **npm** (network required for `npm ci`), **SEGGER J-Link Software Pack**, and **Arm GNU GDB (`arm-none-eabi-gdb`)**.

Recommended sibling layout when pairing with [dbDOG/firmware-debug-agent](https://github.com/dbDOG/firmware-debug-agent):

```text
workspace/
├── firmware-debug-agent/
└── jlink-mcp/
```

Run from your chosen **parent directory** (creates `workspace/` if you do not have one yet; or run `git clone --branch v0.8.0-fwdbg.2 ...` directly inside your existing `workspace/`):

```powershell
# 1. Clone this fork at the official release tag (network required)
mkdir workspace
cd workspace
git clone --branch v0.8.0-fwdbg.2 https://github.com/dbDOG/jlink-mcp.git
cd jlink-mcp

# 2. Install locked dependencies (network required) and build out/mcp/standalone.js
npm ci
npm run build
```

### Register in Your MCP Client

See [mcp-config.json](mcp-config.json) for a portable template:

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

Replace `<PATH_TO_WORKSPACE>`, `<SEGGER_JLINK_DIR>`, and `<ARM_GNU_TOOLCHAIN_DIR>` with your actual local paths (use `/` or escaped `\\` in JSON on Windows; drop `.exe` on Linux/macOS).

> **Pairing with `firmware-debug-agent` (avoid Skill conflicts)**:
> This fork still carries upstream's `skills/embedded-debugging/SKILL.md`. When using `jlink-mcp` with `firmware-debug-agent`, register **only** the MCP server (`out/mcp/standalone.js`) and do **not** simultaneously enable `skills/embedded-debugging`.

### Verify `0.8.0-fwdbg.2` & 49-Tool Contract

If you have `firmware-debug-agent` cloned alongside this repo, run from `workspace/jlink-mcp/` (replace `<MCP_CONFIG_JSON>` with your host's MCP config file path):

```powershell
cd ../firmware-debug-agent
python -B scripts/check_dependencies.py --profile standard --runtime-probe --mcp-config "<MCP_CONFIG_JSON>" --trust-mcp-entry jlink-mcp
```

<details>
<summary><strong>Standalone verification scripts (PowerShell &amp; Bash, no Python required)</strong></summary>

Run from `workspace/jlink-mcp/`. Sends `initialize`, sends `notifications/initialized`, queries `tools/list`, enforces a 10-second timeout, and exits `0` only when `version === "0.8.0-fwdbg.2"`, `toolCount === 49`, and `gdb_short_halt_experiment` is present.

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

</details>

## Tools (49)

All 49 tools registered in [src/mcp/server.ts](src/mcp/server.ts) (48 upstream `v0.8.0` tools + `gdb_short_halt_experiment`). Summary by category:

| Category | Count | Key Tools |
| --- | :---: | --- |
| 1. Discovery & Runtime Config | 8 | `list_devices`, `check_setup`, `search_devices`, `set_device`, `set_svd_path` |
| 2. GDB Server, MI Session & Short-Halt | 10 | `gdb_server_start`, `gdb_connect`, `gdb_load`, `gdb_backtrace`, `gdb_disconnect`, `gdb_short_halt_experiment` |
| 3. Target Inspection, Crash & SVD | 9 | `snapshot`, `diagnose_crash`, `read_registers`, `read_memory`, `read_peripheral` |
| 4. Execution, Breakpoints, Flash & Raw Probe | 11 | `halt`, `resume`, `reset`, `set_breakpoint`, `clear_breakpoints`, `flash`, `erase`, `probe_command` |
| 5. SEGGER RTT Streaming & Control | 7 | `rtt_connect`, `rtt_read`, `rtt_search`, `rtt_send`, `rtt_status` |
| 6. RTT Telnet Proxy | 4 | `telnet_proxy_start`, `telnet_proxy_stop`, `telnet_proxy_status`, `telnet_proxy_read` |

Expand any group below for the complete 49-tool reference with hardware access and target-state impact:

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

## Verification Scope & Safety Boundaries

- **Offline tests (`[Offline Verified]`)**: `408/408` unit tests and `14/14` Windows GNU GDB loopback RSP integration tests passed in release verification.
- **Hardware testing (`[Reference Bench Verified]`)**: Verified on a **single** Windows + ARM Cortex-M4 + J-Link SWD reference bench using an equivalent pre-release build whose bundled `standalone.js` matches a fresh build of `0.8.0-fwdbg.2`. Freshly built `0.8.0-fwdbg.2` artifacts should be verified on your own target before production use.
- **Safety boundary**: Ordered teardown and safe `DEMCR` RMW reduce debugging hazards, but cannot guarantee safe recovery for every target device in all hardware or firmware conditions. Always isolate hazardous physical loads before halting, resetting, or flashing.
- **Known limitations**: Other MCUs, probes (OpenOCD / Black Magic), Linux/macOS live hardware runs, `exitPolicy: "reset"` on hardware, and cross-process OS atomic probe mutexes across independent server instances or external IDEs are not yet verified.

## License, Upstream Attribution & Feedback

- **License**: Upstream MIT terms are preserved verbatim in [LICENSE](LICENSE) (`Copyright (c) 2026 The Sprk Factory`), with fork modifications under `Modifications Copyright (c) 2026 dbDOG`.
- **Upstream project**: [Klievan/jlink-mcp](https://github.com/Klievan/jlink-mcp) (see [CHANGELOG.md](CHANGELOG.md) and [FORK_CHANGES.md](FORK_CHANGES.md)).
- **Feedback**: Issues for this companion fork are currently tracked in the main repository's [GitHub Issues](https://github.com/dbDOG/firmware-debug-agent/issues). For security or hardware-safety defects, see [SECURITY.md](https://github.com/dbDOG/firmware-debug-agent/blob/main/SECURITY.md) before posting sensitive details.
- **Bundled runtime dependency notice** (if producing an `esbuild` bundle): includes `MIT`, `BSD-3-Clause` (`fast-uri`), `ISC` (`zod-to-json-schema`), and `BlueOak-1.0.0` (`sax`).
