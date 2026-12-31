/**
 * ProbeBackend is the abstraction layer for debug probes.
 * Each probe type (J-Link, OpenOCD, Black Magic Probe, probe-rs)
 * implements this interface. The MCP server calls only these methods.
 */

import { log } from "../utils/logger";

// ══════════════════════════════════════════════════════════════════════
// State machine
// ══════════════════════════════════════════════════════════════════════

export enum ProbeState {
  DISCONNECTED = "disconnected",
  PROBE_CONNECTED = "probe_connected",
  TARGET_ATTACHED = "target_attached",
  GDB_RUNNING = "gdb_running",
}

/** Structured error codes returned by probe operations */
export enum ProbeErrorCode {
  PROBE_NOT_FOUND = "PROBE_NOT_FOUND",
  TARGET_UNREACHABLE = "TARGET_UNREACHABLE",
  ATTACH_FAILED = "ATTACH_FAILED",
  ATTACH_UNDER_RESET_FAILED = "ATTACH_UNDER_RESET_FAILED",
  STATE_DESYNC = "STATE_DESYNC",
  DEVICE_NOT_CONFIGURED = "DEVICE_NOT_CONFIGURED",
  GDB_SERVER_FAILED = "GDB_SERVER_FAILED",
  RTT_NOT_AVAILABLE = "RTT_NOT_AVAILABLE",
  TIMEOUT = "TIMEOUT",
  PROBE_BUSY = "PROBE_BUSY",
}

export interface CommandResult {
  success: boolean;
  /** Raw output from the probe tool */
  rawOutput: string;
  /** Cleaned output (boilerplate stripped) */
  output: string;
  error?: string;
  /** Structured error code for programmatic handling */
  errorCode?: ProbeErrorCode;
  /** What stage succeeded before failure */
  lastSuccessfulStage?: string;
  /** Suggested recovery action */
  suggestedAction?: string;
}

export interface MemoryDumpLine {
  address: string;
  hex: string;
  ascii: string;
}

export interface GDBServerInfo {
  running: boolean;
  gdbPort: number;
  /** Port for RTT telnet access (J-Link specific, -1 if not supported) */
  rttTelnetPort: number;
  rttControlBlockAddress?: number;
}

/**
 * Cortex-M4 DEMCR (0xE000EDFC) bit definitions (ARMv7-M ARM C1.6.5 / CMSIS core_cm4.h).
 *
 * Ownership boundary for halt-mode SWD/GDB session cleanup:
 * - Bit 0 (VC_CORERESET): armed by J-Link AT32/Cortex-M InitTarget scripts and reset
 *   strategies; owned by this debug session and cleared via read-modify-write so a
 *   subsequent target reset does not halt at Reset_Handler with no debugger attached.
 * - Bits [10:4] (VC_MMERR..VC_HARDERR): not armed by jlink-mcp; preserved unchanged.
 * - Bits [19:16] (MON_EN/MON_PEND/MON_STEP/MON_REQ): DebugMonitor firmware state;
 *   never owned by halt-mode SWD sessions and MUST be preserved unchanged.
 * - Bit 24 (TRCENA): global DWT/ITM enable gating DWT->CYCCNT; MUST be preserved
 *   unchanged (never forced on, never cleared).
 */
export const DEMCR_ADDR = 0xe000edfc;
export const DEMCR_VC_CORERESET_MASK = 0x00000001;
export const DEMCR_FAULT_VC_MASK = 0x000007f0;
export const DEMCR_MON_MASK = 0x000f0000;
export const DEMCR_TRCENA_MASK = 0x01000000;
export const DEMCR_SESSION_OWNED_CLEAR_MASK = DEMCR_VC_CORERESET_MASK;

export interface DemcrDisarmState {
  /** Pre-attach hardware DEMCR cannot be observed before J-Link Connect/InitTarget runs. */
  preAttachRaw: "unknown";
  /** Post-attach DEMCR if explicitly captured prior to cleanup, otherwise "unknown". */
  postAttachObserved: string | "unknown";
  /** DEMCR value read immediately before RMW cleanup, or "unknown" if read failed. */
  beforeCleanup: string | "unknown";
  /** Bitmask of session-owned bits cleared via RMW (0x00000001 = VC_CORERESET). */
  clearMask: string;
  /** Target DEMCR value (beforeCleanup & ~clearMask), or "unknown" if pre-read failed. */
  targetValue: string | "unknown";
  /** Whether a write to DEMCR was actually issued (false if read failed or no owned bits were armed). */
  writePerformed: boolean;
  /** DEMCR value observed after cleanup (post-write readback, or pre-read when write skipped), or "unknown". */
  afterCleanup: string | "unknown";
  /** Whether DEMCR.TRCENA (bit 24) remained identical from beforeCleanup to afterCleanup (null if unverified). */
  trcenaPreserved: boolean | null;
  /** Whether all non-owned bits outside clearMask remained identical (null if unverified). */
  nonOwnedBitsPreserved: boolean | null;
}

export interface DisarmDebugOptions {
  /** Skip internal halt() when the caller has already halted and verified the target. */
  skipHalt?: boolean;
  /** Read back registers after writes and distinguish critical trap bits from read-only bits. */
  verifyReadBack?: boolean;
  /** Use low-overhead word-wide writes + batch word readback and capability checks. */
  fastBatch?: boolean;
  /** Explicit reconnect override for fastBatch paths (defaults to false in fastBatch). */
  allowReconnect?: boolean;
  /** Explicit GDB command throttle override in ms (defaults to 0 in fastBatch). */
  throttleMs?: number;
  /** Optional post-attach DEMCR snapshot captured earlier in the same session, if available. */
  postAttachDemcr?: number;
}

export interface DisarmDebugResult {
  ok: boolean;
  detail: string;
  haltedVerified?: boolean;
  writeFailures?: string[];
  verifyFailures?: string[];
  readOnlyWarnings?: string[];
  demcrState?: DemcrDisarmState;
}

export interface GDBServerStopResult {
  success: boolean;
  attempted: boolean;
  exited: boolean;
  forcedKill: boolean;
  message: string;
}

export interface StartGDBServerOptions {
  /** Maximum launch attempts for this call (must be an integer in [1, 5]). */
  maxAttempts?: number;
  /** Startup readiness timeout per attempt in ms. */
  readyTimeoutMs?: number;
  /** Delay between retry attempts in ms (only when maxAttempts > 1). */
  retryDelayMs?: number;
  /** Grace window to wait for natural process exit after a fatal output line. */
  errorExitGraceMs?: number;
  /** Enable SEGGER `-log` output to a unique file. */
  seggerLog?: boolean;
  /** Directory for SEGGER `-log` files (implies seggerLog=true unless seggerLog=false). */
  logDir?: string;
}

export type GDBServerStartupFailureKind =
  | "invalid_config"
  | "arg_error"
  | "port_in_use"
  | "target_error"
  | "probe_busy"
  | "probe_not_found"
  | "exited_early"
  | "spawn_error"
  | "timeout"
  | "cleanup_failed";

