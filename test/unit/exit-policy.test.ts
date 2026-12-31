import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { JLinkMcpServer, ExitOutcome } from "../../src/mcp/server";
import { GDBClient } from "../../src/gdb/gdb-client";
import { StubBackend } from "../helpers";

interface MockGdbOptions {
  pid?: number;
  dhcsrWord?: number;
  registerOverrides?: Record<number, number>;
  sigintBehavior?: "halt" | "ignore" | "crash";
  failMonitorHalt?: boolean;
  failClearBreakpoints?: boolean;
  failWriteAddresses?: number[];
  failReadAddresses?: number[];
  monitorGoResult?: "ok" | "error" | "timeout" | "remote_loss";
  detachResult?: "ok" | "error" | "timeout" | "remote_loss";
  ignoreQuit?: boolean;
  ignoreTerm?: boolean;
  ignoreKill?: boolean;
}

interface MockGdbHarness {
  commands: string[];
  rawWrites: string[];
  signals: Array<NodeJS.Signals | number | undefined>;
  quitWhileAttached: boolean;
  detached: boolean;
  terminated: boolean;
  crashNow: () => void;
}

function formatWordsLE(val: number): string {
  const b0 = (val & 0xff).toString(16).padStart(2, "0");
  const b1 = ((val >>> 8) & 0xff).toString(16).padStart(2, "0");
  const b2 = ((val >>> 16) & 0xff).toString(16).padStart(2, "0");
  const b3 = ((val >>> 24) & 0xff).toString(16).padStart(2, "0");
  return `\\t0x${b0}\\t0x${b1}\\t0x${b2}\\t0x${b3}`;
}

