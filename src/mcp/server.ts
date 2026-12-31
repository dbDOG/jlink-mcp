import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ProbeBackend, StartGDBServerOptions, DisarmDebugResult, DemcrDisarmState, parseLittleEndian32 } from "../probe/backend";
import { packageVersion } from "../utils/version";
import { createProbeBackend, ProbeFactoryConfig } from "../probe/factory";
import { GDBClient } from "../gdb/gdb-client";
import { RTTClient, ParsedLogLine } from "../rtt/rtt-client";
import { TelnetProxy } from "../telnet/telnet-proxy";
import { SvdRegistry, decodeValue, formatDecoded } from "../svd";
import { ProcessManager } from "../utils/process-manager";
import { log } from "../utils/logger";
import { analyzeSeggerHaltLogFile, SeggerHaltTimingResult } from "../probe/segger-log";

export interface ShortHaltExperimentOutcome {
  tool: "gdb_short_halt_experiment";
  experimentSucceeded: boolean;
  budgetSatisfied: boolean;
  timingGuarantee: "best-effort-soft-budget";
  haltBudgetMs: number;
  haltDurationMs: number | null;
  haltToGoCompleteMs: number | null;
  softElapsedSinceServerStartMs: number | null;
  inspectProfile: "none" | "minimal-core";
  skippedOptionalChecks: string[];
  optionalReadSummary?: {
    regs?: string;
    faultRegs?: string;
  };
  config: {
    probeType: string;
    device: string;
    interface?: string;
    speedKHz?: number;
    serialNumber?: string;
    gdbPort: number;
  };
  finalMcuState: "unknown";
  finalMcuStateConfirmed: false;
  intendedMcuState: "running" | "halted" | "unknown";
  preWarmSucceeded: boolean;
  serverStarted: boolean;
  attached: boolean;
  haltedVerified: boolean;
  breakpointsCleared: boolean;
  debugHardwareDisarmed: boolean;
  disarmReadOnlyWarnings: string[];
  demcrState?: DemcrDisarmState;
  goIssued: boolean;
  goAcknowledged: boolean;
  gdbDetached: boolean;
  gdbProcessExited: boolean;
  serverStopped: boolean;
  probeReleased: boolean;
  seggerLog: SeggerHaltTimingResult | null;
  phaseTimingsMs: {
    preflightMs: number;
    preWarmMs?: number;
    serverStartMs?: number;
    attachMs?: number;
    verifyHaltedMs?: number;
    optionalInspectMs?: number;
    clearBreakpointsMs?: number;
    disarmMs?: number;
    goMs?: number;
    detachMs?: number;
    serverStopMs?: number;
    seggerAnalyzeMs?: number;
    totalExperimentMs: number;
  };
  warnings: string[];
  errors: string[];
  steps: string[];
}

export type ExitPolicy = "leave-halted" | "leave-running" | "reset";

export interface TeardownArgs {
  exitPolicy?: ExitPolicy;
  authorizeReset?: boolean;
  resetHalt?: boolean;
}

export interface ExitOutcome {
  scope: "gdb_disconnect" | "gdb_server_stop";
  exitPolicy: ExitPolicy;
  exitRequestSucceeded: boolean;
  preDetachMcuState: "halted" | "running_requested" | "unknown";
  intendedMcuState: "halted" | "running" | "unknown";
  finalMcuState: "unknown";
  finalMcuStateConfirmed: false;
  breakpointsCleared: boolean;
  debugHardwareDisarmed: boolean;
  demcrState?: DemcrDisarmState;
  gdbDetached: boolean;
  gdbProcessExited: boolean;
  serverStopped?: boolean;
  probeReleased?: boolean;
  rttDisconnected: boolean;
  rttWasActive: boolean;
  warnings: string[];
  errors: string[];
  steps: string[];
}

interface DisconnectHandoff {
  policy: ExitPolicy;
  clean: boolean;
  preDetachMcuState: "halted" | "running_requested" | "unknown";
  intendedMcuState: "halted" | "running" | "unknown";
  breakpointsCleared: boolean;
  debugHardwareDisarmed: boolean;
  demcrState?: DemcrDisarmState;
  gdbDetached: boolean;
  rttWasActive: boolean;
  warnings: string[];
}

const EXIT_POLICY_ARGS_SCHEMA = {
  exitPolicy: z.enum(["leave-halted", "leave-running", "reset"]).optional().describe(
    "Explicit exit policy: 'leave-halted' (default safe choice), 'leave-running' " +
    "(stop RTT -> verify halt -> clear breakpoints -> disarm debug hardware -> monitor go -> detach -> quit), " +
    "or 'reset' (forbidden by default; requires explicit authorizeReset: true)."
  ),
  authorizeReset: z.boolean().optional().describe(
    "Explicit authorization required when exitPolicy='reset'. Defaults to false."
  ),
  resetHalt: z.boolean().optional().describe(
    "Requested post-reset target run state when exitPolicy='reset' is implemented and authorized."
  ),
};

export class JLinkMcpServer {
  private server: McpServer;
  private processManager: ProcessManager;
  private probe: ProbeBackend;
  private gdb: GDBClient;
  private rttClient: RTTClient;
  private telnetProxy: TelnetProxy;
  private svd: SvdRegistry;
  private teardownLock: Promise<void> = Promise.resolve();
  private lastDisconnectHandoff: DisconnectHandoff | null = null;

  constructor(probeConfig?: ProbeFactoryConfig, rttPort?: number, telnetConfig?: { listenPort?: number; sourceHost?: string; sourcePort?: number }, gdbPath?: string, svdPath?: string) {
    this.processManager = new ProcessManager();
    this.probe = createProbeBackend(
      probeConfig || { type: "jlink" },
      this.processManager
    );

    this.gdb = new GDBClient(gdbPath || "arm-none-eabi-gdb");
    this.svd = new SvdRegistry(svdPath);
    // Let the probe backend route CPU-control and read commands through
    // the GDB session when it's connected, instead of spawning a
    // competing probe-CLI process that would evict the GDB server.
    this.probe.setGdbBridge(this.gdb);
    const effectiveRttPort = rttPort ?? this.probe.getRTTPort();
    this.rttClient = new RTTClient("localhost", effectiveRttPort > 0 ? effectiveRttPort : 19021);
    this.telnetProxy = new TelnetProxy(
      telnetConfig?.listenPort ?? 19400,
      telnetConfig?.sourceHost ?? "localhost",
      telnetConfig?.sourcePort ?? (effectiveRttPort > 0 ? effectiveRttPort : 19021)
    );

    this.server = new McpServer({
      name: "jlink-mcp",
      version: packageVersion(),
    });

    this.registerTools();
    this.registerResources();
    this.registerPrompts();
  }

  /**
   * Returns an MCP error response if device is not configured, or null if OK.
   * Call at the top of any tool handler that talks to hardware.
   */
  private requireDevice(): { content: [{ type: "text"; text: string }] } | null {
    if (!this.probe.isDeviceConfigured()) {
      return {
        content: [{
          type: "text",
          // Points at the tool that answers this rather than listing six part
          // numbers and hoping one of them is the reader's board. Guessing is
          // the thing that fails like broken hardware.
          text: `ERROR: No target device configured for ${this.probe.displayName}.\n\n` +
            `Find the exact name, then set it:\n` +
            `1. search_devices { query: "stm32f4" } — searches every device this probe supports\n` +
            `2. set_device with the name exactly as it comes back\n\n` +
            `check_setup reports everything else that needs doing.`,
        }],
      };
    }
    return null;
  }

  private registerTools(): void {
    const probe = this.probe;

    // ═══════════════════════════════════════════════════════════════
    // DEVICE CONFIGURATION (always available, even without device set)
    // ═══════════════════════════════════════════════════════════════

    this.server.tool(
      "list_devices",
      "Scan for connected PROBES — the debuggers plugged into this machine, not target chips. Despite the name it does not list target devices; use search_devices for those. Shows probe serial numbers and whether one is reachable.",
      {},
      async () => {
        const result = await probe.listDevices();
        const sn = probe.getSerialNumber();
        const lines = [
          `Probe: ${probe.displayName}`,
          `Currently configured device: ${probe.getDeviceName()}`,
          `Device configured: ${probe.isDeviceConfigured() ? "Yes" : "NO - use set_device to configure"}`,
          `Configured probe serial: ${sn || "Not set (auto-connect if single probe)"}`,
          "",
          "--- Scan Results ---",
          result.output || result.rawOutput || "(no output)",
        ];
        return { content: [{ type: "text", text: lines.join("\n") }] };
      }
    );

    this.server.tool(
      "check_setup",
      "Check that everything needed to debug is in place: the probe software, a connected probe, a target " +
      "device name, and the optional files that make output readable. Run this first when anything fails, " +
      "or when starting on a machine for the first time.",
      {},
      async () => {
        const lines: string[] = [];
        let blocked = false;

        // Ordered so the first failure is the one that actually blocks. A
        // missing SVD matters far less than a missing J-Link install, and a
        // report that leads with the trivia buries the answer.
        const install = probe.checkInstallation();
        lines.push(install.ok
          ? `OK    probe software — ${install.detail}`
          : `BLOCK probe software — ${install.detail}\n      ${install.suggestedAction ?? ""}`);
        blocked ||= !install.ok;

        if (install.ok) {
          const scan = await probe.listDevices();

          // Require either the success connection line or probe enumeration entries (ShowEmuList)
          const hasOk = /connecting to j-link\b[^\n]*?O\.K\./i.test(scan.rawOutput || scan.output);
          const hasProbes = /j-link\[\d+\]/i.test(scan.rawOutput || scan.output);
          const found = hasOk || hasProbes;
          const why = (scan.rawOutput || scan.output).split("\n")
            .find((l) => /fail|error|cannot/i.test(l))?.trim();

          if (found) {
            const probeMatches = (scan.output || scan.rawOutput).match(/j-link\[\d+\]/gi);
            const count = probeMatches ? probeMatches.length : 1;
            const sn = probe.getSerialNumber();
            if (count > 1 && !sn) {
              lines.push(`BLOCK probe — ${count} probes detected. Select target probe with set_serial_number.`);
              blocked = true;
            } else if (sn) {
              lines.push(`OK    probe — connected (serial: ${sn})`);
            } else {
              lines.push(`OK    probe — connected`);
            }
          } else {
            lines.push(`BLOCK probe — none detected${why ? ` (${why})` : ""}. Check the USB cable, and that no ` +
              `other tool holds it — a J-Link serves one client at a time.`);
            blocked = true;
          }
        }

        const device = probe.getDeviceName();
        const haveDevice = probe.isDeviceConfigured();
        lines.push(haveDevice
          ? `OK    target device — ${device}`
          : `BLOCK target device — not set. Find the exact name with search_devices, then set_device. ` +
            `The name must match exactly; a wrong one fails like broken hardware.`);
        blocked ||= !haveDevice;

        // Not blocking. These cost you readable output, not a working session.
        const svdWhy = this.svd.unavailableReason();
        lines.push(svdWhy
          ? `note  SVD — not loaded, so peripheral reads stay raw hex. Set SVD_PATH to a CMSIS-SVD file.`
          : `OK    SVD — loaded`);
        lines.push(probe.getRttControlBlockAddress() === undefined
          ? `note  JLINK_RTT_ADDR — not set, so RTT cannot be recovered after a reset or flash.`
          : `OK    JLINK_RTT_ADDR — set`);
        lines.push(`note  ELF — load one with gdb_load for named backtraces; nothing to check until you do.`);

        return { content: [{ type: "text", text:
          (blocked ? "Not ready to debug yet.\n\n" : "Ready to debug.\n\n") + lines.join("\n") }] };
      }
    );

    this.server.tool(
      "set_svd_path",
      "Point the server at a CMSIS-SVD file for the target at runtime, so peripheral reads come back " +
      "with named fields and decoded values instead of raw hex. Mirrors set_device — you do not have to " +
      "restart with SVD_PATH set.",
      { path: z.string().describe("Path to a .svd or .svd.gz file for this exact part") },
      async ({ path: svdPath }) => {
        // Replacing the registry rather than mutating it, so a bad path
        // cannot half-apply and leave the old file's peripherals answering
        // for the new one.
        const candidate = new SvdRegistry(svdPath);
        const why = candidate.unavailableReason();
        if (why) {
          return { content: [{ type: "text", text: `Not loaded: ${why}` }] };
        }
        this.svd = candidate;
        const d = candidate.getDevice();
        return { content: [{ type: "text", text:
          `SVD loaded from ${svdPath}: ${d?.name ?? "unknown device"}, ${d?.peripherals.length ?? 0} peripherals. ` +
          `read_peripheral and decode_register will now name fields.` }] };
      }
    );

    this.server.tool(
      "set_rtt_address",
      "Tell the server where the firmware's RTT control block is (its _SEGGER_RTT symbol), at runtime. " +
      "Without it RTT cannot be recovered after a reset or flash, and a stopped stream is " +
      "indistinguishable from a quiet device. Mirrors set_device.",
      { address: z.string().describe("Hex address of _SEGGER_RTT, e.g. '0x20002050'") },
      async ({ address }) => {
        const addr = parseInt(address, 16);
        if (!Number.isFinite(addr) || addr <= 0) {
          return { content: [{ type: "text", text: `Not a usable address: ${JSON.stringify(address)}` }] };
        }
        this.probe.setRttControlBlockAddress(addr);
        return { content: [{ type: "text", text:
          `RTT control block set to 0x${addr.toString(16)}. Check it with rtt_status — if the ID does not ` +
          `read "SEGGER RTT" the address is wrong or the firmware has not initialised it yet.` }] };
      }
    );

    this.server.tool(
      "search_devices",
      "Search the device names this J-Link installation accepts, by part number, manufacturer, or core. " +
      "Use this before set_device instead of guessing a part number — the name must match exactly, and a " +
      "wrong one fails in a way that looks like broken hardware.",
      {
        query: z.string().describe("Substring of a part number, manufacturer, or core. E.g. 'stm32f407', 'nrf528', 'nordic', 'cortex-m33'"),
        limit: z.number().min(1).max(100).optional().describe("Maximum results (default 40)"),
      },
      async ({ query, limit }) => {
        const probeAny = this.probe as unknown as { listSupportedDevices?: () => Promise<Array<{ manufacturer: string; name: string; core: string; flashSize: number; ramSize: number }>> };
        if (!probeAny.listSupportedDevices) {
          return { content: [{ type: "text", text: `${this.probe.displayName} does not publish a device list.` }] };
        }

        const all = await probeAny.listSupportedDevices();
        if (all.length === 0) {
          return { content: [{ type: "text", text: "Could not read the device list from the J-Link DLL." }] };
        }

        const q = query.trim().toLowerCase();
        const hits = all.filter((d) =>
          d.name.toLowerCase().includes(q) ||
          d.manufacturer.toLowerCase().includes(q) ||
          d.core.toLowerCase().includes(q));

        if (hits.length === 0) {
          const makers = [...new Set(all.map((d) => d.manufacturer))].sort();
          return { content: [{ type: "text", text:
            `No device matches ${JSON.stringify(query)} among ${all.length} supported devices.\n\n` +
            `Manufacturers: ${makers.join(", ")}` }] };
        }

        // Sizes disambiguate the variants that differ only in flash — an
        // STM32F407IE from an IG — which is exactly the choice a caller
        // working from a board silkscreen has to make.
        const kb = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)}K` : `${n}B`);
        const max = limit ?? 40;
        const shown = hits.slice(0, max).map((d) =>
          `${d.name}  (${d.manufacturer}, ${d.core}, flash ${kb(d.flashSize)}, ram ${kb(d.ramSize)})`);

        return { content: [{ type: "text", text:
          `${hits.length} match${hits.length === 1 ? "" : "es"}` +
          (hits.length > max ? `, first ${max}` : "") + `:\n` + shown.join("\n") +
          `\n\nPass one of these to set_device exactly as written.` }] };
      }
    );

    this.server.tool(
      "set_device",
      "Set the target device name at runtime. Required before any debugging commands will work. " +
      "The name must match J-Link's exactly — use search_devices to find it rather than guessing a part " +
      "number. Examples: 'nRF52840_XXAA', 'nRF5340_xxAA_APP', 'STM32F407VG', 'STM32L476RG'.",
      {
        device: z.string().describe("Target device name (e.g., 'nRF52840_XXAA', 'STM32F407VG')"),
      },
      async ({ device }) => {
        probe.setDevice(device);
        return { content: [{ type: "text", text: `Device set to "${device}". You can now use all debugging tools.` }] };
      }
    );

    this.server.tool(
      "set_serial_number",
      "Set the debug probe serial number at runtime. Required when multiple probes are connected to select which one to communicate with. Run list_devices to see connected serial numbers.",
      {
        serialNumber: z.string().describe("Probe serial number from list_devices (e.g. '776287991'), or empty string to clear"),
      },
      async ({ serialNumber }) => {
        const sn = serialNumber.trim();
        probe.setSerialNumber(sn || undefined);
        return { content: [{ type: "text", text: sn
          ? `Probe serial number set to "${sn}". Subsequent operations will target this probe.`
          : "Probe serial number cleared. Probe will auto-select if only one is connected." }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // COMPOSITE / WORKFLOW TOOLS
    // ═══════════════════════════════════════════════════════════════

    this.server.tool(
      "start_debug_session",
      `One-call setup: starts GDB server via ${probe.displayName}, connects RTT (if supported), waits for initial output. This is the recommended first tool to call. If no device is configured, use list_devices and set_device first.`,
      {},
      async () => {
        const guard = this.requireDevice();
        if (guard) return guard;
        await this.ensureGdbSession();
        const steps: string[] = [];

        if (!probe.isGDBServerRunning()) {
          const gdbResult = await probe.startGDBServer();
          steps.push(gdbResult.success ? `GDB Server: started (${probe.displayName})` : `GDB Server: ${gdbResult.message}`);
          if (!gdbResult.success) return { content: [{ type: "text", text: steps.join("\n") }] };
          await sleep(2000);
        } else {
          steps.push("GDB Server: already running");
        }

        // The GDB server halts the core when it attaches. Leaving it that way
        // makes this tool stop the user's firmware and then report "No RTT
        // output yet" — which reads as RTT being broken rather than as the
        // target having been stopped by the very call meant to start observing
        // it. Resume before connecting RTT, and say so.
        //
        // Order matters as well as the act: the probe locates the RTT control
        // block by scanning RAM when RTT connects, and firmware that sets that
        // block up at boot must have reached that point first. Connect too
        // early and the scan finds nothing and is never retried.
        // Resume happens inside connectRttToRunningTarget below, which owns
        // the ordering both this tool and the flash restore path need.

        if (probe.supportsRTT() && !this.rttClient.isConnected()) {
          try {
            this.rttClient.clearBuffer(); // Clear stale buffers from previous sessions
            const { resumed: didResume } = await this.connectRttToRunningTarget();
            steps.push(didResume
              ? "Target: resumed (the GDB server halts the core when it attaches)"
              : "Target: could not resume — RTT may stay silent");
            probe.rttConnected = true;
            steps.push(`RTT: connected (port ${probe.getRTTPort()})`);
            await sleep(1500);
          } catch (err) {
            probe.rttConnected = false;
            steps.push(`RTT: failed - ${err instanceof Error ? err.message : String(err)}`);
          }
        } else if (!probe.supportsRTT()) {
          steps.push(`RTT: not supported by ${probe.displayName}`);
        } else {
          steps.push("RTT: already connected");
        }

        const lines = this.rttClient.getLines(100);
        if (lines.length > 0) {
          steps.push(`\n--- Device Output (${lines.length} lines) ---`);
          steps.push(lines.join("\n"));
        } else {
          steps.push(
            "\nNo RTT output yet. If the target logs over RTT: check it is running, and " +
            "note the probe locates the RTT control block by scanning RAM at connect time — " +
            "firmware that initialises that block at boot must have reached that point first."
          );
        }

        // What this session is missing, once, at the moment it starts. Only
        // the absent ones are listed; a fully configured session sees none of
        // this.
        const missing: string[] = [];
        if (this.svdMissing) missing.push("SVD — peripheral reads stay raw hex; set SVD_PATH");
        if (this.probe.getRttControlBlockAddress() === undefined && this.probe.supportsRTT()) {
          missing.push("JLINK_RTT_ADDR — RTT cannot be recovered after a reset or flash");
        }
        missing.push('ELF — backtraces show ??; gdb_load { elfFile: "..." }');
        steps.push(`\nNot loaded: ${missing.join(" · ")}`);

        return { content: [{ type: "text", text: steps.join("\n") }] };
      }
    );

    this.server.tool(
      "snapshot",
      "Capture complete device state: CPU registers (compact), fault status, recent RTT output, and stack dump.",
      { rttLines: z.number().min(0).max(200).optional().describe("RTT lines to include (default 30)") },
      async ({ rttLines }) => {
        const guard = this.requireDevice();
        if (guard) return guard;
        await this.ensureGdbSession();
        const sections: string[] = [];

        const regResult = await probe.readAllRegisters();
        const regs = probe.parseRegisters(regResult.rawOutput);
        if (regs) {
          sections.push("## Registers");
          sections.push(probe.formatRegistersCompact(regs));
        } else {
          sections.push("## Registers\n" + (regResult.output || "Failed to read"));
        }

        const faultData = await probe.readFaultRegisters();
        sections.push("\n## Fault Status");
        sections.push(faultData.decoded);

        if (regs?.["SP"]) {
          const sp = parseInt(regs["SP"], 16);
          if (!isNaN(sp) && sp > 0) {
            const stackResult = await probe.readMemory(sp, 64);
            const stackDump = probe.parseMemoryDump(stackResult.rawOutput);
            if (stackDump.length > 0) {
              sections.push("\n## Stack (64 bytes from SP)");
              sections.push(stackDump.map((d) => `${d.address}: ${d.hex}  ${d.ascii}`).join("\n"));
            }
          }
        }

        // `0` means zero. It used to reach getLines as a falsy count and come
        // back as the entire ring buffer — one call returned 495 KB and 6069
        // lines, which without a harness spilling it to a file ends a session
        // outright. The schema allows 0 and there is only one thing it can
        // reasonably mean.
        const want = rttLines ?? 30;
        const lines = want === 0 ? [] : this.rttClient.getLines(want);
        if (lines.length > 0) {
          sections.push(`\n## RTT Output (last ${lines.length} lines)`);
          sections.push(lines.join("\n"));
        }

