import { ChildProcess, spawn } from "child_process";
import { log, logError, logRaw } from "../utils/logger";

export interface GDBResponse {
  success: boolean;
  output: string;
  /** If the target stopped, why (breakpoint, signal, exit, etc.) */
  stopReason?: string;
  error?: string;
}

export type GDBExitReason =
  | "idle"
  | "connected"
  | "clean_detached_exit"
  | "forced_exit"
  | "unexpected_exit"
  | "remote_lost"
  | "disconnect_failed";

export interface GDBDisconnectOptions {
  /** Whether to issue GDB `detach` before `quit` when connected (default: true). */
  detach?: boolean;
  /** Per-step timeout in ms for detach/quit/process reap (default: 3000). */
  timeoutMs?: number;
}

export interface GDBDisconnectResult {
  success: boolean;
  detached: boolean;
  quitSent: boolean;
  processExited: boolean;
  forcedKill: boolean;
  exitReason: GDBExitReason;
  warnings: string[];
  error?: string;
}

export interface GDBCommandOptions {
  /** Allow auto-reconnect using lastConnectParams when currently disconnected (default: true). */
  allowReconnect?: boolean;
  /** Override inter-command throttle in ms (default: client commandThrottleMs). */
  throttleMs?: number;
}

function isChildExited(proc: ChildProcess): boolean {
  return (
    (proc.exitCode !== null && proc.exitCode !== undefined) ||
    (proc.signalCode !== null && proc.signalCode !== undefined)
  );
}

/**
 * Persistent GDB client that connects to a running GDB server.
 * Maintains a long-lived arm-none-eabi-gdb process and sends commands
 * via stdin, reading responses from stdout.
 *
 * This bridges the gap between GDB's interactive model and MCP's
 * request/response model. Each command blocks until GDB produces
 * a complete response or times out.
 */
export class GDBClient {
  private proc: ChildProcess | null = null;
  private gdbPath: string;
  private connected = false;
  private outputBuffer = "";
  /**
   * The command currently awaiting its MI result record.
   *
   * GDB/MI echoes the token you prefix a command with on that command's
   * result record (`11 info registers` -> `11^error,msg="..."`), which is the
   * only reliable way to tell one command's response from another's. Matching
   * on a bare `(gdb)` prompt or any `^done` does not work: GDB prints a prompt
   * during startup, before a single command has been sent, so the first
   * command resolves against that stale prompt with an empty buffer and every
   * subsequent reply is off by one.
   *
   * Observed on hardware as every GDB-routed tool returning empty output while
   * the server reported itself healthy.
   */
  private pending: {
    token: number;
    resolve: (response: string) => void;
    /** Run commands resolve on `*stopped`, not on `^running`. */
    waitForStop: boolean;
    sawResult: boolean;
    sawStopAfterSend: boolean;
    runEpochAtSend: number;
  } | null = null;
  /**
   * Out-of-band MI `-exec-interrupt` tracker so interrupting a running target
   * never enters `this.queue` and never clobbers an in-flight run command's
   * `this.pending` slot.
   */
  private pendingInterrupt: {
    token: number;
    acked: boolean;
    error?: string;
  } | null = null;
  private interruptInFlight: Promise<GDBResponse> | null = null;
  private tokenCounter = 0;
  private sessionEpoch = 0;
  private runEpoch = 0;
  private lastStopEpoch = 0;
  private miAsyncEnabled = false;
  private disconnecting = false;
  private lineRemainder = "";
  private readonly stateListeners = new Set<() => void>();
  private readonly platform: NodeJS.Platform;
  /**
   * Serializes `command()` calls.
   *
   * There is one `pending` slot and one output buffer, so two commands in
   * flight at once clobber each other: the second overwrites the first's
   * resolver, and the first only ever settles on its own timeout, with
   * whatever happened to be in the buffer. MCP tool calls can genuinely
   * overlap — and the probe backend's own lock does not cover the GDB path,
   * which returns before `withPreflight` is ever reached.
   */
  private queue: Promise<unknown> = Promise.resolve();
  /**
   * True once a run command has started the target and no stop has been seen.
   *
   * While the target runs, GDB is blocked inside its resume loop and does not
   * read stdin at all — the J-Link GDB Server does not support asynchronous
   * remote execution, so `set mi-async on` does not change this. Any command
   * sent in that window is never processed and simply times out.
   *
   * Observed on hardware: after one `continue`, every subsequent command sat
   * for exactly the 10s timeout, and the GDB server logged nothing after
   * "Starting target CPU...".
   */
  private targetRunning = false;

  /**
   * Commands GDB answers from its own symbol table, without touching the
   * target — so they are worth halting for rather than refusing.
   *
   * The running-target guard exists because a synchronous remote stops reading
   * stdin while the target executes — but that is a fact about the *remote*,
   * and these never reach it. Loading an ELF and resolving an address to a
   * source line are host-side operations on debug info that is already in
   * memory.
   *
   * Being turned away was a real cost: `gdb_load` was refused purely because
   * the target happened to be running, which is the normal state of a device
   * nobody has halted yet, and loading symbols is the first thing anyone
   * should do in a session.
   *
   *   [GDB] > (refused, target running) file /.../rtt-fixture.elf
   *
   * An earlier attempt simply let these through, on the reasoning that they
   * never reach the remote. That was wrong, and hardware said so: `file` sat
   * for the full ten-second timeout, twice, and returned nothing.
   *
   *   07:39:18.822  [GDB] > 10 file /.../rtt-fixture.elf
   *   07:39:28.824  <<<RAW gdb file /.../rtt-fixture.elf      (empty)
   *
   * The reason is not that the command needs the target. It is that GDB is
   * sitting in its own resume loop and is not reading stdin at all, so it
   * makes no difference what the command would have done. Nothing gets
   * through while the target runs — which is what the guard said in the first
   * place. So halt, run it, and put the target back.
   *
   * Deliberately a narrow list. `print` and `x` look host-side and are not —
   * they read target memory — so they are still refused outright.
   */
  private static isHostSide(cmd: string): boolean {
    return /^\s*(file|symbol-file|add-symbol-file|directory|list|info\s+(line|source|sources|functions|variables|scope|address|symbol|sharedlibrary))\b/i
      .test(cmd);
  }

  /**
   * Halt the target so a host-side command can be answered, and remember to
   * put it back.
   *
   * Returns true when the caller may proceed. Only ever interrupts for the
   * narrow set above, and only resumes what it stopped itself — a target the
   * caller halted deliberately stays halted.
   */
  private async pauseFor(cmd: string): Promise<boolean> {
    if (!GDBClient.isHostSide(cmd)) return false;

    const stopped = await this.interrupt(5000);
    if (!stopped.success) {
      log(`[GDB] could not halt to run \`${cmd}\`: ${stopped.error ?? "interrupt failed"}`);
      return false;
    }
    log(`[GDB] halted the target to answer \`${cmd}\`; will resume after`);
    this.resumeAfterHostCommand = true;
    return true;
  }