function createMockGdbSpawn(opts: MockGdbOptions = {}) {
  const traces: MockGdbHarness[] = [];

  const spawnFn = (_cmd: string, _args: string[]) => {
    const proc: any = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = opts.pid ?? 41000 + traces.length;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.killed = false;

    const trace: MockGdbHarness = {
      commands: [],
      rawWrites: [],
      signals: [],
      quitWhileAttached: false,
      detached: false,
      terminated: false,
      crashNow: () => finish(1, null),
    };
    traces.push(trace);

    let inContinueLoop = false;
    let stdinPartial = "";
    const timers: ReturnType<typeof setTimeout>[] = [];
    const regs = new Map<number, number>([
      [0xe000edf0, opts.dhcsrWord ?? 0x00030003], // S_HALT=1, C_HALT=1, C_DEBUGEN=1
      [0xe0002000, 0x00000260], // CORTEX_M4_SIM hardware FP_CTRL RO bits (NUM_LIT=2, NUM_CODE=6)
      [0xe0001038, 0x00000200], // CORTEX_M4_SIM hardware DWT_FUNCTION1 RO LNK1ENA=1
      [0xe0001000, 0x40000001], // DWT_CTRL: 4 comparators, CYCCNTENA=1
      [0xe000edfc, 0x01000001], // DEMCR: TRCENA=1 + VC_CORERESET=1 (as left by J-Link InitTarget)
    ]);
    if (opts.registerOverrides) {
      for (const [k, v] of Object.entries(opts.registerOverrides)) {
        regs.set(Number(k) >>> 0, v >>> 0);
      }
    }

    const emitOut = (text: string) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      proc.stdout.emit("data", Buffer.from(text));
    };

    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      proc.exitCode = code;
      proc.signalCode = signal;
      trace.terminated = true;
      for (const t of timers) clearTimeout(t);
      proc.emit("exit", code, signal);
    };

    proc.stdin = {
      write(chunk: string | Buffer) {
        const str = chunk.toString();
        trace.rawWrites.push(str);
        stdinPartial += str;
        const lines = stdinPartial.split("\n");
        stdinPartial = lines.pop() ?? "";
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          const miMatch = line.match(/^(\d+)\s*(.+)$/);
          if (inContinueLoop) {
            // In mi-async mode, `-exec-interrupt` is processed on stdin without SIGINT.
            if (miMatch && miMatch[2].trim() === "-exec-interrupt") {
              const tok = miMatch[1];
              trace.commands.push("-exec-interrupt");
              if (opts.sigintBehavior === "crash") {
                const t = setTimeout(() => finish(1, "SIGINT"), 5);
                t.unref?.();
                timers.push(t);
              } else if (opts.sigintBehavior === "ignore") {
                emitOut(`${tok}^done\n(gdb)\n`);
              } else {
                inContinueLoop = false;
                const t = setTimeout(() => {
                  emitOut(`${tok}^done\n*stopped,reason="signal-received",signal-name="SIGINT"\n(gdb)\n`);
                }, 5);
                t.unref?.();
                timers.push(t);
              }
            }
            continue;
          }
          if (line === "quit") {
            if (!trace.detached) {
              // Real arm-none-eabi-gdb attached to `target remote` sends $vKill / $k on bare `quit`.
              trace.quitWhileAttached = true;
            }
            if (!opts.ignoreQuit) {
              const t = setTimeout(() => finish(0, null), 5);
              t.unref?.();
              timers.push(t);
            }
            continue;
          }
          const m = line.match(/^(\d+)\s*(.+)$/);
          if (!m) continue;
          const token = m[1];
          const cmd = m[2].trim();
          trace.commands.push(cmd);

          const t = setTimeout(() => {
            if (proc.exitCode !== null || proc.signalCode !== null) return;
            if (cmd.startsWith("target remote")) {
              emitOut(`~"Remote debugging using localhost:2331\\n"\n${token}^done\n(gdb)\n`);
            } else if (cmd === "set mi-async on") {
              emitOut(`${token}^done\n(gdb)\n`);
            } else if (cmd === "continue" || cmd === "-exec-continue") {
              inContinueLoop = true;
              emitOut(`${token}^running\n*running,thread-id="all"\n`);
            } else if (cmd === "monitor halt") {
              if (opts.failMonitorHalt) {
                emitOut(`${token}^error,msg="monitor halt failed"\n(gdb)\n`);
              } else {
                emitOut(`${token}^done\n(gdb)\n`);
              }
            } else if (cmd === "delete breakpoints") {
              if (opts.failClearBreakpoints) {
                emitOut(`${token}^error,msg="cannot delete breakpoints"\n(gdb)\n`);
              } else {
                emitOut(`${token}^done\n(gdb)\n`);
              }
            } else if (cmd.startsWith("set {unsigned int}")) {
              const mSet = cmd.match(/0x([0-9a-fA-F]+)\s*=\s*0x([0-9a-fA-F]+)/);
              const addr = mSet ? parseInt(mSet[1], 16) >>> 0 : -1;
              const val = mSet ? parseInt(mSet[2], 16) >>> 0 : 0;
              if (opts.failWriteAddresses?.includes(addr)) {
                emitOut(`${token}^error,msg="Cannot access memory at address 0x${addr.toString(16)}"\n(gdb)\n`);
              } else {
                if (addr === 0xe0002000) regs.set(addr, 0x00000260 | (val & 0x1));
                else if (addr === 0xe0001038) regs.set(addr, 0x00000200 | (val & 0xf));
                else regs.set(addr, val);
                emitOut(`${token}^done\n(gdb)\n`);
              }
            } else if (cmd.startsWith("x/4bx ")) {
              const addrMatch = cmd.match(/0x([0-9a-fA-F]+)/);
              const addr = addrMatch ? parseInt(addrMatch[1], 16) >>> 0 : -1;
              if (opts.failReadAddresses?.includes(addr)) {
                emitOut(`${token}^error,msg="Cannot read memory at 0x${addr.toString(16)}"\n(gdb)\n`);
                return;
              }
              const val = regs.get(addr) ?? 0x00000000;
              emitOut(`~"0x${addr.toString(16)}:${formatWordsLE(val)}\\n"\n${token}^done\n(gdb)\n`);
            } else if (cmd === "monitor go") {
              switch (opts.monitorGoResult ?? "ok") {
                case "error":
                  emitOut(`${token}^error,msg="monitor go failed"\n(gdb)\n`);
                  break;
                case "remote_loss":
                  emitOut(`~"Remote communication error. Target disconnected.\\n"\n${token}^error,msg="Remote communication error"\n(gdb)\n`);
                  break;
                case "timeout":
                  // Do not emit token completion.
                  break;
                default:
                  emitOut(`${token}^done\n(gdb)\n`);
                  break;
              }
            } else if (cmd === "detach") {
              switch (opts.detachResult ?? "ok") {
                case "error":
                  emitOut(`${token}^error,msg="detach rejected"\n(gdb)\n`);
                  break;
                case "remote_loss":
                  emitOut(`~"Remote connection closed\\n"\n${token}^error,msg="Remote connection closed"\n(gdb)\n`);
                  break;
                case "timeout":
                  break;
                default:
                  trace.detached = true;
                  emitOut(`~"[Inferior 1 (Remote target) detached]\\n"\n${token}^done\n(gdb)\n`);
                  break;
              }
            } else {
              emitOut(`${token}^done\n(gdb)\n`);
            }
          }, 2);
          t.unref?.();
          timers.push(t);
        }
        return true;
      },
    };

    proc.kill = (sig?: NodeJS.Signals | number) => {
      proc.killed = true;
      trace.signals.push(sig);
      if (sig === "SIGINT") {
        if (opts.sigintBehavior === "crash") {
          const t = setTimeout(() => finish(1, "SIGINT"), 5);
          t.unref?.();
          timers.push(t);
          return true;
        }
        if (opts.sigintBehavior === "ignore") {
          return true;
        }
        inContinueLoop = false;
        const t = setTimeout(() => {
          emitOut('*stopped,reason="signal-received",signal-name="SIGINT"\n(gdb)\n');
        }, 5);
        t.unref?.();
        timers.push(t);
        return true;
      }
      if (sig === "SIGKILL" && !opts.ignoreKill) {
        const t = setTimeout(() => finish(null, "SIGKILL"), 5);
        t.unref?.();
        timers.push(t);
        return true;
      }
      if ((sig === undefined || sig === "SIGTERM") && !opts.ignoreTerm) {
        const t = setTimeout(() => finish(null, "SIGTERM"), 5);
        t.unref?.();
        timers.push(t);
        return true;
      }
      return true;
    };

    // Emit startup MI prompt.
    const bannerTimer = setTimeout(() => emitOut('(gdb)\n'), 5);
    bannerTimer.unref?.();
    timers.push(bannerTimer);

    return proc;
  };

  return { spawnFn, traces };
}

