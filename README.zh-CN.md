# jlink-mcp

[English](README.md) | **简体中文**

[![Release](https://img.shields.io/badge/fork-v0.8.0--fwdbg.2-4f46e5.svg)](https://github.com/dbDOG/jlink-mcp/releases)
[![Upstream Base](https://img.shields.io/badge/upstream-Klievan%2Fjlink--mcp%20v0.8.0-64748b.svg)](https://github.com/Klievan/jlink-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-16a34a.svg)](LICENSE)
[![Node.js 18+](https://img.shields.io/badge/node-18%2B-339933.svg)](https://nodejs.org/en/download)

**面向 [dbDOG/firmware-debug-agent](https://github.com/dbDOG/firmware-debug-agent) 的配套 J-Link / GDB MCP 服务。**

本仓库是基于上游开源项目 [Klievan/jlink-mcp](https://github.com/Klievan/jlink-mcp)（`v0.8.0`，commit `ad0c023946ee5400bf5a87f739bef0595cccef97`，`Copyright (c) 2026 The Sprk Factory`；本 Fork 修改部分 `Copyright (c) 2026 dbDOG`）维护的纯源码 MIT 派生版本，在上游 48 个工具的基础上扩展为 **49 个工具**，针对 AI 辅助 ARM Cortex-M 固件调试补充了多项可靠性与硬件安全改进。

> **请务必从源码构建 —— 不要使用 `npx -y jlink-mcp`**
>
> `npx -y jlink-mcp` 拉取的是 npm 上的**上游 `v0.8.0`（48 个工具）**，而不是本 Fork（`0.8.0-fwdbg.2`，**49 个工具**）。
> 本 Fork 仅通过 GitHub 发布源码（`"private": true`），不发布 npm 包或预编译二进制。

## 与上游版本的核心改进（`v0.8.0` → `0.8.0-fwdbg.2`）

| 改进领域 | 上游 `Klievan/jlink-mcp`（`v0.8.0`） | 本 Fork（`0.8.0-fwdbg.2`） |
| --- | --- | --- |
| **MCP 工具数** | 48 个工具 | **49 个工具**（新增 `gdb_short_halt_experiment`） |
| **Cortex-M `DEMCR` 清理** | 直接写 `DEMCR = 0` | 对 `0xE000EDFC` 执行安全读改写，仅清除 `VC_CORERESET`，保留 `TRCENA` 与 `DWT->CYCCNT` |
| **会话退出策略** | 隐式断开 / 退出 | 显式 `exitPolicy`（`leave-halted` \| `leave-running` \| `reset`），有序 `$D` 断开防 `$vKill`，透传 `DisconnectHandoff` |
| **GDB Server 启动** | 多次重试 / 覆盖日志 | 单次启动（`maxAttempts=1`）、独立不覆盖的 SEGGER `-log` 与 `lastStartDiagnostics` |
| **Windows MI 中断** | 发送 `SIGINT` | 连接前启用 `set mi-async on`，通过 `<token>-exec-interrupt` 中断并等待真实 `*stopped` |
| **异常与断链处理** | 静默重启 / 回退 `JLinkExe` | 事件驱动 `wait()`，异常断链或超时时如实上报 `UNKNOWN` |

完整的文件级变更说明见 [FORK_CHANGES.md](FORK_CHANGES.md)。

## 安装与构建（源码构建）

前置条件：**Node.js 18+**、**npm**（`npm ci` 需联网）、**SEGGER J-Link 驱动包**与 **Arm GNU GDB（`arm-none-eabi-gdb`）**。

与 [dbDOG/firmware-debug-agent](https://github.com/dbDOG/firmware-debug-agent) 配合使用时，建议采用同级目录结构：

```text
workspace/
├── firmware-debug-agent/
└── jlink-mcp/
```

在你选定的**父目录**下执行（若尚未创建 `workspace/` 可直接执行；若已在现有 `workspace/` 内则跳过前两行）：

```powershell
# 1. 按正式发布标签克隆本 Fork 仓库（需联网）
mkdir workspace
cd workspace
git clone --branch v0.8.0-fwdbg.2 https://github.com/dbDOG/jlink-mcp.git
cd jlink-mcp

# 2. 安装锁定依赖（需联网）并编译输出 out/mcp/standalone.js
npm ci
npm run build
```

### MCP 客户端注册配置

可参考根目录模板 [mcp-config.json](mcp-config.json)：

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

请将 `<PATH_TO_WORKSPACE>`、`<SEGGER_JLINK_DIR>` 与 `<ARM_GNU_TOOLCHAIN_DIR>` 替换为本机实际路径（Windows JSON 中建议使用 `/` 或转义 `\\`；Linux/macOS 请去掉 `.exe`）。

> **与 `firmware-debug-agent` 配合使用时的冲突避坑**：
> 本仓库仍保留上游内置的 `skills/embedded-debugging/SKILL.md`。与 `firmware-debug-agent` 配合使用时，请**仅注册本仓的 MCP 服务入口（`out/mcp/standalone.js`）**，不要同时启用 `skills/embedded-debugging`，以免产生 Skill 路由冲突。

### 验证 `0.8.0-fwdbg.2` 与 49 个工具契约

若同级目录已克隆 `firmware-debug-agent`，在 `workspace/jlink-mcp/` 下直接运行主仓的一键运行时探针（将 `<MCP_CONFIG_JSON>` 替换为你的宿主 MCP 配置文件路径）：

```powershell
cd ../firmware-debug-agent
python -B scripts/check_dependencies.py --profile standard --runtime-probe --mcp-config "<MCP_CONFIG_JSON>" --trust-mcp-entry jlink-mcp
```

<details>
<summary><strong>独立验证脚本（PowerShell / Bash，无需 Python）</strong></summary>

在 `workspace/jlink-mcp/` 下执行。脚本会依次发送 `initialize`、`notifications/initialized` 与 `tools/list`，设置 10 秒超时，仅在版本号为 `0.8.0-fwdbg.2`、工具数为 `49` 且包含 `gdb_short_halt_experiment` 时以退出码 `0` 结束。

**Windows PowerShell (5.1 / 7+)：**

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

**macOS / Linux (Bash)：**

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

## 工具清单（49 个工具）

以下 49 个工具均注册于 [src/mcp/server.ts](src/mcp/server.ts)（上游 `v0.8.0` 的 48 个工具 + 本 Fork 新增的 `gdb_short_halt_experiment`）。分类速览：

| 分类 | 数量 | 代表工具 |
| --- | :---: | --- |
| 1. 探针发现与运行配置 | 8 | `list_devices`、`check_setup`、`search_devices`、`set_device`、`set_svd_path` |
| 2. GDB Server、MI 会话与短暂停实验 | 10 | `gdb_server_start`、`gdb_connect`、`gdb_load`、`gdb_backtrace`、`gdb_disconnect`、`gdb_short_halt_experiment` |
| 3. 目标检视、崩溃诊断与 SVD 外设 | 9 | `snapshot`、`diagnose_crash`、`read_registers`、`read_memory`、`read_peripheral` |
| 4. 执行控制、断点、烧录与底层命令 | 11 | `halt`、`resume`、`reset`、`set_breakpoint`、`clear_breakpoints`、`flash`、`erase`、`probe_command` |
| 5. SEGGER RTT 流与控制 | 7 | `rtt_connect`、`rtt_read`、`rtt_search`、`rtt_send`、`rtt_status` |
| 6. RTT Telnet 代理 | 4 | `telnet_proxy_start`、`telnet_proxy_stop`、`telnet_proxy_status`、`telnet_proxy_read` |

如需查看全部 49 个工具的硬件访问权限与状态/写入影响，请展开下方分组或参阅英文版 [README.md#tools-49](README.md#tools-49)：

<details>
<summary><strong>展开查看全部 49 个工具名称索引</strong></summary>

1. **探针发现与配置（8）**：`list_devices`、`check_setup`、`search_devices`、`set_device`、`set_serial_number`、`set_svd_path`、`set_rtt_address`、`get_config`
2. **GDB Server / MI 会话（10）**：`gdb_server_start`、`gdb_server_stop`、`gdb_server_status`、`gdb_connect`、`gdb_load`、`gdb_command`、`gdb_wait`、`gdb_backtrace`、`gdb_disconnect`、`gdb_short_halt_experiment`（第 49 个工具）
3. **目标检视与 SVD（9）**：`snapshot`、`diagnose_crash`、`device_info`、`read_registers`、`read_register`、`read_memory`、`list_peripherals`、`read_peripheral`、`decode_register`
4. **执行控制与烧录（11）**：`start_debug_session`、`halt`、`resume`、`reset`、`step`、`set_breakpoint`、`clear_breakpoints`、`write_memory`、`flash`、`erase`、`probe_command`
5. **SEGGER RTT（7）**：`rtt_connect`、`rtt_disconnect`、`rtt_read`、`rtt_search`、`rtt_send`、`rtt_status`、`rtt_clear`
6. **RTT Telnet 代理（4）**：`telnet_proxy_start`、`telnet_proxy_stop`、`telnet_proxy_status`、`telnet_proxy_read`

</details>

## 验证范围与安全边界

- **离线测试（`[离线验证通过]`）**：发布验证中通过 `408/408` 项单元测试与 `14/14` 项 Windows GNU GDB 环回 RSP 集成测试。
- **实板测试（`[单一参考平台已实测]`）**：在单一 Windows + ARM Cortex-M4 + J-Link SWD 参考平台上使用与 `0.8.0-fwdbg.2` 核心产物逐字节一致的等效预发布构建完成验证；自行构建的 `0.8.0-fwdbg.2` 产物请在目标硬件上完成基础检查后再投入日常使用。
- **安全边界**：有序退出流程与安全 `DEMCR` 读改写能显著降低调试风险，但无法保证所有目标 MCU 在任意硬件或固件状态下均可自动恢复。执行暂停、复位或烧录前请务必隔离危险负载。
- **已知局限**：其他 MCU 架构、OpenOCD / Black Magic 探针、Linux / macOS 实板环境、`exitPolicy: "reset"` 实板场景以及跨进程原子探针互斥锁尚未完成验证。

## 许可证、上游致谢与反馈

- **开源协议**：完整保留上游 MIT 许可证与版权声明（[LICENSE](LICENSE)，`Copyright (c) 2026 The Sprk Factory`），本 Fork 修改部分版权归属 `Modifications Copyright (c) 2026 dbDOG`。
- **上游项目**：[Klievan/jlink-mcp](https://github.com/Klievan/jlink-mcp)（历史变更见 [CHANGELOG.md](CHANGELOG.md)，Fork 改动明细见 [FORK_CHANGES.md](FORK_CHANGES.md)）。
- **问题反馈**：本配套 Fork 的缺陷报告与建议目前统一在主仓库的 [GitHub Issues](https://github.com/dbDOG/firmware-debug-agent/issues) 收集；涉及安全或硬件风险缺陷，提交前请先参阅主仓库的 [SECURITY.md](https://github.com/dbDOG/firmware-debug-agent/blob/main/SECURITY.md)。
- **打包依赖提示**：若使用 `esbuild` 生成单文件产物，第三方运行时依赖包含 `MIT`、`BSD-3-Clause`（`fast-uri`）、`ISC`（`zod-to-json-schema`）与 `BlueOak-1.0.0`（`sax`）。