  /** Set when pauseFor() stopped the target and owes it a resume. */
  private resumeAfterHostCommand = false;
  private stopEvent: string | null = null;
  private history: string[] = [];
  private maxHistory = 200;
  /** Saved connection params for auto-reconnect */
  private lastConnectParams: { host: string; port: number; elfFile?: string } | null = null;
  /** Minimum delay between commands to avoid overwhelming slow adapters */
  private lastCommandTime = 0;
  private commandThrottleMs = 50;
  private disconnectReason: GDBExitReason = "idle";
  private intentionalDisconnect = false;
  private readonly spawnFn: typeof spawn;

  constructor(
    gdbPath: string = "arm-none-eabi-gdb",
    spawnFn: typeof spawn = spawn,
    platform: NodeJS.Platform = process.platform
  ) {
    this.gdbPath = gdbPath;
    this.spawnFn = spawnFn;
    this.platform = platform;
  }

  private notifyStateListeners(): void {
    for (const listener of [...this.stateListeners]) {
      try {
        listener();
      } catch {
        /* ignore listener errors */
      }
    }
  }

  private clearSessionTransportState(): void {
    this.lineRemainder = "";
    this.pendingInterrupt = null;
    this.miAsyncEnabled = false;
  }

  /**
   * Patterns in GDB output that indicate the remote target has gone away
   * even though the child GDB process is still alive. When we see one of
   * these in a command response, we invalidate `connected` so the next
   * call takes the auto-reconnect path.
   *
   * Keep these narrow — a fuzzy match here causes false positives on
   * informational output and produces spurious reconnects.
   */
  private static readonly REMOTE_LOSS_PATTERNS: RegExp[] = [
    /Remote connection closed/i,
    /Remote (failure|communication) reply/i,
    /Remote communication error/i,
    /Remote replied unexpectedly/i,
    /Exception condition detected on fd \d+/i,
    /monitor command not supported by this target/i,
    /program has no registers now/i,
    /No target selected/i,
    // Deliberately NOT matching "Cannot execute this command while the target
    // is running." That is GDB disagreeing with us about the target's state,
    // not the link being gone — treating it as remote-loss tore down a
    // perfectly healthy session and reconnected for no reason.
    /Cannot execute this command without a live selected thread/i,
  ];

  /**
   * True when GDB has been spawned and reached `(gdb)` prompt (`preWarm`),
   * but has not attached to a remote target yet.
   */
  isPreWarmed(): boolean {
    return !!this.proc && !this.connected && !isChildExited(this.proc);
  }

