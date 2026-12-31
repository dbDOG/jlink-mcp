import { spawn } from "child_process";
import { StringDecoder } from "string_decoder";
import {
  ProbeBackend,
  ProbeState,
  ProbeErrorCode,
  CommandResult,
  GDBServerInfo,
  GDBServerStopResult,
  StartGDBServerOptions,
  GDBServerStartupFailureKind,
  GDBServerAttemptDiagnostics,
  GDBServerLaunchDiagnostics,
  parseLittleEndian32,
} from "./backend";
import { ProcessManager, ManagedProcess, ProcessTerminationResult } from "../utils/process-manager";
import { log, logError, logRaw } from "../utils/logger";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import * as crypto from "crypto";

/** One entry from J-Link's internal device list. */
export interface SupportedDevice {
  manufacturer: string;
  name: string;
  core: string;
  /** Total flash across all areas, in bytes. */
  flashSize: number;
  ramSize: number;
}

export interface JLinkConfig {
  installDir: string;
  device: string;
  interface: "SWD" | "JTAG";
  speed: number;
  serialNumber?: string;
  gdbPort: number;
  rttTelnetPort: number;
  /**
   * Address of the SEGGER RTT control block, when it is known.
   *
   * J-Link normally locates this itself by scanning RAM. Knowing it lets us
   * re-point the probe at the block after a target reset, which J-Link does
   * not do on its own — see restartRTT().
   */
  rttControlBlockAddress?: number;
  swoTelnetPort: number;
  /** Maximum launch attempts for startGDBServer (integer in [1, 5], default 1). */
  gdbServerMaxAttempts?: number;
  /** Readiness timeout per GDB server start attempt in ms (default 15000). */
  gdbServerReadyTimeoutMs?: number;
  /** Delay between retry attempts in ms when maxAttempts > 1 (default 1500). */
  gdbServerRetryDelayMs?: number;
  /** Grace wait for process self-exit after a fatal line in ms (default 250). */
  gdbServerErrorExitGraceMs?: number;
  /** Per-signal timeout when terminating an uncooperative GDB server process (default 1500). */
  gdbServerCleanupTimeoutMs?: number;
  /** Enable SEGGER `-log` file output to a unique filename (default false). */
  gdbServerLogEnabled?: boolean;
  /** Directory for SEGGER `-log` files (defaults to tmpdir/jlink-mcp-gdb-logs when enabled). */
  gdbServerLogDir?: string;
}

const GDB_SERVER_PROCESS = "jlink-gdb-server";
export const MAX_GDB_SERVER_ATTEMPTS = 5;
const MAX_GDB_OUTPUT_LINES = 1000;
const MAX_ATTEMPT_TEXT_CHARS = 65536;
const DEFAULT_READY_TIMEOUT_MS = 15000;
const DEFAULT_RETRY_DELAY_MS = 1500;
const DEFAULT_ERROR_EXIT_GRACE_MS = 250;
const DEFAULT_CLEANUP_TIMEOUT_MS = 1500;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** Validate integer configuration bounds explicitly; never coerce invalid numbers via `||`. */
export function validateBoundedIntOption(
  name: string,
  raw: unknown,
  min: number,
  max: number,
  defaultValue: number
): ValidationResult<number> {
  if (raw === undefined) return { ok: true, value: defaultValue };
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < min || raw > max) {
    return {
      ok: false,
      error: `Invalid ${name}=${JSON.stringify(raw)}; expected integer between ${min} and ${max}`,
    };
  }
  return { ok: true, value: raw };
}

export function validateMaxGdbServerAttempts(raw: unknown, defaultValue = 1): ValidationResult<number> {
  return validateBoundedIntOption("gdbServerMaxAttempts", raw, 1, MAX_GDB_SERVER_ATTEMPTS, defaultValue);
}

interface ClassificationResult {
  kind: "ready" | Exclude<GDBServerStartupFailureKind, "invalid_config" | "spawn_error" | "timeout" | "cleanup_failed">;
  retryable: boolean;
  detail: string;
}

/**
 * Classify JLinkGDBServerCL combined stdout/stderr output without letting TCP
 * port binding masquerade as a ready target connection.
 */