function createFakeServerProc(opts: { pid?: number; ignoreTerm?: boolean; ignoreKill?: boolean } = {}) {
  const proc: any = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = new EventEmitter();
  proc.pid = opts.pid ?? 52001;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.signals = [] as Array<NodeJS.Signals | number | undefined>;

  const timers: ReturnType<typeof setTimeout>[] = [];
  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    proc.exitCode = code;
    proc.signalCode = signal;
    for (const t of timers) clearTimeout(t);
    proc.emit("exit", code, signal);
  };

  proc.kill = (sig?: NodeJS.Signals | number) => {
    proc.signals.push(sig);
    if (sig === "SIGKILL" && !opts.ignoreKill) {
      const t = setTimeout(() => finish(null, "SIGKILL"), 5);
      t.unref?.();
      timers.push(t);
      return true;
    }
    if ((sig === undefined || sig === "SIGTERM") && !opts.ignoreTerm) {
      const t = setTimeout(() => finish(null, "SIGTERM"), 5);
      t.unref?.();
      timers.push(t);
      return true;
    }
    return true;
  };

  const readyTimer = setTimeout(() => {
    proc.stdout.emit("data", Buffer.from("Listening on TCP/IP port 2331\nWaiting for GDB connection...\n"));
  }, 5);
  readyTimer.unref?.();
  timers.push(readyTimer);

  return proc;
}

async function createServerHarness(opts: {
  gdb?: MockGdbOptions;
  serverProc?: { ignoreTerm?: boolean; ignoreKill?: boolean };
  connectGdb?: boolean;
  startServer?: boolean;
  rttActive?: boolean;
} = {}) {
  const srv = new JLinkMcpServer({
    type: "jlink",
    jlink: {
      device: "CORTEX_M4_SIM",
      serialNumber: "12345678",
      gdbServerCleanupTimeoutMs: 60,
      gdbServerReadyTimeoutMs: 1000,
    },
  });

  const gdbMock = createMockGdbSpawn(opts.gdb);
  (srv as any).gdb.spawnFn = gdbMock.spawnFn;

  const serverProcs: any[] = [];
  (srv as any).processManager.spawnFn = () => {
    const p = createFakeServerProc({ pid: 52000 + serverProcs.length + 1, ...opts.serverProc });
    serverProcs.push(p);
    return p;
  };

  let rttDisconnectCalls = 0;
  let rttConnectedFlag = opts.rttActive ?? false;
  (srv as any).rttClient = {
    isConnected: () => rttConnectedFlag,
    disconnect: () => {
      rttDisconnectCalls++;
      rttConnectedFlag = false;
    },
    clearBuffer: () => {},
    getLines: () => [],
    search: () => [],
    getStats: () => ({ connected: rttConnectedFlag, totalLines: 0, errors: 0, warnings: 0 }),
  };

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "exit-policy-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([
    (srv as any).server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  if (opts.startServer !== false) {
    await client.callTool({ name: "gdb_server_start", arguments: {} });
  }
  if (opts.connectGdb !== false) {
    await client.callTool({ name: "gdb_connect", arguments: {} });
  }
  if (opts.rttActive) {
    (srv as any).probe.rttConnected = true;
  }

  return {
    srv,
    client,
    gdbMock,
    serverProcs,
    get rttDisconnectCalls() { return rttDisconnectCalls; },
    async callExit(name: "gdb_disconnect" | "gdb_server_stop", args: Record<string, unknown> = {}) {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as Array<{ text: string }>).map((c) => c.text).join("\n");
      const jsonIdx = text.indexOf("\n\n{");
      assert.ok(jsonIdx >= 0, `expected ExitOutcome JSON block in reply: ${text}`);
      const outcome = JSON.parse(text.slice(jsonIdx + 2)) as ExitOutcome;
      return { res, text, outcome };
    },
    async close() {
      await client.close().catch(() => {});
      srv.dispose();
    },
  };
}

