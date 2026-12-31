# jlink-mcp（Fork `0.8.0-fwdbg.2`）

[English](README.md) | **简体中文**

基于 [Klievan/jlink-mcp](https://github.com/Klievan/jlink-mcp)（`v0.8.0`，commit `ad0c023946ee5400bf5a87f739bef0595cccef97`，`Copyright (c) 2026 The Sprk Factory`；派生修改 `Copyright (c) 2026 dbDOG`）的纯源码 MIT Fork，作为 [firmware-debug-agent](https://github.com/dbDOG/firmware-debug-agent) 的配套调试探针/GDB MCP 服务维护。

> **重要提示：请从源码构建，不要使用 `npx -y jlink-mcp`**
>
> `npx -y jlink-mcp` 会从 npm 拉取**上游 `v0.8.0`（48 工具）**，而不是本 Fork（`0.8.0-fwdbg.2`，**49 工具**）。
>
> 本 Fork 仅通过 **GitHub 纯源码方式发布**（`"private": true`），不发布 npm 包、MCP Registry 或预编译产物。请按下方步骤从源码构建。

---

## 相对上游 `v0.8.0` 的核心改进（48 → 49 工具）

上游 `Klievan/jlink-mcp` 提供了 SEGGER J-Link / OpenOCD / Black Magic MCP 服务、RTT 日志、CMSIS-SVD 解码、崩溃诊断与 GDB MI 基础能力。本 Fork 在完整保留上游基础上新增 **6 项可靠性与硬件安全增强**（详细变更见 [FORK_CHANGES.md](FORK_CHANGES.md)）：

1. **单次 GDB Server 启动控制与 SEGGER `-log` 诊断** — `gdb_server_start` 默认 `maxAttempts=1`，生成不覆盖的唯一 SEGGER 日志，并在 `gdb_server_status` 中返回 `lastStartDiagnostics`。
2. **显式退出策略与安全断开** — `gdb_disconnect` / `gdb_server_stop` 支持 `exitPolicy`（`leave-halted` | `leave-running` | `reset`），强制执行安全清理顺序（停 RTT → halt 并确认 → 清断点 → 安全 `DEMCR` RMW → 可选 `monitor go` → `$D` detach → quit），detach 失败时跳过 `quit` 以防止 `$vKill`，并通过 `DisconnectHandoff` 传递状态。
3. **原子短 Halt 实验（`gdb_short_halt_experiment`，第 49 个工具）** — 在触碰硬件前预热 GNU GDB MI，执行受控 attach、清理与 `monitor go`，并从 SEGGER 日志计算实际 halt 持续时间（`best-effort-soft-budget`）。
4. **Cortex-M `DEMCR` 读改写（RMW）安全解除** — 用 `0xE000EDFC` 的 RMW 替代无条件写 `DEMCR = 0`，仅清除 `VC_CORERESET`（bit 0），严格保留 `DEMCR.TRCENA`（bit 24）、`MON_*` 与 `DWT->CYCCNT`。
5. **Windows 及跨平台 MI 异步中断** — 在 `target remote` 前启用 `set mi-async on`，通过同一 GDB PID 与 TCP 连接发送 `<token>-exec-interrupt` 并等待真实 `*stopped` 事件；在 Windows 上严禁使用 `ChildProcess.kill("SIGINT")`。
6. **禁止静默重连与事件驱动 `wait()`** — 消除 GDB 崩溃、TCP 断连或超时时的静默重启、`JLinkExe` 回退与假 `"CPU halted"` 误报。

## 安装（从源码构建与验证）

前置依赖：**Node.js 18+**、**npm**（`npm ci` 需联网）、**SEGGER J-Link Software Pack** 与 **Arm GNU GDB（`arm-none-eabi-gdb`）**。

与 `firmware-debug-agent` 配合使用时，建议采用同级目录结构：

```text
workspace/
├── firmware-debug-agent/
└── jlink-mcp/
```

在 `workspace/` 目录下执行：

```powershell
# 1. 获取本 Fork 源码（需联网；计划发布地址）
git clone https://github.com/dbDOG/jlink-mcp.git
cd jlink-mcp

# 2. 安装锁定依赖（需联网）并编译 TypeScript -> out/mcp/standalone.js
npm ci
npm run build
```

### `initialize` 版本与 49 工具核验

在 `workspace/jlink-mcp/` 目录下执行。脚本会依次发送 `initialize`、`notifications/initialized` 与 `tools/list`，设置 10 秒超时，仅当版本为 **`0.8.0-fwdbg.2`**、工具数为 **`49`** 且包含 `gdb_short_halt_experiment` 时才以退出码 `0` 返回。

**Windows PowerShell（5.1 / 7+）：**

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

**macOS / Linux（Bash）：**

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

## MCP 客户端配置

参考 [mcp-config.json](mcp-config.json) 指向本地构建产物：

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

### 与 `firmware-debug-agent` 配合使用提示

本仓库保留了上游自带的 `skills/embedded-debugging/SKILL.md`。**与 `firmware-debug-agent` 搭配使用时，请仅注册 `jlink-mcp` MCP 服务（`out/mcp/standalone.js`），不要同时启用 `skills/embedded-debugging`**，避免与 `firmware-debug-workflow` / `firmware-debug-gdb` 产生路由冲突。

## 工具列表（49）

下表列出 [src/mcp/server.ts](src/mcp/server.ts) 中实际注册的全部 49 个 MCP 工具（上游 `v0.8.0` 的 48 个工具 + 本 Fork 新增的 `gdb_short_halt_experiment`）。点击各分组展开查看硬件访问与目标状态/写入影响。

<details>
<summary><strong>1. 探针发现与运行期配置（8 个工具）</strong></summary>

| 工具名 | 简短用途 | 硬件访问 | 是否改变目标状态或写入目标 |
| --- | --- | --- | --- |
| `list_devices` | 扫描本机已连接的调试探针（`ShowEmuList`） | 仅查询宿主机 USB 探针 | 否 |
| `check_setup` | 检查 J-Link 安装、探针数量与目标配置是否就绪 | 仅查询宿主机 USB 探针 | 否 |
| `search_devices` | 在本地 J-Link 设备库中按型号/内核检索目标芯片名 | 否（本地数据库） | 否 |
| `set_device` | 在 MCP 进程内存中设置目标 MCU 型号 | 否 | 否 |
| `set_serial_number` | 在 MCP 进程内存中设置指定探针序列号 | 否 | 否 |
| `set_svd_path` | 加载 CMSIS-SVD 文件用于外设寄存器字段解码 | 否（本地文件） | 否 |
| `set_rtt_address` | 在运行期指定固件 `_SEGGER_RTT` 控制块地址 | 否 | 否 |
| `get_config` | 查看当前探针、目标型号、序列号及服务配置 | 否 | 否 |

</details>

<details>
<summary><strong>2. GDB Server、GDB MI 会话与短 Halt 实验（10 个工具）</strong></summary>

| 工具名 | 简短用途 | 硬件访问 | 是否改变目标状态或写入目标 |
| --- | --- | --- | --- |
| `gdb_server_start` | 启动 `JLinkGDBServerCL`（支持 `maxAttempts` 与唯一 SEGGER `-log`） | 是（SWD/JTAG 附着） | 是（连接时暂停 CPU，并执行 SEGGER `InitTarget()`） |
| `gdb_server_stop` | 按显式 `exitPolicy` 停止本服务启动的 GDB Server 并断开 RTT | 是（停止活动会话时） | 是（清理调试寄存器；按策略保持暂停/恢复运行/暂缓复位） |
| `gdb_server_status` | 查询本服务 GDB Server、RTT、Telnet 代理状态及启动诊断 | 否（进程/客户端状态） | 否 |
| `gdb_connect` | 启动 GNU GDB MI（`target remote` 前启用 `mi-async`）并连接 | 是（未启动时自动起服） | 是（附着/暂停目标；可选仅加载本地 ELF 符号） |
| `gdb_load` | 加载 ELF 符号（`flash=false`）或通过 GDB `load` 烧录（`flash=true`） | 是（GDB 会话） | 视参数而定（`flash=false` 可能暂停运行中 CPU；`flash=true` **写入 Flash**） |
| `gdb_command` | 通过串行化 MI 队列发送任意 GDB CLI/MI 命令 | 是（活动 GDB 会话） | 视命令而定（可能继续运行、单步、暂停、下断点或写内存） |
| `gdb_wait` | 事件驱动等待 `continue`/`step` 后的 `*stopped` 并监测进程/远端存活 | 是（被动等待 GDB/TCP） | 否（仅等待停止事件） |
| `gdb_backtrace` | 在 CPU 暂停状态下采集带符号调用栈（`bt` / `bt full`） | 是（读取目标栈与寄存器） | 否（要求核心已暂停） |
| `gdb_disconnect` | 按显式 `exitPolicy` 干净断开 GDB（`$D` 与安全 `DEMCR` RMW） | 是（活动 GDB 会话） | 是（暂停/清断点/安全清理 `DEMCR`；可选 `monitor go`） |
| `gdb_short_halt_experiment` | 预热 GDB 后的单次原子短 Halt 实验并解析 SEGGER 日志时长（**第 49 工具**） | 是（SWD 附着/暂停/恢复） | 是（短暂 Halt + 安全 `DEMCR` RMW + `monitor go` + 断开） |

</details>

<details>
<summary><strong>3. 目标状态采集、崩溃诊断与 SVD 外设解码（9 个工具）</strong></summary>

| 工具名 | 简短用途 | 硬件访问 | 是否改变目标状态或写入目标 |
| --- | --- | --- | --- |
| `snapshot` | 采集核心寄存器、故障状态、近期 RTT 与栈转储 | 是（SWD/GDB 或 `JLinkExe`） | 是（暂停 CPU；未连 GDB 时 `withPreflight` 可能触发 `JLinkExe` 恢复） |
| `diagnose_crash` | 读取并解码 Cortex-M 故障寄存器（`CFSR`/`HFSR`/`MMFAR`/`BFAR`）及异常栈帧 | 是（SWD/GDB） | 是（读取前调用 `halt`） |
| `device_info` | 暂停目标并读取核心寄存器摘要 | 是（SWD/GDB 或 `JLinkExe`） | 是（暂停 CPU） |
| `read_registers` | 读取全部 CPU 核心寄存器 | 是（SWD/GDB） | 视连接状态（经 GDB 需已暂停；未经 GDB 会暂停核心） |
| `read_register` | 按名称读取单个 CPU 寄存器 | 是（SWD/GDB） | 同 `read_registers` |
| `read_memory` | 读取目标内存（1–4096 字节）并返回十六进制转储 | 是（SWD/GDB） | 只读 RAM/Flash（注意避免读取带读清除/出队副作用的 MMIO） |
| `list_peripherals` | 从已加载 SVD 列出外设名称与基地址 | 否（宿主机 SVD 文件） | 否 |
| `read_peripheral` | 从目标读取非只写 SVD 外设寄存器并按位域解码 | 是（SWD/GDB） | 只读总线访问（注意避免带副作用的 FIFO/状态寄存器） |
| `decode_register` | 按 SVD 解码寄存器位域（传入 `value` 时离线解码，省略时实读） | 视参数（传 `value` 为否，省略为是） | 传 `value` 时无访问；省略时只读总线 |

</details>

<details>
<summary><strong>4. CPU 执行控制、断点、写内存、烧录与原始探针命令（11 个工具）</strong></summary>

| 工具名 | 简短用途 | 硬件访问 | 是否改变目标状态或写入目标 |
| --- | --- | --- | --- |
| `start_debug_session` | 一键启动 GDB Server、连接 RTT 并调用 `resume` | 是（SWD + RTT） | 是（启服、附着并**恢复运行**目标） |
| `halt` | 暂停运行中的目标 CPU（GDB 会话内用 MI `-exec-interrupt`，Windows 禁用 `SIGINT`） | 是（SWD/GDB） | 是（暂停 CPU 运行） |
| `resume` | 恢复目标 CPU 运行 | 是（SWD/GDB） | 是（恢复 CPU 运行） |
| `reset` | 复位目标 MCU（可选 `halt` 与复位 `strategy`） | 是（SWD/GDB） | 是（**复位芯片**，会破坏易失故障与 RAM 现场） |
| `step` | 单步执行一条 CPU 指令 | 是（SWD/GDB） | 是（推进 CPU 一条指令） |
| `set_breakpoint` | 在指定地址下断点（`break *0x...`） | 是（GDB/SWD） | 是（设置断点；在 Flash 区域建议配合 `mem ... ro` 防止 FlashBP 写入） |
| `clear_breakpoints` | 暂停目标、清除全部 GDB 断点并经安全 `DEMCR` RMW 解除 FPB/DWT | 是（SWD/GDB） | 是（暂停 CPU 并清理调试比较器，同时保留 `TRCENA`） |
| `write_memory` | 向目标内存写入 32 位字 | 是（SWD/GDB） | 是（**写入目标 RAM / MMIO**） |
| `flash` | 将固件镜像（`.hex`/`.bin`/`.elf`）烧录到目标 Flash | 是（SWD/J-Link） | 是（**改写目标 Flash**） |
| `erase` | 执行整片 Flash 擦除 | 是（SWD/J-Link） | 是（**破坏性整片擦除 Flash**） |
| `probe_command` | 直接执行原始 `JLinkExe` Commander 命令序列 | 是（直接调用 `JLinkExe`） | 视命令而定（绕过 GDB，可能驱逐服务器、复位或写 Flash/RAM） |

</details>

<details>
<summary><strong>5. SEGGER RTT 日志与通道控制（7 个工具）</strong></summary>

| 工具名 | 简短用途 | 硬件访问 | 是否改变目标状态或写入目标 |
| --- | --- | --- | --- |
| `rtt_connect` | 连接 GDB Server 暴露的 RTT Telnet 数据流 | 是（经 GDB Server TCP） | 低影响（部分场景下停机轮询可能短暂占用总线） |
| `rtt_disconnect` | 关闭 RTT Telnet 客户端连接 | 否（关闭本地 TCP） | 否 |
| `rtt_read` | 非破坏性读取宿主机缓存的 RTT 日志行 | 否（读本地环形缓冲） | 否 |
| `rtt_search` | 按日志级别、模块或正则检索宿主机 RTT 缓存 | 否（本地缓冲） | 否 |
| `rtt_send` | 通过 RTT 下行通道向固件发送字符串数据 | 是（经 RTT TCP 写目标 RAM） | 是（写入目标 RAM 的 RTT 下行缓冲区） |
| `rtt_status` | 读取目标 `_SEGGER_RTT` 控制块与通道统计信息 | 是（已知地址时读目标 RAM） | 只读内存检查 |
| `rtt_clear` | 清空宿主机侧 RTT 日志缓冲 | 否（仅本地缓冲） | 否 |

</details>

<details>
<summary><strong>6. RTT Telnet 代理（4 个工具）</strong></summary>

| 工具名 | 简短用途 | 硬件访问 | 是否改变目标状态或写入目标 |
| --- | --- | --- | --- |
| `telnet_proxy_start` | 启动本地 TCP 中继转发 RTT 流给外部分析工具（Trice/Pigweed） | 本地 TCP 中继 | 否 |
| `telnet_proxy_stop` | 停止本地 RTT Telnet 代理 | 否（关闭本地 TCP） | 否 |
| `telnet_proxy_status` | 查询 Telnet 代理监听状态与客户端数 | 否 | 否 |
| `telnet_proxy_read` | 读取 Telnet 代理本地缓存的原始数据 | 否（本地缓冲） | 否 |

</details>

## 验证范围与已知限制

- **离线验证（`[离线验证通过]`）**：验收记录显示 `408/408` 单元测试与 `14/14` Windows GNU GDB 回环 RSP 集成测试通过。
- **实板验证（`[单一参考平台已实测]`）**：仅在单一 Windows + ARM Cortex-M4 + J-Link SWD 环境验证，历史实测构建为 `0.8.0-local.2-rc.1`（不将重新构建的 `0.8.0-fwdbg.2` 产物直接宣称为已完成实板复测）。
- **安全边界**：有序退出策略与 `DEMCR` 读改写能显著降低调试风险，但不能保证所有目标设备在任意软硬件环境下都可安全恢复；执行 Halt / Reset / Flash 前务必隔离危险物理负载。
- **未验证/限制项**：其他 MCU、探针（OpenOCD/Black Magic）、Linux/macOS 真机、`exitPolicy: "reset"` 实板行为，以及跨进程 OS 级原子探针互斥锁。

## 许可、包标识与反馈渠道

- 上游 MIT 版权与许可证原文完整保留在 [LICENSE](LICENSE)（`Copyright (c) 2026 The Sprk Factory`），派生修改署名为 `Modifications Copyright (c) 2026 dbDOG`。
- `package.json`（已设 `"private": true`）、`server.json` 与 `.claude-plugin/` 中的 Fork 标识已统一为 `dbDOG`（`io.github.dbDOG/jlink-mcp`），不冒用上游 `Klievan` 命名空间；内部 `"name": "jlink-mcp"` 仅因 `src/utils/version.ts` 运行时校验而保留。
- **问题反馈**：请使用 [GitHub Issues](https://github.com/dbDOG/jlink-mcp/issues)（不公开个人邮箱）。
- **安全漏洞**：请使用 `https://github.com/dbDOG/jlink-mcp` 的 GitHub **Private Vulnerability Reporting**（需仓库创建后启用该功能方可接收报告）。
- 若后续分发 `esbuild` 打包产物，运行时依赖包含 `MIT`、`BSD-3-Clause`（`fast-uri`）、`ISC`（`zod-to-json-schema`）与 `BlueOak-1.0.0`（`sax`）。

上游历史变更记录见 [CHANGELOG.md](CHANGELOG.md) 与 [Klievan/jlink-mcp](https://github.com/Klievan/jlink-mcp)。