export interface GDBServerAttemptDiagnostics {
  attempt: number;
  pid?: number;
  args: string[];
  seggerLogPath?: string;
  startedAt: string;
  elapsedMs: number;
  status: "ready" | GDBServerStartupFailureKind;
  failureReason?: string;
  exitCode: number | null;
  exitSignal: string | null;
  stdout: string;
  stderr: string;
  milestones: {
    listeningOnPort: boolean;
    connectingToTarget: boolean;
    waitingForGdb: boolean;
  };
  cleanup: {
    attempted: boolean;
    exited: boolean;
    forcedKill: boolean;
    error?: string;
  };
}

export interface GDBServerLaunchDiagnostics {
  exe: string;
  maxAttempts: number;
  seggerLogEnabled: boolean;
  startedAt: string;
  finishedAt?: string;
  outcome: "running" | "ready" | "failed" | "invalid_config";
  failureKind?: GDBServerStartupFailureKind;
  failureReason?: string;
  seggerLogPaths: string[];
  attempts: GDBServerAttemptDiagnostics[];
}

export interface ProbeStatus {
  state: ProbeState;
  probeType: ProbeType;
  deviceConfigured: boolean;
  deviceName: string;
  gdbServer: GDBServerInfo;
  rttConnected: boolean;
}

export type ProbeType = "jlink" | "openocd" | "blackmagic" | "probe-rs";

/**
 * Minimal surface a backend needs to route CPU-control and read commands
 * through a running GDB session instead of spawning its own probe-CLI
 * process. Implemented by `GDBClient`; injected by the MCP server via
 * `ProbeBackend.setGdbBridge()`.
 *
 * Kept intentionally small so backends don't depend on the concrete
 * GDB client class.
 */
export interface GdbBridge {
  isConnected(): boolean;
  isTargetRunning?(): boolean;
  getDisconnectReason?(): string;
  getSessionId?(): number;
  getPid?(): number | null;
  command(
    cmd: string,
    timeout?: number,
    options?: { allowReconnect?: boolean; throttleMs?: number }
  ): Promise<{
    success: boolean;
    output: string;
    error?: string;
    stopReason?: string;
  }>;
  /**
   * Stop a running target without blocking on the synchronous command queue.
   *
   * Uses asynchronous MI (`-exec-interrupt`) when `mi-async` is active before
   * `target remote`, and never uses `proc.kill("SIGINT")` on Windows (where
   * libuv translates SIGINT into TerminateProcess).
   */
  interrupt?(timeout?: number): Promise<{
    success: boolean;
    output: string;
    error?: string;
    stopReason?: string;
  }>;
}

/**
 * Abstract base for all debug probe backends.
 * Implementations only need to override the abstract methods.
 * Shared utilities (register parsing, fault decoding, memory parsing)
 * are provided by the base class.
 */
export abstract class ProbeBackend {
  abstract readonly type: ProbeType;
  abstract readonly displayName: string;

  // ── State machine ────────────────────────────────────────────────

  protected _state: ProbeState = ProbeState.DISCONNECTED;
  private _rttConnected = false;
  private _lock: Promise<void> = Promise.resolve();
  /**
   * Optional GDB session the backend can route commands through. Injected
   * by the MCP server after both objects are constructed. When present
   * and connected, backends should prefer this over spawning a competing
   * probe-CLI process, since the underlying probe can only serve one
   * session at a time.
   */
  protected gdbBridge?: GdbBridge;

  get state(): ProbeState { return this._state; }

  get rttConnected(): boolean { return this._rttConnected; }
  set rttConnected(v: boolean) {
    // RTT can only be connected if the GDB server is running — so ask that,
    // rather than asking whether the state enum currently reads GDB_RUNNING.
    //
    // The two are not the same. `state` is one enum covering both "is the
    // target attached" and "is the server up", and any JLinkExe-routed call
    // runs preflight, which sets TARGET_ATTACHED on success. That is true and
    // says nothing about the server, but it knocked the enum off GDB_RUNNING
    // and this setter then threw the assignment away:
    //
    //   [probe] refusing rttConnected = true: state is target_attached, not gdb_running
    //
    // connectRttToRunningTarget resumes before connecting, and with no GDB
    // client attached that resume goes through JLinkExe — so the refusal
    // landed on the line immediately after, every time. The flag stayed false,
    // every later flash skipped restoring RTT, and the stream was silently
    // gone for the rest of the session.
    if (v && !this.isGDBServerRunning()) {
      log("[probe] refusing rttConnected = true: no GDB server is running to serve RTT");
      this._rttConnected = false;
      return;
    }
    this._rttConnected = v;
  }

  /** Transition state with validation */
  protected setState(newState: ProbeState): void {
    this._state = newState;
    // If we lose target attach, RTT is invalid.
    if (newState === ProbeState.DISCONNECTED || newState === ProbeState.PROBE_CONNECTED) {
      if (this._rttConnected) log(`[probe] clearing rttConnected: state -> ${newState}`);
      this._rttConnected = false;
    }
  }

  getStatus(): ProbeStatus {
    return {
      state: this._state,
      probeType: this.type,
      deviceConfigured: this.isDeviceConfigured(),
      deviceName: this.getDeviceName(),
      gdbServer: this.getGDBServerStatus(),
      rttConnected: this._rttConnected,
    };
  }