  /**
   * Pre-launch `arm-none-eabi-gdb --interpreter=mi2` and wait for its initial
   * `(gdb)` prompt without connecting to any GDB server or touching hardware.
   */
  async preWarm(elfFile?: string): Promise<GDBResponse> {
    if (this.connected && this.proc) {
      return { success: true, output: "GDB already connected" };
    }
    if (this.proc) {
      await this.discardPreWarmed({ timeoutMs: 1000, sendQuit: !this.connected });
    }

    const args = ["--interpreter=mi2", "--quiet", "--nx"];
    if (elfFile) args.push(elfFile);

    log(`[GDB] Starting: ${this.gdbPath} ${args.join(" ")}`);
    this.intentionalDisconnect = false;
    this.disconnecting = false;
    this.disconnectReason = "idle";
    this.sessionEpoch++;
    this.runEpoch = 0;
    this.lastStopEpoch = 0;
    this.clearSessionTransportState();

    return new Promise((resolve) => {
      let settled = false;
      let readyTimer: NodeJS.Timeout | null = null;
      const settle = (res: GDBResponse) => {
        if (settled) return;
        settled = true;
        if (readyTimer) clearTimeout(readyTimer);
        resolve(res);
      };

      const proc = this.spawnFn(this.gdbPath, args, {
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.proc = proc;

      this.outputBuffer = "";
      this.stopEvent = null;
      this.targetRunning = false;
      this.resumeAfterHostCommand = false;

      proc.stdout?.on("data", (data: Buffer) => {
        if (this.proc !== proc) return;
        this.handleOutput(data.toString());
        if (!settled && this.outputBuffer.includes("(gdb)")) {
          this.outputBuffer = "";
          settle({ success: true, output: "GDB pre-warmed" });
        }
      });

      proc.stderr?.on("data", (data: Buffer) => {
        if (this.proc !== proc) return;
        const text = data.toString();
        log(`[GDB stderr] ${text.trim()}`);
      });

      proc.on("error", (err) => {
        logError("GDB process error", err);
        if (this.proc === proc) {
          this.connected = false;
          this.proc = null;
          this.targetRunning = false;
          this.lastConnectParams = null;
          this.clearSessionTransportState();
          if (!this.intentionalDisconnect && this.disconnectReason === "connected") {
            this.disconnectReason = "unexpected_exit";
          }
          this.settlePending();
          this.notifyStateListeners();
        }
        settle({ success: false, output: "", error: `Failed to start GDB: ${err.message}. Is ${this.gdbPath} installed?` });
      });

      proc.on("exit", (code) => {
        log(`[GDB] Process exited with code ${code}`);
        if (this.proc === proc) {
          this.connected = false;
          this.proc = null;
          this.targetRunning = false;
          this.lastConnectParams = null;
          this.clearSessionTransportState();
          if (!this.intentionalDisconnect && this.disconnectReason === "connected") {
            this.disconnectReason = "unexpected_exit";
          }
          this.settlePending();
          this.notifyStateListeners();
        }
        if (!settled) {
          settle({
            success: false,
            output: this.outputBuffer,
            error: `GDB exited before startup prompt (code ${code ?? "null"})`,
          });
        }
      });

      if (this.outputBuffer.includes("(gdb)")) {
        this.outputBuffer = "";
        settle({ success: true, output: "GDB pre-warmed" });
        return;
      }

      readyTimer = setTimeout(() => {
        if (!settled && this.proc === proc) {
          settle({
            success: false,
            output: this.outputBuffer,
            error: `GDB did not start within timeout. Output: ${this.outputBuffer.slice(0, 200)}`,
          });
        }
      }, 8000);
      if (typeof readyTimer.unref === "function") readyTimer.unref();
    });
  }

  /**
   * Attach an already pre-warmed GDB process to a running GDB server.
   * Enables `set mi-async on` BEFORE `target remote` so GNU GDB keeps stdin
   * responsive for `-exec-interrupt` during remote execution (critical on
   * Windows where `ChildProcess.kill("SIGINT")` terminates GDB).
   */
  async attachRemote(
    host: string = "localhost",
    port: number = 2331,
    elfFile?: string,
    timeoutMs: number = 15000
  ): Promise<GDBResponse> {
    const proc = this.proc;
    if (!proc || isChildExited(proc)) {
      return { success: false, output: "", error: "GDB process is not running; preWarm/connect required" };
    }
    if (this.connected) {
      return { success: true, output: "GDB already connected" };
    }

    // Must enable mi-async BEFORE `target remote` — enabling it after attach
    // leaves remote execution synchronous on Windows arm-none-eabi-gdb.
    this.outputBuffer = "";
    const miAsyncResult = await this.sendCommand("set mi-async on", Math.min(timeoutMs, 5000)).catch(() => "");
    if (this.proc !== proc || isChildExited(proc)) {
      return {
        success: false,
        output: this.cleanMI(miAsyncResult),
        error: "GDB process exited while enabling mi-async",
      };
    }
    this.miAsyncEnabled = !miAsyncResult.includes("^error") && /\^done\b/.test(miAsyncResult);
    if (!this.miAsyncEnabled) {
      log(`[GDB] Warning: 'set mi-async on' did not confirm ^done (${this.cleanMI(miAsyncResult) || "empty"}); async interrupt will be unavailable`);
    }

    this.outputBuffer = "";
    const connectResult = await this.sendCommand(`target remote ${host}:${port}`, timeoutMs);
    if (this.proc !== proc || isChildExited(proc)) {
      return {
        success: false,
        output: this.cleanMI(connectResult),
        error: "GDB process exited while attaching to GDB server",
      };
    }

    if (
      !connectResult.includes("^error") &&
      (connectResult.includes("Remote debugging") || connectResult.includes("connected") || connectResult.includes("stopped"))
    ) {
      this.connected = true;
      this.disconnectReason = "connected";
      this.lastConnectParams = { host, port, elfFile };
      this.targetRunning = false;
      this.stopEvent = null;
      return {
        success: true,
        output: `Connected to GDB server at ${host}:${port}\n${this.cleanMI(connectResult)}`,
      };
    }

    return {
      success: false,
      output: this.cleanMI(connectResult),
      error: "Failed to connect to GDB server",
    };
  }

  /**
   * Terminate and reap a pre-warmed (unattached or half-attached) GDB process.
   * Set `sendQuit: false` whenever `target remote` was attempted to avoid `$vKill`/`$k`.
   */
  async discardPreWarmed(options?: { timeoutMs?: number; sendQuit?: boolean }): Promise<{
    exited: boolean;
    forcedKill: boolean;
  }> {
    const proc = this.proc;
    const timeoutMs = options?.timeoutMs ?? 1500;
    const sendQuit = options?.sendQuit ?? true;

    this.intentionalDisconnect = true;
    this.lastConnectParams = null;
    this.proc = null;
    this.connected = false;
    this.outputBuffer = "";
    this.pending = null;
    this.stopEvent = null;
    this.targetRunning = false;
    this.resumeAfterHostCommand = false;
    this.clearSessionTransportState();
    this.notifyStateListeners();

    if (!proc || isChildExited(proc)) {
      this.disconnectReason = "idle";
      return { exited: true, forcedKill: false };
    }

    if (sendQuit) {
      try {
        proc.stdin?.write("quit\n");
      } catch {
        /* ignore */
      }
      const quitExited = await this.waitForProcessExit(proc, Math.min(500, timeoutMs));
      if (quitExited) {
        this.disconnectReason = "idle";
        return { exited: true, forcedKill: false };
      }
    }

    const reaped = await this.reapChildProcess(proc, timeoutMs);
    this.disconnectReason = "idle";
    return reaped;
  }

  /**
   * Start GDB and connect to a remote target (GDB server).
   *
   * Fast-path: if the child GDB process is up and we haven't observed
   * remote-loss on a previous command, treat the session as live. We do
   * NOT actively ping — a probe here would compete with in-flight
   * asynchronous MI events (stop notifications, register updates) and
   * could time out on a perfectly healthy session, causing a needless
   * teardown. If the session is actually stale, the next real command's
   * response will match one of REMOTE_LOSS_PATTERNS and trigger the
   * auto-reconnect path in `command()`.
   */
  async connect(host: string = "localhost", port: number = 2331, elfFile?: string): Promise<GDBResponse> {
    if (this.connected && this.proc) {
      return { success: true, output: "GDB already connected" };
    }

    const warm = await this.preWarm(elfFile);
    if (!warm.success) {
      return warm;
    }

    return this.attachRemote(host, port, elfFile, 15000);
  }

  /**
   * Send a GDB command and wait for the response.
   *
   * For commands that cause the target to run (continue, step, next, until, finish),
   * this will wait up to `timeout` ms for the target to stop.
   * If the target doesn't stop in time, returns with a "target running" message.
   */
  async command(cmd: string, timeout: number = 15000, options?: GDBCommandOptions): Promise<GDBResponse> {
    // Queue rather than run concurrently. Settled either way so one failure
    // does not poison every later command.
    const run = this.queue.then(
      () => this.commandUnqueued(cmd, timeout, options),
      () => this.commandUnqueued(cmd, timeout, options)
    );
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async commandUnqueued(cmd: string, timeout: number, options?: GDBCommandOptions): Promise<GDBResponse> {
    // Critical safety invariant: never auto-reconnect by default, and NEVER
    // silently spawn a second GDB process after unexpected exit or remote loss
    // (which would wipe loaded symbols, breakpoints, and PID identity).
    const abnormalDisconnect =
      this.disconnectReason === "unexpected_exit" ||
      this.disconnectReason === "remote_lost" ||
      this.disconnectReason === "forced_exit" ||
      this.disconnectReason === "disconnect_failed";
    const allowReconnect = options?.allowReconnect ?? false;
    if ((!this.proc || !this.connected) && this.lastConnectParams && allowReconnect && !abnormalDisconnect) {
      log("[GDB] Explicitly allowed reconnect requested...");
      const reconnect = await this.connect(
        this.lastConnectParams.host,
        this.lastConnectParams.port,
        this.lastConnectParams.elfFile
      );
      if (!reconnect.success) {
        return { success: false, output: "", error: `GDB disconnected and reconnect failed: ${reconnect.error}. Use gdb_connect to reconnect.` };
      }
      log("[GDB] Explicit reconnect succeeded");
    }

    if (!this.proc || !this.connected || isChildExited(this.proc)) {
      const reasonSuffix = this.disconnectReason !== "idle" ? ` (reason: ${this.disconnectReason}; target state: unknown)` : "";
      return { success: false, output: "", error: `GDB not connected${reasonSuffix}. Use gdb_connect first.` };
    }

    // Refuse rather than hang while target is executing (except host-side symbol
    // queries which safely pause and restore).
    if (this.targetRunning && !(await this.pauseFor(cmd))) {
      log(`[GDB] > (refused, target running) ${cmd}`);
      return {
        success: false,
        output: "",
        error: "Target is running; GDB cannot accept commands until it stops. Use halt (or gdb_wait if you expect a breakpoint).",
      };
    }

    // Throttle rapid commands to avoid overwhelming slow adapters unless caller overrides
    const throttleMs = options?.throttleMs ?? this.commandThrottleMs;
    const now = Date.now();
    const elapsed = now - this.lastCommandTime;
    if (throttleMs > 0 && elapsed < throttleMs) {
      await new Promise((r) => setTimeout(r, throttleMs - elapsed));
    }
    this.lastCommandTime = Date.now();

    const procRef = this.proc;
    const startSessionEpoch = this.sessionEpoch;
    if (!procRef || !this.connected || isChildExited(procRef)) {
      return {
        success: false,
        output: "",
        error: `GDB disconnected before sending \`${cmd}\` (reason: ${this.disconnectReason}; target state: unknown)`,
      };
    }

    const trimmed = cmd.trim();
    const isRunCommand = /^(?:-exec-(?:continue|step|next|step-instruction|next-instruction|finish|until)|(?:continue|c|step|s|stepi|si|next|n|nexti|ni|finish|until|advance|run|r))\b/i.test(trimmed);
    // In mi-async mode, dispatch bare continue/c via MI `-exec-continue` so
    // GDB stays non-blocking on stdin and honors `-exec-interrupt` cleanly.
    const wireCmd = this.miAsyncEnabled && /^(?:continue|c)$/i.test(trimmed)
      ? "-exec-continue"
      : cmd;

    let cmdRunEpoch = this.runEpoch;
    if (isRunCommand) {
      this.runEpoch++;
      cmdRunEpoch = this.runEpoch;
      this.stopEvent = null;
      this.lastStopEpoch = 0;
    }

    const rawOutput = await this.sendCommand(wireCmd, isRunCommand ? timeout : 10000, isRunCommand, cmdRunEpoch);
    logRaw("gdb", wireCmd, rawOutput);
    const output = this.cleanMI(rawOutput);

    // Watch for signals that the remote died mid-session.
    if (GDBClient.REMOTE_LOSS_PATTERNS.some((p) => p.test(rawOutput))) {
      log(`[GDB] Remote loss detected in response to \`${wireCmd}\` — invalidating connection`);
      this.connected = false;
      this.targetRunning = false;
      this.lastConnectParams = null;
      if (!this.intentionalDisconnect) {
        this.disconnectReason = "remote_lost";
      }
      this.notifyStateListeners();
      return {
        success: false,
        output,
        error: `Remote connection lost during \`${cmd}\` (reason: ${this.disconnectReason}; target state: unknown)`,
      };
    }

    // If the GDB process died or session changed while this command was in flight,
    // fail explicitly instead of misinterpreting partial output as success.
    if (this.proc !== procRef || !this.connected || isChildExited(procRef) || this.sessionEpoch !== startSessionEpoch) {
      return {
        success: false,
        output,
        error: `GDB exited or disconnected while executing \`${cmd}\` (reason: ${this.disconnectReason}; target state: unknown)`,
      };
    }

    // For run commands, distinguish real *stopped for THIS run epoch vs still running vs error.
    if (isRunCommand) {
      if (this.stopEvent && this.lastStopEpoch === cmdRunEpoch && !this.targetRunning) {
        const reason = this.stopEvent;
        this.stopEvent = null;
        return {
          success: true,
          output,
          stopReason: reason,
        };
      }
      if (rawOutput.includes("^error")) {
        this.targetRunning = false;
        const errorMatch = rawOutput.match(/\^error,msg="([^"]*)"/);
        return {
          success: false,
          output,
          error: errorMatch ? errorMatch[1] : `Run command \`${cmd}\` failed`,
        };
      }
      if ((rawOutput.includes("^running") || rawOutput.includes("*running")) && this.targetRunning) {
        return {
          success: true,
          output: `Target is running. Use gdb_wait to poll for stop events.\nLast output: ${output}`,
          stopReason: "running",
        };
      }
      if (rawOutput.trim() === "") {
        return {
          success: false,
          output: "",
          error: `GDB did not answer run command \`${cmd}\` within timeout (target state: unknown)`,
        };
      }
    }

    // Put the target back if we stopped it purely to ask GDB a question.
    if (this.resumeAfterHostCommand) {
      this.resumeAfterHostCommand = false;
      await this.commandUnqueued("continue", 500, { allowReconnect: false });
    }

    if (rawOutput.trim() === "") {
      return {
        success: false,
        output: "",
        error: `GDB did not answer \`${cmd}\` within the timeout. ` +
          (this.targetRunning
            ? "The target is running — halt first."
            : "The connection may be wedged; inspect status or reconnect explicitly via gdb_connect."),
      };
    }

    const success = !rawOutput.includes("^error");
    const errorMatch = rawOutput.match(/\^error,msg="([^"]*)"/);

    return {
      success,
      output,
      error: errorMatch ? errorMatch[1] : undefined,
      stopReason: this.stopEvent && this.lastStopEpoch === cmdRunEpoch ? this.stopEvent : undefined,
    };
  }

  /**
   * Wait for the target to stop (after a continue/step that returned "running").
   *
   * Continuously verifies GDB process liveness, session identity, and remote
   * link health. Exits immediately with `success: false` if GDB dies or the
   * remote disconnects, strictly distinguishing genuine running timeout from
   * session failure.
   */
  async wait(timeout: number = 30000): Promise<GDBResponse> {
    const proc = this.proc;
    const startEpoch = this.sessionEpoch;
    if (!proc || !this.connected || isChildExited(proc)) {
      return {
        success: false,
        output: "",
        error: `GDB not connected (reason: ${this.disconnectReason}; target state: unknown)`,
      };
    }

    // Already stopped with a buffered stop event from the current session
    if (!this.targetRunning && this.stopEvent) {
      const reason = this.stopEvent;
      this.stopEvent = null;
      return { success: true, output: `Target stopped: ${reason}`, stopReason: reason };
    }
    if (!this.targetRunning) {
      return { success: true, output: "Target already stopped", stopReason: "stopped" };
    }

    return new Promise((resolve) => {
      let settled = false;
      let timeoutTimer: NodeJS.Timeout | null = null;
      let livenessInterval: NodeJS.Timeout | null = null;

      const finish = (res: GDBResponse) => {
        if (settled) return;
        settled = true;
        this.stateListeners.delete(checkState);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (livenessInterval) clearInterval(livenessInterval);
        resolve(res);
      };

      const checkState = () => {
        if (this.disconnecting) {
          finish({
            success: false,
            output: "",
            error: "GDB disconnect initiated while waiting for target stop (target state: unknown)",
          });
          return;
        }
        if (this.proc !== proc || !this.connected || isChildExited(proc) || this.sessionEpoch !== startEpoch) {
          finish({
            success: false,
            output: "",
            error: `GDB exited or disconnected while waiting for target stop (reason: ${this.disconnectReason}; target state: unknown)`,
          });
          return;
        }
        if (!this.targetRunning) {
          const reason = this.stopEvent || "stopped";
          this.stopEvent = null;
          finish({ success: true, output: `Target stopped: ${reason}`, stopReason: reason });
        }
      };

      this.stateListeners.add(checkState);

      // Periodic liveness check in case OS process exit races before event loop delivers 'exit'
      livenessInterval = setInterval(checkState, 100);
      if (typeof livenessInterval.unref === "function") livenessInterval.unref();

      timeoutTimer = setTimeout(() => {
        if (this.proc !== proc || !this.connected || isChildExited(proc) || this.sessionEpoch !== startEpoch) {
          finish({
            success: false,
            output: "",
            error: `GDB exited or disconnected while waiting for target stop (reason: ${this.disconnectReason}; target state: unknown)`,
          });
          return;
        }
        if (!this.targetRunning) {
          const reason = this.stopEvent || "stopped";
          this.stopEvent = null;
          finish({ success: true, output: `Target stopped: ${reason}`, stopReason: reason });
          return;
        }
        finish({ success: true, output: "Target still running (timeout)", stopReason: "running" });
      }, Math.max(0, timeout));
      if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();

      // Re-check immediately in case state changed before registration
      checkState();
    });
  }

  /** Load an ELF file for symbol-aware debugging */
  async loadSymbols(elfPath: string): Promise<GDBResponse> {
    return this.command(`file ${elfPath}`);
  }

  /** Get a backtrace */
  async backtrace(full: boolean = false): Promise<GDBResponse> {
    return this.command(full ? "bt full" : "bt");
  }

  /** List threads (useful for RTOS debugging) */
  async listThreads(): Promise<GDBResponse> {
    return this.command("info threads");
  }

  /** Read a C variable by name (requires debug symbols) */
  async readVariable(name: string): Promise<GDBResponse> {
    return this.command(`print ${name}`);
  }

  /** Get recent command history */
  getHistory(count: number = 20): string[] {
    return this.history.slice(-count);
  }

  /**
   * Stop a running target without killing GDB or creating a second session.
   *
   * Primary cross-platform path (when `mi-async` was enabled prior to `target remote`):
   * sends MI `<token>-exec-interrupt` directly on stdin (out-of-band from `this.queue`,
   * preserving any in-flight `continue` slot) and waits for a real `*stopped` event.
   * Never treats `^done` of `-exec-interrupt` alone as target stopped.
   *
   * Fallback when `mi-async` is unavailable:
   * - Windows (`win32`): refuses `proc.kill("SIGINT")` because libuv calls
   *   `TerminateProcess` on Windows, destroying GDB and dropping the TCP link.
   * - POSIX (`linux`/`darwin`): uses `proc.kill("SIGINT")` while waiting for `*stopped`.
   */
  async interrupt(timeout: number = 5000): Promise<GDBResponse> {
    if (this.interruptInFlight) {
      return this.interruptInFlight;
    }
    const run = this.interruptUnserialized(timeout).finally(() => {
      if (this.interruptInFlight === run) {
        this.interruptInFlight = null;
      }
    });
    this.interruptInFlight = run;
    return run;
  }

  private async interruptUnserialized(timeout: number): Promise<GDBResponse> {
    const proc = this.proc;
    const startEpoch = this.sessionEpoch;
    if (this.disconnecting) {
      return { success: false, output: "", error: "GDB disconnect in progress (target state: unknown)" };
    }
    if (!proc || !this.connected || isChildExited(proc)) {
      return {
        success: false,
        output: "",
        error: `GDB not connected (reason: ${this.disconnectReason}; target state: unknown)`,
      };
    }
    if (!this.targetRunning) {
      return { success: true, output: "Target already stopped" };
    }

    let intrToken: number | null = null;
    if (this.miAsyncEnabled) {
      if (!proc.stdin || proc.stdin.destroyed || proc.stdin.writable === false) {
        return {
          success: false,
          output: "",
          error: "GDB stdin is not writable; cannot issue -exec-interrupt (target state: unknown)",
        };
      }
      intrToken = ++this.tokenCounter;
      this.pendingInterrupt = { token: intrToken, acked: false };
      log(`[GDB] Interrupting target via MI ${intrToken}-exec-interrupt`);
      try {
        proc.stdin.write(`${intrToken}-exec-interrupt\n`);
      } catch (e: any) {
        this.pendingInterrupt = null;
        return {
          success: false,
          output: "",
          error: `Failed to send -exec-interrupt to GDB: ${e?.message ?? String(e)} (target state: unknown)`,
        };
      }
    } else if (this.platform === "win32") {
      return {
        success: false,
        output: "",
        error:
          "Cannot interrupt running target on Windows: GDB mi-async mode is not active, and SIGINT terminates GDB on Windows (target state: unknown)",
      };
    } else {
      log("[GDB] mi-async unavailable on POSIX; interrupting target with SIGINT");
      try {
        proc.kill("SIGINT");
      } catch (e: any) {
        return {
          success: false,
          output: "",
          error: `Failed to signal GDB: ${e?.message ?? String(e)} (target state: unknown)`,
        };
      }
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      let livenessInterval: NodeJS.Timeout | null = null;

      const finish = (res: GDBResponse) => {
        if (settled) return;
        settled = true;
        this.stateListeners.delete(checkState);
        if (timer) clearTimeout(timer);
        if (livenessInterval) clearInterval(livenessInterval);
        if (intrToken !== null && this.pendingInterrupt?.token === intrToken) {
          this.pendingInterrupt = null;
        }
        resolve(res);
      };

      const checkState = () => {
        if (this.disconnecting) {
          finish({
            success: false,
            output: "",
            error: "GDB disconnect initiated during interrupt (target state: unknown)",
          });
          return;
        }
        if (this.proc !== proc || !this.connected || isChildExited(proc) || this.sessionEpoch !== startEpoch) {
          finish({
            success: false,
            output: "",
            error: `GDB exited or disconnected while waiting for interrupt halt (reason: ${this.disconnectReason}; target state: unknown)`,
          });
          return;
        }
        // Only a real *stopped transition (targetRunning === false) counts as halted.
        // Never treat `-exec-interrupt`'s `^done` result record alone as halted!
        if (!this.targetRunning) {
          const reason = this.stopEvent || "interrupted";
          this.stopEvent = null;
          finish({ success: true, output: `Target stopped: ${reason}`, stopReason: reason });
          return;
        }
        if (intrToken !== null && this.pendingInterrupt?.token === intrToken && this.pendingInterrupt.error) {
          const errMsg = this.pendingInterrupt.error;
          finish({
            success: false,
            output: "",
            error: `GDB rejected -exec-interrupt: ${errMsg} (target state: unknown)`,
          });
        }
      };

      this.stateListeners.add(checkState);
      livenessInterval = setInterval(checkState, 50);
      if (typeof livenessInterval.unref === "function") livenessInterval.unref();

      timer = setTimeout(() => {
        if (this.proc !== proc || !this.connected || isChildExited(proc) || this.sessionEpoch !== startEpoch) {
          finish({
            success: false,
            output: "",
            error: `GDB exited or disconnected while waiting for interrupt halt (reason: ${this.disconnectReason}; target state: unknown)`,
          });
          return;
        }
        if (!this.targetRunning) {
          const reason = this.stopEvent || "interrupted";
          this.stopEvent = null;
          finish({ success: true, output: `Target stopped: ${reason}`, stopReason: reason });
          return;
        }
        const channel = intrToken !== null ? "-exec-interrupt" : "SIGINT";
        finish({
          success: false,
          output: "",
          error: `Target did not stop within ${timeout}ms after ${channel} (target state: unknown)`,
        });
      }, Math.max(0, timeout));
      if (typeof timer.unref === "function") timer.unref();

      checkState();
    });
  }