describe("GDBClient disconnect and child process cleanup", () => {
  test("synchronous disconnect captures proc before clearing field and signals uncooperative child", async () => {
    const gdbMock = createMockGdbSpawn({ ignoreQuit: true });
    const client = new GDBClient("mock-gdb", gdbMock.spawnFn as any);
    const conn = await client.connect("localhost", 2331);
    assert.equal(conn.success, true);

    client.disconnect();
    assert.equal(client.isConnected(), false);
    assert.equal(gdbMock.traces[0].terminated, false);

    // Wait just past the 1000ms escalation timer; prior bug nulled this.proc so SIGTERM never fired.
    await new Promise((r) => setTimeout(r, 1150));
    assert.ok(gdbMock.traces[0].signals.includes("SIGTERM"), "SIGTERM must reach captured child proc");
    assert.equal(gdbMock.traces[0].terminated, true);
  });

  test("disconnectGracefully runs detach before quit and never leaks $vKill on attach", async () => {
    const gdbMock = createMockGdbSpawn();
    const client = new GDBClient("mock-gdb", gdbMock.spawnFn as any);
    await client.connect("localhost", 2331);

    const r = await client.disconnectGracefully({ detach: true, timeoutMs: 300 });
    assert.equal(r.success, true);
    assert.equal(r.detached, true);
    assert.equal(r.quitSent, true);
    assert.equal(r.processExited, true);
    assert.equal(r.forcedKill, false);
    assert.equal(r.exitReason, "clean_detached_exit");
    assert.equal(gdbMock.traces[0].quitWhileAttached, false);
    assert.equal(gdbMock.traces[0].commands.at(-1), "detach");

    // Verify no auto-reconnect after explicit clean disconnect.
    const cmdAfter = await client.command("info registers");
    assert.equal(cmdAfter.success, false);
    assert.equal(gdbMock.traces.length, 1, "must not respawn GDB after disconnect");
  });

  test("disconnectGracefully skips quit (preventing $vKill/$k) and reaps child when detach fails", async () => {
    const gdbMock = createMockGdbSpawn({ detachResult: "timeout" });
    const client = new GDBClient("mock-gdb", gdbMock.spawnFn as any);
    await client.connect("localhost", 2331);

    const r = await client.disconnectGracefully({ detach: true, timeoutMs: 120 });
    assert.equal(r.success, false);
    assert.equal(r.detached, false);
    assert.equal(r.quitSent, false, "must skip quit when detach fails to prevent $vKill/$k");
    assert.equal(r.processExited, true);
    assert.equal(gdbMock.traces[0].quitWhileAttached, false);
    assert.ok(gdbMock.traces[0].signals.includes("SIGTERM"));
  });

  test("interrupt() detects GDB crash during SIGINT rather than falsely reporting Target stopped", async () => {
    const gdbMock = createMockGdbSpawn({ sigintBehavior: "crash" });
    const client = new GDBClient("mock-gdb", gdbMock.spawnFn as any);
    await client.connect("localhost", 2331);

    const run = await client.command("continue", 40);
    assert.equal(run.stopReason, "running");
    const intr = await client.interrupt(200);
    assert.equal(intr.success, false);
    assert.match(intr.error ?? "", /exited or disconnected/i);
  });
});

describe("disarmDebugState write verification and read-only bit handling", () => {
  test("preserves Cortex-M4 read-only capability bits (FP_CTRL=0x260, DWT_FUNCTION1=0x200) when enable bits clear", async () => {
    class VerifiedStub extends StubBackend {
      async writeMemory() { return { success: true, rawOutput: "", output: "" }; }
      async readMemory(addr: number) {
        let word = "00 00 00 00";
        if (addr === 0xe0002000) word = "60 02 00 00"; // 0x00000260
        if (addr === 0xe0001038) word = "00 02 00 00"; // 0x00000200
        const hexAddr = addr.toString(16).toUpperCase().padStart(8, "0");
        const raw = `${hexAddr} = ${word}  ....`;
        return { success: true, rawOutput: raw, output: raw };
      }
    }

    const b = new VerifiedStub();
    const res = await b.disarmDebugState({ verifyReadBack: true });
    assert.equal(res.ok, true);
    assert.equal(res.readOnlyWarnings?.length, 2);
  });

  test("fails verifyReadBack if critical comparator enable or DEMCR trap bit stays armed", async () => {
    class ArmedStub extends StubBackend {
      async writeMemory() { return { success: true, rawOutput: "", output: "" }; }
      async readMemory(addr: number) {
        const word = addr === 0xe0002008 ? "01 10 00 08" : addr === 0xe000edfc ? "01 00 00 00" : "00 00 00 00";
        const hexAddr = addr.toString(16).toUpperCase().padStart(8, "0");
        const raw = `${hexAddr} = ${word}  ....`;
        return { success: true, rawOutput: raw, output: raw };
      }
    }

    const res = await new ArmedStub().disarmDebugState({ verifyReadBack: true });
    assert.equal(res.ok, false);
    assert.ok(res.verifyFailures?.some((f) => f.includes("FP_COMP0")));
    assert.ok(res.verifyFailures?.some((f) => f.includes("DEMCR")));
  });

  test("fails verifyReadBack if readMemory fails or returns unparseable output instead of assuming zero", async () => {
    class UnreadableStub extends StubBackend {
      async writeMemory() { return { success: true, rawOutput: "", output: "" }; }
    }
    const res = await new UnreadableStub().disarmDebugState({ verifyReadBack: true });
    assert.equal(res.ok, false);
    assert.ok((res.verifyFailures?.length ?? 0) > 0);
  });

  test("disarmDebugState fails cleanly if halt() fails instead of issuing writes while running", async () => {
    let writeCalls = 0;
    class RunningStub extends StubBackend {
      async halt() { return { success: false, rawOutput: "", output: "", error: "SIGINT failed" }; }
      async writeMemory() { writeCalls++; return { success: true, rawOutput: "", output: "" }; }
    }
    const res = await new RunningStub().disarmDebugState();
    assert.equal(res.ok, false);
    assert.equal(res.haltedVerified, false);
    assert.equal(writeCalls, 0);
  });
});