        return { content: [{ type: "text", text: sections.join("\n") }] };
      }
    );

    this.server.tool(
      "diagnose_crash",
      "Auto-read and decode ARM Cortex-M fault registers (CFSR, HFSR, MMFAR, BFAR), exception stack frame, and recent errors.",
      {},
      async () => {
        const guard = this.requireDevice();
        if (guard) return guard;
        await this.ensureGdbSession();
        const sections: string[] = ["## Crash Diagnosis"];

        // Halt before reading anything. A crashed target is usually spinning
        // in its fault handler, which a synchronous remote counts as running
        // — so every read gets refused and the diagnosis comes back empty,
        // decoding as "No faults detected" on a board that has plainly
        // crashed. Diagnosing a crash means stopping the CPU; that is not a
        // side effect to avoid, it is the prerequisite.
        // Halting is necessary — a running target refuses every read below —
        // but leaving the core stopped without saying so is how a later
        // rtt_status came to report "nothing pending... Silence here is a
        // quiet device" about a CPU this tool had stopped. Say it, and say it
        // at the top where it will be read.
        const halted = await probe.halt();
        if (halted.success) {
          sections.push("The target is now HALTED — this tool stopped it to read. Call resume when done.");
        } else {
          sections.push(`(warning: could not halt the target — readings may be incomplete)`);
        }

        const regResult = await probe.readAllRegisters();
        const regs = probe.parseRegisters(regResult.rawOutput);
        if (regs) {
          sections.push("\n### CPU State");
          sections.push(probe.formatRegistersCompact(regs));
          const ipsr = regs["IPSR"];
          if (ipsr && ipsr !== "0x000" && ipsr !== "0x00000000") {
            sections.push(`\n⚠ CPU is in exception handler (IPSR=${ipsr})`);
          }
        }

        const faultData = await probe.readFaultRegisters();

        // If the read failed, print no numbers at all.
        //
        // readFaultRegisters already returns a clear warning in `decoded` when
        // it could not read — but this printed its zeroed `raw` struct two
        // lines above that warning, under a heading that looks authoritative:
        //
        //   ### Fault Registers
        //   CFSR=0x00000000 HFSR=0x00000000 ...
        //   ### Decoded Faults
        //   Could not read the fault registers — this is NOT a report that...
        //
        // Anything skimming reads the zeros as "no faults", which is the exact
        // failure this project's CLAUDE.md says it learned the hard way. The
        // warning was right there and the layout defeated it.
        if (faultData.result.success) {
          sections.push("\n### Fault Registers");
          sections.push(`CFSR=0x${faultData.raw.cfsr.toString(16).padStart(8, "0")} HFSR=0x${faultData.raw.hfsr.toString(16).padStart(8, "0")} DFSR=0x${faultData.raw.dfsr.toString(16).padStart(8, "0")} MMFAR=0x${faultData.raw.mmfar.toString(16).padStart(8, "0")} BFAR=0x${faultData.raw.bfar.toString(16).padStart(8, "0")}`);
          sections.push("\n### Decoded Faults");
        } else {
          sections.push("\n### Fault Registers — NOT READ");
        }
        sections.push(faultData.decoded);

        // Only unwind a frame if one exists.
        //
        // The stacked frame is written by the CPU when it takes an exception.
        // With no exception there is nothing there, and the words at SP are
        // ordinary locals — so this read uninitialised stack on a healthy
        // device and announced "Faulting instruction at PC=0x13c8208d", an
        // address outside a 2 MB flash, three lines after saying "No faults
        // detected". A fabricated address is worse than no address: it sends
        // the reader hunting through code that never ran.
        //
        // IPSR is the CPU's own answer to "am I in an exception", and the
        // fault status registers are the answer to "was it a fault". Either
        // will do; neither means there is no frame to read.
        const ipsrVal = regs?.["IPSR"] ? parseInt(regs["IPSR"], 16) : 0;
        const faulted = faultData.result.success &&
          (faultData.raw.cfsr !== 0 || faultData.raw.hfsr !== 0);
        const inException = ipsrVal !== 0;

        if (regs && !inException && !faulted) {
          sections.push(
            "\n### Exception Stack Frame",
            "Not read: the CPU is not in an exception (IPSR=0) and no fault bits are set, so no " +
            "exception frame has been stacked. The words at SP are ordinary locals, and reading " +
            "them as a frame would invent a faulting address that never existed.");
        }

        if (regs && (inException || faulted)) {
          const spAddr = regs["PSP"] && regs["PSP"] !== "0x00000000"
            ? parseInt(regs["PSP"], 16)
            : parseInt(regs["MSP"] || "0", 16);
          if (spAddr > 0 && spAddr < 0xFFFFFFFF) {
            const frameResult = await probe.readMemory(spAddr, 32);
            const frameDump = probe.parseMemoryDump(frameResult.rawOutput);
            if (frameDump.length > 0) {
              sections.push("\n### Exception Stack Frame");
              const allBytes = frameDump.map((d) => d.hex).join(" ");
              const bytes = allBytes.split(/\s+/).filter(Boolean);
              if (bytes.length >= 32) {
                const frameRegs = ["R0", "R1", "R2", "R3", "R12", "LR", "PC", "xPSR"];
                for (let i = 0; i < frameRegs.length; i++) {
                  const offset = i * 4;
                  if (offset + 3 < bytes.length) {
                    const val = [bytes[offset+3], bytes[offset+2], bytes[offset+1], bytes[offset]].join("");
                    sections.push(`  ${frameRegs[i].padEnd(5)} = 0x${val}`);
                  }
                }
                if (bytes.length >= 28) {
                  const faultPC = [bytes[27], bytes[26], bytes[25], bytes[24]].join("");
                  sections.push(`\n→ Faulting instruction at PC=0x${faultPC}`);
                }
              } else {
                sections.push(frameDump.map((d) => `${d.address}: ${d.hex}`).join("\n"));
              }
            }
          }
        }

        const errLines = this.rttClient.search({ level: "err", count: 10 });
        const wrnLines = this.rttClient.search({ level: "wrn", count: 5 });
        if (errLines.length > 0 || wrnLines.length > 0) {
          sections.push("\n### Recent Errors/Warnings from RTT");
          for (const l of [...errLines, ...wrnLines]) {
            sections.push(`  [${l.level === "err" ? "ERR" : "WRN"}] ${l.module || "?"}: ${l.message}`);
          }
        }

        return { content: [{ type: "text", text: sections.join("\n") }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // DEVICE CONTROL
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("device_info",
      `Halt the target and read its registers via ${probe.displayName}. Returns the probe name and a compact register summary. Leaves the target HALTED — call resume when you are done.`,
      {},
      async () => {
        const guard = this.requireDevice();
        if (guard) return guard;
        await this.ensureGdbSession();
        const result = await probe.getDeviceInfo();
        const regs = probe.parseRegisters(result.rawOutput);
        if (regs) {
          return { content: [{ type: "text", text: `Probe: ${probe.displayName}\n\n${probe.formatRegistersCompact(regs)}` }] };
        }
        return { content: [{ type: "text", text: result.output || result.rawOutput }] };
      }
    );

    this.server.tool("halt", "Halt the target CPU", {},
      async () => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.halt();
        if (!r.success) {
          return {
            isError: true,
            content: [{ type: "text", text: `Failed: ${r.error || r.output || "halt failed (target state: unknown)"}` }],
          };
        }
        return { content: [{ type: "text", text: "CPU halted" }] };
      }
    );

    this.server.tool("resume", "Resume the target CPU", {},
      async () => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.resume();
        if (!r.success) {
          return {
            isError: true,
            content: [{ type: "text", text: `Failed: ${r.error || r.output || "resume failed (target state: unknown)"}` }],
          };
        }
        return { content: [{ type: "text", text: "CPU resumed" }] };
      }
    );

    this.server.tool("reset",
      "Reset the target device. Halting leaves the core stopped at the reset vector, " +
      "which is where you want it before flashing, or to watch startup run.",
      {
        halt: z.boolean().optional().describe("Halt at the reset vector after reset (default: false)"),
        strategy: z.number().optional().describe(
          "J-Link reset type. Omit to let J-Link pick the right one for the device, which is " +
          "what SEGGER recommends and is almost always correct. 0 = normal; 1 = core only, via " +
          "VECTRESET, leaving peripherals running; 2 = drive the reset pin, which fails if that " +
          "pin is not wired. See https://kb.segger.com/J-Link_Reset_Strategies"
        ),
      },
      async ({ halt, strategy }) => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.reset(halt ?? false, strategy);
        // `r.output` is empty for a command the GDB client refused, so
        // reporting only that produced a bare "Failed: " with the reason
        // dropped. resultText falls back to the underlying error and its
        // suggested action.
        if (!r.success) {
          return { content: [{ type: "text", text: `Reset failed: ${JLinkMcpServer.resultText(r, "no reason reported")}` }] };
        }

        // A reset does not stop the target logging, but it does stop the probe
        // collecting — measured across a reset, the target's write pointer
        // advanced 582 -> 802 while the host's read pointer stayed at 0. Left
        // alone, every later rtt_read reports "No RTT output yet", which reads
        // exactly like a quiet target.
        let rttNote = "";
        if (probe.rttConnected) {
          const restarted = await probe.restartRTT();
          rttNote = restarted.ok ? " RTT collection restarted." : ` RTT: ${restarted.detail}`;
        }

        return { content: [{ type: "text", text:
          `Device reset${halt ? " (halted at the reset vector)" : " (running)"}.${rttNote}` }] };
      }
    );

    this.server.tool("step", "Step one CPU instruction",
      {},
      async () => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.step();
        const regs = probe.parseRegisters(r.rawOutput);
        if (regs) return { content: [{ type: "text", text: `Stepped. PC=${regs["PC"] || "?"} LR=${regs["LR"] || "?"} SP=${regs["SP"] || "?"}` }] };
        return { content: [{ type: "text", text: r.output }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // MEMORY
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("read_memory", "Read memory from the target. Returns clean hex dump.",
      {
        address: z.string().describe("Hex address (e.g., '0x20000000')"),
        length: z.number().min(1).max(4096).describe("Bytes to read (max 4096)"),
      },
      async ({ address, length }) => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const addr = parseInt(address, 16);
        if (isNaN(addr)) return { content: [{ type: "text", text: "Error: invalid hex address" }] };
        const r = await probe.readMemory(addr, length);
        const dump = probe.parseMemoryDump(r.rawOutput);
        if (dump.length > 0) return { content: [{ type: "text", text: dump.map((d) => `${d.address}: ${d.hex}  ${d.ascii}`).join("\n") }] };
        return { content: [{ type: "text", text: JLinkMcpServer.resultText(r, "Could not read memory") }] };
      }
    );

    this.server.tool("write_memory", "Write a 32-bit value to memory",
      {
        address: z.string().describe("Hex address"),
        value: z.string().describe("Hex value (e.g., '0xDEADBEEF')"),
      },
      async ({ address, value }) => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const addr = parseInt(address, 16), val = parseInt(value, 16);
        if (isNaN(addr) || isNaN(val)) return { content: [{ type: "text", text: "Error: invalid hex" }] };
        const r = await probe.writeMemory(addr, val);
        return { content: [{ type: "text", text: r.success ? `Wrote 0x${val.toString(16)} to 0x${addr.toString(16)}` : `Failed: ${r.output}` }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // REGISTERS
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("read_registers", "Read all CPU registers (compact format, FP only if non-zero).", {},
      async () => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.readAllRegisters();
        const regs = probe.parseRegisters(r.rawOutput);
        if (regs) return { content: [{ type: "text", text: probe.formatRegistersCompact(regs) }] };
        return { content: [{ type: "text", text: r.output }] };
      }
    );

    this.server.tool("read_register", "Read a specific CPU register by name",
      { register: z.string().describe("Register name (e.g., 'PC', 'SP', 'R0')") },
      async ({ register }) => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.readRegister(register);
        return { content: [{ type: "text", text: JLinkMcpServer.resultText(r, "Could not read register") }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // FLASH
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("flash", "Flash firmware to the target device",
      {
        filePath: z.string().describe("Path to firmware file (.hex, .bin, .elf)"),
        baseAddress: z.string().optional().describe("Base address for .bin files (hex)"),
      },
      async ({ filePath, baseAddress }) => {
        const g = this.requireDevice(); if (g) return g;
        const addr = baseAddress ? parseInt(baseAddress, 16) : undefined;
        const text = await this.withGdbSessionRestored("flashing", async () => {
          const r = await probe.flash(filePath, addr);
          return { success: r.success, text: r.success ? `Flashed ${filePath}` : `Flash failed: ${JLinkMcpServer.resultText(r, "unknown error")}` };
        });
        return { content: [{ type: "text", text }] };
      }
    );

    this.server.tool("erase", "Erase target flash memory", {},
      async () => {
        const g = this.requireDevice(); if (g) return g;
        const text = await this.withGdbSessionRestored("erasing", async () => {
          const r = await probe.erase();
          return { success: r.success, text: r.success ? "Chip erased" : `Erase failed: ${JLinkMcpServer.resultText(r, "unknown error")}` };
        });
        return { content: [{ type: "text", text }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // PERIPHERALS (CMSIS-SVD)
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("list_peripherals",
      "List the target's peripherals and base addresses, from its CMSIS-SVD description. Requires an SVD file to be configured.",
      { filter: z.string().optional().describe("Case-insensitive substring, e.g. 'uart' or 'timer'") },
      async ({ filter }) => {
        const why = this.svd.unavailableReason();
        if (why) return { content: [{ type: "text", text: why + this.hint("svd",
          "Set SVD_PATH (or jlinkMcp.svdPath) to a CMSIS-SVD file for this part to get named fields and decoded values.") }] };
        const list = this.svd.listPeripherals(filter);
        if (list.length === 0) {
          // Say what is there. A bare "no match" leaves the caller guessing at
          // the vocabulary of a part it has never seen, and the guess it makes
          // is usually the datasheet's name rather than the SVD's — a chip
          // whose I2C blocks are called TWIM will never answer to "i2c".
          const all = this.svd.listPeripherals().map((p) => p.name);
          const shown = all.slice(0, 60).join(", ");
          return { content: [{ type: "text", text:
            `No peripherals match ${JSON.stringify(filter)}.\n\n` +
            `This part has ${all.length}: ${shown}${all.length > 60 ? ", ..." : ""}` }] };
        }
        const dev = this.svd.getDevice();
        const lines = list.map((p) =>
          `0x${p.baseAddress.toString(16).toUpperCase().padStart(8, "0")}  ${p.name.padEnd(16)} ${p.registers.length} registers` +
          (p.description ? `  — ${p.description.replace(/\s+/g, " ").slice(0, 60)}` : ""));
        return { content: [{ type: "text", text: `${dev?.name ?? "device"}: ${list.length} peripherals\n\n${lines.join("\n")}` }] };
      }
    );

    this.server.tool("read_peripheral",
      "Read every register of a peripheral from the target and decode each one's bit fields by name. This is read_memory plus the meaning of what was read.",
      {
        peripheral: z.string().describe("Peripheral name, e.g. 'FICR', 'UARTE0'"),
        registers: z.array(z.string()).optional().describe("Only these registers (default: all readable ones)"),
      },
      async ({ peripheral, registers }) => {
        const why = this.svd.unavailableReason();
        if (why) return { content: [{ type: "text", text: why + this.hint("svd",
          "Set SVD_PATH (or jlinkMcp.svdPath) to a CMSIS-SVD file for this part to get named fields and decoded values.") }] };
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();

        const p = this.svd.findPeripheral(peripheral);
        if (!p) {
          const near = this.svd.listPeripherals(peripheral).slice(0, 8).map((x) => x.name);
          return { content: [{ type: "text", text: `No peripheral named ${JSON.stringify(peripheral)}.` +
            (near.length ? ` Did you mean: ${near.join(", ")}?` : " Use list_peripherals.") }] };
        }

        // Write-only registers (Nordic's TASKS_*) read as garbage and would be
        // decoded into confident nonsense, so they are skipped rather than
        // reported. Reading every register of a large peripheral is also slow;
        // the `registers` argument exists for that.
        let chosen = p.registers.filter((r) => !/^write-only$/i.test(r.access ?? ""));
        if (registers?.length) {
          const want = new Set(registers.map((r) => r.toLowerCase()));
          chosen = chosen.filter((r) => want.has(r.name.toLowerCase()) || want.has(r.name.toLowerCase().split(".").pop()!));
        }
        if (chosen.length === 0) {
          return { content: [{ type: "text", text: `No readable registers matched in ${p.name}.` }] };
        }
        const MAX = 48;
        const truncated = chosen.length > MAX;
        chosen = chosen.slice(0, MAX);

        const out: string[] = [`${p.name} @ 0x${p.baseAddress.toString(16).toUpperCase().padStart(8, "0")}`];
        for (const reg of chosen) {
          const r = await probe.readMemory(reg.address, 4);
          const dump = probe.parseMemoryDump(r.rawOutput);
          const bytes = dump.flatMap((d) => d.hex.split(/\s+/)).filter(Boolean);
          if (bytes.length < 4) {
            out.push(`${reg.name}: could not read — ${JLinkMcpServer.resultText(r, "no data")}`);
            continue;
          }
          const value = parseLittleEndian32(bytes, 0);
          out.push(formatDecoded(reg, value, decodeValue(reg, value)));
        }
        if (truncated) out.push(`\n(showing first ${MAX} registers; pass \`registers\` to narrow)`);
        return { content: [{ type: "text", text: out.join("\n") }] };
      }
    );

    this.server.tool("decode_register",
      "Decode a value into named bit fields using the target's SVD. Reads from the device unless a value is supplied — useful for interpreting a number you already have.",
      {
        peripheral: z.string().describe("Peripheral name, e.g. 'UARTE0'"),
        register: z.string().describe("Register name, e.g. 'ENABLE' or 'INFO.PART'"),
        value: z.string().optional().describe("Hex value to decode instead of reading the device"),
      },
      async ({ peripheral, register, value }) => {
        const why = this.svd.unavailableReason();
        if (why) return { content: [{ type: "text", text: why + this.hint("svd",
          "Set SVD_PATH (or jlinkMcp.svdPath) to a CMSIS-SVD file for this part to get named fields and decoded values.") }] };

        const reg = this.svd.findRegister(peripheral, register);
        if (!reg) {
          const near = this.svd.suggestRegisters(peripheral, register);
          return { content: [{ type: "text", text: `${peripheral} has no register ${JSON.stringify(register)}.` +
            (near.length ? ` Did you mean: ${near.join(", ")}?` : "") }] };
        }

        let v: number;
        if (value !== undefined) {
          const parsed = parseInt(value.replace(/^0x/i, ""), 16);
          if (isNaN(parsed)) return { content: [{ type: "text", text: `Not a hex value: ${value}` }] };
          v = parsed >>> 0;
        } else {
          const g = this.requireDevice(); if (g) return g;
          await this.ensureGdbSession();
          const r = await probe.readMemory(reg.address, 4);
          const bytes = probe.parseMemoryDump(r.rawOutput).flatMap((d) => d.hex.split(/\s+/)).filter(Boolean);
          if (bytes.length < 4) {
            return { content: [{ type: "text", text: `Could not read ${reg.name}: ${JLinkMcpServer.resultText(r, "no data")}` }] };
          }
          v = parseLittleEndian32(bytes, 0);
        }
        const text = formatDecoded(reg, v, decodeValue(reg, v)) +
          (reg.description ? `\n\n${reg.description.replace(/\s+/g, " ")}` : "");
        return { content: [{ type: "text", text }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // BREAKPOINTS
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("set_breakpoint", "Set a hardware breakpoint",
      { address: z.string().describe("Hex address") },
      async ({ address }) => {
        const addr = parseInt(address, 16);
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.setBreakpoint(addr);
        if (!r.success) {
          return { content: [{ type: "text", text: `Failed: ${JLinkMcpServer.resultText(r, "no reason reported")}` }] };
        }
        // Report where it landed, not where it was asked for. A breakpoint
        // set by file:line can resolve into the middle of a loop — someone
        // lost half an hour to one that hit 41 times per sweep instead of
        // once, because the stop report looks identical either way. GDB knows
        // the function and offset; ask it rather than making the caller
        // disassemble to find out.
        const where = await this.gdb.command(`info symbol 0x${addr.toString(16)}`, 5000);
        const resolved = where.success && where.output.trim() ? ` — ${where.output.trim()}` : "";
        // The probe's own transcript is not appended: this is a cooked tool,
        // and "Iterating through AP map to find AHB-AP" tells the caller
        // nothing they asked for. probe_command is where raw output belongs.
        return { content: [{ type: "text", text:
          `Breakpoint set at 0x${addr.toString(16)}${resolved}` }] };
      }
    );

    this.server.tool("clear_breakpoints",
      "Clear all breakpoints, including any left armed in the debug hardware by an earlier session",
      {},
      async () => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        // Halt once before clearBreakpoints so GDB accepts `delete breakpoints`
        // even when called while the target is running, avoiding duplicate halts.
        const haltRes = await probe.halt();
        if (!haltRes.success) {
          return {
            isError: true,
            content: [{ type: "text", text: `Failed to halt target before clearing breakpoints: ${JLinkMcpServer.resultText(haltRes, "halt failed")}` }],
          };
        }
        const bpRes = await probe.clearBreakpoints();
        const disarm = await probe.disarmDebugState({ skipHalt: true, verifyReadBack: true });
        if (!bpRes.success || !disarm.ok) {
          const issues = [
            !bpRes.success ? `GDB clearBreakpoints failed (${JLinkMcpServer.resultText(bpRes, "unknown error")})` : "",
            !disarm.ok ? disarm.detail : "",
          ].filter(Boolean).join("; ");
          return {
            isError: true,
            content: [{ type: "text", text: `Breakpoint/debug cleanup incomplete: ${issues}` }],
          };
        }
        return { content: [{ type: "text", text: "Breakpoints cleared (debug comparators disarmed)" }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // GDB SERVER
    // ═══════════════════════════════════════════════════════════════

    this.server.tool(
      "gdb_server_start",
      `Start ${probe.displayName} GDB server`,
      {
        maxAttempts: z.number().int().min(1).max(5).optional()
          .describe("Maximum start attempts (default 1; keep at 1 for strict single-shot hardware bringup)"),
        seggerLog: z.boolean().optional()
          .describe("Write JLinkGDBServerCL -log output to a unique file (never overwrites existing logs)"),
        logDir: z.string().optional()
          .describe("Directory for SEGGER -log files (implies seggerLog=true; uses unique filenames)"),
      },
      async ({ maxAttempts, seggerLog, logDir }) => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const opts: StartGDBServerOptions = {};
        if (maxAttempts !== undefined) opts.maxAttempts = maxAttempts;
        if (seggerLog !== undefined) opts.seggerLog = seggerLog;
        if (logDir !== undefined) opts.logDir = logDir;
        const r = await probe.startGDBServer(Object.keys(opts).length > 0 ? opts : undefined);
        return { content: [{ type: "text", text: r.message }] };
      }
    );

    this.server.tool(
      "gdb_server_stop",
      `Stop ${probe.displayName} GDB server and disconnect RTT`,
      EXIT_POLICY_ARGS_SCHEMA,
      async (args) => this.executeExitPolicy("gdb_server_stop", args)
    );

    this.server.tool("gdb_server_status", "Get GDB server, RTT, and telnet proxy status", {},
      async () => {
        const lastStartDiagnostics = probe.getLastGDBServerDiagnostics();
        const recentOutput = probe.getGDBServerOutput(50);
        const status = {
          probeState: probe.getStatus(),
          rtt: this.rttClient.getStats(),
          telnetProxy: this.telnetProxy.getStatus(),
          ...(lastStartDiagnostics ? { lastStartDiagnostics } : {}),
          ...(recentOutput.length > 0 ? { gdbServerRecentOutput: recentOutput } : {}),
        };
        return { content: [{ type: "text", text: JSON.stringify(status, null, 2) }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // GDB (source-level debugging)
    // ═══════════════════════════════════════════════════════════════

    this.server.tool(
      "gdb_connect",
      "Connect a GDB client to the running GDB server. Enables source-level debugging: backtraces, variable inspection, conditional breakpoints, stepping by source line. Optionally load an ELF file for symbol info.",
      {
        elfFile: z.string().optional().describe("Path to .elf file with debug symbols (enables source-level debugging)"),
        host: z.string().optional().describe("GDB server host (default: localhost)"),
        port: z.number().optional().describe("GDB server port (default: 2331)"),
      },
      async ({ elfFile, host, port }) => {
        this.invalidateExitHandoff();
        // Auto-start GDB server if not running
        if (!probe.isGDBServerRunning()) {
          const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
          const startResult = await probe.startGDBServer();
          if (!startResult.success) return { content: [{ type: "text", text: `Failed to start GDB server: ${startResult.message}` }] };
          await sleep(2000); // Wait for server to bind port
        }
        const gdbPort = port ?? probe.getGDBServerStatus().gdbPort;
        const result = await this.gdb.connect(host ?? "localhost", gdbPort, elfFile);
        return { content: [{ type: "text", text: result.success ? result.output : `Failed: ${result.error || result.output}` }] };
      }
    );

    this.server.tool(
      "gdb_command",
      "Send any GDB command and get the response. For execution commands (continue, step, next, finish, until), blocks until the target stops or times out. If the target doesn't stop, use gdb_wait to poll. Examples: 'bt' (backtrace), 'info threads', 'print myVar', 'break main', 'continue', 'next', 'step', 'finish', 'info registers', 'x/10xw 0x20000000'",
      {
        command: z.string().describe("GDB command to execute"),
        timeout: z.number().optional().describe("Timeout in ms for run commands (default 15000)"),
      },
      async ({ command, timeout }) => {
        this.invalidateExitHandoff();
        // Never auto-reconnect a dead/broken GDB session implicitly — force explicit gdb_connect.
        const result = await this.gdb.command(command, timeout ?? 15000, { allowReconnect: false });
        let text = result.output;
        if (result.stopReason && result.stopReason !== "running") {
          text += `\n\nStopped: ${result.stopReason}`;
        }
        if (result.error) text += `\nError: ${result.error}`;
        return {
          ...(result.success ? {} : { isError: true }),
          content: [{ type: "text", text: text || "(no output)" }],
        };
      }
    );

    this.server.tool(
      "gdb_wait",
      "Poll for target stop after a continue/step that timed out. Returns the stop reason (breakpoint hit, signal, finished stepping, etc.) when the target halts.",
      {
        timeout: z.number().optional().describe("How long to wait in ms (default 30000)"),
      },
      async ({ timeout }) => {
        this.invalidateExitHandoff();
        if (!this.gdb.isConnected()) {
          const reason = this.gdb.getDisconnectReason();
          return {
            isError: true,
            content: [{ type: "text", text: `Failed: GDB not connected (reason: ${reason}; target state: unknown)` }],
          };
        }
        const result = await this.gdb.wait(timeout ?? 30000);
        if (!result.success) {
          return {
            isError: true,
            content: [{ type: "text", text: `Failed: ${result.error || result.output || "GDB wait failed (target state: unknown)"}` }],
          };
        }
        return { content: [{ type: "text", text: result.stopReason === "running" ? "Target still running" : `${result.output}` }] };
      }
    );

    this.server.tool(
      "gdb_load",
      "Load an ELF file into GDB. By default loads symbols only (for source-level debugging: backtraces with file:line, variable names). Set flash=true to also program it onto the target.",
      {
        elfFile: z.string().describe("Path to .elf file with debug symbols"),
        flash: z.boolean().optional().describe("Also flash the ELF to the target (default: false, symbols only)"),
      },
      async ({ elfFile, flash }) => {
        this.invalidateExitHandoff();
        const loadSymbols = await this.gdb.loadSymbols(elfFile);

        // Announcing "Symbols loaded" for a load that did not happen is the
        // worst possible answer here: the caller stops trying, and every
        // later backtrace comes back anonymous for a reason it has been told
        // is already solved. Seen on hardware, reported as `Symbols loaded: `
        // with nothing after the colon.
        if (!loadSymbols.success) {
          return { content: [{ type: "text", text:
            `Symbols NOT loaded: ${JLinkMcpServer.resultText(loadSymbols, "no reason reported")}` }] };
        }

        if (!flash) {
          return { content: [{ type: "text", text: `Symbols loaded: ${loadSymbols.output}\n\nBacktraces and variable inspection will now show source file:line info. Use flash=true to also program the target.` }] };
        }
        const loadFlash = await this.gdb.command("load", 60000);
        return { content: [{ type: "text", text: `Symbols: ${loadSymbols.output}\nFlash: ${loadFlash.output}` }] };
      }
    );

    this.server.tool(
      "gdb_backtrace",
      "Get a stack backtrace. With debug symbols loaded, shows function names, file paths, and line numbers.",
      {
        full: z.boolean().optional().describe("Include local variables in each frame (default false)"),
      },
      async ({ full }) => {
        this.invalidateExitHandoff();
        const result = await this.gdb.backtrace(full ?? false);
        const text = JLinkMcpServer.resultText(result, "(no backtrace available)");

        // Judge frame #0, not the whole backtrace.
        //
        // A trailing `#4 0x... in ?? ()` is normal and healthy — it is the
        // unwinder running off the top of the stack past main, and it appears
        // in perfectly symbolised backtraces. Matching anywhere meant this
        // hint fired on a five-frame backtrace with names, files and line
        // numbers throughout, telling someone who had already loaded their ELF
        // to go and load their ELF.
        //
        // If frame #0 has no name, symbols are genuinely missing or wrong.
        const firstFrame = text.split("\n").find((l) => /^#0\b/.test(l.trim())) ?? text;
        const unresolved = /\?\?/.test(firstFrame);
        return { content: [{ type: "text", text: text + (unresolved
          ? this.hint("elf", 'No symbols: gdb_load { elfFile: "..." } for names and file:line.', true)
          : "") }] };
      }
    );

    this.server.tool(
      "gdb_disconnect",
      "Disconnect the GDB client (does not stop the GDB server)",
      EXIT_POLICY_ARGS_SCHEMA,
      async (args) => this.executeExitPolicy("gdb_disconnect", args)
    );

    // ═══════════════════════════════════════════════════════════════
    // RTT
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("rtt_connect", `Connect to RTT${probe.supportsRTT() ? "" : " (not supported by " + probe.displayName + ")"}`, {},
      async () => {
        this.invalidateExitHandoff();
        if (!probe.supportsRTT()) return { content: [{ type: "text", text: `RTT is not supported by ${probe.displayName}` }] };
        if (!probe.isGDBServerRunning()) return { content: [{ type: "text", text: "GDB server must be running for RTT. Use start_debug_session or gdb_server_start first." }] };
        try {
          this.rttClient.clearBuffer();
          await this.rttClient.connect();
          probe.rttConnected = true;
          return { content: [{ type: "text", text: "Connected to RTT" }] };
        }
        catch (err) { probe.rttConnected = false; return { content: [{ type: "text", text: `Failed: ${err instanceof Error ? err.message : String(err)}` }] }; }
      }
    );

    this.server.tool("rtt_disconnect", "Disconnect from RTT", {},
      async () => { this.rttClient.disconnect(); probe.rttConnected = false; return { content: [{ type: "text", text: "Disconnected from RTT" }] }; }
    );

    this.server.tool("rtt_read",
      "Read RTT log lines (clean, parsed Zephyr format). Non-destructive — reading does not consume " +
      "the buffer. Returns the NEWEST lines by default; oldest:true returns the start of the buffer. " +
      "Note the buffer spans reflashes: its oldest lines may be from firmware you have since " +
      "replaced. rtt_clear drops them.",
      {
        count: z.number().min(1).max(500).optional().describe("How many lines (default 50)"),
        oldest: z.boolean().optional().describe("Return the OLDEST lines instead of the newest — use this to see boot output"),
      },
      async ({ count, oldest }) => {
        if (!this.rttClient.isConnected()) return { content: [{ type: "text", text: "RTT not connected. Use start_debug_session first." }] };

        // Reads are non-destructive — the buffer keeps everything up to its
        // cap — but only the newest lines were ever reachable, so a boot
        // banner scrolled away the moment the device got chatty and there was
        // no way to ask for it back.
        const held = this.rttClient.getLines(100000).length;
        const lines = oldest
          ? this.rttClient.getLines(100000).slice(0, count ?? 50)
          : this.rttClient.getLines(count ?? 50);
        return { content: [{ type: "text", text: lines.length > 0
          ? lines.join("\n") + (held > lines.length
              ? `\n\n[${lines.length} of ${held} lines${oldest ? " — oldest first" : " — newest; pass oldest:true for the start"}]`
              : "")
          : "No RTT output yet." + this.rttEmptyHint() }] };
      }
    );

    this.server.tool("rtt_search", "Search/filter RTT logs by level, module, or regex",
      {
        level: z.string().optional().describe("Log level: 'err', 'wrn', 'inf', 'dbg'"),
        module: z.string().optional().describe("Module name (partial match)"),
        pattern: z.string().optional().describe("Regex or text pattern"),
        count: z.number().min(1).max(500).optional().describe("Max results (default 50)"),
      },
      async ({ level, module, pattern, count }) => {
        const results = this.rttClient.search({ level, module, pattern, count: count ?? 50 });
        if (results.length === 0) {
          // "Your filter matched nothing" and "the stream is empty" are
          // different facts, and this used to answer the second when it meant
          // the first — telling someone with a full buffer that RTT had
          // probably stopped after a reset that never happened.
          const held = this.rttClient.getLines(100000).length;
          return { content: [{ type: "text", text: held === 0
            ? "No RTT output at all." + this.rttEmptyHint()
            : `No matches, but the buffer holds ${held} lines — so RTT is flowing and the filter is ` +
              `what excluded them. rtt_read shows recent lines unfiltered.` }] };
        }
        return { content: [{ type: "text", text: `Found ${results.length} matches:\n${results.map(formatLogLine).join("\n")}` }] };
      }
    );

    this.server.tool("rtt_send", "Send data to device via RTT down-channel",
      { data: z.string().describe("Data to send") },
      async ({ data }) => {
        const sent = this.rttClient.send(data);
        return { content: [{ type: "text", text: sent ? `Sent ${data.length} bytes` : "Failed: RTT not connected" }] };
      }
    );

    this.server.tool(
      "rtt_status",
      "Read SEGGER's RTT control block on the target: is it initialised, how much has the firmware " +
      "written, and how much has the probe collected. Use this when RTT is silent — it separates a " +
      "quiet device from a probe that stopped collecting, which look identical from rtt_read.",
      {
        address: z.string().optional().describe(
          "Address of the control block (your _SEGGER_RTT symbol), e.g. '0x20002050'. " +
          "Defaults to JLINK_RTT_ADDR if that is set."),
      },
      async ({ address }) => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();

        // Pointers on a stopped CPU describe a moment, not a trend.
        //
        // This tool exists to separate "quiet device" from "probe not
        // collecting", and it answered "quiet device" twice about a core that
        // diagnose_crash had silently halted. Nothing was pending because
        // nothing was running. Saying so is the difference between a reading
        // and a conclusion.
        const running = await this.probe.isTargetRunning?.();

        const configured = this.probe.getRttControlBlockAddress();
        const addr = address ? parseInt(address, 16) : configured;
        if (addr === undefined || !Number.isFinite(addr)) {
          return { content: [{ type: "text", text:
            "No control block address. Pass one, or set JLINK_RTT_ADDR to your firmware's " +
            "_SEGGER_RTT symbol. The probe finds it by scanning RAM and never reports back what it found." }] };
        }

        // 48 bytes covers the 16-byte ID, the two buffer counts, and all of
        // up-buffer 0 — which is where the pointers live.
        const r = await this.probe.readMemory(addr, 48);
        if (!r.success) {
          return { content: [{ type: "text", text:
            `Could not read the control block at 0x${addr.toString(16)}: ` +
            `${JLinkMcpServer.resultText(r, "no reason reported")}\n\n` +
            `Halt the target first if it is running.` }] };
        }

        const bytes = this.probe.parseMemoryDump(r.rawOutput).map((d) => d.hex).join(" ").split(/\s+/).filter(Boolean);
        if (bytes.length < 48) {
          return { content: [{ type: "text", text: `Short read at 0x${addr.toString(16)}: got ${bytes.length} of 48 bytes.` }] };
        }

        const id = bytes.slice(0, 16).map((b) => parseInt(b, 16))
          .filter((c) => c >= 0x20 && c < 0x7f).map((c) => String.fromCharCode(c)).join("");
        // SEGGER's layout: up-buffer 0 begins at offset 24; WrOff at +12,
        // RdOff at +16. WrOff is the target's, RdOff the host's.
        const word = (o: number) => parseLittleEndian32(bytes, o);
        const wr = word(36), rd = word(40), size = word(32);

        const lines = [`Control block at 0x${addr.toString(16)}`];

        // Without a valid ID the following words are not pointers, they are
        // whatever happens to be in RAM. Printing them as "buffer: 813175598
        // bytes" dresses noise as measurement, which is the habit this server
        // exists to break.
        if (!/SEGGER/.test(id)) {
          lines.push(
            `  ID        : ${JSON.stringify(id)}`,
            ``,
            `No RTT control block here. Either the firmware has not reached its RTT init yet,`,
            `or this is the wrong address — it should be your _SEGGER_RTT symbol. The remaining`,
            `fields are not shown because they would just be whatever is in RAM at that offset.`);
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        lines.push(
          `  ID        : ${JSON.stringify(id)}`,
          `  buffer    : ${size} bytes`,
          `  WrOff     : ${wr}   (written by the target)`,
          `  RdOff     : ${rd}   (written by the probe as it collects)`);
        {
          const pending = wr >= rd ? wr - rd : size - rd + wr;
          lines.push(pending === 0
            ? (running === false
                ? `  => nothing pending — but the CPU is HALTED, so it is not writing either. This says ` +
                  `nothing about whether RTT is being collected. Resume and look again.`
                : `  => nothing pending: the probe has collected everything written. Silence here is a quiet device.`)
            : `  => ${pending} bytes written and not collected. If this does not fall on a second look, the ` +
              `probe has stopped draining — which is what a reset or flash does to RTT. Restart collection ` +
              `by reconnecting RTT (JLINK_RTT_ADDR must be set for that to work).`);
        }
        return { content: [{ type: "text", text: lines.join("\n") }] };
      }
    );

    this.server.tool("rtt_clear", "Clear RTT buffer", {},
      async () => { this.rttClient.clearBuffer(); return { content: [{ type: "text", text: "RTT buffer cleared" }] }; }
    );

    // ═══════════════════════════════════════════════════════════════
    // TELNET PROXY
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("telnet_proxy_start",
      "Start a TCP relay that re-serves the RTT stream on another port, so an external decoder (Trice, Pigweed, or your own) can consume it alongside this server. It relays bytes; it does not decode them.",
      {},
      async () => { const r = await this.telnetProxy.start(); return { content: [{ type: "text", text: r.message }] }; }
    );
    this.server.tool("telnet_proxy_stop", "Stop telnet proxy", {},
      async () => { this.telnetProxy.stop(); return { content: [{ type: "text", text: "Telnet proxy stopped" }] }; }
    );
    this.server.tool("telnet_proxy_status", "Get telnet proxy status", {},
      async () => { return { content: [{ type: "text", text: JSON.stringify(this.telnetProxy.getStatus(), null, 2) }] }; }
    );
    this.server.tool("telnet_proxy_read", "Read raw data from telnet proxy buffer",
      { lines: z.number().min(1).max(500).optional().describe("Lines (default 100)") },
      async ({ lines }) => {
        const data = this.telnetProxy.getBuffer(lines ?? 100);
        return { content: [{ type: "text", text: data.length > 0 ? data.join("\n") : "No data" }] };
      }
    );

    // ═══════════════════════════════════════════════════════════════
    // RAW / CONFIG
    // ═══════════════════════════════════════════════════════════════

    this.server.tool("probe_command", `Execute raw ${probe.displayName} commands`,
      { commands: z.array(z.string()).describe("Commands to execute") },
      async ({ commands }) => {
        const g = this.requireDevice(); if (g) return g;
        await this.ensureGdbSession();
        const r = await probe.executeRaw(commands);

        // The transcript, always, verbatim. This is the escape hatch people
        // reach for precisely when the friendly tools have failed them, so it
        // is the one place that must not summarise, interpret, or replace the
        // probe's own words with advice.
        //
        // It used to route through resultText, which on a failure returns the
        // reason and suggested action instead of the output — so a recovery
        // that printed a full J-Link transcript came back as
        // "Recovery failed. Try: 1) reset with halt..." and nothing else.
        // Somebody debugging an unreachable target lost 25 minutes
        // re-running these commands by hand to see output this tool already
        // had in its hand.
        const transcript = (r.rawOutput || r.output || "").trimEnd();
        const note = !r.success && r.error ? `\n\n[tool note] ${r.error}` : "";
        return { content: [{ type: "text", text: (transcript || "(no output)") + note }] };
      }
    );

    this.server.tool("get_config", "Get current probe and server configuration", {},
      async () => {
        // The configured target device belongs here: this is the tool an LLM
        // calls to ask "what am I pointed at?", and without it `set_device`
        // has no observable effect through the config surface at all.
        return { content: [{ type: "text", text: JSON.stringify({
          probe: probe.type,
          displayName: probe.displayName,
          device: probe.getDeviceName(),
          deviceConfigured: probe.isDeviceConfigured(),
          serialNumber: probe.getSerialNumber(),
          supportsRTT: probe.supportsRTT(),
          gdbServer: probe.getGDBServerStatus(),
        }, null, 2) }] };
      }
    );

    this.server.tool(
      "gdb_short_halt_experiment",
      "Atomic single-call short-Halt experiment: pre-warms GDB before target halt, starts single-shot GDB server with SEGGER -log (maxAttempts=1), attaches immediately, optionally inspects minimal core/fault state if soft budget allows, performs mandatory breakpoint clear + fast word-wide debug hardware disarm/verify, resumes via monitor go, cleanly detaches/quits GDB without $vKill/$k, stops the server, and measures real Halt->Go duration from the SEGGER log. Best-effort soft budget only; MCU final state remains 'unknown'.",
      {
        haltBudgetMs: z.number().int().min(100).max(10000).optional().default(2000)
          .describe("Best-effort soft halt budget in ms (default: 2000; measured against SEGGER JLINK_Halt -> JLINK_Go/GoEx)"),
        inspectProfile: z.enum(["none", "minimal-core"]).optional().default("none")
          .describe("Optional inspection inside halt window: 'none' (default, minimal halt) or 'minimal-core' (skipped automatically if remaining soft budget is below minReserveForCleanupMs)"),
        logDir: z.string().optional()
          .describe("Optional directory for the unique SEGGER -log file used to measure Halt->Go duration"),
        expectedDevice: z.string().optional()
          .describe("Optional safety check requiring configured target device name to match"),
        expectedInterface: z.string().optional()
          .describe("Optional transport interface check (defaults to SWD when configured)"),
        expectedSpeedKHz: z.number().int().positive().optional()
          .describe("Optional speed consistency check in kHz"),
        expectedSerialNumber: z.string().optional()
          .describe("Optional safety check requiring configured probe serial number to match"),
        requireSerialNumber: z.boolean().optional().default(false)
          .describe("Require a non-empty configured probe serial number before running"),
        port: z.number().int().min(1024).max(65535).optional()
          .describe("Optional GDB port assertion matching configured server port"),
        minReserveForCleanupMs: z.number().int().min(100).max(5000).optional().default(500)
          .describe("Remaining soft budget threshold below which optional reads are skipped to protect mandatory cleanup + monitor go (default: 500)"),
        goTimeoutMs: z.number().int().min(200).max(5000).optional().default(1500)
          .describe("Timeout in ms for monitor go command (default: 1500)"),
      },
      async (args) => this.executeShortHaltExperiment(args)
    );
  }

  /**
   * Render a probe/GDB result as text, preferring the most specific thing we
   * have: parsed output, then raw output, then the error the layer below
   * produced, and only then a generic fallback.
   *
   * The layer below often knows exactly what went wrong — "Target is running;
   * GDB cannot accept commands until it stops" — and dropping that in favour
   * of "Could not read memory" hands the caller a dead end. Observed on
   * hardware: reading during a run returned the generic string while the
   * client had produced an actionable one.
   */
  /**
   * Capability hints already emitted this session.
   *
   * A hint is worth roughly twenty tokens. Repeating one every call is how a
   * helpful line turns into noise that crowds out the output it was meant to
   * annotate, so most fire once and then stay quiet.
   */
  private readonly hintsShown = new Set<string>();

  /**
   * A short note about something the session is missing, attached to the
   * result that is worse for missing it.
   *
   * Deliberately at the point of degradation rather than in a preamble: a
   * model reads the output of the call it just made, and may never read a
   * banner from three calls ago. Two failure modes reported from real use —
   * never loading the ELF, and never supplying an SVD — are both invisible
   * unless the disappointing answer says what would have made it better.
   *
   * `repeat` is for the ELF hint alone. If a caller is still getting
   * unresolved frames on its fourth backtrace, saying so again is the entire
   * point; the others are advice, and advice ignored once is ignored.
   */
  private hint(key: string, text: string, repeat = false): string {
    if (!repeat && this.hintsShown.has(key)) return "";
    this.hintsShown.add(key);
    return `\n\n${text}`;
  }

  /**
   * Note for an RTT read that came back empty, when the control block address
   * is unknown.
   *
   * Silence has two causes that look identical from here: a quiet device, and
   * a probe that stopped collecting. The second happens at every reset and
   * flash, and cannot be recovered without the address — which J-Link finds by
   * scanning RAM and never reports back. So an empty read is the moment to
   * mention it.
   */
  private rttEmptyHint(): string {
    if (this.probe.getRttControlBlockAddress() !== undefined) return "";
    return this.hint("rtt-addr",
      "RTT empty. If it stopped after a reset or flash, set JLINK_RTT_ADDR to your _SEGGER_RTT symbol so it can be recovered.");
  }

  /** True when no SVD is loaded, so peripheral reads cannot be decoded. */
  private get svdMissing(): boolean {
    return !!this.svd.unavailableReason();
  }

  private static resultText(
    r: { success?: boolean; output?: string; rawOutput?: string; error?: string; suggestedAction?: string },
    fallback: string
  ): string {
    // For a failure the reason outranks the output. A failing reset carried a
    // careful explanation in `error` and the raw text `@"Resetting target"` in
    // `rawOutput` — and reporting the output meant the reply said the target
    // had been reset while the result said it had not.
    const reason = [r.error, r.suggestedAction].filter((x) => x && x.trim()).join(" ");
    if (r.success === false && reason) return reason;

    if (r.output?.trim()) return r.output;
    if (r.rawOutput?.trim()) return r.rawOutput;
    if (reason) return reason;
    return fallback;
  }

  private invalidateExitHandoff(): void {
    this.lastDisconnectHandoff = null;
  }

  private async withTeardownLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.teardownLock;
    this.teardownLock = new Promise<void>((resolve) => { release = resolve; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private static formatExitReply(headline: string, outcome: ExitOutcome): {
    isError?: true;
    content: [{ type: "text"; text: string }];
  } {
    const body = `${headline}\n\n${JSON.stringify(outcome, null, 2)}`;
    return outcome.exitRequestSucceeded
      ? { content: [{ type: "text", text: body }] }
      : { isError: true, content: [{ type: "text", text: body }] };
  }

  private async haltAndClearDebugState(): Promise<{
    halted: boolean;
    breakpointsCleared: boolean;
    disarm: DisarmDebugResult;
    haltError?: string;
    bpError?: string;
  }> {
    const haltRes = await this.probe.halt();
    if (!haltRes.success || !this.gdb.isConnected()) {
      const reason = !haltRes.success
        ? JLinkMcpServer.resultText(haltRes, "halt failed")
        : `GDB disconnected during halt (${this.gdb.getDisconnectReason()})`;
      return {
        halted: false,
        breakpointsCleared: false,
        disarm: { ok: false, haltedVerified: false, detail: `skipped disarm because halt failed: ${reason}` },
        haltError: reason,
      };
    }

    let dhcsrHalted = await this.probe.verifyHalted();
    if (dhcsrHalted === false) {
      // Target may be executing after `monitor go` while GDBClient.targetRunning remained false,
      // causing interrupt() to report "already stopped" without halting hardware. Issue one
      // explicit `monitor halt` and re-verify DHCSR.S_HALT.
      if (!this.gdb.isTargetRunning() && this.gdb.isConnected()) {
        const monHalt = await this.gdb.command("monitor halt", 5000, { allowReconnect: false });
        if (!monHalt.success || !this.gdb.isConnected()) {
          const reason = !monHalt.success
            ? monHalt.error || monHalt.output || "monitor halt failed"
            : `GDB disconnected during monitor halt (${this.gdb.getDisconnectReason()})`;
          return {
            halted: false,
            breakpointsCleared: false,
            disarm: { ok: false, haltedVerified: false, detail: `skipped disarm: ${reason}` },
            haltError: reason,
          };
        }
        dhcsrHalted = await this.probe.verifyHalted();
      }
      if (dhcsrHalted === false || !this.gdb.isConnected()) {
        return {
          halted: false,
          breakpointsCleared: false,
          disarm: { ok: false, haltedVerified: false, detail: "CPU DHCSR.S_HALT remained 0 after halt()" },
          haltError: "CPU halt verification failed (DHCSR.S_HALT=0)",
        };
      }
    }

    let breakpointsCleared = false;
    let bpError: string | undefined;
    try {
      const bpRes = await this.probe.clearBreakpoints();
      breakpointsCleared = bpRes.success && this.gdb.isConnected();
      if (!bpRes.success) {
        bpError = JLinkMcpServer.resultText(bpRes, "could not clear breakpoints");
      } else if (!this.gdb.isConnected()) {
        bpError = `GDB disconnected after clearBreakpoints (${this.gdb.getDisconnectReason()})`;
      }
    } catch (err) {
      bpError = err instanceof Error ? err.message : String(err);
    }

    let disarm: DisarmDebugResult;
    if (!this.gdb.isConnected()) {
      disarm = {
        ok: false,
        haltedVerified: false,
        detail: `skipped hardware disarm: GDB disconnected (${this.gdb.getDisconnectReason()})`,
      };
    } else {
      try {
        disarm = await this.probe.disarmDebugState({ skipHalt: true, verifyReadBack: true });
      } catch (err) {
        disarm = {
          ok: false,
          detail: `could not disarm debug hardware: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    return {
      halted: true,
      breakpointsCleared,
      disarm,
      ...(bpError ? { bpError } : {}),
    };
  }

  private async executeExitPolicy(
    scope: "gdb_disconnect" | "gdb_server_stop",
    args: TeardownArgs
  ): Promise<{ isError?: true; content: [{ type: "text"; text: string }] }> {
    return this.withTeardownLock(async () => {
      const explicitPolicy = args.exitPolicy;
      const policy: ExitPolicy = explicitPolicy ?? "leave-halted";

      // Strict default refusal for `reset`: enforce explicit authorization BEFORE touching
      // RTT, breakpoints, GDB, or probe processes. Automatic reset-on-exit remains deferred
      // until hardware post-reset detach and board power-latch safety are validated.
      if (policy === "reset") {
        const msg = args.authorizeReset !== true
          ? "exitPolicy 'reset' is forbidden by default and requires explicit authorizeReset: true; target, GDB, and probe were not touched."
          : "exitPolicy 'reset' execution during disconnect/stop is deferred pending hardware verification of post-reset detach and power-latch safety; target, GDB, and probe were not touched.";
        const outcome: ExitOutcome = {
          scope,
          exitPolicy: "reset",
          exitRequestSucceeded: false,
          preDetachMcuState: "unknown",
          intendedMcuState: "unknown",
          finalMcuState: "unknown",
          finalMcuStateConfirmed: false,
          breakpointsCleared: false,
          debugHardwareDisarmed: false,
          gdbDetached: false,
          gdbProcessExited: !this.gdb.isConnected(),
          ...(scope === "gdb_server_stop"
            ? { serverStopped: !this.probe.isGDBServerRunning(), probeReleased: !this.probe.isGDBServerRunning() }
            : {}),
          rttDisconnected: !this.rttClient.isConnected(),
          rttWasActive: this.probe.rttConnected || this.rttClient.isConnected(),
          warnings: [],
          errors: [msg],
          steps: ["rejected reset exit policy before mutating target or server"],
        };
        return JLinkMcpServer.formatExitReply(`Exit rejected [exitPolicy=reset]: ${msg}`, outcome);
      }

      const steps: string[] = [];
      const warnings: string[] = [];
      const errors: string[] = [];

      // Step 0: Always stop local RTT client BEFORE touching CPU state or resume/detach
      // so stop-mode RTT polling from our client does not race teardown.
      const rttWasActive = this.probe.rttConnected || this.rttClient.isConnected();
      if (rttWasActive) {
        this.rttClient.disconnect();
        this.probe.rttConnected = false;
        steps.push("disconnected RTT client before target teardown");
        if (scope === "gdb_disconnect") {
          warnings.push(
            "RTT was active on this session; closing the telnet client does not confirm JLinkGDBServer stopped internal SetAllowStopMode RTT polling until gdb_server_stop runs."
          );
        }
      }

      const stopServerSafe = async () => {
        const sr = await this.probe.stopGDBServerAndWait();
        steps.push(sr.attempted ? `stopGDBServerAndWait: ${sr.message}` : "GDB Server was not running");
        if (!sr.success) {
          errors.push(sr.message);
        } else if (sr.forcedKill) {
          warnings.push("GDB Server required SIGKILL escalation after SIGTERM timeout");
        }
        return sr;
      };

      // Case A: GDB client is actively connected -> execute full serialized teardown sequence.
      if (this.gdb.isConnected()) {
        const clean = await this.haltAndClearDebugState();
        if (clean.disarm.readOnlyWarnings?.length) {
          warnings.push(...clean.disarm.readOnlyWarnings);
        }

        if (!clean.halted) {
          if (clean.haltError) errors.push(clean.haltError);
          const gd = await this.gdb.disconnectGracefully({ detach: false });
          warnings.push(...gd.warnings);
          if (gd.error) errors.push(gd.error);
          steps.push(`halt failed; reaped GDB locally without detach/quit ($vKill prevented); processExited=${gd.processExited}`);

          let sr: Awaited<ReturnType<ProbeBackend["stopGDBServerAndWait"]>> | undefined;
          if (scope === "gdb_server_stop") sr = await stopServerSafe();

          const handoff: DisconnectHandoff = {
            policy,
            clean: false,
            preDetachMcuState: "unknown",
            intendedMcuState: "unknown",
            breakpointsCleared: false,
            debugHardwareDisarmed: false,
            gdbDetached: false,
            rttWasActive,
            warnings: [...warnings],
          };
          this.lastDisconnectHandoff = scope === "gdb_disconnect" ? handoff : null;

          const outcome: ExitOutcome = {
            scope,
            exitPolicy: policy,
            exitRequestSucceeded: false,
            preDetachMcuState: "unknown",
            intendedMcuState: "unknown",
            finalMcuState: "unknown",
            finalMcuStateConfirmed: false,
            breakpointsCleared: false,
            debugHardwareDisarmed: false,
            gdbDetached: false,
            gdbProcessExited: gd.processExited,
            ...(scope === "gdb_server_stop" && sr ? { serverStopped: !sr.attempted || sr.exited, probeReleased: sr.exited } : {}),
            rttDisconnected: true,
            rttWasActive,
            warnings,
            errors,
            steps,
          };
          return JLinkMcpServer.formatExitReply(
            `${scope === "gdb_server_stop" ? "GDB Server stopped with errors" : "GDB client disconnected with errors"} [exitPolicy=${policy}; mcuState=unknown]`,
            outcome
          );
        }

        steps.push("halted CPU once and verified stop state");
        if (clean.breakpointsCleared) steps.push("cleared GDB breakpoints");
        else if (clean.bpError) errors.push(clean.bpError);

        if (clean.disarm.ok) steps.push(`disarmed cortex-m debug hardware (${clean.disarm.detail})`);
        else errors.push(clean.disarm.detail);

        let preDetachMcuState: "halted" | "running_requested" | "unknown" = "halted";
        let intendedMcuState: "halted" | "running" | "unknown" = "unknown";
        let resumedOk = false;

        if (policy === "leave-running") {
          if (!clean.breakpointsCleared || !clean.disarm.ok) {
            errors.push(
              "aborted leave-running before monitor go because breakpoints or debug hardware were not cleanly disarmed"
            );
            const canDetach = this.gdb.isConnected();
            const gd = await this.gdb.disconnectGracefully({ detach: canDetach });
            warnings.push(...gd.warnings);
            if (gd.error) errors.push(gd.error);
            steps.push(`aborted resume while halted; GDB teardown detached=${gd.detached}, exited=${gd.processExited}`);

            let sr: Awaited<ReturnType<ProbeBackend["stopGDBServerAndWait"]>> | undefined;
            if (scope === "gdb_server_stop") sr = await stopServerSafe();

            this.lastDisconnectHandoff = scope === "gdb_disconnect" ? {
              policy,
              clean: false,
              preDetachMcuState: "halted",
              intendedMcuState: gd.detached && !rttWasActive ? "halted" : "unknown",
              breakpointsCleared: clean.breakpointsCleared,
              debugHardwareDisarmed: clean.disarm.ok,
              ...(clean.disarm.demcrState ? { demcrState: clean.disarm.demcrState } : {}),
              gdbDetached: gd.detached,
              rttWasActive,
              warnings: [...warnings],
            } : null;

            const outcome: ExitOutcome = {
              scope,
              exitPolicy: policy,
              exitRequestSucceeded: false,
              preDetachMcuState: "halted",
              intendedMcuState: gd.detached && !rttWasActive ? "halted" : "unknown",
              finalMcuState: "unknown",
              finalMcuStateConfirmed: false,
              breakpointsCleared: clean.breakpointsCleared,
              debugHardwareDisarmed: clean.disarm.ok,
              ...(clean.disarm.demcrState ? { demcrState: clean.disarm.demcrState } : {}),
              gdbDetached: gd.detached,
              gdbProcessExited: gd.processExited,
              ...(scope === "gdb_server_stop" && sr ? { serverStopped: !sr.attempted || sr.exited, probeReleased: sr.exited } : {}),
              rttDisconnected: true,
              rttWasActive,
              warnings,
              errors,
              steps,
            };
            return JLinkMcpServer.formatExitReply(
              `${scope === "gdb_server_stop" ? "GDB Server stop" : "GDB disconnect"} aborted leave-running before resume (cleanup failed)`,
              outcome
            );
          }

          const goRes = await this.probe.resumeNonBlocking();
          if (!goRes.success || !this.gdb.isConnected()) {
            const goErr = !goRes.success
              ? JLinkMcpServer.resultText(goRes, "monitor go failed")
              : `GDB disconnected during monitor go (${this.gdb.getDisconnectReason()})`;
            errors.push(`leave-running monitor go failed: ${goErr}`);
            preDetachMcuState = "unknown";
            intendedMcuState = "unknown";
            steps.push("monitor go failed; degrading MCU state to unknown");
          } else {
            resumedOk = true;
            preDetachMcuState = "running_requested";
            steps.push("issued non-blocking monitor go while GDB prompt remained responsive");
          }
        }

        const gd = await this.gdb.disconnectGracefully({ detach: this.gdb.isConnected() });
        warnings.push(...gd.warnings);
        if (gd.error) errors.push(gd.error);
        steps.push(`GDB detach=${gd.detached}, quitSent=${gd.quitSent}, processExited=${gd.processExited}`);

        let sr: Awaited<ReturnType<ProbeBackend["stopGDBServerAndWait"]>> | undefined;
        if (scope === "gdb_server_stop") sr = await stopServerSafe();

        const cleanupOk = clean.breakpointsCleared && clean.disarm.ok;
        const serverOk = scope !== "gdb_server_stop" || (sr?.success ?? false);
        const exitRequestSucceeded =
          cleanupOk &&
          gd.success &&
          serverOk &&
          (policy === "leave-halted" || resumedOk);

        if (policy === "leave-running") {
          intendedMcuState = exitRequestSucceeded ? "running" : "unknown";
          if (exitRequestSucceeded) {
            warnings.push(
              "monitor go and GDB detach ($D) succeeded, but post-detach/post-stop physical execution requires live target confirmation; finalMcuState remains unknown."
            );
          }
        } else {
          intendedMcuState =
            cleanupOk && gd.success && serverOk && !(scope === "gdb_disconnect" && rttWasActive)
              ? "halted"
              : "unknown";
          if (exitRequestSucceeded) {
            warnings.push(
              "halted state confirmed before detach, but physical MCU state after GDB detach / server exit is unconfirmed without post-exit probe; finalMcuState remains unknown."
            );
          }
        }

        this.lastDisconnectHandoff = scope === "gdb_disconnect"
          ? {
              policy,
              clean: exitRequestSucceeded,
              preDetachMcuState,
              intendedMcuState,
              breakpointsCleared: clean.breakpointsCleared,
              debugHardwareDisarmed: clean.disarm.ok,
              ...(clean.disarm.demcrState ? { demcrState: clean.disarm.demcrState } : {}),
              gdbDetached: gd.detached,
              rttWasActive,
              warnings: [...warnings],
            }
          : null;

        const outcome: ExitOutcome = {
          scope,
          exitPolicy: policy,
          exitRequestSucceeded,
          preDetachMcuState,
          intendedMcuState,
          finalMcuState: "unknown",
          finalMcuStateConfirmed: false,
          breakpointsCleared: clean.breakpointsCleared,
          debugHardwareDisarmed: clean.disarm.ok,
          ...(clean.disarm.demcrState ? { demcrState: clean.disarm.demcrState } : {}),
          gdbDetached: gd.detached,
          gdbProcessExited: gd.processExited,
          ...(scope === "gdb_server_stop" && sr ? { serverStopped: !sr.attempted || sr.exited, probeReleased: sr.exited } : {}),
          rttDisconnected: true,
          rttWasActive,
          warnings,
          errors,
          steps,
        };

        const cleanupNotes: string[] = [];
        cleanupNotes.push(clean.breakpointsCleared ? "breakpoints cleared" : "WARNING: could not clear breakpoints");
        cleanupNotes.push(clean.disarm.ok ? "debug hardware disarmed" : `WARNING: ${clean.disarm.detail}`);
        const base = scope === "gdb_server_stop"
          ? `${sr?.message ?? "GDB Server stopped"} [exitPolicy=${policy}]`
          : `GDB client disconnected [exitPolicy=${policy}]`;
        return JLinkMcpServer.formatExitReply(`${base} (${cleanupNotes.join("; ")})`, outcome);
      }

      // Case B: GDB is NOT connected (`unexpected_exit`, `remote_lost`, `clean_detached_exit`, or `idle`).
      const gdbReason = this.gdb.getDisconnectReason();
      const handoff = this.lastDisconnectHandoff;
      // Ensure no lingering unconnected GDB child proc remains without triggering auto-reconnect.
      const reapRes = await this.gdb.disconnectGracefully({ detach: false });
      warnings.push(...reapRes.warnings);

      if (scope === "gdb_disconnect") {
        if (gdbReason === "unexpected_exit" || gdbReason === "remote_lost" || gdbReason === "disconnect_failed" || gdbReason === "forced_exit") {
          const msg = `GDB connection already dropped (${gdbReason}) prior to gdb_disconnect; target state is unknown`;
          errors.push(msg);
          this.lastDisconnectHandoff = {
            policy,
            clean: false,
            preDetachMcuState: "unknown",
            intendedMcuState: "unknown",
            breakpointsCleared: false,
            debugHardwareDisarmed: false,
            gdbDetached: false,
            rttWasActive,
            warnings: [...warnings],
          };
          return JLinkMcpServer.formatExitReply(msg, {
            scope,
            exitPolicy: policy,
            exitRequestSucceeded: false,
            preDetachMcuState: "unknown",
            intendedMcuState: "unknown",
            finalMcuState: "unknown",
            finalMcuStateConfirmed: false,
            breakpointsCleared: false,
            debugHardwareDisarmed: false,
            gdbDetached: false,
            gdbProcessExited: reapRes.processExited,
            rttDisconnected: true,
            rttWasActive,
            warnings,
            errors,
            steps: [...steps, msg],
          });
        }

        if (gdbReason === "clean_detached_exit" && handoff?.clean) {
          if (explicitPolicy && explicitPolicy !== handoff.policy) {
            const msg = `GDB client already detached cleanly under '${handoff.policy}'; cannot retrospectively apply '${explicitPolicy}'`;
            errors.push(msg);
            return JLinkMcpServer.formatExitReply(msg, {
              scope,
              exitPolicy: policy,
              exitRequestSucceeded: false,
              preDetachMcuState: handoff.preDetachMcuState,
              intendedMcuState: "unknown",
              finalMcuState: "unknown",
              finalMcuStateConfirmed: false,
              breakpointsCleared: handoff.breakpointsCleared,
              debugHardwareDisarmed: handoff.debugHardwareDisarmed,
              gdbDetached: handoff.gdbDetached,
              gdbProcessExited: reapRes.processExited,
              rttDisconnected: true,
              rttWasActive: rttWasActive || handoff.rttWasActive,
              warnings,
              errors,
              steps: [...steps, msg],
            });
          }
          return JLinkMcpServer.formatExitReply(
            `GDB client already disconnected cleanly [exitPolicy=${handoff.policy}]`,
            {
              scope,
              exitPolicy: handoff.policy,
              exitRequestSucceeded: true,
              preDetachMcuState: handoff.preDetachMcuState,
              intendedMcuState: handoff.intendedMcuState,
              finalMcuState: "unknown",
              finalMcuStateConfirmed: false,
              breakpointsCleared: handoff.breakpointsCleared,
              debugHardwareDisarmed: handoff.debugHardwareDisarmed,
              ...(handoff.demcrState ? { demcrState: handoff.demcrState } : {}),
              gdbDetached: handoff.gdbDetached,
              gdbProcessExited: reapRes.processExited,
              rttDisconnected: true,
              rttWasActive: rttWasActive || handoff.rttWasActive,
              warnings: [...handoff.warnings, ...warnings],
              errors: [],
              steps: [...steps, "idempotent gdb_disconnect preserved prior clean detach handoff"],
            }
          );
        }

        // Idle (never connected): reject `leave-running`, allow idempotent `leave-halted` / `{}`.
        if (policy === "leave-running") {
          const msg = "Cannot execute exitPolicy='leave-running': GDB client is not connected";
          errors.push(msg);
          return JLinkMcpServer.formatExitReply(msg, {
            scope,
            exitPolicy: policy,
            exitRequestSucceeded: false,
            preDetachMcuState: "unknown",
            intendedMcuState: "unknown",
            finalMcuState: "unknown",
            finalMcuStateConfirmed: false,
            breakpointsCleared: false,
            debugHardwareDisarmed: false,
            gdbDetached: false,
            gdbProcessExited: reapRes.processExited,
            rttDisconnected: true,
            rttWasActive,
            warnings,
            errors,
            steps: [...steps, msg],
          });
        }

        return JLinkMcpServer.formatExitReply("GDB client was not connected", {
          scope,
          exitPolicy: policy,
          exitRequestSucceeded: true,
          preDetachMcuState: "unknown",
          intendedMcuState: "unknown",
          finalMcuState: "unknown",
          finalMcuStateConfirmed: false,
          breakpointsCleared: false,
          debugHardwareDisarmed: false,
          gdbDetached: false,
          gdbProcessExited: reapRes.processExited,
          rttDisconnected: true,
          rttWasActive,
          warnings,
          errors,
          steps: [...steps, "GDB client was not connected (no-op)"],
        });
      }

      // scope === "gdb_server_stop" when GDB is not connected
      const serverWasRunning = this.probe.isGDBServerRunning();
      const sr = await stopServerSafe();

      if (gdbReason === "unexpected_exit" || gdbReason === "remote_lost" || gdbReason === "disconnect_failed" || gdbReason === "forced_exit" || (handoff && !handoff.clean)) {
        const msg = `GDB connection had dropped (${gdbReason}) before gdb_server_stop; breakpoints/hardware state unknown`;
        errors.push(msg);
        this.lastDisconnectHandoff = null;
        return JLinkMcpServer.formatExitReply(`${sr.message} (${msg})`, {
          scope,
          exitPolicy: policy,
          exitRequestSucceeded: false,
          preDetachMcuState: "unknown",
          intendedMcuState: "unknown",
          finalMcuState: "unknown",
          finalMcuStateConfirmed: false,
          breakpointsCleared: false,
          debugHardwareDisarmed: false,
          gdbDetached: false,
          gdbProcessExited: reapRes.processExited,
          serverStopped: sr.exited,
          probeReleased: sr.exited,
          rttDisconnected: true,
          rttWasActive,
          warnings,
          errors,
          steps,
        });
      }

      if (handoff?.clean) {
        if (explicitPolicy && explicitPolicy !== handoff.policy) {
          const msg = `Prior gdb_disconnect used '${handoff.policy}'; gdb_server_stop cannot retrospectively switch to '${explicitPolicy}' without live GDB`;
          errors.push(msg);
          this.lastDisconnectHandoff = null;
          return JLinkMcpServer.formatExitReply(`${sr.message} (${msg})`, {
            scope,
            exitPolicy: policy,
            exitRequestSucceeded: false,
            preDetachMcuState: handoff.preDetachMcuState,
            intendedMcuState: "unknown",
            finalMcuState: "unknown",
            finalMcuStateConfirmed: false,
            breakpointsCleared: handoff.breakpointsCleared,
            debugHardwareDisarmed: handoff.debugHardwareDisarmed,
            gdbDetached: handoff.gdbDetached,
            gdbProcessExited: reapRes.processExited,
            serverStopped: serverWasRunning ? sr.exited : false,
            probeReleased: sr.exited,
            rttDisconnected: true,
            rttWasActive: rttWasActive || handoff.rttWasActive,
            warnings: [...handoff.warnings, ...warnings],
            errors,
            steps,
          });
        }

        const effectivePolicy = explicitPolicy ?? handoff.policy;
        steps.push(`completed gdb_server_stop using clean '${handoff.policy}' handoff from prior gdb_disconnect`);
        // Consume active server running state; subsequent idempotent gdb_server_stop calls see not running.
        if (!serverWasRunning) {
          steps.push("GDB Server was already stopped");
        }
        return JLinkMcpServer.formatExitReply(
          `${sr.message} [exitPolicy=${effectivePolicy}]`,
          {
            scope,
            exitPolicy: effectivePolicy,
            exitRequestSucceeded: sr.success,
            preDetachMcuState: handoff.preDetachMcuState,
            intendedMcuState: sr.success ? handoff.intendedMcuState : "unknown",
            finalMcuState: "unknown",
            finalMcuStateConfirmed: false,
            breakpointsCleared: handoff.breakpointsCleared,
            debugHardwareDisarmed: handoff.debugHardwareDisarmed,
            ...(handoff.demcrState ? { demcrState: handoff.demcrState } : {}),
            gdbDetached: handoff.gdbDetached,
            gdbProcessExited: reapRes.processExited,
            serverStopped: serverWasRunning ? sr.exited : false,
            probeReleased: sr.exited,
            rttDisconnected: true,
            rttWasActive: rttWasActive || handoff.rttWasActive,
            warnings: [...handoff.warnings, ...warnings],
            errors,
            steps,
          }
        );
      }

      // No GDB client was connected and no clean disconnect handoff exists
      if (policy === "leave-running") {
        const msg = "Cannot execute exitPolicy='leave-running': no connected GDB client or clean leave-running handoff; GDB Server stopped cleanly and MCU state is unknown";
        errors.push(msg);
        return JLinkMcpServer.formatExitReply(`${sr.message} (${msg})`, {
          scope,
          exitPolicy: policy,
          exitRequestSucceeded: false,
          preDetachMcuState: "unknown",
          intendedMcuState: "unknown",
          finalMcuState: "unknown",
          finalMcuStateConfirmed: false,
          breakpointsCleared: false,
          debugHardwareDisarmed: false,
          gdbDetached: false,
          gdbProcessExited: reapRes.processExited,
          serverStopped: serverWasRunning ? sr.exited : false,
          probeReleased: sr.exited,
          rttDisconnected: true,
          rttWasActive,
          warnings,
          errors,
          steps,
        });
      }

      if (serverWasRunning) {
        warnings.push("GDB client was never connected before gdb_server_stop; target debug state/halt status could not be cleared via GDB.");
      }
      return JLinkMcpServer.formatExitReply(sr.message, {
        scope,
        exitPolicy: policy,
        exitRequestSucceeded: sr.success,
        preDetachMcuState: "unknown",
        intendedMcuState: "unknown",
        finalMcuState: "unknown",
        finalMcuStateConfirmed: false,
        breakpointsCleared: false,
        debugHardwareDisarmed: false,
        gdbDetached: false,
        gdbProcessExited: reapRes.processExited,
        serverStopped: serverWasRunning ? sr.exited : false,
        probeReleased: sr.exited,
        rttDisconnected: true,
        rttWasActive,
        warnings,
        errors,
        steps,
      });
    });
  }

  private async executeShortHaltExperiment(args: {
    haltBudgetMs: number;
    inspectProfile: "none" | "minimal-core";
    logDir?: string;
    expectedDevice?: string;
    expectedInterface?: string;
    expectedSpeedKHz?: number;
    expectedSerialNumber?: string;
    requireSerialNumber: boolean;
    port?: number;
    minReserveForCleanupMs: number;
    goTimeoutMs: number;
  }): Promise<{ isError?: true; content: [{ type: "text"; text: string }] }> {
    return this.withTeardownLock(async () => {
      const nowMs = () => Number(process.hrtime.bigint()) / 1_000_000;
      const round3 = (v: number) => Math.round(v * 1000) / 1000;
      const experimentStartMs = nowMs();

      this.invalidateExitHandoff();

      const cfg = this.probe.getConnectionConfig();
      const phaseTimingsMs: ShortHaltExperimentOutcome["phaseTimingsMs"] = {
        preflightMs: 0,
        totalExperimentMs: 0,
      };
      const warnings: string[] = [
        "Timing guarantee is best-effort soft budget on host OS/Node.js; real target Halt duration is measured strictly from SEGGER -log JLINK_Halt -> JLINK_Go/JLINK_GoEx.",
      ];
      const errors: string[] = [];
      const steps: string[] = [];
      const skippedOptionalChecks: string[] = [];
      let disarmReadOnlyWarnings: string[] = [];
      let disarmDemcrState: DemcrDisarmState | undefined;

      let preWarmSucceeded = false;
      let serverStarted = false;
      let attached = false;
      let haltedVerified = false;
      let breakpointsCleared = false;
      let debugHardwareDisarmed = false;
      let goIssued = false;
      let goAcknowledged = false;
      let gdbDetached = false;
      let gdbProcessExited = false;
      let serverStopped = !this.probe.isGDBServerRunning();
      let probeReleased = !this.probe.isGDBServerRunning();
      let intendedMcuState: ShortHaltExperimentOutcome["intendedMcuState"] = "unknown";
      let optionalReadSummary: ShortHaltExperimentOutcome["optionalReadSummary"] | undefined;
      let seggerLog: SeggerHaltTimingResult | null = null;
      let seggerLogPath: string | undefined;
      let serverStartEpochMs: number | null = null;
      let softElapsedSinceServerStartMs: number | null = null;

      const buildReply = (headline: string): { isError?: true; content: [{ type: "text"; text: string }] } => {
        phaseTimingsMs.totalExperimentMs = round3(nowMs() - experimentStartMs);
        const withinSeggerBudget =
          seggerLog !== null &&
          seggerLog.logExists &&
          seggerLog.validSingleHaltGoSequence &&
          seggerLog.haltDurationMs !== null &&
          seggerLog.haltDurationMs <= args.haltBudgetMs &&
          !seggerLog.vKillOrKillPacketDetected &&
          !seggerLog.unintendedResetDetected &&
          !seggerLog.secondaryHaltDetected;

        const budgetSatisfied =
          goAcknowledged &&
          breakpointsCleared &&
          debugHardwareDisarmed &&
          gdbDetached &&
          gdbProcessExited &&
          serverStopped &&
          probeReleased &&
          withinSeggerBudget &&
          errors.length === 0;

        const experimentSucceeded = budgetSatisfied;
        const outcome: ShortHaltExperimentOutcome = {
          tool: "gdb_short_halt_experiment",
          experimentSucceeded,
          budgetSatisfied,
          timingGuarantee: "best-effort-soft-budget",
          haltBudgetMs: args.haltBudgetMs,
          haltDurationMs: seggerLog?.haltDurationMs ?? null,
          haltToGoCompleteMs: seggerLog?.haltToGoCompleteMs ?? null,
          softElapsedSinceServerStartMs,
          inspectProfile: args.inspectProfile,
          skippedOptionalChecks,
          ...(optionalReadSummary ? { optionalReadSummary } : {}),
          config: {
            probeType: this.probe.displayName,
            device: cfg.device,
            ...(cfg.interface ? { interface: cfg.interface } : {}),
            ...(cfg.speedKHz !== undefined ? { speedKHz: cfg.speedKHz } : {}),
            ...(cfg.serialNumber ? { serialNumber: cfg.serialNumber } : {}),
            gdbPort: cfg.gdbPort,
          },
          finalMcuState: "unknown",
          finalMcuStateConfirmed: false,
          intendedMcuState,
          preWarmSucceeded,
          serverStarted,
          attached,
          haltedVerified,
          breakpointsCleared,
          debugHardwareDisarmed,
          disarmReadOnlyWarnings,
          ...(disarmDemcrState ? { demcrState: disarmDemcrState } : {}),
          goIssued,
          goAcknowledged,
          gdbDetached,
          gdbProcessExited,
          serverStopped,
          probeReleased,
          seggerLog,
          phaseTimingsMs,
          warnings,
          errors,
          steps,
        };
        const text = `${headline}\n\n${JSON.stringify(outcome, null, 2)}`;
        return experimentSucceeded
          ? { content: [{ type: "text", text }] }
          : { isError: true, content: [{ type: "text", text }] };
      };

      // Step 1: Preflight configuration & busy/conflict guards (zero hardware mutation)
      const preflightErrors: string[] = [];
      if (!this.probe.isDeviceConfigured() || !cfg.device || cfg.device === "Unspecified") {
        preflightErrors.push("No target device configured; set_device is required before gdb_short_halt_experiment");
      }
      if (args.expectedDevice && cfg.device !== args.expectedDevice) {
        preflightErrors.push(`Configured device '${cfg.device}' does not match expectedDevice '${args.expectedDevice}'`);
      }
      if (cfg.interface && cfg.interface.toUpperCase() !== (args.expectedInterface ?? "SWD").toUpperCase()) {
        preflightErrors.push(
          `Configured transport interface '${cfg.interface}' conflicts with required '${args.expectedInterface ?? "SWD"}'`
        );
      } else if (!cfg.interface && args.expectedInterface) {
        preflightErrors.push(`Probe transport interface is unknown; cannot verify expectedInterface '${args.expectedInterface}'`);
      }
      if (cfg.speedKHz !== undefined && (!Number.isFinite(cfg.speedKHz) || cfg.speedKHz <= 0)) {
        preflightErrors.push(`Invalid configured interface speed '${cfg.speedKHz}'`);
      }
      if (args.expectedSpeedKHz !== undefined && cfg.speedKHz !== args.expectedSpeedKHz) {
        preflightErrors.push(`Configured speed '${cfg.speedKHz ?? "unknown"}' kHz does not match expectedSpeedKHz ${args.expectedSpeedKHz}`);
      }
      if (args.requireSerialNumber && (!cfg.serialNumber || !cfg.serialNumber.trim())) {
        preflightErrors.push("Probe serial number is required (requireSerialNumber=true) but none is configured");
      }
      if (args.expectedSerialNumber && cfg.serialNumber !== args.expectedSerialNumber) {
        preflightErrors.push(
          `Configured probe serial '${cfg.serialNumber ?? "(none)"}' does not match expectedSerialNumber '${args.expectedSerialNumber}'`
        );
      }
      if (!Number.isInteger(cfg.gdbPort) || cfg.gdbPort < 1 || cfg.gdbPort > 65535) {
        preflightErrors.push(`Invalid configured GDB port '${cfg.gdbPort}'`);
      }
      if (args.port !== undefined && args.port !== cfg.gdbPort) {
        preflightErrors.push(`Requested port ${args.port} conflicts with configured probe GDB port ${cfg.gdbPort}`);
      }

      if (this.probe.isGDBServerRunning()) {
        preflightErrors.push("A GDB server is already running; close active debug session before starting gdb_short_halt_experiment");
      }
      if (this.gdb.isConnected() || this.gdb.isPreWarmed()) {
        preflightErrors.push("A GDB client session is already open; close active session before starting gdb_short_halt_experiment");
      }
      if (this.rttClient.isConnected() || this.probe.rttConnected) {
        preflightErrors.push("RTT client is currently connected; stop RTT session before starting gdb_short_halt_experiment");
      }
      if (this.telnetProxy.getStatus().running) {
        preflightErrors.push("Telnet proxy is currently running; stop it before starting gdb_short_halt_experiment");
      }

      phaseTimingsMs.preflightMs = round3(nowMs() - experimentStartMs);
      if (preflightErrors.length > 0) {
        errors.push(...preflightErrors);
        steps.push(`preflight rejected experiment: ${preflightErrors.join("; ")}`);
        gdbProcessExited = !this.gdb.isConnected() && !this.gdb.isPreWarmed();
        return buildReply(`gdb_short_halt_experiment preflight rejected: ${preflightErrors[0]}`);
      }
      steps.push("preflight verified configuration and idle probe/session state");

      let headline = "gdb_short_halt_experiment completed";
      try {
        // Step 2: Pre-warm GDB BEFORE touching hardware (target stays running)
        const preWarmStart = nowMs();
        const warmRes = await this.gdb.preWarm();
        phaseTimingsMs.preWarmMs = round3(nowMs() - preWarmStart);
        if (!warmRes.success) {
          errors.push(`GDB pre-warm failed: ${warmRes.error || warmRes.output || "unknown error"}`);
          steps.push("GDB pre-warm failed before touching probe/target");
          const discard = await this.gdb.discardPreWarmed({ sendQuit: true, timeoutMs: 1500 });
          gdbProcessExited = discard.exited;
          headline = "gdb_short_halt_experiment failed during GDB pre-warm";
        } else {
          preWarmSucceeded = true;
          steps.push(`pre-warmed GDB MI session in ${phaseTimingsMs.preWarmMs}ms (target untouched)`);

          // Step 3: Start single-shot GDB Server with unique SEGGER -log (maxAttempts=1)
          const srvStart = nowMs();
          serverStartEpochMs = srvStart;
          const startRes = await this.probe.startGDBServer({
            maxAttempts: 1,
            seggerLog: true,
            ...(args.logDir ? { logDir: args.logDir } : {}),
          });
          phaseTimingsMs.serverStartMs = round3(nowMs() - srvStart);

          const diag = this.probe.getLastGDBServerDiagnostics();
          seggerLogPath = diag?.seggerLogPaths?.[0];

          if (!startRes.success) {
            errors.push(`GDB Server failed to start (maxAttempts=1): ${startRes.message}`);
            steps.push("single-shot GDB server start failed");
            const discard = await this.gdb.discardPreWarmed({ sendQuit: true, timeoutMs: 1500 });
            gdbProcessExited = discard.exited;
            headline = "gdb_short_halt_experiment failed: GDB Server failed to start";
          } else {
            serverStarted = true;
            serverStopped = false;
            probeReleased = false;
            steps.push(`started single-shot GDB server in ${phaseTimingsMs.serverStartMs}ms`);

            // Step 4: Attach pre-warmed GDB immediately (zero artificial sleep)
            const attachStart = nowMs();
            const attachRes = await this.gdb.attachRemote("localhost", cfg.gdbPort, undefined, 5000);
            phaseTimingsMs.attachMs = round3(nowMs() - attachStart);
            if (!attachRes.success || !this.gdb.isConnected()) {
              errors.push(`GDB attachRemote failed: ${attachRes.error || attachRes.output || "attach failed"}`);
              steps.push("attachRemote failed; aborting resume and reaping pre-warmed GDB without quit/$vKill");
              const discard = await this.gdb.discardPreWarmed({ sendQuit: false, timeoutMs: 1500 });
              gdbProcessExited = discard.exited;
              headline = "gdb_short_halt_experiment failed during target remote attach";
            } else {
              attached = true;
              steps.push(`attached pre-warmed GDB in ${phaseTimingsMs.attachMs}ms`);

              // Step 5: Verify core is halted
              const verifyStart = nowMs();
              let haltCheck = await this.probe.verifyHaltedWithOptions({ allowReconnect: false, throttleMs: 0 });
              if (haltCheck === false) {
                steps.push("DHCSR.S_HALT=0 on initial check; issuing single halt fallback");
                await this.probe.haltWithOptions({ allowReconnect: false, throttleMs: 0, timeoutMs: 1500 });
                haltCheck = await this.probe.verifyHaltedWithOptions({ allowReconnect: false, throttleMs: 0 });
              }
              phaseTimingsMs.verifyHaltedMs = round3(nowMs() - verifyStart);
              haltedVerified = haltCheck === true;

              if (!haltedVerified) {
                intendedMcuState = "unknown";
                errors.push("Target halt state could not be confirmed (DHCSR.S_HALT != 1); aborting before monitor go");
                steps.push("aborting before monitor go because halt verification failed");
                const dc = await this.gdb.disconnectGracefully({ detach: this.gdb.isConnected(), timeoutMs: 2000 });
                gdbDetached = dc.detached;
                gdbProcessExited = dc.processExited;
                if (!dc.detached) errors.push(dc.error || "GDB detach failed after halt-verify abort");
                headline = "gdb_short_halt_experiment aborted: halt verification failed";
              } else {
                steps.push(`verified core halted in ${phaseTimingsMs.verifyHaltedMs}ms`);

                // Step 6: Optional minimal core inspection ONLY when budget reserve allows
                if (args.inspectProfile === "minimal-core") {
                  const elapsedBeforeOptional = nowMs() - serverStartEpochMs;
                  const remainingBudget = args.haltBudgetMs - elapsedBeforeOptional;
                  if (remainingBudget < args.minReserveForCleanupMs) {
                    skippedOptionalChecks.push("minimal-core");
                    warnings.push(
                      `Skipped optional 'minimal-core' read: remaining soft budget ${round3(remainingBudget)}ms < minReserveForCleanupMs ${args.minReserveForCleanupMs}ms`
                    );
                    steps.push("skipped optional minimal-core read to protect cleanup/resume budget");
                  } else {
                    const inspectStart = nowMs();
                    const faultWords = await this.probe.readWordsWithOptions(0xe000ed28, 2, {
                      allowReconnect: false,
                      throttleMs: 0,
                    });
                    const regRes = await this.gdb.command("info registers pc lr xpsr", 1000, {
                      allowReconnect: false,
                      throttleMs: 0,
                    });
                    phaseTimingsMs.optionalInspectMs = round3(nowMs() - inspectStart);
                    optionalReadSummary = {
                      ...(regRes.success ? { regs: regRes.output } : { regs: `unavailable: ${regRes.error || "failed"}` }),
                      ...(faultWords.success
                        ? { faultRegs: faultWords.words.map((w) => `0x${w.toString(16).padStart(8, "0")}`).join(" ") }
                        : { faultRegs: `unavailable: ${faultWords.error || "failed"}` }),
                    };
                    steps.push(`completed optional minimal-core read in ${phaseTimingsMs.optionalInspectMs}ms`);
                  }
                }

                // Step 7: Mandatory safety cleanup (NEVER skipped even if soft budget exceeded)
                const bpStart = nowMs();
                const bpRes = await this.probe.clearBreakpointsWithOptions({
                  allowReconnect: false,
                  throttleMs: 0,
                  timeoutMs: 1500,
                });
                phaseTimingsMs.clearBreakpointsMs = round3(nowMs() - bpStart);
                breakpointsCleared = bpRes.success;
                if (!breakpointsCleared) {
                  errors.push(`Failed to clear GDB breakpoints: ${bpRes.error || bpRes.output || "unknown error"}`);
                } else {
                  steps.push(`cleared GDB breakpoints in ${phaseTimingsMs.clearBreakpointsMs}ms`);
                }

                const disarmStart = nowMs();
                const disarmRes = await this.probe.disarmDebugState({
                  skipHalt: true,
                  verifyReadBack: true,
                  fastBatch: true,
                  allowReconnect: false,
                  throttleMs: 0,
                });
                phaseTimingsMs.disarmMs = round3(nowMs() - disarmStart);
                debugHardwareDisarmed = disarmRes.ok;
                disarmReadOnlyWarnings = disarmRes.readOnlyWarnings ?? [];
                disarmDemcrState = disarmRes.demcrState;
                if (disarmReadOnlyWarnings.length > 0) {
                  warnings.push(`Hardware disarm preserved read-only/unimplemented bits: ${disarmReadOnlyWarnings.join("; ")}`);
                }
                if (!debugHardwareDisarmed) {
                  errors.push(`Hardware debug disarm failed: ${disarmRes.detail}`);
                } else {
                  steps.push(`disarmed FPB/DWT comparators and RMW-cleaned DEMCR with fast word readback in ${phaseTimingsMs.disarmMs}ms`);
                }

                if (!breakpointsCleared || !debugHardwareDisarmed) {
                  intendedMcuState = "halted";
                  steps.push("aborting monitor go because mandatory breakpoint/hardware disarm did not pass");
                  const dc = await this.gdb.disconnectGracefully({
                    detach: this.gdb.isConnected(),
                    timeoutMs: 2000,
                  });
                  gdbDetached = dc.detached;
                  gdbProcessExited = dc.processExited;
                  if (!dc.detached) errors.push(dc.error || "GDB detach failed during disarm-failure abort");
                  headline = "gdb_short_halt_experiment aborted before monitor go due to unsafe debug state cleanup";
                } else {
                  // Step 8: Resume target non-blocking (`monitor go`)
                  const goStart = nowMs();
                  goIssued = true;
                  const goRes = await this.probe.resumeNonBlockingWithOptions({
                    allowReconnect: false,
                    throttleMs: 0,
                    timeoutMs: args.goTimeoutMs,
                  });
                  phaseTimingsMs.goMs = round3(nowMs() - goStart);
                  goAcknowledged = goRes.success && this.gdb.isConnected();
                  intendedMcuState = goAcknowledged ? "running" : "unknown";
                  if (!goAcknowledged) {
                    errors.push(`monitor go failed or dropped GDB session: ${goRes.error || goRes.output || "unknown"}`);
                    steps.push("monitor go failed; disconnecting without retry/reset");
                  } else {
                    steps.push(`monitor go acknowledged in ${phaseTimingsMs.goMs}ms`);
                  }

                  // Step 9: Detach + quit cleanly (disconnectGracefully skips quit on failed detach -> no $vKill/$k)
                  const detachStart = nowMs();
                  const dc = await this.gdb.disconnectGracefully({
                    detach: goAcknowledged && this.gdb.isConnected(),
                    timeoutMs: 2000,
                  });
                  phaseTimingsMs.detachMs = round3(nowMs() - detachStart);
                  gdbDetached = dc.detached;
                  gdbProcessExited = dc.processExited;
                  warnings.push(...dc.warnings);
                  if (!dc.processExited) {
                    errors.push(dc.error || "GDB client process did not confirm exit");
                  } else if (goAcknowledged && !dc.detached) {
                    errors.push(dc.error || "GDB detach failed ($vKill/$k avoided)");
                  } else {
                    steps.push(`GDB detached=${dc.detached} exited=${dc.processExited} in ${phaseTimingsMs.detachMs}ms`);
                  }
                }
              }
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Unexpected short-halt experiment exception: ${msg}`);
        steps.push(`caught unexpected error during short-halt experiment: ${msg}`);
      } finally {
        // Step 10: Always stop GDB Server and wait for exit so probe is released & SEGGER log is flushed
        if (this.gdb.isPreWarmed() || this.gdb.isConnected()) {
          try {
            if (this.gdb.isConnected()) {
              const fallbackDc = await this.gdb.disconnectGracefully({ detach: false, timeoutMs: 1500 });
              gdbProcessExited = gdbProcessExited || fallbackDc.processExited;
            } else {
              const discard = await this.gdb.discardPreWarmed({ sendQuit: !attached, timeoutMs: 1500 });
              gdbProcessExited = gdbProcessExited || discard.exited;
            }
          } catch {
            /* ignore cleanup error in finally */
          }
        } else {
          gdbProcessExited = gdbProcessExited || (!this.gdb.isConnected() && !this.gdb.isPreWarmed());
        }

        if (serverStarted || this.probe.isGDBServerRunning()) {
          const stopStart = nowMs();
          const sr = await this.probe.stopGDBServerAndWait(3000);
          phaseTimingsMs.serverStopMs = round3(nowMs() - stopStart);
          serverStopped = sr.exited;
          probeReleased = sr.exited;
          if (!sr.success || !sr.exited) {
            errors.push(`GDB server stop failed: ${sr.message}`);
          } else {
            steps.push(`stopped GDB server & released probe in ${phaseTimingsMs.serverStopMs}ms`);
          }
        }

        if (serverStartEpochMs !== null) {
          softElapsedSinceServerStartMs = round3(nowMs() - serverStartEpochMs);
        }

        // Step 11: Parse flushed SEGGER -log file (after serverStopped so all buffered lines are on disk)
        if (serverStarted) {
          const logDiag = this.probe.getLastGDBServerDiagnostics();
          if (!seggerLogPath && logDiag?.seggerLogPaths?.[0]) {
            seggerLogPath = logDiag.seggerLogPaths[0];
          }
          const analyzeStart = nowMs();
          seggerLog = analyzeSeggerHaltLogFile(seggerLogPath, args.haltBudgetMs);
          phaseTimingsMs.seggerAnalyzeMs = round3(nowMs() - analyzeStart);
          warnings.push(...seggerLog.warnings);
          errors.push(...seggerLog.errors);
          steps.push(
            `analyzed SEGGER log (${seggerLog.logPath ?? "none"}): haltDurationMs=${seggerLog.haltDurationMs ?? "null"}, withinBudget=${seggerLog.withinBudget}`
          );
        }
      }

      if (errors.length > 0) {
        headline = `gdb_short_halt_experiment failed: ${errors[0]}`;
      } else {
        headline = `gdb_short_halt_experiment succeeded: SEGGER T_halt=${seggerLog?.haltDurationMs}ms <= haltBudgetMs=${args.haltBudgetMs}ms (finalMcuState=unknown)`;
      }
      return buildReply(headline);
    });
  }

  /**
   * Run a probe-CLI operation that needs exclusive access to the probe, and
   * put any live GDB session back afterwards.
   *
   * flash and erase must spawn JLinkExe — GDB has no equivalent for writing a
   * .hex — and a J-Link serves one client at a time. Doing that alongside a
   * running GDB server evicts the server: the child GDB stays alive attached
   * to a dead socket, and the caller only finds out when their next command
   * fails for reasons that look nothing like "your flash did this".
   *
   * So take the session down deliberately, do the work, and bring it back.
   * Every step is reported: silently losing a debug session is the bug, and
   * silently restoring one would only be a quieter version of the same
   * problem. If the restore fails the caller is told exactly what state they
   * are in rather than left to discover it.
   */
  private async withGdbSessionRestored(
    label: string,
    fn: () => Promise<{ success: boolean; text: string }>
  ): Promise<string> {
    const probe = this.probe;
    const hadServer = probe.isGDBServerRunning();
    const hadClient = this.gdb.isConnected();
    const hadRtt = probe.rttConnected;
    const notes: string[] = [];

    this.invalidateExitHandoff();
    if (hadServer || hadClient) {
      notes.push(`Stopped the GDB session for ${label} (a probe serves one client at a time).`);
      if (hadClient) await this.gdb.disconnectGracefully({ detach: true });
      if (hadRtt) { this.rttClient.disconnect(); probe.rttConnected = false; }
      if (hadServer) await probe.stopGDBServerAndWait();
      await sleep(500);
    }

    const result = await fn();

    if (!hadServer && !hadClient) return result.text;

    const restored: string[] = [];
    const failed: string[] = [];
    if (hadServer) {
      const r = await probe.startGDBServer();
      if (r.success) { restored.push("GDB server"); await sleep(2000); }
      else failed.push(`GDB server (${r.message})`);
    }
    if (hadClient && !failed.length) {
      const r = await this.gdb.connect("localhost", probe.getGDBServerStatus().gdbPort);
      if (r.success) restored.push("GDB client");
      else failed.push(`GDB client (${r.error || r.output})`);
    }
    if (!hadRtt) {
      // Say it. RTT not being restored is invisible otherwise — the reply reads
      // "Restored: GDB server, GDB client." and a caller has no way to tell
      // whether RTT was deliberately absent or quietly dropped.
      notes.push("RTT was not connected before this, so it was not restored.");
    }
    if (hadRtt && !failed.length) {
      // Resume before reconnecting. The server just halted the core on attach,
      // and RTT connected to a halted target finds no control block and stays
      // silent — which after a flash reads as "flashing broke RTT".
      try {
        const { note } = await this.connectRttToRunningTarget();
        restored.push(`RTT${note}`);
      } catch (e: any) { failed.push(`RTT (${e?.message ?? e})`); }
    }

    if (restored.length) notes.push(`Restored: ${restored.join(", ")}.`);

    // The RTT buffer is not cleared, deliberately — a ring buffer keeping what
    // it already had is the normal contract, and the pre-flash log is often
    // the reason you flashed. But it does mean the oldest lines now belong to
    // firmware that is no longer on the chip, which is worth saying once
    // rather than leaving someone to wonder why boot output looks wrong.
    if (label === "flashing") {
      const held = this.rttClient.getLines(100000).length;
      if (held > 0) {
        notes.push(`RTT buffer still holds ${held} lines from before the flash — rtt_clear drops them.`);
      }
    }
    if (failed.length) {
      notes.push(`COULD NOT RESTORE: ${failed.join("; ")}. Reconnect with gdb_connect before debugging further.`);
    }
    return [result.text, ...notes].join("\n");
  }

  /**
   * Attach our GDB client when the server is running without one.
   *
   * The J-Link GDB Server halts the core on attach and holds it, and it also
   * hosts the RTT telnet port — so anything using RTT needs the server up.
   * But CPU-control routing keys off whether a *client* is connected, so a
   * server with no client is the one configuration where every halt, reset,
   * step and read spawns a competing JLinkExe and evicts the server. RTT dies
   * with it, and the target is left halted with nothing driving it.
   *
   * That is reachable from the documented happy path: start_debug_session
   * brings up the server and RTT, and the next reset kills the stream.
   *
   * Connecting a client puts everything back on one channel. The alternative
   * — bracketing each call with a server stop and restart, as flash does —
   * would drop the RTT stream on every single control operation, which is a
   * worse answer to the same question.
   */
  private async ensureGdbSession(): Promise<void> {
    this.invalidateExitHandoff();
    if (!this.probe.isGDBServerRunning()) return;
    if (this.gdb.isConnected()) return;
    // Never silently respawn a brand-new GDB process after an abnormal crash
    // or remote loss — doing so would silently wipe symbols, breakpoints, and
    // PID identity and hide the failure.
    const reason = this.gdb.getDisconnectReason();
    if (reason === "unexpected_exit" || reason === "remote_lost" || reason === "disconnect_failed") {
      log(`[GDB] ensureGdbSession refusing implicit respawn after ${reason}`);
      return;
    }
    try {
      await this.gdb.connect("localhost", this.probe.getGDBServerStatus().gdbPort);
    } catch {
      // Best-effort for initial lazy attach before any broken session occurred.
    }
  }

  /**
   * Connect RTT to a target that is actually executing.
   *
   * Two things have to be true before RTT produces anything, and both are
   * easy to get wrong independently:
   *
   *  - The core must be running. The GDB server halts it on attach and holds
   *    it, so anything that brings the server up has stopped the firmware.
   *  - The firmware must have reached the point where it builds its RTT
   *    control block. The probe finds that block by scanning RAM when RTT
   *    connects, and does not retry — connect too early and RTT is silent
   *    forever, with no error anywhere.
   *
   * The failure is silent in both directions: the up channel produces nothing
   * and the down channel swallows commands, so it reads as "RTT is broken"
   * rather than "the target was not running yet". This has now been fixed
   * twice in two different call sites; it lives in one place so there is not
   * a third.
   */
  private async connectRttToRunningTarget(): Promise<{ resumed: boolean; note: string }> {
    const resumed = await this.probe.resume();
    // Give the firmware time to reach its RTT init before the scan happens.
    await sleep(500);
    await this.rttClient.connect();
    this.probe.rttConnected = true;

    // Connecting our telnet client is not the same as the probe collecting.
    // J-Link scans for the control block once, at its own moment, and after a
    // flash — which resets the target — that scan can land while the firmware
    // has not yet initialised the block. Nothing retries it. Measured after a
    // flash: the firmware had written 490 bytes and the probe had collected
    // none of them, so every read said "No RTT output yet" while the device
    // was talking the whole time.
    //
    // Pointing it at a known address is not a retry of the scan; it replaces
    // it. Best-effort, and silent when no address is configured, because the
    // stream may well be fine — the scan usually does land.
    // Needs a GDB client, since the restart has to travel to the GDB server
    // that owns the RTT port rather than to a JLinkExe of our own.
    await this.ensureGdbSession();
    await this.probe.restartRTT();

    return {
      resumed: resumed.success,
      note: resumed.success ? "" : " (warning: could not resume the target, so RTT may stay silent)",
    };
  }

  private registerResources(): void {
    this.server.resource("rtt-output", "rtt://output",
      { description: "Clean RTT output (ANSI stripped, Zephyr logs parsed)", mimeType: "text/plain" },
      async () => ({ contents: [{ uri: "rtt://output", text: this.rttClient.getLines(200).join("\n"), mimeType: "text/plain" }] })
    );

    this.server.resource("gdb-server-log", "probe://gdb-server-log",
      { description: `Recent ${this.probe.displayName} GDB server output`, mimeType: "text/plain" },
      async () => ({ contents: [{ uri: "probe://gdb-server-log", text: this.probe.getGDBServerOutput(200).join("\n"), mimeType: "text/plain" }] })
    );

    this.server.resource("system-status", "probe://status",
      { description: "Overall system status", mimeType: "application/json" },
      async () => {
        const status = { probe: this.probe.type, displayName: this.probe.displayName, gdbServer: this.probe.getGDBServerStatus(), rtt: this.rttClient.getStats(), telnetProxy: this.telnetProxy.getStatus(), runningProcesses: this.processManager.listRunning() };
        return { contents: [{ uri: "probe://status", text: JSON.stringify(status, null, 2), mimeType: "application/json" }] };
      }
    );
  }

  private registerPrompts(): void {
    const probeName = this.probe.displayName;

    this.server.prompt("debug-embedded", "Start an embedded debugging session.", {},
      async () => ({
        messages: [{ role: "user", content: { type: "text", text:
`You are an embedded debugging assistant with a ${probeName} debug probe.

## IMPORTANT: Device setup
If no device is configured, you MUST do this first:
1. Call **list_devices** to scan for connected probes
2. Call **set_device** with the target name (e.g., "nRF52840_XXAA", "STM32F407VG", "STM32L073RZ")
Then call **start_debug_session** to begin.

## Key tools:
- **list_devices** - Scan for connected probes (always works, even without device set)
- **set_device** - Set target device name (REQUIRED before debugging)
- **start_debug_session** - One-call setup: GDB server + RTT + boot log
- **snapshot** - Full device state in one call
- **diagnose_crash** - Auto-decode fault registers
- **gdb_connect** / **gdb_command** - Full GDB debugging (source-level with .elf symbols)
- **gdb_load** - Load .elf for symbols (set flash=true to also program)
- **rtt_read** / **rtt_search** - Device logs (${this.probe.supportsRTT() ? "supported" : "not supported by " + probeName})
- **read_memory** / **read_registers** - Inspect device state
- halt/resume/reset/step - CPU control
- flash/erase - Firmware programming

## ARM Cortex-M memory map:
- 0x00000000: Vector table
- 0x20000000: SRAM
- 0xE000ED28: CFSR (fault status)

Start by checking list_devices, then set_device, then start_debug_session.` }}],
      })
    );

    this.server.prompt("crash-analysis", "Diagnose a crash. Use diagnose_crash tool.", {},
      async () => ({
        messages: [{ role: "user", content: { type: "text", text: "My device crashed. Use diagnose_crash first, then explain what happened." } }],
      })
    );

    this.server.prompt("analyze-rtt-output", "Analyze RTT output for errors and anomalies", {},
      async () => {
        const lines = this.rttClient.getLines(200);
        const errs = this.rttClient.search({ level: "err", count: 20 });
        const wrns = this.rttClient.search({ level: "wrn", count: 20 });
        const sections = [];
        if (errs.length > 0) sections.push("## Errors:\n" + errs.map(formatLogLine).join("\n"));
        if (wrns.length > 0) sections.push("## Warnings:\n" + wrns.map(formatLogLine).join("\n"));
        sections.push("## Full log:\n" + (lines.length > 0 ? lines.join("\n") : "(No RTT data)"));
        return { messages: [{ role: "user", content: { type: "text", text: `Analyze this RTT output for faults, errors, anomalies:\n\n${sections.join("\n\n")}` } }] };
      }
    );

    this.server.prompt("peripheral-inspect", "Inspect peripheral registers",
      { peripheral: z.string().optional().describe("Peripheral name"), baseAddress: z.string().optional().describe("Base address hex") },
      async ({ peripheral, baseAddress }) => ({
        messages: [{ role: "user", content: { type: "text", text: `Inspect ${peripheral || "peripheral"} registers.${baseAddress ? ` Base: ${baseAddress}.` : ""} Use read_memory to read the block and decode bit fields.` } }],
      })
    );
  }

  async startStdio(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    log("MCP Server started on stdio");
  }

  dispose(): void {
    this.gdb.disconnect();
    this.rttClient.disconnect();
    this.telnetProxy.stop();
    this.probe.dispose();
    this.processManager.killAll();
  }
}

function formatLogLine(l: ParsedLogLine): string {
  if (l.deviceTime && l.level && l.module) return `[${l.deviceTime}] <${l.level}> ${l.module}: ${l.message}`;
  return l.message;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