  /** Check if connected */
  isConnected(): boolean {
    return this.connected && !!this.proc && !isChildExited(this.proc);
  }

  /** True while GDB is marked inside an active running execution state. */
  isTargetRunning(): boolean {
    return this.targetRunning;
  }

  /** True when `set mi-async on` succeeded before `target remote`. */
  isMiAsyncEnabled(): boolean {
    return this.miAsyncEnabled;
  }

  /** Monotonic local session identifier (increments on every fresh GDB spawn). */
  getSessionId(): number {
    return this.sessionEpoch;
  }

  /** OS PID of the active GDB child process, or null when not running. */
  getPid(): number | null {
    return this.proc && !isChildExited(this.proc) ? (this.proc.pid ?? null) : null;
  }

  /** Last known GDB session/exit status (live if connected). */
  getDisconnectReason(): GDBExitReason {
    return this.isConnected() ? "connected" : this.disconnectReason;
  }

  private waitForProcessExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (isChildExited(proc)) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.removeListener("exit", onExit);
        proc.removeListener("error", onErr);
        resolve(ok);
      };
      const onExit = () => done(true);
      const onErr = () => done(true);
      proc.once("exit", onExit);
      proc.once("error", onErr);
      const timer = setTimeout(() => done(isChildExited(proc)), timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    });
  }

  private async reapChildProcess(proc: ChildProcess, timeoutMs: number): Promise<{ exited: boolean; forcedKill: boolean }> {
    if (isChildExited(proc)) {
      return { exited: true, forcedKill: false };
    }
    let forcedKill = false;
    try { proc.kill("SIGTERM"); } catch { /* ignore */ }
    let exited = await this.waitForProcessExit(proc, timeoutMs);
    if (!exited) {
      forcedKill = true;
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      exited = await this.waitForProcessExit(proc, timeoutMs);
    }
    return { exited, forcedKill };
  }

  /**
   * Synchronously initiate disconnect and process reap (e.g. from dispose()).
   * Captures `proc` before clearing `this.proc` so timeout termination actually
   * reaches the child process, and clears `lastConnectParams` to prevent accidental
   * auto-reconnect afterwards.
   */
  disconnect(): void {
    const proc = this.proc;
    const wasConnected = this.connected && !!proc;
    const wasRunning = this.targetRunning;
    this.intentionalDisconnect = true;
    this.lastConnectParams = null;
    this.proc = null;
    this.connected = false;
    this.outputBuffer = "";
    this.pending = null;
    this.stopEvent = null;
    this.targetRunning = false;
    this.resumeAfterHostCommand = false;
    this.clearSessionTransportState();
    this.notifyStateListeners();
    if (wasConnected) {
      this.disconnectReason = "forced_exit";
    }
    if (proc) {
      try {
        if (!wasRunning) {
          proc.stdin?.write("quit\n");
        }
      } catch { /* ignore */ }
      const termTimer = setTimeout(() => {
        if (isChildExited(proc)) return;
        try { proc.kill("SIGTERM"); } catch { /* ignore */ }
        const killTimer = setTimeout(() => {
          if (isChildExited(proc)) return;
          try { proc.kill("SIGKILL"); } catch { /* ignore */ }
        }, 1000);
        if (typeof killTimer.unref === "function") killTimer.unref();
      }, 1000);
      if (typeof termTimer.unref === "function") termTimer.unref();
    }
  }

  /**
   * Serialized, graceful GDB client teardown:
   * sends `detach` (so RSP uses `$D` rather than `$vKill`/`$k`) before `quit`,
   * then waits for process exit with bounded `SIGTERM`/`SIGKILL` escalation.
   * Never issues `$vKill`/`$k` by skipping `quit` when `detach` fails/times out,
   * and never falls back to auto-reconnect.
   */
  async disconnectGracefully(options: GDBDisconnectOptions = {}): Promise<GDBDisconnectResult> {
    const detach = options.detach ?? true;
    const timeoutMs = Math.max(100, options.timeoutMs ?? 3000);

    const run = this.queue.then(
      () => this.disconnectGracefullyUnqueued(detach, timeoutMs),
      () => this.disconnectGracefullyUnqueued(detach, timeoutMs)
    );
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async disconnectGracefullyUnqueued(detach: boolean, timeoutMs: number): Promise<GDBDisconnectResult> {
    this.disconnecting = true;
    this.notifyStateListeners();
    try {
      return await this.disconnectGracefullyImpl(detach, timeoutMs);
    } finally {
      this.disconnecting = false;
      this.clearSessionTransportState();
      this.notifyStateListeners();
    }
  }

  private async disconnectGracefullyImpl(detach: boolean, timeoutMs: number): Promise<GDBDisconnectResult> {
    const warnings: string[] = [];
    const proc = this.proc;
    const wasConnected = this.connected && !!proc;
    this.intentionalDisconnect = true;
    this.lastConnectParams = null;

    if (!wasConnected || !proc) {
      let processExited = true;
      let forcedKill = false;
      if (proc && !isChildExited(proc)) {
        const reaped = await this.reapChildProcess(proc, timeoutMs);
        processExited = reaped.exited;
        forcedKill = reaped.forcedKill;
      }
      this.proc = null;
      this.connected = false;
      this.outputBuffer = "";
      this.pending = null;
      this.stopEvent = null;
      this.targetRunning = false;
      this.resumeAfterHostCommand = false;
      const reason = this.disconnectReason;
      const cleanPrior = reason === "idle" || reason === "clean_detached_exit";
      return {
        success: cleanPrior && processExited,
        detached: reason === "clean_detached_exit",
        quitSent: false,
        processExited,
        forcedKill,
        exitReason: reason,
        warnings,
        ...(cleanPrior ? {} : { error: `GDB was not connected (reason: ${reason})` }),
      };
    }

    if (this.targetRunning) {
      warnings.push("Target is still marked running inside GDB; cannot write detach/quit to blocked stdin cleanly.");
      const reaped = await this.reapChildProcess(proc, timeoutMs);
      this.proc = null;
      this.connected = false;
      this.outputBuffer = "";
      this.pending = null;
      this.stopEvent = null;
      this.targetRunning = false;
      this.resumeAfterHostCommand = false;
      this.disconnectReason = reaped.exited ? "forced_exit" : "disconnect_failed";
      return {
        success: false,
        detached: false,
        quitSent: false,
        processExited: reaped.exited,
        forcedKill: reaped.forcedKill,
        exitReason: this.disconnectReason,
        warnings,
        error: "Cannot detach cleanly while GDB is blocked in synchronous running state",
      };
    }

    let detached = false;
    let remoteLost = false;
    let detachError: string | undefined;

    if (detach) {
      try {
        const rawDetach = await this.sendCommand("detach", timeoutMs);
        logRaw("gdb", "detach", rawDetach);
        if (GDBClient.REMOTE_LOSS_PATTERNS.some((p) => p.test(rawDetach))) {
          detached = false;
          remoteLost = true;
          detachError = `Remote connection lost during detach: ${this.cleanMI(rawDetach) || "remote closed"}`;
        } else if (rawDetach.trim() === "") {
          detached = false;
          detachError = "GDB did not answer `detach` within timeout";
        } else if (rawDetach.includes("^error")) {
          const errMatch = rawDetach.match(/\^error,msg="([^"]*)"/);
          detached = false;
          detachError = `GDB detach failed: ${errMatch ? errMatch[1] : this.cleanMI(rawDetach)}`;
        } else {
          detached = true;
        }
      } catch (err) {
        detached = false;
        detachError = `GDB detach failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    let quitSent = false;
    let processExited = isChildExited(proc);
    let forcedKill = false;

    if (!processExited) {
      if (detached) {
        // Send `quit` ONLY after `detach` succeeded so GDB does not emit `$vKill`/`$k`
        // against an attached remote target.
        try {
          log("[GDB] > quit");
          proc.stdin?.write("quit\n");
          quitSent = true;
        } catch (err) {
          warnings.push(`Failed to write quit to GDB stdin: ${err instanceof Error ? err.message : String(err)}`);
        }
        processExited = await this.waitForProcessExit(proc, Math.min(timeoutMs, 1500));
        if (!processExited) {
          warnings.push("GDB did not exit cleanly after quit; escalating signal termination.");
          const reaped = await this.reapChildProcess(proc, Math.min(timeoutMs, 1500));
          processExited = reaped.exited;
          forcedKill = true;
        }
      } else {
        // Detach failed/timed out: terminate local GDB directly rather than sending `quit`
        // (which triggers `$vKill`/`$k` while still attached).
        warnings.push("Skipped `quit` because `detach` did not confirm clean target detach; terminating local GDB process.");
        const reaped = await this.reapChildProcess(proc, Math.min(timeoutMs, 1500));
        processExited = reaped.exited;
        forcedKill = reaped.forcedKill;
      }
    }

    this.proc = null;
    this.connected = false;
    this.outputBuffer = "";
    this.pending = null;
    this.stopEvent = null;
    this.targetRunning = false;
    this.resumeAfterHostCommand = false;

    if (remoteLost) {
      this.disconnectReason = "remote_lost";
    } else if (detached && processExited && !forcedKill) {
      this.disconnectReason = "clean_detached_exit";
    } else if (!processExited) {
      this.disconnectReason = "disconnect_failed";
    } else {
      this.disconnectReason = "forced_exit";
    }

    const success = detach && detached && processExited && !remoteLost && !forcedKill;
    const error = detachError ?? (!processExited ? "GDB process did not confirm exit" : undefined);

    return {
      success,
      detached,
      quitSent,
      processExited,
      forcedKill,
      exitReason: this.disconnectReason,
      warnings,
      ...(error ? { error } : {}),
    };
  }

  // ── Internal ─────────────────────────────────────────────────────

  private handleOutput(text: string): void {
    this.outputBuffer += text;

    // Parse MI2 output strictly line-by-line across chunk boundaries so split
    // pipes never miss `*stopped`, `*running`, or `<token>^result` records, and
    // late responses from timed-out prior tokens never resolve a newer command.
    this.lineRemainder += text;
    const lines = this.lineRemainder.split("\n");
    this.lineRemainder = lines.pop() ?? "";

    let stateChanged = false;

    for (const rawLine of lines) {
      const line = rawLine.replace(/\r$/, "");
      if (!line) continue;

      // Async remote-loss detection (e.g. GDB server socket closed while target running,
      // including MinGW/Windows GDB's `warning: Exception condition detected on fd <N>`
      // or unexpected `=thread-group-exited` when not intentionally detaching)
      if (
        this.connected &&
        (GDBClient.REMOTE_LOSS_PATTERNS.some((p) => p.test(line)) ||
          (!this.intentionalDisconnect && line.startsWith("=thread-group-exited")))
      ) {
        log(`[GDB] Async remote loss observed: ${line.slice(0, 120)}`);
        this.connected = false;
        this.targetRunning = false;
        this.lastConnectParams = null;
        if (!this.intentionalDisconnect) {
          this.disconnectReason = "remote_lost";
        }
        this.settlePending();
        stateChanged = true;
        continue;
      }

      // Async execution-state notifications
      if (line.startsWith("*running")) {
        if (!this.targetRunning) {
          if (!this.pending?.waitForStop) {
            this.runEpoch++;
          }
          this.targetRunning = true;
          stateChanged = true;
        }
        continue;
      }

      if (line.startsWith("*stopped")) {
        const formatted = this.formatStopReason(line);
        // Ignore duplicate identical *stopped notifications for an already-settled epoch
        const isDuplicateStop =
          !this.targetRunning &&
          !this.pending?.waitForStop &&
          this.runEpoch > 0 &&
          this.lastStopEpoch === this.runEpoch;
        if (!isDuplicateStop) {
          this.targetRunning = false;
          this.stopEvent = formatted;
          this.lastStopEpoch = this.runEpoch;
          log(`[GDB] Stop event: ${this.stopEvent}`);
          if (this.pending?.waitForStop) {
            this.pending.sawStopAfterSend = true;
          }
          stateChanged = true;
        }
        if (this.pending && this.pending.waitForStop && this.pending.sawResult && this.pending.sawStopAfterSend) {
          this.settlePending();
        }
        continue;
      }

      // Tokenized MI result records: `<token>^(done|error|running|exit|connected)...`
      const resultMatch = line.match(/^(\d+)\^(done|error|running|exit|connected)(.*)$/);
      if (resultMatch) {
        const tok = parseInt(resultMatch[1], 10);
        const kind = resultMatch[2];
        const rest = resultMatch[3] ?? "";

        // 1. Out-of-band `-exec-interrupt` result record (never clobbers `this.pending`)
        if (this.pendingInterrupt && tok === this.pendingInterrupt.token) {
          this.pendingInterrupt.acked = true;
          if (kind === "error") {
            const errMatch = rest.match(/msg="([^"]*)"/);
            this.pendingInterrupt.error = errMatch ? errMatch[1] : rest || "interrupt error";
          }
          stateChanged = true;
          continue;
        }

        // 2. Active command result record (strict token match ignores late prior responses!)
        const p = this.pending;
        if (p && tok === p.token && !p.sawResult) {
          p.sawResult = true;
          if (kind === "running") {
            if (!p.sawStopAfterSend) {
              this.targetRunning = true;
              stateChanged = true;
            }
            if (!p.waitForStop || p.sawStopAfterSend) {
              this.settlePending();
            }
          } else {
            this.settlePending();
          }
        }
      }
    }

    if (stateChanged) {
      this.notifyStateListeners();
    }
  }

  /** Hand the accumulated buffer to whoever is waiting and clear the slot. */
  private settlePending(): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    const response = this.outputBuffer;
    this.outputBuffer = "";
    p.resolve(response);
  }

  private formatStopReason(miOutput: string): string {
    const reason = miOutput.match(/reason="([^"]*)"/)?.[1] || "unknown";
    const parts: string[] = [reason];

    // Extract useful fields
    const func = miOutput.match(/func="([^"]*)"/)?.[1];
    const file = miOutput.match(/file="([^"]*)"/)?.[1];
    const line = miOutput.match(/line="([^"]*)"/)?.[1];
    const addr = miOutput.match(/addr="([^"]*)"/)?.[1];
    const bkptno = miOutput.match(/bkptno="([^"]*)"/)?.[1];
    const signalName = miOutput.match(/signal-name="([^"]*)"/)?.[1];

    // A watchpoint firing arrives as wpt=/value= alongside the stop, and on
    // this remote it can arrive labelled only as a SIGTRAP. Reported as a bare
    // signal it is indistinguishable from any other trap, which is how someone
    // came to conclude — after 25 minutes — that watchpoints never fire at all.
    // They do; we were rendering the evidence away.
    const wpNum = miOutput.match(/wpt=\{number="([^"]*)"/)?.[1]
      ?? miOutput.match(/hw-[arw]wpt=\{number="([^"]*)"/)?.[1];
    const wpExpr = miOutput.match(/wpt=\{number="[^"]*",exp="([^"]*)"/)?.[1]
      ?? miOutput.match(/hw-[arw]wpt=\{number="[^"]*",exp="([^"]*)"/)?.[1];
    const wpOld = miOutput.match(/value=\{old="([^"]*)"/)?.[1];
    const wpNew = miOutput.match(/value=\{(?:old="[^"]*",)?new="([^"]*)"/)?.[1];

    if (bkptno) parts.push(`breakpoint #${bkptno}`);
    if (wpNum) {
      parts.push(`watchpoint #${wpNum}${wpExpr ? ` on ${wpExpr}` : ""}`);
      if (wpOld !== undefined || wpNew !== undefined) {
        parts.push(`(${wpOld ?? "?"} -> ${wpNew ?? "?"})`);
      }
    }
    // Only mention the raw signal when nothing better explains the stop. A
    // watchpoint that also reports SIGTRAP should read as a watchpoint.
    if (signalName && !bkptno && !wpNum) parts.push(`signal ${signalName}`);
    if (func) parts.push(`at ${func}()`);
    if (file && line) parts.push(`${file}:${line}`);
    else if (addr) parts.push(`at ${addr}`);

    return parts.join(" ");
  }

  private sendCommand(cmd: string, timeout: number, waitForStop = false, runEpochAtSend = this.runEpoch): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!this.proc?.stdin) {
        reject("GDB process not available");
        return;
      }

      const token = ++this.tokenCounter;
      this.outputBuffer = "";
      this.pending = {
        token,
        resolve,
        waitForStop,
        sawResult: false,
        sawStopAfterSend: false,
        runEpochAtSend,
      };

      // Record in history
      this.history.push(`> ${cmd}`);
      if (this.history.length > this.maxHistory) this.history.shift();

      // MI echoes the token on the matching result record. The separator
      // matters: MI operations are `<token>-operation` with no space, while
      // CLI commands are `<token> command`. Getting it wrong turns
      // `-exec-interrupt` into an undefined CLI command. Verified against
      // arm-none-eabi-gdb.
      const sep = cmd.startsWith("-") ? "" : " ";
      log(`[GDB] > ${token}${sep}${cmd}`);
      this.proc.stdin.write(`${token}${sep}${cmd}\n`);

      // Timeout
      const timer = setTimeout(() => {
        if (this.pending?.token === token) {
          this.pending = null;
          const partial = this.outputBuffer;
          this.outputBuffer = "";
          // Record partial output in history
          if (partial.trim()) {
            this.history.push(this.cleanMI(partial));
          }
          resolve(partial); // Return what we have, don't reject
        }
      }, timeout);
      if (typeof timer.unref === "function") timer.unref();
    });
  }

  /** Clean GDB/MI output into human-readable text */
  private cleanMI(raw: string): string {
    const lines: string[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed === "(gdb)") continue;

      // Strip MI prefix markers
      // ~"text\n" → text  (console output)
      const consoleMatch = trimmed.match(/^~"(.*)"$/);
      if (consoleMatch) {
        lines.push(consoleMatch[1].replace(/\\n$/, "").replace(/\\t/g, "\t").replace(/\\"/g, '"'));
        continue;
      }

      // &"text\n" → skip (log/debug output)
      if (trimmed.startsWith('&"')) continue;

      // Result records now carry the MI token we prefix commands with, so
      // `^done` arrives as `17^done`. Matching the bare form left the record
      // in the cleaned output, where it reached the user as a stray
      // "17^done" line and stopped `^running` from being recognised at all.
      // Strip an optional leading token everywhere a result record is matched.
      const result = trimmed.replace(/^\d+(?=\^)/, "");

      // ^done → skip
      if (result.startsWith("^done") && result.length < 10) continue;
      // ^running → note it
      if (result === "^running") { lines.push("(target running)"); continue; }

      // ^error,msg="..." → extract error
      const errorMatch = result.match(/\^error,msg="(.*)"/);
      if (errorMatch) { lines.push(`Error: ${errorMatch[1].replace(/\\"/g, '"')}`); continue; }

      // *stopped,reason="..." → format nicely
      if (trimmed.startsWith("*stopped")) {
        lines.push(`Stopped: ${this.formatStopReason(trimmed)}`);
        continue;
      }

      // =thread-group-* → skip
      if (trimmed.startsWith("=")) continue;

      // ^done,value="..." → extract value
      const valueMatch = result.match(/\^done,value="(.*)"/);
      if (valueMatch) { lines.push(valueMatch[1].replace(/\\"/g, '"').replace(/\\n/g, "\n")); continue; }

      // Anything else — pass through
      if (!result.startsWith("^done")) {
        lines.push(trimmed);
      }
    }

    const result = lines.join("\n").trim();
    // Record in history
    if (result) {
      this.history.push(result);
      if (this.history.length > this.maxHistory) this.history.shift();
    }
    return result;
  }
}