export function classifyGdbServerOutput(stdoutText: string, stderrText: string): ClassificationResult | null {
  const combined = [stdoutText, stderrText].filter(Boolean).join("\n");
  if (!combined.trim()) return null;

  // 1. Parameter / command-line parse errors
  const argMatch = combined.match(
    /((?:WARNING|ERROR)\s*:\s*(?:Unknown command line parameter|Unknown option|Invalid command line|Missing (?:parameter|argument|value)|Unrecognized (?:option|parameter)|Unknown device)[^\n]*|Unknown command line parameter[^\n]*|Unknown device[^\n]*|Device\s+["']?[^"'\n]+["']?\s+(?:is\s+)?not supported[^\n]*|Invalid (?:target\s+)?(?:interface|speed)[^\n]*)/i
  );
  if (argMatch) {
    return { kind: "arg_error", retryable: false, detail: argMatch[1].trim() };
  }

  // 2. TCP port already bound / in use
  const portMatch = combined.match(
    /((?:ERROR\s*:\s*)?(?:Can(?:not|'t|\s+not)|Could not|Failed to)\s+(?:open|bind)\s+(?:TCP\/IP\s+)?port[^\n]*|Listening on TCP\/IP port \d+ failed[^\n]*|Opening GDB (?:connection )?socket failed[^\n]*|(?:TCP\/IP\s+)?port\s+\d+\s+(?:is\s+)?already in use[^\n]*|Address already in use[^\n]*|Only one usage of each socket address[^\n]*|EADDRINUSE[^\n]*)/i
  );
  if (portMatch) {
    return { kind: "port_in_use", retryable: false, detail: portMatch[1].trim() };
  }

  // 3. Probe missing / DLL failure / requested serial absent
  const probeMissingMatch = combined.match(
    /((?:ERROR\s*:\s*)?(?:Failed to open DLL|No emulators? found|No J-Link(?:[^\n]*)?found|Emulator with (?:S\/N|serial(?: number)?)[^\n]*not found|Connecting to J-Link[^\n]*FAILED:[^\n]*could not find)[^\n]*)/i
  );
  if (probeMissingMatch) {
    return { kind: "probe_not_found", retryable: false, detail: probeMissingMatch[1].trim() };
  }

  // 4. Probe contended / held by another process
  const busyMatch = combined.match(
    /(Connecting to J-Link failed[^\n]*|Could not connect to J-Link[^\n]*|Can ?not open J-Link[^\n]*|J-Link (?:is )?already in use[^\n]*|USB (?:communication|device)[^\n]*(?:busy|in use)[^\n]*)/i
  );
  if (busyMatch) {
    return { kind: "probe_busy", retryable: true, detail: busyMatch[1].trim() };
  }

  // 5. Target SWD/JTAG connection error (never confuse normal "Target voltage: 3.31 V" with low voltage!)
  const targetMatch = combined.match(
    /((?:ERROR\s*:\s*)?(?:Could not connect to target\.?|Target connection failed\.?|Cannot connect to target\.?|Failed to connect to target[^\n]*|InitTarget\(\) returned error[^\n]*|No target voltage[^\n]*|Target voltage (?:is )?too low[^\n]*|Could not find core[^\n]*))/i
  );
  if (targetMatch) {
    return { kind: "target_error", retryable: false, detail: targetMatch[1].trim() };
  }

  // 6. Readiness banner (strictly emitted only after target connection succeeds)
  if (/waiting for gdb connection/i.test(combined)) {
    return { kind: "ready", retryable: false, detail: "ready" };
  }

  return null;
}

function appendBoundedText(current: string, addition: string, maxChars = MAX_ATTEMPT_TEXT_CHARS): string {
  const next = current + addition;
  if (next.length <= maxChars) return next;
  const marker = "\n...[truncated]...\n";
  const tailLen = maxChars - marker.length;
  return marker + next.slice(-Math.max(1024, tailLen));
}

function isProcessExited(proc: { exitCode?: number | null; signalCode?: string | null }): boolean {
  return (proc.exitCode !== undefined && proc.exitCode !== null) ||
    (proc.signalCode !== undefined && proc.signalCode !== null);
}

// Lines that are JLink connection boilerplate
const BOILERPLATE_PATTERNS = [
  /^SEGGER J-Link Commander/, /^DLL version/, /^J-Link Commander will now exit/,
  /^Connecting to J-Link/, /^Firmware: J-Link/, /^Hardware version:/,
  /^J-Link uptime/, /^S\/N:/, /^License\(s\):/, /^USB speed mode:/, /^VTref=/,
  /^Device ".*" selected/, /^Connecting to target via SWD/, /^Connecting to target via JTAG/,
  /^ConfigTargetSettings\(\)/, /^InitTarget\(\)/, /^Found SW-DP with ID/, /^DPIDR:/,
  /^CoreSight/, /^AP map detection/, /^AP\[\d+\]:/, /^CPUID register:/,
  /^Feature set:/, /^Cache:/, /^Found Cortex-/, /^FPUnit:/,
  /^Security extension: /, /^Secure debug:/, /^ROMTbl\[\d+\]/, /^\[\d+\]\[\d+\]:/,
  /^Memory zones:/, /^\s*Zone:/, /^Cortex-M\d+ identified/, /^Type "connect"/,
  /^Please specify/, /^Specify target/, /^$/,
  /^SWD selected\./, /^DAP initialized/, /^Scanning AP map/, /^Iterating through AP map/,
  /^I-Cache L1:/, /^D-Cache L1:/, /^OnDisconnectTarget\(\)/,
  /^Syntax:/, /^Sleep\(\d+\)/, /^Script processing completed/,
];

/**
 * Strip JLink connection boilerplate from output, keeping the data.
 *
 * On Windows the prompt is printed without a trailing newline, so the data
 * line arrives glued: "J-Link>58020400 = ...". Matching that prefix as a
 * whole-line boilerplate pattern dropped the reading itself from `output`;
 * strip the prompt, then judge what remains.
 */
export function stripBoilerplate(raw: string): string {
  return raw.split(/\r?\n/)
    .map((line) => line.replace(/^J-Link>/, ""))
    .filter((line) => {
      const t = line.trim();
      return t && !BOILERPLATE_PATTERNS.some((p) => p.test(t));
    })
    .join("\n").trim();
}

function findJLinkInstallDir(): string {
  const candidates = [
    "/opt/SEGGER/JLink", "/usr/local/SEGGER/JLink", "/Applications/SEGGER/JLink",
    "C:\\Program Files\\SEGGER\\JLink", "C:\\Program Files (x86)\\SEGGER\\JLink",
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  for (const base of ["/opt/SEGGER", "/Applications/SEGGER", "/usr/local/SEGGER"]) {
    if (fs.existsSync(base)) {
      try {
        const entries = fs.readdirSync(base).filter((e) => e.startsWith("JLink"));
        if (entries.length > 0) return path.join(base, entries.sort().reverse()[0]);
      } catch { /* ignore */ }
    }
  }
  return "";
}

export class JLinkBackend extends ProbeBackend {
  readonly type = "jlink" as const;
  readonly displayName = "SEGGER J-Link";

  private config: JLinkConfig;
  private processManager: ProcessManager;
  /** ExpDevList output, parsed once — the list is compiled into the DLL. */
  private deviceCatalog: SupportedDevice[] | null = null;

  private gdbOutputBuffer: string[] = [];
  private lastGdbStartDiagnostics: GDBServerLaunchDiagnostics | null = null;
  private gdbServerStarting = false;

  constructor(config: Partial<JLinkConfig>, processManager: ProcessManager) {
    super();
    this.processManager = processManager;
    this.config = {
      installDir: config.installDir || findJLinkInstallDir(),
      device: config.device || "Unspecified",
      interface: config.interface || "SWD",
      speed: config.speed || 4000,
      serialNumber: config.serialNumber,
      gdbPort: config.gdbPort || 2331,
      rttTelnetPort: config.rttTelnetPort || 19021,
      rttControlBlockAddress: config.rttControlBlockAddress,
      swoTelnetPort: config.swoTelnetPort || 2332,
      gdbServerMaxAttempts: config.gdbServerMaxAttempts,
      gdbServerReadyTimeoutMs: config.gdbServerReadyTimeoutMs,
      gdbServerRetryDelayMs: config.gdbServerRetryDelayMs,
      gdbServerErrorExitGraceMs: config.gdbServerErrorExitGraceMs,
      gdbServerCleanupTimeoutMs: config.gdbServerCleanupTimeoutMs,
      gdbServerLogEnabled: config.gdbServerLogEnabled,
      gdbServerLogDir: config.gdbServerLogDir,
    };
  }

  private get jlinkExe(): string {
    const exe = process.platform === "win32" ? "JLink.exe" : "JLinkExe";
    return this.config.installDir ? path.join(this.config.installDir, exe) : exe;
  }

  private get gdbServerExe(): string {
    const exe = process.platform === "win32" ? "JLinkGDBServerCL.exe" : "JLinkGDBServerCLExe";
    return this.config.installDir ? path.join(this.config.installDir, exe) : exe;
  }

  /**
   * Raw JLinkExe execution. Does NOT include preflight/locking.
   * Use the public methods (which call withPreflight) instead.
   *
   * Notes on flags:
   *  - `-ExitOnError 1` is intentionally NOT passed. J-Link Commander
   *    treats the transient "Failed to initialize DAP" line emitted before
   *    a successful `connect under reset` fallback as an error, causing
   *    the interpreter to bail before running the user's script. That
   *    breaks any target where the first attach attempt is unreliable
   *    (e.g. STM32L0 at 4 MHz SWD, MCU running from MSI). We classify
   *    real failures below by parsing stdout instead.
   */
  private async execRaw(
    commands: string[],
    speedOverride?: number,
    opts: { autoconnect?: boolean } = {}
  ): Promise<CommandResult> {
    const speed = speedOverride ?? this.config.speed;
    const args = [
      "-device", this.config.device,
      "-if", this.config.interface,
      "-speed", String(speed),
      // Autoconnect is right for anything that touches the target and wrong
      // for anything that does not. Exporting the DLL's internal device list
      // needs no target at all, but inherited this flag — so on a board whose
      // debug port was unreachable, search_devices took 23 seconds to answer
      // a question about a static list. Long enough that a caller may decide
      // the tool is broken and go back to guessing part numbers, which is the
      // behaviour it exists to replace.
      ...(opts.autoconnect === false ? [] : ["-autoconnect", "1"]),
      "-NoGui", "1",
    ];
    if (this.config.serialNumber) {
      args.push("-SelectEmuBySN", this.config.serialNumber);
    }

    log(`[J-Link] ${commands.join("; ")}${speedOverride ? ` (speed=${speed})` : ""}`);

    return new Promise<CommandResult>((resolve) => {
      const proc = spawn(this.jlinkExe, args, { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "", stderr = "";

      proc.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
      proc.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });

      proc.stdin?.write(commands.concat(["exit"]).join("\n") + "\n");
      proc.stdin?.end();

      proc.on("error", (err) => {
        clearTimeout(timer);
        logError("J-Link spawn error", err);
        this.setState(ProbeState.DISCONNECTED);
        resolve({ success: false, rawOutput: stdout, output: stdout, error: `Failed to spawn JLinkExe: ${err.message}`, errorCode: ProbeErrorCode.PROBE_NOT_FOUND });
      });
      proc.on("exit", (code) => {
        clearTimeout(timer);
        logRaw("jlink", commands.join("; "), stdout);
        if (code !== 0) logError(`J-Link exited with code ${code}`);
        const result: CommandResult = { success: code === 0, rawOutput: stdout, output: stripBoilerplate(stdout), error: stderr || undefined };
        // Classify failures from stdout. Since -ExitOnError is no longer
        // set, JLinkExe may exit 0 even when the target could not be
        // reached (it drops to the interactive prompt and quietly runs
        // `exit`), so we must also flip `success` when we detect a
        // structural failure — otherwise recovery logic that keys off
        // `result.success` would incorrectly treat this as fine.
        const raw = stdout.toLowerCase();
        if (raw.includes("inittarget() returned error") || raw.includes("could not connect") || raw.includes("cannot connect")) {
          result.success = false;
          result.errorCode = ProbeErrorCode.TARGET_UNREACHABLE;
          result.lastSuccessfulStage = "probe_connected";
          result.suggestedAction = "Target attach failed. Try: reset with halt, reduce speed, or power cycle.";
        } else if (raw.includes("failed to open dll") || raw.includes("no j-link") || raw.includes("no emulators found")) {
          result.success = false;
          result.errorCode = ProbeErrorCode.PROBE_NOT_FOUND;
          result.suggestedAction = "No J-Link probe found. Check USB connection.";
        }
        resolve(result);
      });

      // Cleared on both exit and error. Left pending, this timer keeps the
      // event loop alive for a further 30s after every single J-Link
      // command, delaying process shutdown and holding the closure (and
      // the dead child handle) live for that whole window.
      const timer = setTimeout(() => {
        proc.kill("SIGTERM");
        resolve({ success: false, rawOutput: stdout, output: stripBoilerplate(stdout), error: "J-Link timed out after 30s", errorCode: ProbeErrorCode.TIMEOUT });
      }, 30000);
    });
  }

  /**
   * Deterministic recovery sequence:
   * 1. Stop GDB server if running
   * 2. Try connect under reset
   * 3. If that fails, reduce speed (4000 → 1000 → 400) and retry
   */
  async recover(): Promise<boolean> {
    log("[J-Link] Starting recovery sequence");

    // Stop GDB server to release the probe
    if (this.isGDBServerRunning()) {
      log("[J-Link] Recovery: stopping GDB server");
      this.stopGDBServer();
      await sleep(1000);
    }

    // Try connect under reset at various speeds
    const speeds = [this.config.speed, 1000, 400];
    for (const speed of speeds) {
      log(`[J-Link] Recovery: trying connect under reset at ${speed} kHz`);
      const result = await this.execRaw(["r", "halt", "sleep 200", "regs"], speed);
      if (result.success) {
        log(`[J-Link] Recovery succeeded at ${speed} kHz`);
        if (speed !== this.config.speed) {
          log(`[J-Link] Keeping reduced speed: ${speed} kHz (was ${this.config.speed})`);
          this.config.speed = speed;
        }
        this.setState(ProbeState.TARGET_ATTACHED);
        return true;
      }
    }

    log("[J-Link] Recovery failed at all speeds");
    this.setState(ProbeState.PROBE_CONNECTED);
    return false;
  }

  /**
   * Override preflight to use execRaw directly (avoids deadlock since
   * preflight is called inside acquireLock from withPreflight).
   */
  async preflight(): Promise<CommandResult | null> {
    const result = await this.execRaw([`mem 0xE000EDF0, 4`]);
    if (!result.success) {
      return {
        success: false,
        rawOutput: result.rawOutput,
        output: "Preflight failed: cannot read DHCSR. Target may be unreachable.",
        error: result.error,
        errorCode: ProbeErrorCode.TARGET_UNREACHABLE,
        lastSuccessfulStage: "probe_connected",
        suggestedAction: "Try reset with halt, reduce SWD speed, or power cycle.",
      };
    }
    this.setState(ProbeState.TARGET_ATTACHED);
    return null;
  }

  // ── ProbeBackend implementation ──────────────────────────────────
  // All target-touching methods go through withPreflight for
  // automatic validation, locking, and recovery.
  //
  // Routing note: when a GDB session is connected, the J-Link probe can
  // only serve one client. Spawning JLinkExe alongside a running
  // JLinkGDBServer forces the server's session shut, which is what
  // caused `halt`/`readMemory`/etc. to leave the GDB client seeing a
  // dead remote. So CPU-control and read paths prefer the GDB bridge
  // when it is available; JLinkExe is used only when no GDB session is
  // up (or for operations GDB can't perform, like `mem` before a
  // session exists). Set `JLINK_MCP_GDB_ROUTING=0` to force the legacy
  // JLinkExe path unconditionally.

  /**
   * True when a previously active GDB session died unexpectedly or lost its
   * remote link. In that state, control commands MUST NOT silently fall back
   * to JLinkExe or respawn a brand-new GDB process behind the caller's back.
   */
  private hasBrokenGdbSession(): boolean {
    const optOut = process.env.JLINK_MCP_GDB_ROUTING;
    if (optOut === "0" || optOut?.toLowerCase() === "false") return false;
    const bridge = this.gdbBridge;
    if (!bridge || bridge.isConnected()) return false;
    const reason = bridge.getDisconnectReason?.();
    return reason === "unexpected_exit" || reason === "remote_lost" || reason === "disconnect_failed";
  }

  private brokenGdbSessionResult(operation: string): CommandResult {
    const reason = this.gdbBridge?.getDisconnectReason?.() ?? "unknown";
    return {
      success: false,
      rawOutput: "",
      output: "",
      error: `Refusing ${operation}: GDB session lost (${reason}); silent reconnect and JLinkExe fallback are forbidden (target state: unknown).`,
    };
  }

  /** True when we should prefer the GDB bridge over spawning JLinkExe. */
  private useGdb(): boolean {
    const optOut = process.env.JLINK_MCP_GDB_ROUTING;
    if (optOut === "0" || optOut?.toLowerCase() === "false") return false;
    return !!this.gdbBridge?.isConnected();
  }

  /**
   * Translate a caller-supplied register name into what GDB accepts.
   *
   * The `read_register` tool documents J-Link-style names ('PC', 'SP',
   * 'R0'), but GDB's register names are lowercase and case-sensitive —
   * `info registers PC` fails with "Invalid register `PC'". Strip an
   * optional `$` sigil, lowercase, and map the J-Link-only spellings
   * that have a GDB equivalent.
   */
  private static toGdbRegName(name: string): string {
    const n = name.trim().replace(/^\$/, "").toLowerCase();
    const aliases: Record<string, string> = {
      "sp(r13)": "sp",
      "lr(r14)": "lr",
      "pc(r15)": "pc",
      r13: "sp",
      r14: "lr",
      r15: "pc",
      psr: "xpsr",
      apsr: "xpsr",
      epsr: "xpsr",
      ipsr: "xpsr",
    };
    return aliases[n] ?? n;
  }

  /** Wrap a GDB command result in the shared `CommandResult` shape. */
  private async runViaGdb(
    cmd: string,
    timeoutMs: number = 10000,
    options?: { allowReconnect?: boolean; throttleMs?: number }
  ): Promise<CommandResult> {
    const r = await this.gdbBridge!.command(cmd, timeoutMs, options);
    return {
      success: r.success,
      rawOutput: r.output,
      output: r.output,
      error: r.error,
    };
  }

  /**
   * Parse GDB `x/<N>wx` output lines into unsigned 32-bit integers in address order.
   */
  static parseGdbWordDump(raw: string): number[] {
    const words: number[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx < 0) continue;
      const addrPart = trimmed.slice(0, colonIdx).trim();
      if (!/^0x[0-9a-fA-F]+(?:\s+<[^>]+>)?$/.test(addrPart)) continue;
      const dataPart = trimmed.slice(colonIdx + 1);
      const matches = dataPart.match(/\b0x([0-9a-fA-F]{1,8})\b/g);
      if (!matches) continue;
      for (const tok of matches) {
        words.push(parseInt(tok, 16) >>> 0);
      }
    }
    return words;
  }

  override async verifyHaltedWithOptions(
    options?: { allowReconnect?: boolean; throttleMs?: number }
  ): Promise<boolean | undefined> {
    if (!this.useGdb()) {
      return this.verifyHalted();
    }
    // Check DHCSR.S_HALT (bit 17 at 0xE000EDF0) directly via single-word read
    const res = await this.readWordsWithOptions(0xe000edf0, 1, options);
    if (!res.success || res.words.length < 1) {
      return undefined;
    }
    return ((res.words[0] & (1 << 17)) >>> 0) !== 0;
  }

  override async resumeNonBlockingWithOptions(
    options?: { allowReconnect?: boolean; throttleMs?: number; timeoutMs?: number }
  ): Promise<CommandResult> {
    if (!this.useGdb()) {
      return this.resumeNonBlocking();
    }
    return this.runViaGdb("monitor go", options?.timeoutMs ?? 5000, options);
  }

  override async haltWithOptions(
    options?: { allowReconnect?: boolean; throttleMs?: number; timeoutMs?: number }
  ): Promise<CommandResult> {
    if (this.hasBrokenGdbSession()) {
      return this.brokenGdbSessionResult("halt");
    }
    if (!this.useGdb()) {
      return this.halt();
    }
    const bridge = this.gdbBridge!;
    const timeoutMs = options?.timeoutMs ?? 5000;
    const wasRunning = bridge.isTargetRunning?.() === true;
    if (bridge.interrupt) {
      const intr = await bridge.interrupt(timeoutMs);
      if (intr.success) {
        return {
          success: true,
          rawOutput: intr.output,
          output: intr.output,
        };
      }
      // Never fall back to monitor halt (or silent reconnect) when GDB died,
      // disconnected, or failed to stop an actively running target.
      if (!bridge.isConnected() || wasRunning || bridge.isTargetRunning?.() === true) {
        return {
          success: false,
          rawOutput: "",
          output: "",
          error: intr.error || "Failed to interrupt running target via GDB (target state: unknown)",
        };
      }
    }
    return this.runViaGdb("monitor halt", timeoutMs, { ...options, allowReconnect: false });
  }

  override async writeMemoryWithOptions(
    address: number,
    value: number,
    options?: { allowReconnect?: boolean; throttleMs?: number }
  ): Promise<CommandResult> {
    if (!this.useGdb()) {
      return this.writeMemory(address, value);
    }
    return this.runViaGdb(
      `set {unsigned int}0x${(address >>> 0).toString(16)} = 0x${(value >>> 0).toString(16)}`,
      5000,
      options
    );
  }

  override async readWordsWithOptions(
    address: number,
    wordCount: number,
    options?: { allowReconnect?: boolean; throttleMs?: number }
  ): Promise<{ success: boolean; words: number[]; rawOutput: string; error?: string }> {
    if (!this.useGdb()) {
      return super.readWordsWithOptions(address, wordCount, options);
    }
    const r = await this.runViaGdb(
      `x/${wordCount}wx 0x${(address >>> 0).toString(16)}`,
      5000,
      options
    );
    const words = r.success ? JLinkBackend.parseGdbWordDump(r.rawOutput || r.output) : [];
    if (!r.success || words.length < wordCount) {
      return {
        success: false,
        words: words.slice(0, wordCount),
        rawOutput: r.rawOutput,
        error: r.error || `Expected ${wordCount} 32-bit word(s) at 0x${(address >>> 0).toString(16)}, parsed ${words.length}`,
      };
    }
    return {
      success: true,
      words: words.slice(0, wordCount),
      rawOutput: r.rawOutput,
    };
  }

  override async clearBreakpointsWithOptions(
    options?: { allowReconnect?: boolean; throttleMs?: number; timeoutMs?: number }
  ): Promise<CommandResult> {
    if (!this.useGdb()) {
      return this.clearBreakpoints();
    }
    return this.runViaGdb("delete breakpoints", options?.timeoutMs ?? 5000, options);
  }

  async getDeviceInfo(): Promise<CommandResult> {
    if (this.useGdb()) return this.runViaGdb("info registers");
    return this.withPreflight("getDeviceInfo", () => this.execRaw(["halt", "regs"]));
  }
  async halt(): Promise<CommandResult> {
    if (this.hasBrokenGdbSession()) {
      return this.brokenGdbSessionResult("halt");
    }
    if (this.useGdb()) {
      const bridge = this.gdbBridge!;
      const wasRunning = bridge.isTargetRunning?.() === true;
      if (bridge.interrupt) {
        const r = await bridge.interrupt(5000);
        if (r.success) {
          return { success: true, rawOutput: r.output, output: r.output, error: r.error };
        }
        // Never mask interrupt failure, GDB crash, or timeout by falling back to
        // monitor halt with auto-reconnect or JLinkExe!
        if (!bridge.isConnected() || wasRunning || bridge.isTargetRunning?.() === true) {
          return {
            success: false,
            rawOutput: "",
            output: "",
            error: r.error || "Failed to interrupt running target via GDB (target state: unknown)",
          };
        }
      }
      // Bridge is still live and target was not marked running (e.g. non-interrupt
      // bridge or already-halted state): allow single non-reconnecting monitor halt.
      return this.runViaGdb("monitor halt", 5000, { allowReconnect: false });
    }
    return this.withPreflight("halt", () => this.execRaw(["halt"]));
  }
  async resume(): Promise<CommandResult> {
    if (this.hasBrokenGdbSession()) {
      return this.brokenGdbSessionResult("resume");
    }
    if (this.useGdb()) {
      // Kick the target running without blocking indefinitely — resume is fire-and-forget.
      return this.runViaGdb("continue", 500, { allowReconnect: false });
    }
    return this.withPreflight("resume", () => this.execRaw(["go"]));
  }
  async resumeNonBlocking(): Promise<CommandResult> {
    if (this.hasBrokenGdbSession()) {
      return this.brokenGdbSessionResult("resumeNonBlocking");
    }
    if (!this.useGdb()) {
      return {
        success: false,
        rawOutput: "",
        output: "",
        error: "GDB session is not connected; refusing non-blocking resume outside active GDB control",
      };
    }
    return this.runViaGdb("monitor go", 5000, { allowReconnect: false });
  }
  async verifyHalted(): Promise<boolean | undefined> {
    if (!this.useGdb()) return undefined;
    const dhcsr = await this.readWord32(0xe000edf0);
    if (dhcsr === null) return undefined;
    // Cortex-M DHCSR.S_HALT (bit 17).
    return (dhcsr & 0x00020000) !== 0;
  }
  /**
   * Reset the target, optionally leaving it stopped at the reset vector.
   *
   * This used to hand-roll a vector catch: set DEMCR.VC_CORERESET, reset,
   * clear it. That was reinventing something J-Link already does, and doing
   * it worse. Per SEGGER's reset-strategy reference, the default Cortex-M
   * strategy (type 0) *is* a vector-catch reset — "the device should halt
   * immediately after a reset (before it can execute any user-application
   * instruction), which is ensured by setting the VC_CORERESET in the DEMCR"
   * — and the GDB server documents `monitor reset` as "resets and halts the
   * target CPU". Type 0 also lets J-Link pick the per-device sequence, which
   * matters on parts whose reset needs vendor-specific handling; a hand-built
   * sequence silently opts out of that.
   *
   *   https://kb.segger.com/J-Link_Reset_Strategies
   *
   * So the reset itself is J-Link's job. Ours is to check it actually
   * happened — see verifyResetHalt. A reset that quietly does nothing (the
   * probe owned by another process, say) otherwise reports success while the
   * core keeps running, which is how this landed as "PC in main after
   * reset(halt)" and got misread as a missing vector catch.
   *
   * @param strategy Optional J-Link reset type. Omit to let J-Link choose,
   *   which SEGGER recommends. Type 1 resets the core only via VECTRESET and
   *   leaves peripherals alone; type 2 drives the reset pin.
   */
  async reset(halt = false, strategy?: number): Promise<CommandResult> {
    if (this.useGdb()) {
      // Note on sequencing: each of these MUST be a separate `command()`
      // call. GDBClient writes the string straight to stdin and resolves on
      // the first result record, so a "cmd\ncmd" string leaves the second
      // response orphaned in the shared buffer, where it can satisfy the
      // *next* command's completion check and desync every reply after it.
      const mon = strategy === undefined ? "monitor reset" : `monitor reset ${strategy}`;

      // Halt first, because a reset is a recovery action and the moment you
      // reach for one is precisely when the target is running.
      //
      // The J-Link GDB server is a synchronous remote: while the target runs
      // it stops reading stdin, so every command typed at it is silently
      // refused. Measured on hardware — an entire reset sequence refused
      // command by command while the tool still reported success, leaving the
      // core running in main and the PC wherever its delay loop had reached:
      //
      //   [GDB] > (refused, target running) monitor reset
      //   [GDB] > (refused, target running) x/1wx 0xe000edfc
      //   [GDB] > (refused, target running) monitor reset
      //
      // halt() goes out of band over SIGINT, which is the only channel a
      // synchronous remote is still listening on.
      const halted = await this.halt();
      if (!halted.success) {
        return halted;
      }

      if (halt) {
        return this.verifyResetHalt(await this.runViaGdb(mon, 8000, { allowReconnect: false }));
      }

      const reset = await this.runViaGdb(mon, 8000, { allowReconnect: false });
      if (!reset.success) return reset;
      const go = await this.runViaGdb("monitor go", 5000, { allowReconnect: false });
      return {
        success: go.success,
        rawOutput: [reset.rawOutput, go.rawOutput].filter(Boolean).join("\n"),
        output: [reset.output, go.output].filter(Boolean).join("\n"),
        error: go.error,
      };
    }

    // Reset doesn't need preflight — it IS the recovery action.
    const setType = strategy === undefined ? [] : [`RSetType ${strategy}`];
    if (halt) {
      // `r` halts on its own; there is no `halt` here on purpose. Adding one
      // cannot help — if `r` stopped at the vector the halt is a no-op, and
      // if it did not, halting late just parks the PC wherever startup had
      // reached and makes a broken reset look like a working one.
      return this.verifyResetHalt(await this.acquireLock(() => this.execRaw([...setType, "r"])));
    }
    return this.acquireLock(() => this.execRaw([...setType, "r", "go"]));
  }

  /** Read one 32-bit little-endian word, or null if the read did not land. */
  private async readWord32(address: number): Promise<number | null> {
    const r = await this.readMemory(address, 4);
    if (!r.success) return null;
    const bytes = this.parseMemoryDump(r.rawOutput).map((d) => d.hex).join(" ").split(/\s+/).filter(Boolean);
    return bytes.length >= 4 ? parseLittleEndian32(bytes, 0) : null;
  }

  /**
   * Confirm a halting reset actually left the core at the reset vector.
   *
   * The check is against the vector table the *target* is using — VTOR, then
   * the word at VTOR+4 — rather than a hardcoded address, so it holds for
   * bootloaders and relocated tables too. The Thumb bit is masked off, and a
   * small window is allowed because some strategies stop a few instructions
   * in.
   *
   * If anything needed for the check cannot be read, the original result is
   * returned untouched. An unverifiable reset is not a failed one, and
   * inventing a failure here would be the same class of lie as the silent
   * success this exists to catch.
   */
  private async verifyResetHalt(reset: CommandResult): Promise<CommandResult> {
    if (!reset.success) return reset;

    // Not verifiable while RTT is being collected, so do not try.
    //
    // J-Link collects RTT in stop mode by default (SetAllowStopMode): it
    // halts the core, reads the buffer, and starts it again. Measured — after
    // `monitor reset` the server logged "Starting target CPU..." with no
    // resume of ours in between, and the PC read back from inside main,
    // differing between the GDB and JLinkExe channels because the core was
    // moving between the two reads. Closing our telnet client does not stop
    // that; the collector is J-Link's, not ours.
    //
    // The reset itself is fine. Reporting failure here would be the same lie
    // this function exists to catch, only pointed the other way — and it did
    // exactly that for one round, failing a reset that had worked.
    //
    //   https://kb.segger.com/J-Link_Command_Strings
    if (this.rttConnected) return reset;

    const vtor = await this.readWord32(0xe000ed08);
    if (vtor === null) return reset;
    const vector = await this.readWord32((vtor & 0xffffff80) + 4);
    if (vector === null || vector === 0 || vector === 0xffffffff) return reset;

    const pcResult = await this.readRegister("PC");
    const pc = parseInt(pcResult.output.match(/0x([0-9a-fA-F]+)/)?.[1] ?? "", 16);
    if (!Number.isFinite(pc)) return reset;

    const entry = vector & ~1;
    if (pc >= entry && pc <= entry + 0x20) return reset;

    return {
      ...reset,
      success: false,
      errorCode: ProbeErrorCode.TARGET_UNREACHABLE,
      error:
        `Reset reported success but the core is at 0x${pc.toString(16)}, not the reset vector ` +
        `0x${entry.toString(16)} (from VTOR 0x${vtor.toString(16)}).`,
      suggestedAction: this.rttConnected
        ? "RTT is connected, and that is the likely explanation rather than the reset failing. " +
          "J-Link collects RTT in stop mode by default (SetAllowStopMode is enabled): it halts " +
          "the core, reads the buffer, and starts it again. A core cannot be held at the reset " +
          "vector while that is running. Disconnect RTT first if you need the target to stay " +
          "put. See https://kb.segger.com/J-Link_Command_Strings"
        : "Most often another process owns the probe (a GDB server or a second JLinkExe), so the " +
          "reset command was accepted and discarded. Check for other J-Link processes, then " +
          "retry. If the target needs a different reset strategy, pass one — see " +
          "https://kb.segger.com/J-Link_Reset_Strategies",
    };
  }
  async step(): Promise<CommandResult> {
    if (this.hasBrokenGdbSession()) return this.brokenGdbSessionResult("step");
    if (this.useGdb()) return this.runViaGdb("stepi", 5000, { allowReconnect: false });
    return this.withPreflight("step", () => this.execRaw(["halt", "s"]));
  }

  /**
   * Read `length` bytes at `address`.
   *
   * The byte count goes to J-Link Commander as bare hex digits.
   *
   * `mem` parses its length as hex, so a decimal count is silently misread:
   * `mem 0x0, 20` returns 0x20 = 32 bytes and `mem 0x0, 256` returns 0x256 =
   * 598. Both observed on hardware. Every caller passing a decimal length —
   * readFaultRegisters asking for 20, snapshot asking for 64 — was
   * over-reading, and any caller counting bytes back got the wrong answer.
   *
   * It must be bare hex, NOT 0x-prefixed: `mem 0xe000edf0, 0x4` is rejected
   * outright, which took out even the DHCSR preflight read and made every
   * memory tool report "Target may be unreachable". Address takes 0x, length
   * does not.
   */
  async readMemory(address: number, length: number): Promise<CommandResult> {
    if (this.useGdb()) return this.readMemoryViaGdb(address, length);
    // Skip preflight when reading DHCSR (that IS the preflight)
    const isDHCSR = address === 0xE000EDF0;
    const cmd = `mem 0x${address.toString(16)}, ${length.toString(16)}`;
    if (isDHCSR) return this.acquireLock(() => this.execRaw([cmd]));
    return this.withPreflight("readMemory", () => this.execRaw([cmd]));
  }
  async writeMemory(address: number, value: number): Promise<CommandResult> {
    const addrHex = (address >>> 0).toString(16);
    const valHex = (value >>> 0).toString(16);
    if (this.useGdb()) {
      return this.runViaGdb(`set {unsigned int}0x${addrHex} = 0x${valHex}`, 5000);
    }
    return this.withPreflight("writeMemory", () => this.execRaw([`w4 0x${addrHex}, 0x${valHex}`]));
  }

  async readAllRegisters(): Promise<CommandResult> {
    if (this.useGdb()) return this.runViaGdb("info all-registers", 5000);
    return this.withPreflight("readAllRegisters", () => this.execRaw(["halt", "regs"]));
  }
  /**
   * Read one named register.
   *
   * The JLinkExe path deliberately does NOT use `rreg`. J-Link Commander
   * rejects both the ARM mnemonics and the architectural names it prints as
   * valid — `rreg PC` and `rreg R15` both answer "Illegal register name." and
   * dump a 100-entry list — so the tool returned an error page instead of a
   * value. `regs` prints the whole set reliably, so read the set and pick the
   * register out of it with the parser that already understands both the
   * J-Link and GDB formats.
   *
   * This also makes the tool answer the question that was asked: previously a
   * successful call returned the entire register dump.
   */
  async readRegister(name: string): Promise<CommandResult> {
    if (this.useGdb()) return this.runViaGdb(`info registers ${JLinkBackend.toGdbRegName(name)}`, 5000);

    const result = await this.withPreflight("readRegister", () => this.execRaw(["halt", "regs"]));
    if (!result.success) return result;

    const regs = this.parseRegisters(result.rawOutput);
    const wanted = JLinkBackend.toCanonicalRegName(name);
    const value = regs?.[wanted];
    if (value === undefined) {
      return {
        ...result,
        success: false,
        output: `Unknown register '${name}'. Available: ${regs ? Object.keys(regs).join(", ") : "(none parsed)"}`,
      };
    }
    return { ...result, output: `${wanted} = ${value}` };
  }

  /**
   * Normalize a register name to the spelling `parseRegisters` produces.
   * Accepts the ARM mnemonics, the Rn forms, and a `$` sigil.
   */
  private static toCanonicalRegName(name: string): string {
    const n = name.trim().replace(/^\$/, "").toUpperCase();
    const aliases: Record<string, string> = {
      R13: "SP", R14: "LR", R15: "PC",
      "SP(R13)": "SP", "R14(LR)": "LR", "R15(PC)": "PC",
    };
    return aliases[n] ?? n;
  }

  /**
   * Read memory over the GDB session and normalize the output to the
   * J-Link Commander format (`ADDR = XX XX ...  ASCII`) so downstream
   * consumers like `readFaultRegisters` / `parseMemoryDump` don't need to
   * care which channel served the read.
   */
  private async readMemoryViaGdb(address: number, length: number): Promise<CommandResult> {
    const raw = await this.gdbBridge!.command(`x/${length}bx 0x${address.toString(16)}`, 5000);
    const normalized = raw.output
      .split("\n")
      .map((line) => {
        const m = line.match(/^\s*0x([0-9a-fA-F]+)\s*(?:<[^>]*>)?\s*:\s*(.+)$/);
        if (!m) return line;
        const addr = m[1].toUpperCase().padStart(8, "0");
        const bytes = m[2]
          .trim()
          .split(/\s+/)
          .map((b) => b.replace(/^0x/, "").padStart(2, "0"));
        const ascii = bytes
          .map((h) => {
            const c = parseInt(h, 16);
            return c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : ".";
          })
          .join("");
        return `${addr} = ${bytes.join(" ")}  ${ascii}`;
      })
      .join("\n");
    return {
      success: raw.success,
      rawOutput: normalized,
      output: normalized,
      error: raw.error,
    };
  }

  async flash(filePath: string, baseAddress?: number): Promise<CommandResult> {
    const addr = baseAddress !== undefined ? ` 0x${baseAddress.toString(16)}` : "";
    return this.withPreflight("flash", () => this.execRaw(["r", "halt", `loadfile ${filePath}${addr}`, "r", "go"]));
  }
  async erase(): Promise<CommandResult> {
    return this.withPreflight("erase", () => this.execRaw(["erase"]));
  }

  /**
   * Breakpoints during a GDB session must go through GDB.
   *
   * The JLinkExe path is doubly wrong once a session is live. It evicts the
   * GDB server (one client per probe), and the breakpoint it sets dies with
   * the transient JLinkExe process anyway — so the caller loses their session
   * and does not even get a breakpoint for it. GDB's own breakpoints persist
   * for the life of the session and are what `resume`/`gdb_wait` will actually
   * stop on.
   */
  async setBreakpoint(address: number): Promise<CommandResult> {
    if (this.useGdb()) return this.runViaGdb(`break *0x${address.toString(16)}`, 5000);
    return this.withPreflight("setBreakpoint", () => this.execRaw([`SetBP 0x${address.toString(16)}`]));
  }
  async clearBreakpoints(): Promise<CommandResult> {
    // `delete` with no argument deletes every breakpoint and, unlike the
    // interactive form, does not prompt for confirmation in MI.
    if (this.useGdb()) return this.runViaGdb("delete breakpoints", 5000);
    return this.withPreflight("clearBreakpoints", () => this.execRaw(["ClrBP"]));
  }

  async executeRaw(commands: string[]): Promise<CommandResult> {
    return this.withPreflight("executeRaw", () => this.execRaw(commands));
  }

  // ── GDB Server ───────────────────────────────────────────────────

  /** Build exact JLinkGDBServerCL argument vector without Reset/Halt/Flash side effects. */
  buildGDBServerArgs(seggerLogPath?: string): string[] {
    const args = [
      "-device", this.config.device,
      "-if", this.config.interface,
      "-speed", String(this.config.speed),
      "-port", String(this.config.gdbPort),
      "-RTTTelnetPort", String(this.config.rttTelnetPort),
      "-SWOPort", String(this.config.swoTelnetPort),
      // Note: `-singlerun` is intentionally NOT set. That flag makes
      // JLinkGDBServer exit the moment the target is reset or the GDB
      // client disconnects, which caused control-plane desync. We manage
      // server lifetime explicitly via `stopGDBServer()` / `dispose()`.
      "-vd", "-noir", "-LocalhostOnly", "1", "-nogui",
    ];
    if (this.config.serialNumber) args.push("-select", `USB=${this.config.serialNumber}`);
    if (seggerLogPath) args.push("-log", seggerLogPath);
    return args;
  }

  private pushGdbOutput(line: string): void {
    const clean = line.replace(/\r$/, "");
    if (!clean) return;
    this.gdbOutputBuffer.push(clean);
    while (this.gdbOutputBuffer.length > MAX_GDB_OUTPUT_LINES) {
      this.gdbOutputBuffer.shift();
    }
  }

  private createUniqueSeggerLogPath(logDir: string, attempt: number): string {
    fs.mkdirSync(logDir, { recursive: true });
    for (let i = 0; i < 16; i++) {
      const stamp = new Date().toISOString().replace(/[-:.]/g, "");
      const rand = crypto.randomBytes(4).toString("hex");
      const candidate = path.join(logDir, `jlink-gdbserver-${stamp}-p${process.pid}-a${attempt}-${rand}.log`);
      if (!fs.existsSync(candidate)) return candidate;
    }
    throw new Error(`Could not allocate a unique SEGGER log filename in ${logDir}`);
  }

  async startGDBServer(options?: StartGDBServerOptions): Promise<{ success: boolean; message: string }> {
    const existing = this.processManager.get(GDB_SERVER_PROCESS);
    if (existing && !isProcessExited(existing.process)) {
      return { success: true, message: "GDB Server is already running" };
    }
    if (existing) {
      this.processManager.kill(GDB_SERVER_PROCESS);
    }

    if (this.gdbServerStarting) {
      return { success: false, message: "GDB Server startup is already in progress" };
    }

    // Validate all startup configuration up front before touching buffers or processes.
    const rawMaxAttempts = options?.maxAttempts !== undefined
      ? options.maxAttempts
      : this.config.gdbServerMaxAttempts;
    const maxAttemptsCheck = validateMaxGdbServerAttempts(rawMaxAttempts, 1);

    const readyTimeoutCheck = validateBoundedIntOption(
      "readyTimeoutMs",
      options?.readyTimeoutMs ?? this.config.gdbServerReadyTimeoutMs,
      50,
      120000,
      DEFAULT_READY_TIMEOUT_MS
    );
    const retryDelayCheck = validateBoundedIntOption(
      "retryDelayMs",
      options?.retryDelayMs ?? this.config.gdbServerRetryDelayMs,
      0,
      30000,
      DEFAULT_RETRY_DELAY_MS
    );
    const errorGraceCheck = validateBoundedIntOption(
      "errorExitGraceMs",
      options?.errorExitGraceMs ?? this.config.gdbServerErrorExitGraceMs,
      10,
      5000,
      DEFAULT_ERROR_EXIT_GRACE_MS
    );
    const cleanupTimeoutCheck = validateBoundedIntOption(
      "cleanupTimeoutMs",
      this.config.gdbServerCleanupTimeoutMs,
      20,
      5000,
      DEFAULT_CLEANUP_TIMEOUT_MS
    );

    const rawSeggerLog = options?.seggerLog !== undefined ? options.seggerLog : this.config.gdbServerLogEnabled;
    const rawLogDir = options?.logDir !== undefined ? options.logDir : this.config.gdbServerLogDir;

    let configError: string | undefined;
    if (!maxAttemptsCheck.ok) configError = maxAttemptsCheck.error;
    else if (!readyTimeoutCheck.ok) configError = readyTimeoutCheck.error;
    else if (!retryDelayCheck.ok) configError = retryDelayCheck.error;
    else if (!errorGraceCheck.ok) configError = errorGraceCheck.error;
    else if (!cleanupTimeoutCheck.ok) configError = cleanupTimeoutCheck.error;
    else if (rawSeggerLog !== undefined && typeof rawSeggerLog !== "boolean") {
      configError = `Invalid seggerLog=${JSON.stringify(rawSeggerLog)}; expected boolean`;
    } else if (rawLogDir !== undefined && (typeof rawLogDir !== "string" || !rawLogDir.trim() || rawLogDir.includes("\0"))) {
      configError = `Invalid logDir=${JSON.stringify(rawLogDir)}; expected a non-empty directory path`;
    }

    const enableSeggerLog = !configError && (rawSeggerLog === true || (rawSeggerLog === undefined && rawLogDir !== undefined));
    let resolvedLogDir: string | undefined;
    if (!configError && enableSeggerLog) {
      resolvedLogDir = path.resolve((rawLogDir ?? path.join(os.tmpdir(), "jlink-mcp-gdb-logs")).trim());
      try {
        fs.mkdirSync(resolvedLogDir, { recursive: true });
      } catch (err) {
        configError = `Cannot initialize SEGGER log directory "${resolvedLogDir}": ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (configError) {
      const msg = `GDB Server configuration error: ${configError}`;
      this.gdbOutputBuffer = [];
      this.pushGdbOutput(`[DIAG] ${msg}`);
      this.lastGdbStartDiagnostics = {
        exe: this.gdbServerExe,
        maxAttempts: maxAttemptsCheck.ok ? maxAttemptsCheck.value : 0,
        seggerLogEnabled: Boolean(enableSeggerLog),
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome: "invalid_config",
        failureKind: "invalid_config",
        failureReason: configError,
        seggerLogPaths: [],
        attempts: [],
      };
      return { success: false, message: msg };
    }

    const maxAttempts = (maxAttemptsCheck as { ok: true; value: number }).value;
    const readyTimeoutMs = (readyTimeoutCheck as { ok: true; value: number }).value;
    const retryDelayMs = (retryDelayCheck as { ok: true; value: number }).value;
    const errorExitGraceMs = (errorGraceCheck as { ok: true; value: number }).value;
    const cleanupTimeoutMs = (cleanupTimeoutCheck as { ok: true; value: number }).value;

    this.gdbServerStarting = true;
    // Reset active log buffer at the START of a new launch (never on failure/timeout)
    // so previous runs cannot pollute readiness matching while failure logs remain readable.
    this.gdbOutputBuffer = [];

    const diagnostics: GDBServerLaunchDiagnostics = {
      exe: this.gdbServerExe,
      maxAttempts,
      seggerLogEnabled: enableSeggerLog,
      startedAt: new Date().toISOString(),
      outcome: "running",
      seggerLogPaths: [],
      attempts: [],
    };
    this.lastGdbStartDiagnostics = diagnostics;

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let seggerLogPath: string | undefined;
        if (enableSeggerLog && resolvedLogDir) {
          seggerLogPath = this.createUniqueSeggerLogPath(resolvedLogDir, attempt);
          diagnostics.seggerLogPaths.push(seggerLogPath);
        }

        const args = this.buildGDBServerArgs(seggerLogPath);
        const startedMs = Date.now();
        const startedAt = new Date(startedMs).toISOString();
        this.pushGdbOutput(`[DIAG] Attempt ${attempt}/${maxAttempts} cmd: ${this.gdbServerExe} ${args.join(" ")}`);

        let managed: ManagedProcess;
        try {
          managed = this.processManager.spawn(GDB_SERVER_PROCESS, this.gdbServerExe, args);
        } catch (err) {
          const reason = `Failed to spawn GDB Server: ${err instanceof Error ? err.message : String(err)}`;
          logError("Failed to start GDB Server", err);
          this.pushGdbOutput(`[DIAG] Attempt ${attempt}/${maxAttempts} spawn_error: ${reason}`);
          const attemptDiag: GDBServerAttemptDiagnostics = {
            attempt,
            args,
            seggerLogPath,
            startedAt,
            elapsedMs: Date.now() - startedMs,
            status: "spawn_error",
            failureReason: reason,
            exitCode: null,
            exitSignal: null,
            stdout: "",
            stderr: "",
            milestones: { listeningOnPort: false, connectingToTarget: false, waitingForGdb: false },
            cleanup: { attempted: false, exited: true, forcedKill: false },
          };
          diagnostics.attempts.push(attemptDiag);
          diagnostics.outcome = "failed";
          diagnostics.failureKind = "spawn_error";
          diagnostics.failureReason = reason;
          diagnostics.finishedAt = new Date().toISOString();
          this.setState(ProbeState.PROBE_CONNECTED);
          return { success: false, message: this.formatGdbStartupFailure(diagnostics) };
        }

        const tracker = this.attachGdbAttemptTracker(managed);
        const ready = await this.awaitGdbServerReady(managed, tracker, {
          readyTimeoutMs,
          errorExitGraceMs,
        });

        if (ready.status === "ready") {
          tracker.freeze();
          const elapsedMs = Date.now() - startedMs;
          const attemptDiag: GDBServerAttemptDiagnostics = {
            attempt,
            pid: managed.process.pid,
            args,
            seggerLogPath,
            startedAt,
            elapsedMs,
            status: "ready",
            exitCode: null,
            exitSignal: null,
            stdout: tracker.stdoutRaw,
            stderr: tracker.stderrRaw,
            milestones: tracker.milestones(),
            cleanup: { attempted: false, exited: false, forcedKill: false },
          };
          diagnostics.attempts.push(attemptDiag);
          diagnostics.outcome = "ready";
          diagnostics.finishedAt = new Date().toISOString();
          this.setState(ProbeState.GDB_RUNNING);
          return {
            success: true,
            message:
              `GDB Server started on port ${this.config.gdbPort}, RTT telnet on port ${this.config.rttTelnetPort}` +
              ` (pid=${managed.process.pid ?? "unknown"}, attempt=${attempt}/${maxAttempts}` +
              (seggerLogPath ? `, log=${seggerLogPath}` : "") +
              `)`,
          };
        }

        const cleanup = await this.cleanupFailedGdbAttempt(managed, tracker, cleanupTimeoutMs);
        tracker.flush();
        tracker.freeze(true);
        const elapsedMs = Date.now() - startedMs;

        const exitCode = cleanup.exitCode ?? tracker.exitCode;
        const exitSignal = cleanup.signal !== null ? String(cleanup.signal) : tracker.exitSignal;
        const finalStatus: GDBServerStartupFailureKind = !cleanup.exited ? "cleanup_failed" : ready.status;
        const finalReason = !cleanup.exited
          ? `${ready.detail}; cleanup failed: ${cleanup.error ?? "child process did not confirm exit"}`
          : ready.detail;

        const attemptDiag: GDBServerAttemptDiagnostics = {
          attempt,
          pid: managed.process.pid,
          args,
          seggerLogPath,
          startedAt,
          elapsedMs,
          status: finalStatus,
          failureReason: finalReason,
          exitCode,
          exitSignal,
          stdout: tracker.stdoutRaw,
          stderr: tracker.stderrRaw,
          milestones: tracker.milestones(),
          cleanup: {
            attempted: cleanup.attempted,
            exited: cleanup.exited,
            forcedKill: cleanup.forcedKill,
            ...(cleanup.error ? { error: cleanup.error } : {}),
          },
        };
        diagnostics.attempts.push(attemptDiag);
        this.pushGdbOutput(
          `[DIAG] Attempt ${attempt}/${maxAttempts} failed (${finalStatus}): ` +
          `pid=${managed.process.pid ?? "unknown"} elapsed=${elapsedMs}ms exitCode=${exitCode} ` +
          `signal=${exitSignal ?? "none"} cleanupExited=${cleanup.exited} reason=${finalReason}`
        );

        diagnostics.failureKind = finalStatus;
        diagnostics.failureReason = finalReason;

        // Hard safety rule: never start a second target connection after cleanup failure,
        // nor blindly retry non-transient configuration/target/port errors.
        if (!cleanup.exited) {
          logError(`[J-Link] Aborting further GDB server attempts after cleanup failure (pid=${managed.process.pid})`);
          break;
        }
        if (!ready.retryable || attempt >= maxAttempts) {
          break;
        }

        log(`[J-Link] GDB Server did not come up (${finalReason}); retrying (${attempt + 1}/${maxAttempts})`);
        if (retryDelayMs > 0) {
          await sleep(retryDelayMs);
        }
      }

      diagnostics.outcome = "failed";
      diagnostics.finishedAt = new Date().toISOString();
      this.setState(ProbeState.PROBE_CONNECTED);
      return { success: false, message: this.formatGdbStartupFailure(diagnostics) };
    } finally {
      this.gdbServerStarting = false;
    }
  }

  private attachGdbAttemptTracker(managed: ManagedProcess) {
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdoutPartial = "";
    let stderrPartial = "";
    let stdoutRaw = "";
    let stderrRaw = "";
    let captureFrozen = false;
    let flushed = false;
    let exited = isProcessExited(managed.process);
    let exitCode: number | null = managed.process.exitCode ?? null;
    let exitSignal: string | null = managed.process.signalCode ?? null;
    let spawnError: Error | null = null;
    const listeners = new Set<() => void>();

    const notify = () => {
      for (const cb of Array.from(listeners)) cb();
    };

    const emitStreamLine = (stream: "stdout" | "stderr", line: string) => {
      if (!line) return;
      if (stream === "stdout") {
        log(`[GDB Server] ${line}`);
        this.pushGdbOutput(line);
      } else {
        logError(`[GDB Server] ${line}`);
        this.pushGdbOutput(`[ERR] ${line}`);
      }
    };

    const ingestChunk = (stream: "stdout" | "stderr", chunk: Buffer | string) => {
      const decoder = stream === "stdout" ? stdoutDecoder : stderrDecoder;
      const decoded = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      const normalized = decoded.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      if (!normalized) return;

      if (!captureFrozen) {
        if (stream === "stdout") stdoutRaw = appendBoundedText(stdoutRaw, normalized);
        else stderrRaw = appendBoundedText(stderrRaw, normalized);
      }

      const nextPartial = (stream === "stdout" ? stdoutPartial : stderrPartial) + normalized;
      const parts = nextPartial.split("\n");
      const trailing = parts.pop() ?? "";
      if (stream === "stdout") stdoutPartial = trailing;
      else stderrPartial = trailing;

      for (const line of parts) emitStreamLine(stream, line);
      if (!captureFrozen) notify();
    };

    const flushStream = (stream: "stdout" | "stderr") => {
      const decoder = stream === "stdout" ? stdoutDecoder : stderrDecoder;
      const rest = decoder.end().replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      if (rest && !captureFrozen) {
        if (stream === "stdout") stdoutRaw = appendBoundedText(stdoutRaw, rest);
        else stderrRaw = appendBoundedText(stderrRaw, rest);
      }
      const pending = ((stream === "stdout" ? stdoutPartial : stderrPartial) + rest).replace(/\r$/, "");
      if (stream === "stdout") stdoutPartial = "";
      else stderrPartial = "";
      emitStreamLine(stream, pending);
    };

    const onStdout = (d: Buffer | string) => ingestChunk("stdout", d);
    const onStderr = (d: Buffer | string) => ingestChunk("stderr", d);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      exited = true;
      exitCode = code;
      exitSignal = signal ? String(signal) : null;
      notify();
    };
    const onError = (err: Error) => {
      spawnError = err;
      exited = true;
      notify();
    };

    managed.process.stdout?.on("data", onStdout);
    managed.process.stderr?.on("data", onStderr);
    managed.process.once("exit", onExit);
    managed.process.once("error", onError);

    return {
      get stdoutRaw() { return stdoutRaw; },
      get stderrRaw() { return stderrRaw; },
      get exited() { return exited; },
      get exitCode() { return exitCode; },
      get exitSignal() { return exitSignal; },
      get spawnError() { return spawnError; },
      milestones: () => {
        const combined = stdoutRaw + "\n" + stderrRaw;
        return {
          listeningOnPort: /listening on tcp\/ip port/i.test(combined),
          connectingToTarget: /connecting to target/i.test(combined),
          waitingForGdb: /waiting for gdb connection/i.test(combined),
        };
      },
      onUpdate: (cb: () => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      flush: () => {
        if (flushed) return;
        flushed = true;
        flushStream("stdout");
        flushStream("stderr");
      },
      freeze: (detachStreams = false) => {
        captureFrozen = true;
        listeners.clear();
        managed.process.removeListener("exit", onExit);
        managed.process.removeListener("error", onError);
        if (detachStreams) {
          managed.process.stdout?.removeListener("data", onStdout);
          managed.process.stderr?.removeListener("data", onStderr);
        }
      },
    };
  }

  private awaitGdbServerReady(
    managed: ManagedProcess,
    tracker: ReturnType<JLinkBackend["attachGdbAttemptTracker"]>,
    opts: { readyTimeoutMs: number; errorExitGraceMs: number }
  ): Promise<{
    status: "ready" | Exclude<GDBServerStartupFailureKind, "invalid_config" | "cleanup_failed">;
    retryable: boolean;
    detail: string;
  }> {
    return new Promise((resolve) => {
      let done = false;
      let fatalGraceTimer: ReturnType<typeof setTimeout> | undefined;
      let exitFlushTimer: ReturnType<typeof setTimeout> | undefined;
      let pendingFatal: ClassificationResult | undefined;

      const finish = (
        status: "ready" | Exclude<GDBServerStartupFailureKind, "invalid_config" | "cleanup_failed">,
        retryable: boolean,
        detail: string
      ) => {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(timeoutTimer);
        if (fatalGraceTimer) clearTimeout(fatalGraceTimer);
        if (exitFlushTimer) clearTimeout(exitFlushTimer);
        unsub();
        resolve({ status, retryable, detail });
      };

      const finalizeExit = () => {
        tracker.flush();
        if (tracker.spawnError) {
          return finish("spawn_error", false, `Failed to spawn GDB Server: ${tracker.spawnError.message}`);
        }
        const classified = pendingFatal ?? classifyGdbServerOutput(tracker.stdoutRaw, tracker.stderrRaw);
        const codeText = `exit code ${tracker.exitCode ?? "null"}` +
          (tracker.exitSignal ? `, signal ${tracker.exitSignal}` : "");
        if (classified && classified.kind !== "ready") {
          const suffix = classified.kind === "probe_busy"
            ? " Another process is probably holding the probe."
            : "";
          return finish(classified.kind, classified.retryable, `${classified.detail} (${codeText}).${suffix}`);
        }
        return finish("exited_early", true, `server exited with ${codeText} before accepting GDB connections`);
      };

      const evaluate = () => {
        if (done) return;

        if (tracker.spawnError) {
          return finish("spawn_error", false, `Failed to spawn GDB Server: ${tracker.spawnError.message}`);
        }

        const classified = classifyGdbServerOutput(tracker.stdoutRaw, tracker.stderrRaw);
        if (classified?.kind === "ready" && !tracker.exited) {
          return finish("ready", false, "ready");
        }

        if (classified && classified.kind !== "ready") {
          pendingFatal = classified;
          if (tracker.exited) {
            return finalizeExit();
          }
          // Give JLinkGDBServerCL a brief window to finish writing stderr and exit cleanly.
          if (!fatalGraceTimer) {
            fatalGraceTimer = setTimeout(() => {
              tracker.flush();
              const suffix = classified.kind === "probe_busy"
                ? " Another process is probably holding the probe."
                : "";
              finish(classified.kind, classified.retryable, `${classified.detail}${suffix}`);
            }, opts.errorExitGraceMs);
            if (typeof fatalGraceTimer.unref === "function") fatalGraceTimer.unref();
          }
          return;
        }

        if (tracker.exited) {
          if (fatalGraceTimer) {
            clearTimeout(fatalGraceTimer);
            fatalGraceTimer = undefined;
          }
          const isRealStream = typeof (managed.process.stdout as any)?.read === "function";
          if (!isRealStream) {
            return finalizeExit();
          }
          if (!exitFlushTimer) {
            exitFlushTimer = setTimeout(() => finalizeExit(), 25);
            if (typeof exitFlushTimer.unref === "function") exitFlushTimer.unref();
          }
        }
      };

      const unsub = tracker.onUpdate(evaluate);
      const poll = setInterval(evaluate, 50);
      if (typeof poll.unref === "function") poll.unref();

      const timeoutTimer = setTimeout(() => {
        tracker.flush();
        if (tracker.spawnError) {
          return finish("spawn_error", false, `Failed to spawn GDB Server: ${tracker.spawnError.message}`);
        }
        const classified = pendingFatal ?? classifyGdbServerOutput(tracker.stdoutRaw, tracker.stderrRaw);
        if (classified && classified.kind !== "ready") {
          return finish(classified.kind, classified.retryable, classified.detail);
        }
        const m = tracker.milestones();
        const milestoneNote = m.connectingToTarget
          ? "stalled during 'Connecting to target...'"
          : m.listeningOnPort
            ? "TCP port listener opened without reaching target connection/readiness"
            : "no readiness banner or target connection confirmation received";
        return finish(
          "timeout",
          false,
          `startup timed out after ${opts.readyTimeoutMs} ms (${milestoneNote})`
        );
      }, opts.readyTimeoutMs);
      if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();

      // Catch synchronous/early events emitted immediately after spawn
      evaluate();
    });
  }

  private async cleanupFailedGdbAttempt(
    managed: ManagedProcess,
    tracker: ReturnType<JLinkBackend["attachGdbAttemptTracker"]>,
    cleanupTimeoutMs: number
  ): Promise<ProcessTerminationResult> {
    if (tracker.exited || isProcessExited(managed.process)) {
      if (this.processManager.get(GDB_SERVER_PROCESS) === managed) {
        this.processManager.kill(GDB_SERVER_PROCESS);
      }
      return {
        pid: managed.process.pid,
        attempted: false,
        exited: true,
        forcedKill: false,
        exitCode: tracker.exitCode ?? managed.process.exitCode ?? null,
        signal: tracker.exitSignal ?? managed.process.signalCode ?? null,
      };
    }

    const pmAny = this.processManager as unknown as {
      killManagedAndWait?: (
        m: ManagedProcess,
        opts?: { termTimeoutMs?: number; killTimeoutMs?: number }
      ) => Promise<ProcessTerminationResult>;
    };
    if (typeof pmAny.killManagedAndWait === "function") {
      return pmAny.killManagedAndWait(managed, {
        termTimeoutMs: cleanupTimeoutMs,
        killTimeoutMs: cleanupTimeoutMs,
      });
    }

    // Fallback for minimal mock ProcessManagers in unit tests that only provide { spawn, get, kill, killAll }.
    const proc: any = managed.process;
    const waitProcExit = (ms: number) =>
      new Promise<boolean>((resolve) => {
        if (tracker.exited || isProcessExited(proc)) return resolve(true);
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          proc.removeListener?.("exit", onExit);
          resolve(ok);
        };
        const onExit = () => done(true);
        proc.once?.("exit", onExit);
        const timer = setTimeout(() => done(tracker.exited || isProcessExited(proc)), ms);
        if (typeof timer.unref === "function") timer.unref();
      });

    if (typeof proc.kill !== "function") {
      if (this.processManager.get(GDB_SERVER_PROCESS) === managed) {
        this.processManager.kill(GDB_SERVER_PROCESS);
      }
      return {
        pid: proc.pid,
        attempted: true,
        exited: false,
        forcedKill: false,
        exitCode: null,
        signal: null,
        error: "managed process does not expose kill() for exit confirmation",
      };
    }

    let forcedKill = false;
    let errMsg: string | undefined;
    try { proc.kill("SIGTERM"); } catch (e) { errMsg = e instanceof Error ? e.message : String(e); }
    let exited = await waitProcExit(cleanupTimeoutMs);
    if (!exited) {
      forcedKill = true;
      try { proc.kill("SIGKILL"); } catch (e) { errMsg = e instanceof Error ? e.message : String(e); }
      exited = await waitProcExit(cleanupTimeoutMs);
    }

    if (exited && this.processManager.get(GDB_SERVER_PROCESS) === managed) {
      this.processManager.kill(GDB_SERVER_PROCESS);
    }

    return {
      pid: proc.pid,
      attempted: true,
      exited,
      forcedKill,
      exitCode: tracker.exitCode ?? proc.exitCode ?? null,
      signal: tracker.exitSignal ?? proc.signalCode ?? null,
      ...(exited ? {} : { error: errMsg ?? `process pid=${proc.pid} did not confirm exit after SIGTERM/SIGKILL` }),
    };
  }

  private formatGdbStartupFailure(diagnostics: GDBServerLaunchDiagnostics): string {
    const last = diagnostics.attempts[diagnostics.attempts.length - 1];
    const kind = diagnostics.failureKind ?? "exited_early";
    const reason = diagnostics.failureReason ?? "unknown failure";

    let guidance: string;
    switch (kind) {
      case "arg_error":
        guidance = "Command-line parameter error rejected by JLinkGDBServerCL; verify launch arguments and target device name.";
        break;
      case "port_in_use":
        guidance = `TCP port conflict (${this.config.gdbPort}/${this.config.rttTelnetPort}/${this.config.swoTelnetPort}); stop the existing listener or configure unused ports.`;
        break;
      case "target_error":
        guidance = "Target-side failure: probe started, but MCU did not answer over SWD/JTAG. Check target power, SWD wiring, and reset state.";
        break;
      case "probe_busy":
        guidance = "A J-Link serves one client at a time; another JLinkGDBServer or JLinkExe process is likely holding the probe.";
        break;
      case "probe_not_found":
        guidance = "J-Link probe was not found or DLL failed to open; check USB cable and probe serial number.";
        break;
      case "spawn_error":
        guidance = "Failed to launch JLinkGDBServerCL executable; check JLINK_INSTALL_DIR and permissions.";
        break;
      case "cleanup_failed":
        guidance = "Managed GDB server process did not confirm exit during cleanup; aborted without starting another connection.";
        break;
      case "timeout":
        guidance = last?.milestones.listeningOnPort
          ? `TCP port ${this.config.gdbPort} opened, but MCU SWD connect / 'Waiting for GDB connection' banner did not complete. A listening port alone does not confirm target MCU connection.`
          : "GDB Server timed out without emitting readiness or fatal error lines.";
        break;
      default:
        guidance = "GDB Server exited before printing 'Waiting for GDB connection'. Check preserved stdout/stderr lines.";
        break;
    }

    const lines = [
      `GDB Server failed to start (${diagnostics.attempts.length}/${diagnostics.maxAttempts} attempt(s)): [${kind}] ${reason}`,
      guidance,
    ];
    if (last?.milestones.listeningOnPort && kind === "target_error") {
      lines.push(`Note: TCP port ${this.config.gdbPort} opened before target connection failed; listening on TCP port does not prove MCU attachment.`);
    }
    if (last) {
      lines.push(
        `Command: ${diagnostics.exe} ${last.args.join(" ")}`,
        `Last attempt: attempt=${last.attempt}, pid=${last.pid ?? "unknown"}, elapsedMs=${last.elapsedMs}, ` +
          `exitCode=${last.exitCode ?? "null"}, signal=${last.exitSignal ?? "none"}, cleanupExited=${last.cleanup.exited}`
      );
      if (last.seggerLogPath) lines.push(`SEGGER log: ${last.seggerLogPath}`);
      const tail = this.gdbOutputBuffer.slice(-15);
      if (tail.length > 0) {
        lines.push("Recent output:", ...tail.map((l) => `  ${l}`));
      }
    }
    return lines.join("\n");
  }

  getLastGDBServerDiagnostics(): GDBServerLaunchDiagnostics | null {
    return this.lastGdbStartDiagnostics
      ? {
          ...this.lastGdbStartDiagnostics,
          seggerLogPaths: [...this.lastGdbStartDiagnostics.seggerLogPaths],
          attempts: this.lastGdbStartDiagnostics.attempts.map((a) => ({
            ...a,
            args: [...a.args],
            milestones: { ...a.milestones },
            cleanup: { ...a.cleanup },
          })),
        }
      : null;
  }

  stopGDBServer(): { success: boolean; message: string } {
    const killed = this.processManager.kill(GDB_SERVER_PROCESS);
    this.gdbOutputBuffer = [];
    this.rttConnected = false;
    if (killed) this.setState(ProbeState.PROBE_CONNECTED);
    return { success: true, message: killed ? "GDB Server stopped" : "GDB Server was not running" };
  }

  async stopGDBServerAndWait(timeoutMs?: number): Promise<GDBServerStopResult> {
    const waitMs = timeoutMs ?? this.config.gdbServerCleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
    const pmAny = this.processManager as unknown as {
      killAndWait?: (
        name: string,
        opts?: { termTimeoutMs?: number; killTimeoutMs?: number }
      ) => Promise<ProcessTerminationResult>;
    };

    const managed = this.processManager.get(GDB_SERVER_PROCESS);
    let term: ProcessTerminationResult;
    if (typeof pmAny.killAndWait === "function") {
      term = await pmAny.killAndWait(GDB_SERVER_PROCESS, {
        termTimeoutMs: waitMs,
        killTimeoutMs: waitMs,
      });
    } else if (!managed) {
      term = { attempted: false, exited: true, forcedKill: false, exitCode: null, signal: null };
    } else {
      const killed = this.processManager.kill(GDB_SERVER_PROCESS);
      term = {
        pid: managed.process?.pid,
        attempted: killed,
        exited: killed,
        forcedKill: false,
        exitCode: null,
        signal: null,
      };
    }

    this.gdbOutputBuffer = [];
    this.rttConnected = false;
    if (!term.attempted) {
      return {
        success: true,
        attempted: false,
        exited: true,
        forcedKill: false,
        message: "GDB Server was not running",
      };
    }

    if (term.exited) {
      this.setState(ProbeState.PROBE_CONNECTED);
    }

    return {
      success: term.exited,
      attempted: true,
      exited: term.exited,
      forcedKill: term.forcedKill,
      message: term.exited
        ? term.forcedKill
          ? "GDB Server stopped (forced SIGKILL)"
          : "GDB Server stopped"
        : `GDB Server did not confirm exit (${term.error ?? "termination timeout"})`,
    };
  }

  isGDBServerRunning(): boolean { return !!this.processManager.get(GDB_SERVER_PROCESS); }

  getGDBServerStatus(): GDBServerInfo {
    return { running: this.isGDBServerRunning(), gdbPort: this.config.gdbPort, rttTelnetPort: this.config.rttTelnetPort };
  }

  getGDBServerOutput(lines = 50): string[] { return this.gdbOutputBuffer.slice(-lines); }

  // ── Device configuration ─────────────────────────────────────────

  isDeviceConfigured(): boolean {
    return !!this.config.device && this.config.device !== "Unspecified";
  }

  getDeviceName(): string { return this.config.device; }

  setDevice(device: string): void {
    log(`[J-Link] Device set to: ${device}`);
    this.config.device = device;
  }

  getSerialNumber(): string | undefined {
    return this.config.serialNumber;
  }

  setSerialNumber(serialNumber: string | undefined): void {
    const cleaned = serialNumber?.trim();
    this.config.serialNumber = cleaned ? cleaned : undefined;
    log(`[J-Link] Probe serial number set to ${this.config.serialNumber ?? "(cleared)"}`);
  }

  override getConnectionConfig(): {
    device: string;
    interface?: string;
    speedKHz?: number;
    serialNumber?: string;
    gdbPort: number;
  } {
    return {
      device: this.config.device,
      interface: this.config.interface,
      speedKHz: this.config.speed,
      serialNumber: this.config.serialNumber,
      gdbPort: this.config.gdbPort,
    };
  }

  /**
   * Point the server at the firmware's RTT control block at runtime.
   *
   * Every tool that touches RTT tells people to set JLINK_RTT_ADDR, and until
   * now the only way to do that was an environment variable read at startup —
   * so a caller holding the exact value, from a symbol table it had just read,
   * had nowhere to put it. Nagging about something you give no way to supply
   * is worse than silence.
   */
  setRttControlBlockAddress(address: number): void {
    log(`[J-Link] RTT control block set to 0x${address.toString(16)}`);
    this.config.rttControlBlockAddress = address;
  }

  async listDevices(): Promise<CommandResult> {
    // Run ShowEmuList without specifying a device to see connected probes
    const args = ["-NoGui", "1"];
    return new Promise<CommandResult>((resolve) => {
      const proc = spawn(this.jlinkExe, args, { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      const timer = setTimeout(() => {
        proc.kill("SIGTERM");
        resolve({ success: false, rawOutput: stdout, output: stdout, error: "Timed out" });
      }, 10000);
      proc.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
      proc.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
      proc.stdin?.write("ShowEmuList\nexit\n");
      proc.stdin?.end();
      proc.on("error", (err) => {
        clearTimeout(timer);
        resolve({ success: false, rawOutput: stdout, output: stdout, error: `Failed to run JLinkExe: ${err.message}` });
      });
      proc.on("exit", (code) => {
        clearTimeout(timer);
        resolve({ success: code === 0, rawOutput: stdout, output: stripBoilerplate(stdout), error: stderr || undefined });
      });
    });
  }

  // ── RTT ──────────────────────────────────────────────────────────

  supportsRTT(): boolean { return true; }
  getRTTPort(): number { return this.config.rttTelnetPort; }

  getRttControlBlockAddress(): number | undefined { return this.config.rttControlBlockAddress; }

  /**
   * DHCSR bit 17 (S_HALT) is the core's own answer. Read it rather than
   * tracking what we think we last did to the target — GDB, an assistant, or
   * another tool may have stopped it since.
   */
  async isTargetRunning(): Promise<boolean | undefined> {
    const dhcsr = await this.readWord32(0xe000edf0);
    if (dhcsr === null) return undefined;
    return (dhcsr & (1 << 17)) === 0;
  }

  checkInstallation(): { ok: boolean; detail: string; suggestedAction?: string } {
    const exe = this.jlinkExe;
    // An absolute path we can test, or a bare name we are trusting to PATH.
    if (path.isAbsolute(exe)) {
      return fs.existsSync(exe)
        ? { ok: true, detail: `J-Link software found at ${this.config.installDir}` }
        : {
            ok: false,
            detail: `JLinkExe not found at ${exe}`,
            suggestedAction: "Set jlinkMcp.jlink.installDir (or JLINK_INSTALL_DIR) to your SEGGER J-Link directory.",
          };
    }

    const onPath = (process.env.PATH ?? "").split(path.delimiter)
      .some((d) => d && fs.existsSync(path.join(d, exe)));
    return onPath
      ? { ok: true, detail: `${exe} found on PATH` }
      : {
          ok: false,
          detail: "The SEGGER J-Link software is not installed, or not where this server looked.",
          suggestedAction:
            "Install the J-Link Software and Documentation Pack from " +
            "https://www.segger.com/downloads/jlink/ — it provides JLinkExe and JLinkGDBServer, which " +
            "this server drives. If it is already installed somewhere unusual, set JLINK_INSTALL_DIR " +
            "(or jlinkMcp.jlink.installDir) to that directory.",
        };
  }

  /**
   * Every device name this J-Link installation accepts.
   *
   * `set_device` takes an exact string and the tool description offers two
   * examples, which leaves a caller guessing at part numbers for any chip that
   * is not one of them — and a wrong guess fails in a way that looks like
   * broken hardware. J-Link knows the answer: ExpDevList dumps the DLL's
   * internal list, 9800-odd parts across 75 manufacturers.
   *
   * The list is compiled into the DLL, so it is fixed for an installation and
   * fetched once. It also does not need the probe — measured with none
   * attached, the connect failed and the file was still written — but the
   * spawn is serialised anyway, because a J-Link serves one client at a time
   * and evicting a live GDB server to read a static list would be a poor
   * trade.
   */
  async listSupportedDevices(): Promise<SupportedDevice[]> {
    if (this.deviceCatalog) return this.deviceCatalog;

    // Measured at 23 seconds on a laptop: JLinkExe connects to the probe
    // before it will export anything, and then writes 14,000-odd devices.
    // That is long enough that a caller may reasonably decide the tool is
    // broken and go back to guessing part numbers — which is the exact
    // behaviour this tool exists to replace.
    //
    // The list is compiled into the DLL, so it is fixed for an installation.
    // Cache it on disk, keyed by the JLinkExe binary's path, size and mtime,
    // so a J-Link upgrade invalidates it and nothing else does.
    const cached = this.readCachedCatalog();
    if (cached) {
      this.deviceCatalog = cached;
      return cached;
    }

    // mktemp, never a fixed path: parallel runs on a shared machine otherwise
    // overwrite each other's output and read back somebody else's list.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jlink-devlist-"));
    const file = path.join(dir, "devices.txt");
    try {
      await this.acquireLock(() => this.execRaw([`ExpDevList ${file}`], undefined, { autoconnect: false }));
      if (!fs.existsSync(file)) return [];
      this.deviceCatalog = JLinkBackend.parseDeviceList(fs.readFileSync(file, "utf8"));
      this.writeCachedCatalog(this.deviceCatalog);
      return this.deviceCatalog;
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }

  /** Identity of the J-Link install, so an upgrade invalidates the cache. */
  private catalogCachePath(): string | null {
    try {
      const exe = this.jlinkExe;
      const resolved = path.isAbsolute(exe) ? exe : "";
      const st = resolved ? fs.statSync(resolved) : null;
      const key = `${resolved}:${st?.size ?? 0}:${st?.mtimeMs ?? 0}`;
      const hash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
      return path.join(os.tmpdir(), `jlink-mcp-devices-${hash}.json`);
    } catch {
      return null;
    }
  }

  private readCachedCatalog(): SupportedDevice[] | null {
    const p = this.catalogCachePath();
    if (!p) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      // A truncated or empty cache is worse than none — it would answer
      // "no such device" for parts the probe supports.
      return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
    } catch {
      return null;
    }
  }

  private writeCachedCatalog(devices: SupportedDevice[]): void {
    const p = this.catalogCachePath();
    if (!p || devices.length === 0) return;
    try {
      // Write then rename, so a crash mid-write cannot leave a half file that
      // reads back as a short device list.
      const tmp = `${p}.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(devices));
      fs.renameSync(tmp, p);
    } catch { /* a cache that cannot be written is not an error */ }
  }

  /**
   * Parse one ExpDevList line.
   *
   *   "ST", "STM32F407IE", "Cortex-M4", {0x08000000, 0x00080000}, {0x20000000, 0x00020000}
   *   "Nordic Semi", "nRF52840_xxAA", "Cortex-M4", { {0x0, 0x100000}, {0x10001000, 0x1000} }, {0x20000000, 0x00040000}
   *
   * Half the entries carry several flash areas and nest an extra brace level,
   * so rather than match the punctuation, take the address/size numbers in
   * order: the last pair is RAM and everything before it is flash. That holds
   * for both shapes above, and for anything else with the same trailing RAM
   * convention.
   */
  static parseDeviceList(text: string): SupportedDevice[] {
    const out: SupportedDevice[] = [];
    // Split on CRLF as well as LF. J-Link writes Windows line endings on every
    // platform, and JavaScript's `.` does not match \r — it counts as a line
    // terminator — so `(.*)$` failed on every single line and the parse
    // returned nothing at all. Silently: an empty device list is exactly what
    // a J-Link with no list would produce.
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^"([^"]*)",\s*"([^"]*)",\s*"([^"]*)",\s*(.*)$/);
      if (!m) continue; // header, blank lines
      const nums = (m[4].match(/0x[0-9a-fA-F]+/g) ?? []).map((h) => parseInt(h, 16));
      if (nums.length < 2) continue;
      const ramSize = nums[nums.length - 1];
      let flashSize = 0;
      for (let i = 1; i < nums.length - 2; i += 2) flashSize += nums[i];
      out.push({ manufacturer: m[1], name: m[2], core: m[3], flashSize, ramSize });
    }
    return out;
  }

  /**
   * Re-point the probe at the RTT control block after a target reset.
   *
   * A reset does not stop the target logging, but it does stop J-Link
   * collecting. Measured on an nRF52840 across a reset, sampling the control
   * block from both sides:
   *
   *   WrOff (target writes): 582 -> 802
   *   RdOff (host reads):      0 ->   0
   *
   * The firmware was writing and 582 bytes sat unread in the buffer; the
   * probe had simply stopped draining it. Reconnecting the telnet client does
   * not help — that is downstream of the collector, not the collector itself.
   *
   * `SetRTTAddr` is the documented way back in: "In some cases J-Link cannot
   * locate the RTT buffer in known RAM. This command is used to set the exact
   * address manually." Issuing it restarts collection at that address.
   *
   *   https://kb.segger.com/J-Link_Command_Strings
   *
   * Requires knowing the address, which J-Link found for itself and does not
   * report back. Without one, say so rather than leaving a caller believing a
   * silent stream is a quiet target.
   */
  async restartRTT(): Promise<{ ok: boolean; detail: string }> {
    const addr = this.config.rttControlBlockAddress;
    if (addr === undefined) {
      return {
        ok: false,
        detail:
          "RTT collection stops at a target reset and cannot be restarted without the control " +
          "block address, which the probe finds by scanning RAM and does not report back. Set " +
          "JLINK_RTT_ADDR (or jlinkMcp.rtt.controlBlockAddress) to your firmware's _SEGGER_RTT " +
          "symbol to have this recovered automatically.",
      };
    }

    // This has to reach the GDB server, because that is the process that owns
    // the RTT telnet port and does the collecting. Sending it to a JLinkExe of
    // our own configures that process's DLL instance instead — a different
    // collector, on a probe that serves one client at a time, so it also
    // evicts the server it was meant to fix. Measured: the command ran, was
    // acknowledged, and changed nothing, with the control block still showing
    // 490 bytes written and none collected.
    if (!this.useGdb()) {
      return {
        ok: false,
        detail:
          "RTT collection can only be restarted through the GDB server, which owns the RTT port " +
          "— and no GDB client is attached to send it through. Connect one (gdb_connect) first.",
      };
    }

    const cmd = `SetRTTAddr 0x${addr.toString(16)}`;
    const r = await this.runViaGdb(`monitor exec ${cmd}`, 5000);

    return r.success
      ? { ok: true, detail: `RTT collection restarted at 0x${addr.toString(16)}` }
      : { ok: false, detail: `could not restart RTT collection: ${r.error ?? "unknown error"}` };
  }

  // ── Lifecycle ────────────────────────────────────────────────────

  dispose(): void {
    this.processManager.kill(GDB_SERVER_PROCESS);
    this.setState(ProbeState.DISCONNECTED);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