  /**
   * Acquire exclusive access to the probe. Prevents concurrent commands
   * from racing the same J-Link session.
   */
  protected async acquireLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this._lock;
    let releaseFn: () => void;
    this._lock = new Promise<void>((resolve) => { releaseFn = resolve; });
    await prev;
    try {
      return await fn();
    } finally {
      releaseFn!();
    }
  }

  /**
   * Preflight check: verify target is reachable by reading DHCSR.
   * Returns null if OK, or an error CommandResult if unreachable.
   * Subclasses can override for probe-specific preflight.
   */
  async preflight(): Promise<CommandResult | null> {
    // Read Debug Halting Control and Status Register
    const result = await this.readMemory(0xE000EDF0, 4);
    if (!result.success) {
      return {
        success: false,
        rawOutput: result.rawOutput,
        output: "Preflight failed: cannot read DHCSR (0xE000EDF0). Target may be unreachable.",
        error: result.error,
        errorCode: ProbeErrorCode.TARGET_UNREACHABLE,
        lastSuccessfulStage: "probe_connected",
        suggestedAction: "Try reset({halt: true}) or use the recovery tool. Check SWD/JTAG wiring.",
      };
    }
    this.setState(ProbeState.TARGET_ATTACHED);
    return null;
  }

  /**
   * Run a command with preflight validation and auto-recovery.
   * Wraps the command in a lock to prevent concurrent access.
   */
  async withPreflight(
    operation: string,
    fn: () => Promise<CommandResult>,
    skipPreflight = false
  ): Promise<CommandResult> {
    return this.acquireLock(async () => {
      if (!skipPreflight && this.isDeviceConfigured()) {
        const check = await this.preflight();
        if (check) {
          // Try recovery once
          const recovered = await this.recover();
          if (!recovered) {
            return {
              ...check,
              lastSuccessfulStage: "recovery_attempted",
              suggestedAction: `Recovery failed. Try: 1) reset with halt, 2) power cycle the target, 3) check SWD wiring. Operation was: ${operation}`,
            };
          }
        }
      }

      const result = await fn();

      // Update state based on result
      if (result.success && this._state === ProbeState.DISCONNECTED) {
        this.setState(ProbeState.TARGET_ATTACHED);
      }
      if (!result.success && result.rawOutput) {
        // Detect common failure patterns and classify
        const raw = result.rawOutput.toLowerCase();
        if (raw.includes("cannot connect") || raw.includes("inittarget() returned error") || raw.includes("could not connect")) {
          result.errorCode = result.errorCode || ProbeErrorCode.TARGET_UNREACHABLE;
          result.suggestedAction = result.suggestedAction || "Target unreachable. Try: reset with halt, reduce SWD speed, or power cycle.";
          this.setState(ProbeState.PROBE_CONNECTED);
        }
        if (raw.includes("failed to open dll") || raw.includes("no j-link found") || raw.includes("could not find")) {
          result.errorCode = result.errorCode || ProbeErrorCode.PROBE_NOT_FOUND;
          result.suggestedAction = result.suggestedAction || "No probe found. Check USB connection.";
          this.setState(ProbeState.DISCONNECTED);
        }
      }

      return result;
    });
  }

  /**
   * Recovery sequence. Subclasses should override to implement
   * probe-specific recovery (restart server, reconnect under reset, etc.)
   * Returns true if recovery succeeded.
   */
  async recover(): Promise<boolean> {
    return false;
  }

  /** Inject a GDB session for command routing. See {@link GdbBridge}. */
  setGdbBridge(bridge: GdbBridge | undefined): void {
    this.gdbBridge = bridge;
  }

  // ── Device control ───────────────────────────────────────────────

  abstract getDeviceInfo(): Promise<CommandResult>;
  abstract halt(): Promise<CommandResult>;
  abstract resume(): Promise<CommandResult>;
  /**
   * Reset the target, optionally leaving it stopped at the reset vector.
   *
   * `strategy` is a probe-specific reset type. Omitting it — letting the probe
   * choose — is the right default nearly always. A backend that cannot honour
   * an explicit strategy must fail rather than reset by some other means: a
   * caller who names a strategy has a reason, and quietly substituting another
   * is how a reset comes back "successful" having done something else.
   */
  abstract reset(halt?: boolean, strategy?: number): Promise<CommandResult>;
  abstract step(): Promise<CommandResult>;

  // ── Memory ───────────────────────────────────────────────────────

  abstract readMemory(address: number, length: number): Promise<CommandResult>;
  abstract writeMemory(address: number, value: number): Promise<CommandResult>;

  // ── Registers ────────────────────────────────────────────────────

  abstract readAllRegisters(): Promise<CommandResult>;
  abstract readRegister(name: string): Promise<CommandResult>;

  // ── Flash ────────────────────────────────────────────────────────

  abstract flash(filePath: string, baseAddress?: number): Promise<CommandResult>;
  abstract erase(): Promise<CommandResult>;

  // ── Breakpoints ──────────────────────────────────────────────────

  abstract setBreakpoint(address: number): Promise<CommandResult>;
  abstract clearBreakpoints(): Promise<CommandResult>;

  // ── GDB Server ───────────────────────────────────────────────────

  abstract startGDBServer(options?: StartGDBServerOptions): Promise<{ success: boolean; message: string }>;
  abstract stopGDBServer(): { success: boolean; message: string };
  /**
   * Stop the GDB server and await OS termination confirmation when supported.
   * Backends managing child processes should override this so callers do not
   * declare probe release before the child exits.
   */
  async stopGDBServerAndWait(_timeoutMs?: number): Promise<GDBServerStopResult> {
    const wasRunning = this.isGDBServerRunning();
    const r = this.stopGDBServer();
    return {
      success: r.success,
      attempted: wasRunning,
      exited: true,
      forcedKill: false,
      message: r.message,
    };
  }

  /**
   * Resume the target without blocking an attached GDB client stdin loop.
   * J-Link implements this via `monitor go` when GDB is connected.
   */
  async resumeNonBlocking(): Promise<CommandResult> {
    return {
      success: false,
      rawOutput: "",
      output: "",
      error: `${this.displayName} does not support non-blocking monitor resume`,
    };
  }

  /**
   * Option-aware non-blocking resume helper. Defaults to resumeNonBlocking().
   */
  async resumeNonBlockingWithOptions(
    _options?: { allowReconnect?: boolean; throttleMs?: number; timeoutMs?: number }
  ): Promise<CommandResult> {
    return this.resumeNonBlocking();
  }

  /**
   * Option-aware halt helper. Defaults to halt().
   */
  async haltWithOptions(
    _options?: { allowReconnect?: boolean; throttleMs?: number; timeoutMs?: number }
  ): Promise<CommandResult> {
    return this.halt();
  }

  /**
   * Option-aware clearBreakpoints helper. Defaults to clearBreakpoints().
   */
  async clearBreakpointsWithOptions(
    _options?: { allowReconnect?: boolean; throttleMs?: number; timeoutMs?: number }
  ): Promise<CommandResult> {
    return this.clearBreakpoints();
  }

  /**
   * Probe whether the CPU core is halted without mutating run state.
   * Returns `undefined` when observability is unavailable.
   */
  async verifyHalted(): Promise<boolean | undefined> {
    return undefined;
  }

  /**
   * Low-overhead option-aware verifyHalted variant. Defaults to verifyHalted().
   */
  async verifyHaltedWithOptions(
    _options?: { allowReconnect?: boolean; throttleMs?: number }
  ): Promise<boolean | undefined> {
    return this.verifyHalted();
  }

  /**
   * Write a 32-bit word with explicit GDB command options when supported.
   * Defaults to writeMemory().
   */
  async writeMemoryWithOptions(
    address: number,
    value: number,
    _options?: { allowReconnect?: boolean; throttleMs?: number }
  ): Promise<CommandResult> {
    return this.writeMemory(address, value);
  }

  /**
   * Batch 32-bit word read helper returning parsed words in address order.
   * Default implementation falls back to 4-byte readMemory() calls.
   */
  async readWordsWithOptions(
    address: number,
    wordCount: number,
    _options?: { allowReconnect?: boolean; throttleMs?: number }
  ): Promise<{ success: boolean; words: number[]; rawOutput: string; error?: string }> {
    const words: number[] = [];
    const outputs: string[] = [];
    for (let i = 0; i < wordCount; i++) {
      const r = await this.readMemory(address + i * 4, 4);
      if (r.rawOutput) outputs.push(r.rawOutput);
      const bytes = r.success
        ? this.parseMemoryDump(r.rawOutput || r.output)
            .map((d) => d.hex)
            .join(" ")
            .split(/\s+/)
            .filter(Boolean)
        : [];
      if (!r.success || bytes.length < 4) {
        return {
          success: false,
          words,
          rawOutput: outputs.join("\n"),
          error: r.error || `Failed to read 32-bit word at 0x${(address + i * 4).toString(16)}`,
        };
      }
      words.push(parseLittleEndian32(bytes, 0));
    }
    return { success: true, words, rawOutput: outputs.join("\n") };
  }

  abstract isGDBServerRunning(): boolean;
  getLastGDBServerDiagnostics(): GDBServerLaunchDiagnostics | null { return null; }

  /**
   * Is the probe's own software installed and runnable?
   *
   * Checked before anything is spawned, because the failure otherwise is
   * `spawn JLinkExe ENOENT` — which names a binary the reader has never heard
   * of and says nothing about what to install. That is the first thing a new
   * user hits, and it reads like the extension is broken.
   */
  checkInstallation(): { ok: boolean; detail: string; suggestedAction?: string } {
    return { ok: true, detail: `${this.displayName}: no installation check implemented` };
  }
  abstract getGDBServerStatus(): GDBServerInfo;
  abstract getGDBServerOutput(lines?: number): string[];

  // ── Raw commands ─────────────────────────────────────────────────

  abstract executeRaw(commands: string[]): Promise<CommandResult>;

  // ── Device configuration ──────────────────────────────────────────

  /** Whether a target device has been configured */
  abstract isDeviceConfigured(): boolean;

  /** Get the currently configured device name */
  abstract getDeviceName(): string;

  /** Set the target device at runtime (no restart needed) */
  abstract setDevice(device: string): void;

  /** Get configured probe serial number, if any */
  getSerialNumber(): string | undefined { return undefined; }

  /** Return active target/transport/probe settings for validation and reporting. */
  getConnectionConfig(): {
    device: string;
    interface?: string;
    speedKHz?: number;
    serialNumber?: string;
    gdbPort: number;
  } {
    return {
      device: this.getDeviceName(),
      serialNumber: this.getSerialNumber(),
      gdbPort: this.getGDBServerStatus().gdbPort,
    };
  }

  /** Set probe serial number at runtime (for multi-probe setups) */
  setSerialNumber(_serialNumber: string | undefined): void { /* unsupported by default */ }

  /** List connected probes / scan for devices. Returns human-readable text. */
  abstract listDevices(): Promise<CommandResult>;

  // ── RTT support (optional - not all probes support this) ─────────

  /** Whether this probe supports RTT */
  supportsRTT(): boolean { return false; }

  /**
   * The RTT control block address, when one was supplied.
   *
   * Undefined means the probe is finding it by scanning RAM — which works
   * until a reset, and cannot be redone afterwards because the probe does not
   * report back what it found.
   */
  getRttControlBlockAddress(): number | undefined { return undefined; }

  /**
   * Is the core executing? Undefined when the backend cannot tell.
   *
   * Distinguishing "not running" from "cannot tell" matters: a tool that
   * treats the second as the first will happily explain a silence it has no
   * evidence for.
   */
  async isTargetRunning(): Promise<boolean | undefined> { return undefined; }

  /** Set the RTT control block address at runtime. Not every probe has one. */
  setRttControlBlockAddress(_address: number): void { /* unsupported by default */ }

  /**
   * Restart host-side RTT collection after a target reset.
   *
   * A reset does not stop the target writing to its RTT buffer, but on J-Link
   * it does stop the probe draining it — so every later read reports nothing,
   * which is indistinguishable from a quiet target. Backends that can recover
   * from that override this; the rest say plainly that they cannot, because
   * an unrecoverable stream reported as empty is the more expensive answer.
   */
  async restartRTT(): Promise<{ ok: boolean; detail: string }> {
    return { ok: false, detail: `${this.displayName} cannot restart RTT collection` };
  }

  /** RTT telnet port when GDB server is running (-1 if not supported) */
  getRTTPort(): number { return -1; }

  // ── Lifecycle ────────────────────────────────────────────────────

  abstract dispose(): void;

  // ══════════════════════════════════════════════════════════════════
  // SHARED UTILITIES (used by all backends)
  // ══════════════════════════════════════════════════════════════════

  /**
   * Parse register dump text into structured key-value pairs.
   *
   * Handles two wire formats:
   *  - J-Link Commander `regs`: `NAME = VALUE`, several per line.
   *  - GDB `info registers` / `info all-registers`: whitespace columns,
   *    `name  0xhex  decimal`, one per line, lowercase names.
   *
   * Both normalize to uppercase names and `0x`-prefixed, 8-digit
   * zero-padded values, so downstream consumers (`formatRegistersCompact`,
   * `diagnose_crash`'s `!== "0x00000000"` checks) behave identically
   * regardless of which channel served the read.
   */
  parseRegisters(raw: string): Record<string, string> | null {
    const regs: Record<string, string> = {};

    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      // "R0 = 20060050, R1 = 00000000, ..."
      // "PC = 0000BF54, CycleCnt = 0000855D"
      // "SP(R13)= 20062880"
      const simple = /(\w[\w()]*)\s*=\s*([0-9A-Fa-f]{2,8})/g;
      let match;
      let matchedSimple = false;
      while ((match = simple.exec(trimmed)) !== null) {
        matchedSimple = true;
        let name = match[1];
        const value = match[2];
        // Normalize SP(R13) → SP
        const parenMatch = name.match(/^(\w+)\(\w+\)$/);
        if (parenMatch) name = parenMatch[1];
        regs[name] = `0x${value.padStart(8, "0")}`;
      }

      // GDB columns: "r0    0x20060050    537130576"
      //              "pc    0xbf54        0xbf54 <main+20>"
      // Only considered when the `=` form didn't match, so J-Link output
      // can never fall through into this branch.
      if (!matchedSimple) {
        const gdbMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9_]*)\s+0x([0-9a-fA-F]+)(?:\s|$)/);
        if (gdbMatch) {
          regs[gdbMatch[1].toUpperCase()] = `0x${gdbMatch[2].toUpperCase().padStart(8, "0")}`;
        }
      }

      // "XPSR = 41000000: APSR = nZcvq, ..."
      const xpsrMatch = trimmed.match(/APSR\s*=\s*(\w+)/);
      if (xpsrMatch) regs["APSR"] = xpsrMatch[1];
    }

    // GDB reports the combined XPSR but not the IPSR field that
    // `diagnose_crash` uses to detect "we're inside an exception handler".
    // Derive it from XPSR bits [8:0], formatted the same 3-digit way
    // J-Link prints it so the existing comparisons keep working.
    if (regs["XPSR"] && !regs["IPSR"]) {
      const xpsr = parseInt(regs["XPSR"], 16);
      if (!isNaN(xpsr)) regs["IPSR"] = `0x${(xpsr & 0x1ff).toString(16).toUpperCase().padStart(3, "0")}`;
    }

    return Object.keys(regs).length > 0 ? regs : null;
  }

  /** Format registers as a compact, LLM-friendly summary */
  formatRegistersCompact(regs: Record<string, string>): string {
    const core = ["PC", "SP", "LR", "R0", "R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10", "R11", "R12"];
    const status = ["XPSR", "CONTROL", "PRIMASK", "BASEPRI", "FAULTMASK"];
    const stack = ["MSP", "PSP", "MSPLIM", "PSPLIM"];

    const lines: string[] = [];
    const coreVals = core.filter((r) => regs[r]).map((r) => `${r}=${regs[r]}`);
    if (coreVals.length > 0) lines.push("Core: " + coreVals.join(" "));

    const statusVals = status.filter((r) => regs[r]).map((r) => `${r}=${regs[r]}`);
    if (statusVals.length > 0) lines.push("Status: " + statusVals.join(" "));

    const stackVals = stack.filter((r) => regs[r]).map((r) => `${r}=${regs[r]}`);
    if (stackVals.length > 0) lines.push("Stack: " + stackVals.join(" "));

    const fpNonZero = Object.entries(regs)
      .filter(([k, v]) => k.startsWith("FPS") && v !== "0x00000000")
      .map(([k, v]) => `${k}=${v}`);
    if (fpNonZero.length > 0) lines.push("FP (non-zero): " + fpNonZero.join(" "));

    return lines.join("\n");
  }

  /**
   * Parse hex dump lines from probe output.
   *
   * The hex column is matched as an explicit run of byte pairs rather than
   * "anything up to two spaces". J-Link separates the two 8-byte halves of a
   * 16-byte line with a *double* space, exactly like the column before the
   * ASCII field:
   *
   *     E000ED28 = 00 00 00 00 00 00 00 00  01 00 00 00 74 28 06 20  ......t(.
   *                └──────── 8 bytes ─────┘└┘└──────── 8 bytes ────┘└┘└ ascii
   *
   * A non-greedy `(.+?)\s{2,}` stops at the first of those separators and
   * silently drops the second half of every line, which left
   * `readFaultRegisters` short of its 16-byte minimum and reporting
   * CFSR/HFSR/MMFAR/BFAR as all-zero — i.e. "no faults detected" on a live
   * crash.
   *
   * Windows adds two more ways to lose the same line. JLinkExe there prints its
   * prompt without a trailing newline, so the first line of a command's output
   * arrives glued to it:
   *
   *     J-Link>58020400 = BF EA AA A9                                       ....
   *
   * and stdout line endings are CRLF, where the trailing \r defeats the `$`
   * anchor because `.` does not match \r in JavaScript. Tolerate the prompt and
   * split on /\r?\n/; neither trait appears on LF checkouts, so behaviour there
   * is unchanged.
   */
  parseMemoryDump(raw: string): MemoryDumpLine[] {
    const results: MemoryDumpLine[] = [];
    const HEX_RUN = String.raw`((?:[0-9A-Fa-f]{2}\s+)*[0-9A-Fa-f]{2})`;
    // J-Link format: "E000ED28 = 00 00 00 00 ...", possibly with the prompt
    // glued to the front on Windows: "J-Link>E000ED28 = 00 00 00 00 ..."
    const jlinkRe = new RegExp(String.raw`^(?:J-Link>)?([0-9A-Fa-f]{8})\s*=\s*${HEX_RUN}(?:\s{2,}(.*))?$`);
    // OpenOCD / GDB format: "0xe000ed28: 00 00 00 00 ..."
    const ocdRe = new RegExp(String.raw`^(0x[0-9a-fA-F]+)\s*:\s*${HEX_RUN}(?:\s{2,}(.*))?$`);

    for (const line of raw.split(/\r?\n/)) {
      const jlinkMatch = line.match(jlinkRe);
      if (jlinkMatch) {
        results.push({ address: `0x${jlinkMatch[1]}`, hex: jlinkMatch[2].trim(), ascii: (jlinkMatch[3] || "").trim() });
        continue;
      }
      const ocdMatch = line.match(ocdRe);
      if (ocdMatch) {
        results.push({ address: ocdMatch[1], hex: ocdMatch[2].trim(), ascii: (ocdMatch[3] || "").trim() });
      }
    }
    return results;
  }

  /**
   * Disarm the Cortex-M debug hardware so the target is left bootable without
   * clobbering firmware-owned trace/counter or DebugMonitor state.
   *
   * Ownership & safety boundaries:
   * - FPB comparators (`FP_COMP0..7`) & `FP_CTRL` and DWT comparator functions
   *   (`DWT_FUNCTION0..3`) are cleared so left-armed hardware breakpoints and
   *   watchpoints do not survive reset and escalate to HardFault once detached.
   *   Note: halt-mode sessions do not currently track pre-attach firmware
   *   ownership of individual FPB/DWT comparator slots.
   * - `DWT_CTRL` (`0xE0001000`) is READ-ONLY here (only to inspect `NUMCOMP` in
   *   `fastBatch` mode). Neither `DWT_CTRL` (`CYCCNTENA`) nor `DWT_CYCCNT`
   *   (`0xE0001004`) is ever written or reset.
   * - `DEMCR` (`0xE000EDFC`) is NEVER unconditionally zeroed and NEVER masked
   *   with `0x000FFFFF`. It is updated via strict read-modify-write clearing
   *   ONLY session-owned `VC_CORERESET` (`bit 0`), preserving `TRCENA` (`bit 24`),
   *   `MON_*` (`bits [19:16]`), fault vector-catch bits (`bits [10:4]`), and all
   *   other bits. Read, write, or readback failures never fall back to zeroing.
   */
  async disarmDebugState(options?: DisarmDebugOptions): Promise<DisarmDebugResult> {
    const fmtHex32 = (v: number) => `0x${(v >>> 0).toString(16).padStart(8, "0")}`;
    const clearMask = DEMCR_SESSION_OWNED_CLEAR_MASK;
    const postAttachObserved: string | "unknown" =
      options?.postAttachDemcr !== undefined ? fmtHex32(options.postAttachDemcr) : "unknown";

    // Halt first unless caller already halted & verified inside a single teardown critical section.
    // Every write below goes through the debug channel, and a synchronous remote refuses
    // commands outright while the target runs.
    const haltedVerified = true;
    if (!options?.skipHalt) {
      const haltRes = await this.halt();
      if (!haltRes.success) {
        return {
          ok: false,
          haltedVerified: false,
          detail: `could not halt core before disarming debug state: ${haltRes.error || haltRes.output || "halt failed"}`,
          demcrState: {
            preAttachRaw: "unknown",
            postAttachObserved,
            beforeCleanup: "unknown",
            clearMask: fmtHex32(clearMask),
            targetValue: "unknown",
            writePerformed: false,
            afterCleanup: "unknown",
            trcenaPreserved: null,
            nonOwnedBitsPreserved: null,
          },
        };
      }
    }

    // FP_COMP0..7. Cortex-M4's FPB has up to six code comparators plus two
    // literal ones, and the register file is contiguous — stopping at six
    // leaves the last two armed. Writing past the implemented set is harmless.
    const fpComparators = Array.from({ length: 8 }, (_, i) => 0xe0002008 + i * 4);

    // DWT_FUNCTION0..3 at 0xE0001028 + 0x10*n. A DWT watchpoint traps exactly
    // like a breakpoint and survives a reset exactly as durably, so clearing
    // only the FPB leaves half the problem in place.
    // Note: DWT_CTRL (0xE0001000) and DWT_CYCCNT (0xE0001004) are NEVER written.
    const dwtFunctions = Array.from({ length: 4 }, (_, i) => 0xe0001028 + i * 0x10);

    // Each entry records `criticalMask` covering writable debug-enable / trap bits
    // so post-write verification ignores architecture read-only capability bits
    // (e.g. FP_CTRL NUM_CODE/NUM_LIT or DWT_FUNCTIONn LNK1ENA) while catching any
    // armed comparator or write rejection. DEMCR is handled separately via RMW.
    const writes: Array<{
      addr: number;
      value: number;
      name: string;
      criticalMask: number;
      expectedMasked: number;
      group: "fpb" | "dwt" | "fp_ctrl";
      slotIndex?: number;
    }> = [
      ...fpComparators.map((addr, i) => ({
        addr,
        value: 0x00000000,
        name: `FP_COMP${i}`,
        criticalMask: 0x00000001, // ENABLE bit
        expectedMasked: 0x00000000,
        group: "fpb" as const,
        slotIndex: i,
      })),
      ...dwtFunctions.map((addr, i) => ({
        addr,
        value: 0x00000000,
        name: `DWT_FUNCTION${i}`,
        criticalMask: 0x0000000f, // FUNCTION[3:0]; upper capability bits (e.g. LNK1ENA=0x200) are RO
        expectedMasked: 0x00000000,
        group: "dwt" as const,
        slotIndex: i,
      })),
      // KEY=1, ENABLE=0. KEY is WO/RAZ and NUM_CODE/NUM_LIT bits are RO.
      {
        addr: 0xe0002000,
        value: 0x00000002,
        name: "FP_CTRL",
        criticalMask: 0x00000001, // ENABLE bit
        expectedMasked: 0x00000000,
        group: "fp_ctrl" as const,
      },
    ];

    const fastBatch = options?.fastBatch === true;
    const cmdOpts = {
      allowReconnect: options?.allowReconnect ?? false,
      throttleMs: options?.throttleMs ?? (fastBatch ? 0 : undefined),
    };

    const writeFailures: string[] = [];
    const verifyFailures: string[] = [];
    const readOnlyWarnings: string[] = [];

    // Helper to read a single 32-bit word via the active channel without side effects.
    const readSingleWord = async (addr: number): Promise<number | null> => {
      try {
        if (fastBatch) {
          const r = await this.readWordsWithOptions(addr, 1, cmdOpts);
          if (!r.success || r.words.length < 1) return null;
          return r.words[0] >>> 0;
        }
        const rd = await this.readMemory(addr, 4);
        if (!rd.success) return null;
        const bytes = this.parseMemoryDump(rd.rawOutput)
          .map((d) => d.hex)
          .join(" ")
          .split(/\s+/)
          .filter(Boolean);
        if (bytes.length < 4) return null;
        return parseLittleEndian32(bytes, 0) >>> 0;
      } catch {
        return null;
      }
    };

    // In fastBatch mode, probe FPB/DWT implemented comparator counts (read-only) BEFORE
    // clearing comparators so unimplemented slots (e.g. FP_COMP6..7 on <=6-comp cores
    // or DWT_FUNCTION2..3 on 2-comp cores) do not cause false write/verify failures.
    let implementedFpbCount: number | null = null;
    let implementedDwtCount: number | null = null;
    if (fastBatch) {
      const fpCapRes = await this.readWordsWithOptions(0xe0002000, 1, cmdOpts).catch(() => null);
      if (fpCapRes?.success && fpCapRes.words.length === 1) {
        const fpCtrlWord = fpCapRes.words[0];
        const numCode = ((fpCtrlWord >>> 4) & 0x0f) | (((fpCtrlWord >>> 12) & 0x07) << 4);
        const numLit = (fpCtrlWord >>> 8) & 0x0f;
        const total = numCode + numLit;
        if (total > 0 && total < 8) {
          implementedFpbCount = total;
          readOnlyWarnings.push(`FPB capability reports ${total} comparator(s) (${numCode} code, ${numLit} lit)`);
        }
      }
      const dwtCapRes = await this.readWordsWithOptions(0xe0001000, 1, cmdOpts).catch(() => null);
      if (dwtCapRes?.success && dwtCapRes.words.length === 1) {
        const numComp = (dwtCapRes.words[0] >>> 28) & 0x0f;
        if (numComp > 0 && numComp < 4) {
          implementedDwtCount = numComp;
          readOnlyWarnings.push(`DWT capability reports ${numComp} comparator(s)`);
        }
      }
    }

    const activeWrites = writes.filter((entry) => {
      if (entry.group === "fpb" && implementedFpbCount !== null && entry.slotIndex! >= implementedFpbCount) {
        readOnlyWarnings.push(`${entry.name} skipped (beyond FPB implemented count ${implementedFpbCount})`);
        return false;
      }
      if (entry.group === "dwt" && implementedDwtCount !== null && entry.slotIndex! >= implementedDwtCount) {
        readOnlyWarnings.push(`${entry.name} skipped (beyond DWT implemented count ${implementedDwtCount})`);
        return false;
      }
      return true;
    });

    const wroteRegs: typeof writes = [];
    for (const entry of activeWrites) {
      try {
        const r = fastBatch
          ? await this.writeMemoryWithOptions(entry.addr, entry.value, cmdOpts)
          : await this.writeMemory(entry.addr, entry.value);
        if (!r.success) {
          writeFailures.push(entry.name);
        } else {
          wroteRegs.push(entry);
        }
      } catch {
        writeFailures.push(entry.name);
      }
    }

    // Safe DEMCR read-modify-write: clear ONLY session-owned VC_CORERESET (bit 0).
    // Preserve TRCENA (bit 24), DebugMonitor bits [19:16], fault VC bits [10:4], and
    // all other non-owned bits. On read/write failure, NEVER fall back to writing 0.
    const demcrState: DemcrDisarmState = {
      preAttachRaw: "unknown",
      postAttachObserved,
      beforeCleanup: "unknown",
      clearMask: fmtHex32(clearMask),
      targetValue: "unknown",
      writePerformed: false,
      afterCleanup: "unknown",
      trcenaPreserved: null,
      nonOwnedBitsPreserved: null,
    };

    const demcrBefore = await readSingleWord(DEMCR_ADDR);
    let demcrTarget: number | null = null;
    let demcrWriteFailed = false;

    if (demcrBefore === null) {
      writeFailures.push("DEMCR (read failed; refused unsafe zero write)");
    } else {
      demcrState.beforeCleanup = fmtHex32(demcrBefore);
      demcrTarget = (demcrBefore & ~clearMask) >>> 0;
      demcrState.targetValue = fmtHex32(demcrTarget);

      if (demcrTarget !== demcrBefore) {
        try {
          const r = fastBatch
            ? await this.writeMemoryWithOptions(DEMCR_ADDR, demcrTarget, cmdOpts)
            : await this.writeMemory(DEMCR_ADDR, demcrTarget);
          if (!r.success) {
            demcrWriteFailed = true;
            writeFailures.push("DEMCR");
          } else {
            demcrState.writePerformed = true;
          }
        } catch {
          demcrWriteFailed = true;
          writeFailures.push("DEMCR");
        }
      } else {
        // No session-owned capture bits are armed; preserve DEMCR without an unnecessary write.
        demcrState.afterCleanup = fmtHex32(demcrBefore);
        demcrState.trcenaPreserved = true;
        demcrState.nonOwnedBitsPreserved = true;
      }
    }

    const checkWord = (entry: typeof writes[number], actual: number) => {
      if (((actual & entry.criticalMask) >>> 0) !== entry.expectedMasked) {
        verifyFailures.push(
          `${entry.name}=0x${actual.toString(16).padStart(8, "0")} (armed bits still set)`
        );
      } else {
        const residual = (actual & ~entry.criticalMask) >>> 0;
        if (residual !== 0) {
          readOnlyWarnings.push(
            `${entry.name}=0x${actual.toString(16).padStart(8, "0")} (read-only/reserved bits preserved; enable bits cleared)`
          );
        }
      }
    };

    if (options?.verifyReadBack) {
      if (fastBatch) {
        const fpbEntries = wroteRegs
          .filter((e) => e.group === "fpb")
          .sort((a, b) => a.slotIndex! - b.slotIndex!);
        const otherEntries = wroteRegs.filter((e) => e.group !== "fpb");

        if (fpbEntries.length > 0) {
          const contiguous = fpbEntries.every((e, idx) => e.slotIndex === idx);
          if (contiguous) {
            const batch = await this.readWordsWithOptions(0xe0002008, fpbEntries.length, cmdOpts).catch((err) => ({
              success: false,
              words: [] as number[],
              rawOutput: "",
              error: err instanceof Error ? err.message : String(err),
            }));
            if (!batch.success || batch.words.length < fpbEntries.length) {
              for (const entry of fpbEntries) {
                verifyFailures.push(`${entry.name} (batch readback failed)`);
              }
            } else {
              fpbEntries.forEach((entry, idx) => checkWord(entry, batch.words[idx]));
            }
          } else {
            for (const entry of fpbEntries) {
              const single = await this.readWordsWithOptions(entry.addr, 1, cmdOpts).catch(() => null);
              if (!single?.success || single.words.length < 1) {
                verifyFailures.push(`${entry.name} (readback failed)`);
              } else {
                checkWord(entry, single.words[0]);
              }
            }
          }
        }

        for (const entry of otherEntries) {
          try {
            const single = await this.readWordsWithOptions(entry.addr, 1, cmdOpts);
            if (!single.success || single.words.length < 1) {
              verifyFailures.push(`${entry.name} (readback failed)`);
              continue;
            }
            checkWord(entry, single.words[0]);
          } catch {
            verifyFailures.push(`${entry.name} (readback error)`);
          }
        }
      } else {
        for (const entry of wroteRegs) {
          try {
            const rd = await this.readMemory(entry.addr, 4);
            if (!rd.success) {
              verifyFailures.push(`${entry.name} (readback failed)`);
              continue;
            }
            const bytes = this.parseMemoryDump(rd.rawOutput)
              .map((d) => d.hex)
              .join(" ")
              .split(/\s+/)
              .filter(Boolean);
            if (bytes.length < 4) {
              verifyFailures.push(`${entry.name} (readback unparseable)`);
              continue;
            }
            const actual = parseLittleEndian32(bytes, 0);
            checkWord(entry, actual);
          } catch {
            verifyFailures.push(`${entry.name} (readback error)`);
          }
        }
      }

      // Verify DEMCR RMW post-write state (never requires full DEMCR === 0).
      if (demcrBefore !== null && demcrTarget !== null && !demcrWriteFailed && demcrState.writePerformed) {
        const demcrAfter = await readSingleWord(DEMCR_ADDR);
        if (demcrAfter === null) {
          verifyFailures.push("DEMCR (readback failed)");
        } else {
          demcrState.afterCleanup = fmtHex32(demcrAfter);
          const ownedCleared = ((demcrAfter & clearMask) >>> 0) === 0;
          const expectedPreserved = (demcrBefore & ~clearMask) >>> 0;
          const actualPreserved = (demcrAfter & ~clearMask) >>> 0;
          const nonOwnedPreserved = actualPreserved === expectedPreserved;
          const trcenaPreserved =
            ((demcrAfter & DEMCR_TRCENA_MASK) >>> 0) === ((demcrBefore & DEMCR_TRCENA_MASK) >>> 0);
          demcrState.trcenaPreserved = trcenaPreserved;
          demcrState.nonOwnedBitsPreserved = nonOwnedPreserved;

          if (!ownedCleared) {
            verifyFailures.push(
              `DEMCR=${fmtHex32(demcrAfter)} (session-owned VC_CORERESET still armed)`
            );
          } else if (!nonOwnedPreserved) {
            verifyFailures.push(
              `DEMCR=${fmtHex32(demcrAfter)} (expected ${fmtHex32(demcrTarget)}; non-owned bits mutated from ${fmtHex32(demcrBefore)})`
            );
          }
        }
      }
    }

    const ok = writeFailures.length === 0 && verifyFailures.length === 0;
    const problems: string[] = [];
    if (writeFailures.length) problems.push(`could not disarm ${writeFailures.join(", ")}`);
    if (verifyFailures.length) problems.push(`verify failed for ${verifyFailures.join(", ")}`);
    const demcrNote =
      demcrBefore !== null && demcrTarget !== null
        ? demcrState.writePerformed
          ? `DEMCR ${demcrState.beforeCleanup}->${demcrState.afterCleanup !== "unknown" ? demcrState.afterCleanup : demcrState.targetValue} (clearMask=${demcrState.clearMask})`
          : `DEMCR=${demcrState.beforeCleanup} unchanged (clearMask=${demcrState.clearMask} already clear)`
        : "";
    const okParts = [
      demcrNote,
      readOnlyWarnings.length > 0 ? `read-only bits preserved: ${readOnlyWarnings.join("; ")}` : "",
    ].filter(Boolean);
    const detail = ok
      ? okParts.length > 0
        ? `debug hardware disarmed (${okParts.join("; ")})`
        : "debug hardware disarmed"
      : problems.join("; ");

    return {
      ok,
      detail,
      haltedVerified,
      demcrState,
      ...(writeFailures.length ? { writeFailures } : {}),
      ...(verifyFailures.length ? { verifyFailures } : {}),
      ...(readOnlyWarnings.length ? { readOnlyWarnings } : {}),
    };
  }

  /** Read fault registers and decode them (ARM Cortex-M specific) */
  async readFaultRegisters(): Promise<{
    result: CommandResult;
    decoded: string;
    raw: { cfsr: number; hfsr: number; dfsr: number; mmfar: number; bfar: number };
  }> {
    const result = await this.readMemory(0xE000ED28, 20);
    const dump = this.parseMemoryDump(result.rawOutput);

    // A read that did not happen is not a report of zeroes. Defaulting to 0
    // here decodes as "No faults detected", which is the most dangerous
    // sentence this tool can produce: it is exactly what a healthy target
    // says, so a failed read is indistinguishable from good news.
    //
    // Seen on hardware twice, by different routes — once when the dump parser
    // dropped half of every line, and once when the target was spinning in
    // its own fault handler, which a synchronous remote treats as "running"
    // and therefore refuses to read.
    if (!result.success || dump.length === 0) {
      return {
        result,
        decoded:
          "Could not read the fault registers — this is NOT a report that the target is healthy.\n" +
          "The target may be running (halt it first: a CPU spinning in a fault handler still counts as running).\n" +
          (result.error ? `Underlying error: ${result.error}` : ""),
        raw: { cfsr: 0, hfsr: 0, dfsr: 0, mmfar: 0, bfar: 0 },
      };
    }

    let cfsr = 0, hfsr = 0, dfsr = 0, mmfar = 0, bfar = 0;
    if (dump.length > 0) {
      const allHex = dump.map((d) => d.hex).join(" ");
      const bytes = allHex.split(/\s+/).filter(Boolean);
      if (bytes.length >= 16) {
        cfsr = parseLittleEndian32(bytes, 0);
        hfsr = parseLittleEndian32(bytes, 4);
        // 0xE000ED30, between HFSR and MMFAR. It names which debug event
        // fired, which is the only way to tell a leftover breakpoint apart
        // from a genuine fault when HFSR reports DEBUGEVT and CFSR is clear.
        dfsr = parseLittleEndian32(bytes, 8);
        mmfar = parseLittleEndian32(bytes, 12);
        bfar = parseLittleEndian32(bytes, 16);
      }
    }

    return {
      result,
      decoded: decodeFaultRegisters(cfsr, hfsr, mmfar, bfar, dfsr),
      raw: { cfsr, hfsr, dfsr, mmfar, bfar },
    };
  }
}