describe("MCP exit policies — authorization, ordering, degradation, and handoff", () => {
  test("reset policy validation rejects missing, invalid, and deferred reset requests without touching target", async () => {
    const h = await createServerHarness();
    try {
      const r1 = await h.callExit("gdb_disconnect", { exitPolicy: "reset" });
      assert.equal(r1.res.isError, true);
      assert.equal(r1.outcome.exitRequestSucceeded, false);
      assert.equal(r1.outcome.finalMcuState, "unknown");
      assert.equal(h.gdbMock.traces[0].terminated, false);
      assert.ok(!h.gdbMock.traces[0].commands.some((c) => c.includes("reset")));

      const r2 = await h.callExit("gdb_server_stop", { exitPolicy: "reset", authorizeReset: false });
      assert.equal(r2.res.isError, true);
      assert.equal(h.serverProcs[0].exitCode, null, "unauthorized reset stop must not tear down server");

      const r3 = await h.callExit("gdb_disconnect", { exitPolicy: "reset", authorizeReset: true, resetHalt: false });
      assert.equal(r3.res.isError, true);
      assert.match(r3.text, /deferred/i);
      assert.ok(!h.gdbMock.traces[0].commands.some((c) => c.includes("reset")));

      const badSchema = await h.client.callTool({
        name: "gdb_disconnect",
        arguments: { exitPolicy: "reset", authorizeReset: "yes" as any },
      });
      assert.equal(badSchema.isError, true);
    } finally {
      await h.close();
    }
  });

  test("leave-halted preserves backward-compatible zero-arg API without claiming verified final halted state", async () => {
    const h = await createServerHarness();
    try {
      let haltCalls = 0;
      const probeAny = (h.srv as any).probe;
      const origHalt = probeAny.halt.bind(probeAny);
      probeAny.halt = async () => { haltCalls++; return origHalt(); };

      const { res, text, outcome } = await h.callExit("gdb_disconnect", {});
      assert.notEqual(res.isError, true);
      assert.match(text, /^GDB client disconnected \[exitPolicy=leave-halted\]/);
      assert.equal(outcome.exitPolicy, "leave-halted");
      assert.equal(outcome.exitRequestSucceeded, true);
      assert.equal(outcome.preDetachMcuState, "halted");
      assert.equal(outcome.intendedMcuState, "halted");
      assert.equal(outcome.finalMcuState, "unknown", "never forge confirmed post-detach halted");
      assert.equal(outcome.finalMcuStateConfirmed, false);
      assert.equal(outcome.breakpointsCleared, true);
      assert.equal(outcome.debugHardwareDisarmed, true);
      assert.equal(outcome.gdbDetached, true);
      assert.equal(outcome.gdbProcessExited, true);
      assert.equal(h.gdbMock.traces[0].quitWhileAttached, false);

      // Single probe.halt() call + DHCSR verification (zero duplicate halt in disarmDebugState)
      assert.equal(haltCalls, 1, "clear/disarm path must halt once, never twice");
      const cmds = h.gdbMock.traces[0].commands;
      assert.equal(cmds.filter((c) => c === "x/4bx 0xe000edf0").length, 1);
      assert.ok(!cmds.includes("monitor go"));
      assert.ok(!cmds.some((c) => c.includes("reset")));
    } finally {
      await h.close();
    }
  });

  test("leave-running enforces exact ordering after synchronous resume (stop RTT -> halt -> clear BP -> disarm -> monitor go -> detach -> quit)", async () => {
    const h = await createServerHarness({ rttActive: true });
    try {
      // Simulate prior resume (`continue` leaves targetRunning=true).
      await h.client.callTool({ name: "resume", arguments: {} });
      assert.equal((h.srv as any).gdb.isTargetRunning(), true);

      const { res, outcome } = await h.callExit("gdb_server_stop", { exitPolicy: "leave-running" });
      assert.notEqual(res.isError, true);
      assert.equal(h.rttDisconnectCalls, 1, "must disconnect RTT client before target teardown");
      assert.equal(outcome.exitPolicy, "leave-running");
      assert.equal(outcome.exitRequestSucceeded, true);
      assert.equal(outcome.preDetachMcuState, "running_requested");
      assert.equal(outcome.intendedMcuState, "running");
      assert.equal(outcome.finalMcuState, "unknown", "post-stop physical execution must remain unconfirmed unknown without probe");
      assert.equal(outcome.finalMcuStateConfirmed, false);
      assert.equal(outcome.breakpointsCleared, true);
      assert.equal(outcome.debugHardwareDisarmed, true);
      assert.equal(outcome.gdbDetached, true);
      assert.equal(outcome.gdbProcessExited, true);
      assert.equal(outcome.serverStopped, true);
      assert.equal(outcome.probeReleased, true);

      const trace = h.gdbMock.traces[0];
      assert.ok(
        trace.commands.includes("-exec-interrupt") || trace.signals.includes("SIGINT"),
        "must interrupt running target once (via MI -exec-interrupt in mi-async mode)"
      );
      if (process.platform === "win32") {
        assert.ok(!trace.signals.includes("SIGINT"), "must NEVER use proc.kill('SIGINT') on Windows");
      }
      assert.equal(trace.quitWhileAttached, false);
      assert.ok(!trace.commands.some((c) => c.includes("reset")));

      const cmds = trace.commands;
      const bpIdx = cmds.indexOf("delete breakpoints");
      const demcrPreReadIdx = cmds.indexOf("x/4bx 0xe000edfc");
      const demcrWriteIdx = cmds.indexOf("set {unsigned int}0xe000edfc = 0x1000000");
      const demcrVerifyReadIdx = cmds.lastIndexOf("x/4bx 0xe000edfc");
      const goIdx = cmds.indexOf("monitor go");
      const detachIdx = cmds.indexOf("detach");
      assert.ok(!cmds.includes("set {unsigned int}0xe000edfc = 0x0"), "must NEVER unconditionally zero DEMCR");
      assert.ok(bpIdx > 0 && demcrPreReadIdx > bpIdx && demcrWriteIdx > demcrPreReadIdx && demcrVerifyReadIdx > demcrWriteIdx);
      assert.ok(goIdx > demcrVerifyReadIdx, "monitor go must run strictly AFTER hardware disarm & verify");
      assert.ok(detachIdx > goIdx, "detach must run strictly AFTER monitor go");
      assert.equal(outcome.demcrState?.preAttachRaw, "unknown");
      assert.equal(outcome.demcrState?.beforeCleanup, "0x01000001");
      assert.equal(outcome.demcrState?.afterCleanup, "0x01000000");
      assert.equal(outcome.demcrState?.trcenaPreserved, true);
      assert.equal(
        cmds.filter((c) => c === "continue" || c === "-exec-continue").length,
        1,
        "no second blocking continue before detach"
      );
    } finally {
      await h.close();
    }
  });

  test("monitor go failure never claims running and never uses reset fallback", async () => {
    const h = await createServerHarness({ gdb: { monitorGoResult: "error" } });
    try {
      const { res, outcome } = await h.callExit("gdb_disconnect", { exitPolicy: "leave-running" });
      assert.equal(res.isError, true);
      assert.equal(outcome.exitRequestSucceeded, false);
      assert.equal(outcome.intendedMcuState, "unknown");
      assert.equal(outcome.finalMcuState, "unknown");
      assert.notEqual(outcome.intendedMcuState, "running");
      assert.equal(outcome.gdbDetached, true);
      assert.equal(outcome.gdbProcessExited, true);
      assert.equal(h.gdbMock.traces[0].quitWhileAttached, false);
      assert.ok(!h.gdbMock.traces[0].commands.some((c) => c.includes("reset")));
    } finally {
      await h.close();
    }
  });

  test("detach failure/timeout skips quit ($vKill prevented), reaps GDB, and forces unknown", async () => {
    const h = await createServerHarness({ gdb: { detachResult: "timeout" } });
    try {
      const { res, outcome } = await h.callExit("gdb_server_stop", { exitPolicy: "leave-running" });
      assert.equal(res.isError, true);
      assert.equal(outcome.exitRequestSucceeded, false);
      assert.equal(outcome.gdbDetached, false);
      assert.equal(outcome.gdbProcessExited, true);
      assert.equal(outcome.probeReleased, true);
      assert.equal(outcome.intendedMcuState, "unknown");
      assert.equal(outcome.finalMcuState, "unknown");
      assert.equal(h.gdbMock.traces[0].quitWhileAttached, false);
    } finally {
      await h.close();
    }
  });

  test("cleanup failure (disarm write failure) aborts leave-running before monitor go", async () => {
    const h = await createServerHarness({ gdb: { failWriteAddresses: [0xe0002008] } });
    try {
      const { res, outcome } = await h.callExit("gdb_disconnect", { exitPolicy: "leave-running" });
      assert.equal(res.isError, true);
      assert.equal(outcome.exitRequestSucceeded, false);
      assert.equal(outcome.debugHardwareDisarmed, false);
      assert.equal(outcome.preDetachMcuState, "halted");
      assert.equal(outcome.intendedMcuState, "halted");
      assert.equal(outcome.finalMcuState, "unknown");
      assert.ok(!h.gdbMock.traces[0].commands.includes("monitor go"), "must abort before monitor go");
    } finally {
      await h.close();
    }
  });

  test("unexpected GDB crash degrades both gdb_disconnect and gdb_server_stop to unknown without auto-reconnect", async () => {
    const h = await createServerHarness();
    try {
      h.gdbMock.traces[0].crashNow();
      await new Promise((r) => setTimeout(r, 15));

      const r1 = await h.callExit("gdb_disconnect", { exitPolicy: "leave-running" });
      assert.equal(r1.res.isError, true);
      assert.equal(r1.outcome.breakpointsCleared, false);
      assert.equal(r1.outcome.finalMcuState, "unknown");
      assert.equal(h.gdbMock.traces.length, 1, "must not auto-reconnect crashed GDB");

      const r2 = await h.callExit("gdb_server_stop", {});
      assert.equal(r2.res.isError, true);
      assert.equal(r2.outcome.breakpointsCleared, false);
      assert.equal(r2.outcome.finalMcuState, "unknown");
      assert.equal(r2.outcome.probeReleased, true);
    } finally {
      await h.close();
    }
  });

  test("TCP remote loss during disarm stops hardware writes, skips quit, and yields unknown", async () => {
    const h = await createServerHarness({ gdb: { monitorGoResult: "remote_loss" } });
    try {
      const { res, outcome } = await h.callExit("gdb_server_stop", { exitPolicy: "leave-running" });
      assert.equal(res.isError, true);
      assert.equal(outcome.exitRequestSucceeded, false);
      assert.equal(outcome.intendedMcuState, "unknown");
      assert.equal(outcome.finalMcuState, "unknown");
      assert.equal(outcome.gdbProcessExited, true);
      assert.equal(outcome.probeReleased, true);
      assert.equal(h.gdbMock.traces.length, 1, "no reconnect on remote loss");
    } finally {
      await h.close();
    }
  });

  test("server refuses to exit even after SIGKILL reports probeReleased=false and unknown", async () => {
    const h = await createServerHarness({ serverProc: { ignoreTerm: true, ignoreKill: true } });
    try {
      const { res, outcome } = await h.callExit("gdb_server_stop", { exitPolicy: "leave-running" });
      assert.equal(res.isError, true);
      assert.equal(outcome.exitRequestSucceeded, false);
      assert.equal(outcome.probeReleased, false);
      assert.equal(outcome.intendedMcuState, "unknown");
      assert.equal(outcome.finalMcuState, "unknown");
    } finally {
      await h.close();
    }
  });

  test("consecutive gdb_disconnect -> gdb_server_stop -> gdb_server_stop preserves clean handoff and idempotency", async () => {
    const h = await createServerHarness();
    try {
      const d1 = await h.callExit("gdb_disconnect", { exitPolicy: "leave-running" });
      assert.equal(d1.outcome.exitRequestSucceeded, true);
      assert.equal(d1.outcome.intendedMcuState, "running");

      // Idempotent second gdb_disconnect
      const d2 = await h.callExit("gdb_disconnect", {});
      assert.equal(d2.outcome.exitRequestSucceeded, true);
      assert.equal(d2.outcome.exitPolicy, "leave-running");
      assert.equal(d2.outcome.intendedMcuState, "running");
      assert.equal(h.gdbMock.traces.length, 1);

      // Follow-up gdb_server_stop consumes handoff cleanly without spawning JLinkExe or re-halting
      const s1 = await h.callExit("gdb_server_stop", {});
      assert.notEqual(s1.res.isError, true);
      assert.equal(s1.outcome.exitPolicy, "leave-running");
      assert.equal(s1.outcome.exitRequestSucceeded, true);
      assert.equal(s1.outcome.breakpointsCleared, true);
      assert.equal(s1.outcome.debugHardwareDisarmed, true);
      assert.equal(s1.outcome.gdbDetached, true);
      assert.equal(s1.outcome.serverStopped, true);
      assert.equal(s1.outcome.probeReleased, true);
      assert.equal(s1.outcome.intendedMcuState, "running");
      assert.equal(s1.outcome.finalMcuState, "unknown");

      // Idempotent second gdb_server_stop
      const s2 = await h.callExit("gdb_server_stop", {});
      assert.notEqual(s2.res.isError, true);
      assert.equal(s2.outcome.serverStopped, false);
      assert.equal(s2.outcome.probeReleased, true);
      assert.match(s2.text, /GDB Server was not running/);
    } finally {
      await h.close();
    }
  });

  test("rejects mismatched retrospective leave-running on gdb_server_stop after leave-halted disconnect", async () => {
    const h = await createServerHarness();
    try {
      const d1 = await h.callExit("gdb_disconnect", { exitPolicy: "leave-halted" });
      assert.equal(d1.outcome.exitRequestSucceeded, true);

      const s1 = await h.callExit("gdb_server_stop", { exitPolicy: "leave-running" });
      assert.equal(s1.res.isError, true);
      assert.equal(s1.outcome.exitRequestSucceeded, false);
      assert.equal(s1.outcome.probeReleased, true, "server process still released safely");
      assert.equal(s1.outcome.intendedMcuState, "unknown");
      assert.equal(s1.outcome.finalMcuState, "unknown");
    } finally {
      await h.close();
    }
  });

  test("gdb_server_stop(leave-running) without ever connecting GDB stops server cleanly and refuses running claim", async () => {
    const h = await createServerHarness({ connectGdb: false });
    try {
      const { res, outcome } = await h.callExit("gdb_server_stop", { exitPolicy: "leave-running" });
      assert.equal(res.isError, true);
      assert.equal(outcome.exitRequestSucceeded, false);
      assert.equal(outcome.probeReleased, true);
      assert.equal(outcome.breakpointsCleared, false);
      assert.equal(outcome.intendedMcuState, "unknown");
      assert.equal(outcome.finalMcuState, "unknown");
    } finally {
      await h.close();
    }
  });

  test("clear_breakpoints halts once, clears GDB breakpoints, and verifies CoreDebug disarm", async () => {
    const h = await createServerHarness();
    try {
      let haltCalls = 0;
      const probeAny = (h.srv as any).probe;
      const origHalt = probeAny.halt.bind(probeAny);
      probeAny.halt = async () => { haltCalls++; return origHalt(); };

      const r = await h.client.callTool({ name: "clear_breakpoints", arguments: {} });
      assert.notEqual(r.isError, true);
      const text = (r.content as Array<{ text: string }>).map((c) => c.text).join("\n");
      assert.match(text, /Breakpoints cleared/);
      assert.equal(haltCalls, 1, "clear_breakpoints must call halt() once, not twice");
      assert.ok(h.gdbMock.traces[0].commands.includes("delete breakpoints"));
      assert.ok(h.gdbMock.traces[0].commands.includes("x/4bx 0xe000edfc"));
    } finally {
      await h.close();
    }
  });

  test("halted check recovers via single monitor halt when DHCSR.S_HALT=0 (e.g. after monitor go) and aborts if core refuses halt", async () => {
    // Part A: DHCSR reports running (S_HALT=0) on first read, then halted (S_HALT=1) after fallback monitor halt
    const h1 = await createServerHarness({ gdb: { dhcsrWord: 0x00000001 } });
    try {
      const probeAny = (h1.srv as any).probe;
      let dhcsrChecks = 0;
      const origVerify = probeAny.verifyHalted.bind(probeAny);
      probeAny.verifyHalted = async () => {
        dhcsrChecks++;
        return dhcsrChecks === 1 ? false : true;
      };
      const { res, outcome } = await h1.callExit("gdb_disconnect", { exitPolicy: "leave-halted" });
      assert.notEqual(res.isError, true);
      assert.equal(outcome.exitRequestSucceeded, true);
      assert.equal(h1.gdbMock.traces[0].commands.filter((c) => c === "monitor halt").length, 1);
      assert.ok(origVerify !== undefined);
    } finally {
      await h1.close();
    }

    // Part B: DHCSR.S_HALT stays 0 even after fallback monitor halt -> abort before disarm/go & mark unknown
    const h2 = await createServerHarness({ gdb: { dhcsrWord: 0x00000001 } });
    try {
      const { res, outcome } = await h2.callExit("gdb_server_stop", { exitPolicy: "leave-running" });
      assert.equal(res.isError, true);
      assert.equal(outcome.exitRequestSucceeded, false);
      assert.equal(outcome.preDetachMcuState, "unknown");
      assert.equal(outcome.intendedMcuState, "unknown");
      assert.equal(outcome.finalMcuState, "unknown");
      assert.equal(outcome.breakpointsCleared, false);
      assert.equal(outcome.debugHardwareDisarmed, false);
      assert.equal(outcome.probeReleased, true);
      assert.equal(h2.gdbMock.traces[0].quitWhileAttached, false);
      assert.ok(!h2.gdbMock.traces[0].commands.includes("monitor go"));
    } finally {
      await h2.close();
    }
  });
});