// ══════════════════════════════════════════════════════════════════════
// Shared free functions
// ══════════════════════════════════════════════════════════════════════

export function parseLittleEndian32(bytes: string[], offset: number): number {
  if (offset + 3 >= bytes.length) return 0;
  return (
    (parseInt(bytes[offset], 16)) |
    (parseInt(bytes[offset + 1], 16) << 8) |
    (parseInt(bytes[offset + 2], 16) << 16) |
    (parseInt(bytes[offset + 3], 16) << 24)
  ) >>> 0;
}

export function decodeFaultRegisters(cfsr: number, hfsr: number, mmfar: number, bfar: number, dfsr = 0): string {
  const lines: string[] = [];
  const mmfsr = cfsr & 0xFF;
  const bfsr = (cfsr >> 8) & 0xFF;
  const ufsr = (cfsr >> 16) & 0xFFFF;

  if (cfsr === 0 && hfsr === 0) {
    lines.push("No faults detected (CFSR=0, HFSR=0)");
    return lines.join("\n");
  }

  if (mmfsr) {
    lines.push("## MemManage Fault (MMFSR):");
    if (mmfsr & 0x01) lines.push("  - IACCVIOL: Instruction access violation");
    if (mmfsr & 0x02) lines.push("  - DACCVIOL: Data access violation");
    if (mmfsr & 0x08) lines.push("  - MUNSTKERR: MemManage on unstacking");
    if (mmfsr & 0x10) lines.push("  - MSTKERR: MemManage on stacking");
    if (mmfsr & 0x20) lines.push("  - MLSPERR: MemManage during FP lazy state preservation");
    if (mmfsr & 0x80) lines.push(`  - MMARVALID: Faulting address = 0x${mmfar.toString(16).padStart(8, "0")}`);
  }
  if (bfsr) {
    lines.push("## BusFault (BFSR):");
    if (bfsr & 0x01) lines.push("  - IBUSERR: Instruction bus error");
    if (bfsr & 0x02) lines.push("  - PRECISERR: Precise data bus error");
    if (bfsr & 0x04) lines.push("  - IMPRECISERR: Imprecise data bus error");
    if (bfsr & 0x08) lines.push("  - UNSTKERR: BusFault on unstacking");
    if (bfsr & 0x10) lines.push("  - STKERR: BusFault on stacking");
    if (bfsr & 0x20) lines.push("  - LSPERR: BusFault during FP lazy state preservation");
    if (bfsr & 0x80) lines.push(`  - BFARVALID: Faulting address = 0x${bfar.toString(16).padStart(8, "0")}`);
  }
  if (ufsr) {
    lines.push("## UsageFault (UFSR):");
    if (ufsr & 0x0001) lines.push("  - UNDEFINSTR: Undefined instruction");
    if (ufsr & 0x0002) lines.push("  - INVSTATE: Invalid state (e.g., Thumb bit)");
    if (ufsr & 0x0004) lines.push("  - INVPC: Invalid PC load (bad EXC_RETURN)");
    if (ufsr & 0x0008) lines.push("  - NOCP: No coprocessor");
    if (ufsr & 0x0010) lines.push("  - STKOF: Stack overflow detected");
    if (ufsr & 0x0100) lines.push("  - UNALIGNED: Unaligned memory access");
    if (ufsr & 0x0200) lines.push("  - DIVBYZERO: Division by zero");
  }
  if (hfsr) {
    lines.push("## HardFault (HFSR):");
    if (hfsr & 0x02) lines.push("  - VECTTBL: Vector table read fault");
    if (hfsr & 0x40000000) lines.push("  - FORCED: Forced HardFault (escalated from configurable fault)");
    if (hfsr & 0x80000000) {
      lines.push("  - DEBUGEVT: Debug event triggered HardFault");
      // Decode which debug event. With CFSR clear this is almost always a
      // debug resource left armed by an earlier session rather than a bug in
      // the firmware — the debug block is not cleared by the reset a probe
      // issues, so a stale breakpoint or vector catch keeps firing and, with
      // nothing attached to handle it, escalates to HardFault.
      const causes: string[] = [];
      if (dfsr & 0x01) causes.push("HALTED (step or halt request)");
      if (dfsr & 0x02) causes.push("BKPT (breakpoint — FPB comparator or BKPT instruction)");
      if (dfsr & 0x04) causes.push("DWTTRAP (watchpoint)");
      if (dfsr & 0x08) causes.push("VCATCH (vector catch)");
      if (dfsr & 0x10) causes.push("EXTERNAL (external debug request)");
      if (causes.length) {
        lines.push(`    DFSR=0x${dfsr.toString(16).padStart(8, "0")}: ${causes.join(", ")}`);
        lines.push("    A debug resource is still armed on this target. Clear breakpoints,");
        lines.push("    then reset. Debug state survives the reset a probe issues.");
      }
    }
  }

  return lines.join("\n");
}
