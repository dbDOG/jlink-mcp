import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { JLinkMcpServer, ShortHaltExperimentOutcome } from "../../src/mcp/server";
import { GDBClient } from "../../src/gdb/gdb-client";
import { JLinkBackend, JLinkConfig } from "../../src/probe/jlink";
import { ProbeBackend, CommandResult, ProbeType, DisarmDebugResult } from "../../src/probe/backend";
import { analyzeSeggerHaltLogText, analyzeSeggerHaltLogFile } from "../../src/probe/segger-log";
import { ProcessManager } from "../../src/utils/process-manager";

interface MockGdbBehavior {
  preWarmFail?: "error" | "exit_early";
  attachFail?: boolean;
  initialS_HALT?: boolean;
  afterHaltS_HALT?: boolean;
  fpCtrlCap?: number;
  dwtCtrlCap?: number;
  readBackOverrides?: Record<number, number>;
  failWriteAddrs?: number[];
  failClearBreakpoints?: boolean;
  failGo?: boolean;
  failDetach?: boolean;
  commandDelayMs?: number;
}

function createMockExperimentGdb(timeline: string[], behavior: MockGdbBehavior = {}) {
  const traces: Array<{
    args: string[];
    commands: string[];
    rawWrites: string[];
    terminated: boolean;
    signal?: string;
    exitCode?: number | null;
  }> = [];

  const spawnFn = (_exe: string, args: string[]) => {
    const proc = new EventEmitter() as any;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();

    const trace = {
      args: [...args],
      commands: [] as string[],
      rawWrites: [] as string[],
      terminated: false,
      exitCode: null as number | null,
    };
    traces.push(trace);
    timeline.push("gdb:spawn");

    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.pid = 41000 + traces.length;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.killed = false;

    const finishExit = (code: number | null, signal?: string) => {
      if (trace.terminated) return;
      trace.terminated = true;
      proc.exitCode = code;
      if (signal) proc.signalCode = signal;
      proc.killed = true;
      timeline.push(`gdb:exit:${code ?? signal ?? "null"}`);
      proc.emit("exit", code, signal ?? null);
    };

    proc.kill = (sig?: string) => {
      timeline.push(`gdb:kill:${sig ?? "SIGTERM"}`);
      setImmediate(() => finishExit(null, sig || "SIGTERM"));
      return true;
    };

    if (behavior.preWarmFail === "error") {
      setImmediate(() => proc.emit("error", new Error("ENOENT: mock gdb missing")));
    } else if (behavior.preWarmFail === "exit_early") {
      setImmediate(() => finishExit(1));
    } else {
      setImmediate(() => {
        timeline.push("gdb:ready");
        stdout.write("=thread-group-added,id=\"i1\"\n(gdb)\n");
      });
    }

    const regMem = new Map<number, number>();
    // Defaults for capability probes & DHCSR
    const sHaltBit = behavior.initialS_HALT === false ? 0 : (1 << 17);
    regMem.set(0xe000edf0, 0x00010003 | sHaltBit);
    regMem.set(0xe0002000, behavior.fpCtrlCap ?? 0x00000260); // 6 code + 2 lit = 8 comparators
    regMem.set(0xe0001000, behavior.dwtCtrlCap ?? 0x40000000); // 4 comparators

    let buf = "";
    stdin.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      trace.rawWrites.push(text);
      buf += text;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const m = trimmed.match(/^(\d+)\s+(.+)$/);
        const token = m ? m[1] : "";
        const cmd = m ? m[2] : trimmed;
        trace.commands.push(cmd);
        timeline.push(`gdb:cmd:${cmd}`);

        const reply = () => {
          if (trace.terminated) return;

          if (cmd.startsWith("target remote")) {
            if (behavior.attachFail) {
              stdout.write(`${token}^error,msg="Remote connection timed out"\n(gdb)\n`);
              return;
            }
            stdout.write(
              `~"Remote debugging using localhost:2331\\n"\n` +
                `*stopped,reason="signal-received",signal-name="SIGTRAP"\n` +
                `${token}^done\n(gdb)\n`
            );
            return;
          }

          if (cmd === "set mi-async on") {
            stdout.write(`${token}^done\n(gdb)\n`);
            return;
          }

          if (cmd === "monitor halt") {
            if (behavior.afterHaltS_HALT !== false) {
              regMem.set(0xe000edf0, 0x00030003);
            }
            stdout.write(`${token}^done\n(gdb)\n`);
            return;
          }

          const setMatch = cmd.match(/^set \{unsigned int\}0x([0-9a-fA-F]+) = 0x([0-9a-fA-F]+)$/);
          if (setMatch) {
            const addr = parseInt(setMatch[1], 16) >>> 0;
            const val = parseInt(setMatch[2], 16) >>> 0;
            if (behavior.failWriteAddrs?.includes(addr)) {
              stdout.write(`${token}^error,msg="Cannot access memory at address"\n(gdb)\n`);
              return;
            }
            regMem.set(addr, val);
            stdout.write(`${token}^done\n(gdb)\n`);
            return;
          }

          const xMatch = cmd.match(/^x\/(\d+)wx 0x([0-9a-fA-F]+)$/);
          if (xMatch) {
            const count = parseInt(xMatch[1], 10);
            const startAddr = parseInt(xMatch[2], 16) >>> 0;
            const linesOut: string[] = [];
            for (let i = 0; i < count; i += 4) {
              const rowAddr = (startAddr + i * 4) >>> 0;
              const chunkWords: string[] = [];
              for (let j = i; j < Math.min(i + 4, count); j++) {
                const a = (startAddr + j * 4) >>> 0;
                const val =
                  behavior.readBackOverrides && a in behavior.readBackOverrides
                    ? behavior.readBackOverrides[a] >>> 0
                    : (regMem.get(a) ?? 0) >>> 0;
                chunkWords.push(`0x${val.toString(16).padStart(8, "0")}`);
              }
              linesOut.push(`~"0x${rowAddr.toString(16).padStart(8, "0")}:\\t${chunkWords.join("\\t")}\\n"`);
            }
            stdout.write(`${linesOut.join("\n")}\n${token}^done\n(gdb)\n`);
            return;
          }

          if (cmd === "info registers pc lr xpsr") {
            stdout.write(`~"pc             0x8001234\\t0x8001234\\n"~"lr             0x8000abc\\t0x8000abc\\n"\n${token}^done\n(gdb)\n`);
            return;
          }

          if (cmd === "delete breakpoints") {
            if (behavior.failClearBreakpoints) {
              stdout.write(`${token}^error,msg="Failed to delete breakpoints"\n(gdb)\n`);
              return;
            }
            stdout.write(`${token}^done\n(gdb)\n`);
            return;
          }

          if (cmd === "monitor go") {
            if (behavior.failGo) {
              stdout.write(`${token}^error,msg="monitor go refused"\n(gdb)\n`);
              return;
            }
            stdout.write(`~"Starting target CPU...\\n"\n${token}^done\n(gdb)\n`);
            return;
          }

          if (cmd === "detach") {
            if (behavior.failDetach) {
              stdout.write(`${token}^error,msg="detach refused"\n(gdb)\n`);
              return;
            }
            stdout.write(`~"Detaching from target\\n"\n${token}^done\n(gdb)\n`);
            return;
          }

          if (cmd === "quit") {
            stdout.write(`${token}^exit\n`);
            setImmediate(() => finishExit(0));
            return;
          }

          stdout.write(`${token}^done\n(gdb)\n`);
        };

        const delay = behavior.commandDelayMs ?? 0;
        if (delay > 0) setTimeout(reply, delay);
        else setImmediate(reply);
      }
    });

    return proc;
  };

  return { spawnFn, traces };
}

interface MockServerBehavior {
  failStart?: boolean;
  startDelayMs?: number;
  seggerLogContent?: string | null; // null => do not create file
  leaveStuckOnKill?: boolean;
}

function defaultSeggerLog(haltMs: number, goMs: number, extraLines: string[] = []): string {
  const fmt = (ms: number) => {
    const secs = Math.floor(ms / 1000);
    const rem = (ms - secs * 1000).toFixed(3).padStart(7, "0");
    return `${String(secs).padStart(3, "0")}:${rem}`;
  };
  return [
    `02-00000000-00-00000100-001E: T2CE0 ${fmt(haltMs)} JLINK_Halt()`,
    `02-00000000-00-00000150-0025: T2CE0 ${fmt(haltMs + 45.2)} - 45.200ms returns 0x00`,
    ...extraLines,
    `02-00000000-00-00000250-003D: T16B4 ${fmt(goMs)} JLINK_GoEx(MaxEmulInsts = -1, Flags = 0x00)`,
    `02-00000000-00-00000265-001D: T16B4 ${fmt(goMs + 12.5)} - 12.500ms `,
    `00-000003B8-00-00000270-0005: $D#44`,
    `01-000003B8-00-00000270-0006: $OK#9a`,
  ].join("\n");
}

function createMockServerSpawn(timeline: string[], behavior: MockServerBehavior = {}) {
  const spawns: Array<{ command: string; args: string[]; logPath: string | null; killed: boolean }> = [];

  const spawnFn = (command: string, args: string[]) => {
    const proc = new EventEmitter() as any;
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new PassThrough();
    proc.pid = 52000 + spawns.length + 1;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.killed = false;

    const logIdx = args.indexOf("-log");
    const logPath = logIdx >= 0 ? args[logIdx + 1] : null;
    const record = { command, args: [...args], logPath, killed: false };
    spawns.push(record);
    timeline.push("server:spawn");

    proc.kill = (sig?: string) => {
      record.killed = true;
      timeline.push(`server:kill:${sig ?? "SIGTERM"}`);
      if (logPath && behavior.seggerLogContent !== null) {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        fs.writeFileSync(
          logPath,
          behavior.seggerLogContent ?? defaultSeggerLog(100, 285.4),
          "utf8"
        );
      }
      if (!behavior.leaveStuckOnKill) {
        setImmediate(() => {
          if (proc.exitCode !== null || proc.signalCode !== null) return;
          proc.exitCode = sig === "SIGKILL" ? null : 0;
          proc.signalCode = sig === "SIGKILL" ? "SIGKILL" : null;
          timeline.push("server:exit");
          proc.emit("exit", proc.exitCode, proc.signalCode);
        });
      }
      return true;
    };

    const emitStartup = () => {
      if (behavior.failStart) {
        proc.stdout.write("Connecting to J-Link...\nERROR: Could not connect to target.\n");
        setImmediate(() => {
          proc.exitCode = 1;
          timeline.push("server:exit:1");
          proc.emit("exit", 1, null);
        });
        return;
      }
      proc.stdout.write(
        "Connecting to J-Link...\n" +
          "Connected to target\n" +
          "Listening on TCP/IP port 2331\n" +
          "Waiting for GDB connection...\n"
      );
      timeline.push("server:ready");
    };

    const delay = behavior.startDelayMs ?? 10;
    setTimeout(emitStartup, delay);
    return proc;
  };

  return { spawnFn, spawns };
}

async function createExperimentHarness(options: {
  gdb?: MockGdbBehavior;
  server?: MockServerBehavior;
  jlinkOverrides?: Partial<JLinkConfig>;
} = {}) {
  const timeline: string[] = [];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "jlink-short-halt-"));
  const gdbMock = createMockExperimentGdb(timeline, options.gdb);
  const srvMock = createMockServerSpawn(timeline, options.server);

  const pm = new ProcessManager(srvMock.spawnFn as any);
  const cfg: Partial<JLinkConfig> = {
    device: "CORTEX-M4_GENERIC",
    interface: "SWD",
    speed: 1000,
    gdbPort: 2331,
    rttTelnetPort: 19021,
    swoTelnetPort: 2332,
    gdbServerRetryDelayMs: 10,
    gdbServerErrorExitGraceMs: 20,
    gdbServerCleanupTimeoutMs: 100,
    ...options.jlinkOverrides,
  };

  const srv = new JLinkMcpServer({ type: "jlink", jlink: cfg });
  const backend = new JLinkBackend(cfg, pm);
  const gdbClient = new GDBClient("arm-none-eabi-gdb", gdbMock.spawnFn as any);
  backend.setGdbBridge(gdbClient);
  (srv as any).processManager = pm;
  (srv as any).probe = backend;
  (srv as any).gdb = gdbClient;

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "short-halt-test", version: "1.0.0" });
  await Promise.all([(srv as any).server.connect(serverTransport), client.connect(clientTransport)]);

  const callShortHalt = async (args: Record<string, unknown> = {}) => {
    const res = await client.callTool({
      name: "gdb_short_halt_experiment",
      arguments: { logDir: tempDir, ...args },
    });
    const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    const jsonStart = text.indexOf("\n\n{");
    const outcome = jsonStart >= 0 ? (JSON.parse(text.slice(jsonStart + 2)) as ShortHaltExperimentOutcome) : null;
    return { res, text, outcome };
  };

  const close = async () => {
    await client.close().catch(() => {});
    await srv.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  };

  return { srv, backend, gdbClient, client, timeline, gdbMock, srvMock, tempDir, callShortHalt, close };
}

describe("analyzeSeggerHaltLogText parser", () => {
  test("computes accurate JLINK_Halt -> JLINK_GoEx duration and verifies $D without $vKill/$k", () => {
    const raw = [
      "02-00000000-00-00000381-001E: T2CE0 000:384.840 JLINK_Halt()",
      "02-00000000-00-00000458-0028: T2CE0 000:458.649 - 73.807ms returns 0x00",
      "02-00000000-00-054641-003D: T16B4 054:644.232 JLINK_GoEx(MaxEmulInsts = -1, Flags = 0x00)",
      "02-00000000-00-054659-001D: T16B4 054:661.960 - 17.733ms ",
      "00-000003B8-00-00054682-0005: $D#44",
      "01-000003B8-00-00054682-0006: $OK#9a",
    ].join("\n");

    const res = analyzeSeggerHaltLogText(raw, "mock.log", 2000);
    assert.equal(res.logExists, true);
    assert.equal(res.validSingleHaltGoSequence, true);
    assert.equal(res.haltCallMs, 384.84);
    assert.equal(res.goCallMs, 54644.232);
    assert.equal(res.haltDurationMs, 54259.392);
    assert.equal(res.withinBudget, false);
    assert.equal(res.detachPacketDetected, true);
    assert.equal(res.vKillOrKillPacketDetected, false);
    assert.equal(res.unintendedResetDetected, false);
    assert.equal(res.secondaryHaltDetected, false);
  });

  test("rejects missing go, secondary halt, JLINK_Reset, and $vKill/$k", () => {
    const badRaw = [
      "02-00000000-00-00000100-001E: T2CE0 000:100.000 JLINK_Halt()",
      "02-00000000-00-00000200-001E: T2CE0 000:200.000 JLINK_Halt()",
      "02-00000000-00-00000300-001E: T2CE0 000:300.000 JLINK_Reset()",
      "00-000003B8-00-00000400-0005: $vKill;1#00",
    ].join("\n");
    const res = analyzeSeggerHaltLogText(badRaw, "bad.log", 2000);
    assert.equal(res.validSingleHaltGoSequence, false);
    assert.equal(res.haltDurationMs, null);
    assert.equal(res.secondaryHaltDetected, true);
    assert.equal(res.unintendedResetDetected, true);
    assert.equal(res.vKillOrKillPacketDetected, true);
    assert.equal(res.withinBudget, false);
  });

  test("reports missing SEGGER log file conservatively", () => {
    const res = analyzeSeggerHaltLogFile(path.join(os.tmpdir(), "nonexistent-segger-xyz.log"), 2000);
    assert.equal(res.logExists, false);
    assert.equal(res.haltDurationMs, null);
    assert.equal(res.withinBudget, false);
  });
});

describe("GDBClient preWarm / attachRemote & fast disarmDebugState", () => {
  test("preWarm waits for (gdb) without touching target, then attachRemote connects cleanly", async () => {
    const timeline: string[] = [];
    const gdbMock = createMockExperimentGdb(timeline);
    const client = new GDBClient("arm-none-eabi-gdb", gdbMock.spawnFn as any);

    const warm = await client.preWarm();
    assert.equal(warm.success, true);
    assert.equal(client.isPreWarmed(), true);
    assert.equal(client.isConnected(), false);
    assert.deepEqual(gdbMock.traces[0].commands, [], "preWarm must send zero remote commands");

    const attach = await client.attachRemote("localhost", 2331);
    assert.equal(attach.success, true);
    assert.equal(client.isPreWarmed(), false);
    assert.equal(client.isConnected(), true);
    assert.deepEqual(gdbMock.traces[0].commands, ["set mi-async on", "target remote localhost:2331"]);

    await client.disconnectGracefully({ detach: true });
    assert.equal(gdbMock.traces[0].terminated, true);
  });

  test("fastBatch disarmDebugState uses batch word reads, honors FPB/DWT capability counts, and catches armed traps", async () => {
    const sent: string[] = [];
    const registers = new Map<number, number>([
      [0xe0002000, 0x00000060], // FPB: 6 code + 0 lit = 6 comparators
      [0xe0001000, 0x20000000], // DWT: 2 comparators
      [0xe0002020, 0x00000001], // unimplemented FP_COMP6 RO/ignored when cap=6
      [0xe0001048, 0x0000000f], // unimplemented DWT_FUNCTION2 RO/ignored when cap=2
    ]);

    const mockBridge = {
      isConnected: () => true,
      command: async (cmd: string) => {
        sent.push(cmd);
        const wm = cmd.match(/^set \{unsigned int\}0x([0-9a-fA-F]+) = 0x([0-9a-fA-F]+)$/);
        if (wm) {
          const addr = parseInt(wm[1], 16) >>> 0;
          const val = parseInt(wm[2], 16) >>> 0;
          registers.set(addr, addr === 0xe0001028 ? 0x00000200 : addr === 0xe0002000 ? 0x00000060 : val);
          return { success: true, output: "" };
        }
        const xm = cmd.match(/^x\/(\d+)wx 0x([0-9a-fA-F]+)$/);
        if (xm) {
          const n = parseInt(xm[1], 10);
          const base = parseInt(xm[2], 16) >>> 0;
          const vals = Array.from({ length: n }, (_, i) => `0x${(registers.get(base + i * 4) ?? 0).toString(16).padStart(8, "0")}`);
          return { success: true, output: `0x${base.toString(16).padStart(8, "0")}:\t${vals.join("\t")}` };
        }
        return { success: true, output: "" };
      },
    };

    const pm = new ProcessManager();
    const backend = new JLinkBackend({ device: "CORTEX-M4_GENERIC", interface: "SWD", speed: 1000 }, pm);
    backend.setGdbBridge(mockBridge);

    const okRes: DisarmDebugResult = await backend.disarmDebugState({
      skipHalt: true,
      verifyReadBack: true,
      fastBatch: true,
      allowReconnect: false,
      throttleMs: 0,
    });
    assert.equal(okRes.ok, true);
    assert.ok(sent.includes("x/6wx 0xe0002008"), "must batch-read implemented FP_COMP0..5 in one command");
    assert.ok(!sent.some((c) => c.includes("0xe0002020")), "must not treat unimplemented FP_COMP6 as write failure");
    assert.ok(!sent.some((c) => c.includes("0xe0001048")), "must not treat unimplemented DWT_FUNCTION2 as write failure");
    assert.ok(okRes.readOnlyWarnings?.some((w) => w.includes("DWT_FUNCTION0")));

    // Now simulate FP_COMP0 remaining armed after write -> must fail verification!
    registers.set(0xe0002008, 0x00000001);
    const failBridge = {
      ...mockBridge,
      command: async (cmd: string) => {
        if (cmd === "set {unsigned int}0xe0002008 = 0x0") return { success: true, output: "" };
        return mockBridge.command(cmd);
      },
    };
    backend.setGdbBridge(failBridge);
    const badRes = await backend.disarmDebugState({
      skipHalt: true,
      verifyReadBack: true,
      fastBatch: true,
      allowReconnect: false,
      throttleMs: 0,
    });
    assert.equal(badRes.ok, false);
    assert.ok(badRes.verifyFailures?.some((f) => f.includes("FP_COMP0")));
  });
});

describe("gdb_short_halt_experiment atomic MCP workflow", () => {
  test("pre-warms GDB before server spawn, runs maxAttempts=1, fast disarm + monitor go, clean exit & within-budget SEGGER duration", async () => {
    const h = await createExperimentHarness({
      server: { seggerLogContent: defaultSeggerLog(120, 305.25) },
    });
    try {
      const { res, outcome } = await h.callShortHalt({ haltBudgetMs: 2000 });
      assert.notEqual(res.isError, true);
      assert.ok(outcome);
      assert.equal(outcome.experimentSucceeded, true);
      assert.equal(outcome.budgetSatisfied, true);
      assert.equal(outcome.timingGuarantee, "best-effort-soft-budget");
      assert.equal(outcome.haltDurationMs, 185.25);
      assert.equal(outcome.finalMcuState, "unknown");
      assert.equal(outcome.finalMcuStateConfirmed, false);
      assert.equal(outcome.preWarmSucceeded, true);
      assert.equal(outcome.serverStarted, true);
      assert.equal(outcome.attached, true);
      assert.equal(outcome.haltedVerified, true);
      assert.equal(outcome.breakpointsCleared, true);
      assert.equal(outcome.debugHardwareDisarmed, true);
      assert.equal(outcome.goIssued, true);
      assert.equal(outcome.goAcknowledged, true);
      assert.equal(outcome.gdbDetached, true);
      assert.equal(outcome.gdbProcessExited, true);
      assert.equal(outcome.serverStopped, true);
      assert.equal(outcome.probeReleased, true);

      // Single-shot GDB Server (maxAttempts=1) and unique -log
      assert.equal(h.srvMock.spawns.length, 1);
      assert.ok(h.srvMock.spawns[0].args.includes("-log"));

      // Pre-warm strictly precedes server spawn, which precedes target remote
      const idxReady = h.timeline.indexOf("gdb:ready");
      const idxServer = h.timeline.indexOf("server:spawn");
      const idxRemote = h.timeline.indexOf("gdb:cmd:target remote localhost:2331");
      assert.ok(idxReady >= 0 && idxServer > idxReady && idxRemote > idxServer);

      // No reset or $vKill/$k
      const cmds = h.gdbMock.traces[0].commands;
      assert.ok(!cmds.some((c) => /reset/i.test(c)));
      assert.deepEqual(cmds.slice(-3), ["monitor go", "detach", "quit"]);
    } finally {
      await h.close();
    }
  });

  test("rejects unconfigured/conflicting settings and works portably across non-AT32 targets without serial requirement", async () => {
    // 1. Missing device
    const hUnset = await createExperimentHarness({ jlinkOverrides: { device: "Unspecified" } });
    try {
      const { res, outcome } = await hUnset.callShortHalt({});
      assert.equal(res.isError, true);
      assert.equal(outcome?.preWarmSucceeded, false);
      assert.equal(hUnset.gdbMock.traces.length, 0);
      assert.equal(hUnset.srvMock.spawns.length, 0);
    } finally {
      await hUnset.close();
    }

    // 2. Conflicting interface JTAG vs SWD
    const hJtag = await createExperimentHarness({ jlinkOverrides: { interface: "JTAG" } });
    try {
      const { res, outcome } = await hJtag.callShortHalt({});
      assert.equal(res.isError, true);
      assert.match(outcome?.errors.join("; ") ?? "", /SWD/i);
      assert.equal(hJtag.srvMock.spawns.length, 0);
    } finally {
      await hJtag.close();
    }

    // 3. Generic second MCU (NRF52840_XXAA, no serial number) passes cleanly
    const hGeneric = await createExperimentHarness({
      jlinkOverrides: { device: "NRF52840_XXAA", serialNumber: undefined, speed: 4000 },
      server: { seggerLogContent: defaultSeggerLog(50, 140) },
    });
    try {
      const { res, outcome } = await hGeneric.callShortHalt({});
      assert.notEqual(res.isError, true);
      assert.equal(outcome?.config.device, "NRF52840_XXAA");
      assert.equal(outcome?.budgetSatisfied, true);

      // Requiring serial when unset fails preflight cleanly
      const { res: rSerial } = await hGeneric.callShortHalt({ requireSerialNumber: true });
      assert.equal(rSerial.isError, true);
    } finally {
      await hGeneric.close();
    }
  });

  test("invalidates result when SEGGER log halt duration exceeds haltBudgetMs even if Node timer is fast", async () => {
    const h = await createExperimentHarness({
      server: { seggerLogContent: defaultSeggerLog(100, 2650.75) },
    });
    try {
      const { res, outcome } = await h.callShortHalt({ haltBudgetMs: 2000 });
      assert.equal(res.isError, true);
      assert.equal(outcome?.experimentSucceeded, false);
      assert.equal(outcome?.budgetSatisfied, false);
      assert.equal(outcome?.haltDurationMs, 2550.75);
      assert.equal(outcome?.seggerLog?.withinBudget, false);
      assert.equal(outcome?.finalMcuState, "unknown");
      assert.equal(outcome?.serverStopped, true);
    } finally {
      await h.close();
    }
  });

  test("aborts monitor go when hardware disarm readback fails, detaches cleanly, and stops server", async () => {
    const h = await createExperimentHarness({
      gdb: { readBackOverrides: { 0xe000edfc: 0x00000001 } }, // VC_CORERESET stuck armed
      server: { seggerLogContent: [
        "02-00000000-00-00000100-001E: T2CE0 000:100.000 JLINK_Halt()",
        "00-000003B8-00-00000270-0005: $D#44",
        "01-000003B8-00-00000270-0006: $OK#9a",
      ].join("\n") },
    });
    try {
      const { res, outcome } = await h.callShortHalt({});
      assert.equal(res.isError, true);
      assert.equal(outcome?.debugHardwareDisarmed, false);
      assert.equal(outcome?.goIssued, false);
      assert.equal(outcome?.goAcknowledged, false);
      assert.equal(outcome?.intendedMcuState, "halted");
      assert.equal(outcome?.gdbDetached, true);
      assert.equal(outcome?.gdbProcessExited, true);
      assert.equal(outcome?.serverStopped, true);
      assert.equal(outcome?.finalMcuState, "unknown");
      assert.ok(!h.gdbMock.traces[0].commands.includes("monitor go"));
    } finally {
      await h.close();
    }
  });

  test("handles monitor go failure and detach failure (skipping quit / avoiding $vKill)", async () => {
    // monitor go failure
    const hGoFail = await createExperimentHarness({ gdb: { failGo: true } });
    try {
      const { res, outcome } = await hGoFail.callShortHalt({});
      assert.equal(res.isError, true);
      assert.equal(outcome?.goIssued, true);
      assert.equal(outcome?.goAcknowledged, false);
      assert.equal(outcome?.serverStopped, true);
      assert.equal(outcome?.finalMcuState, "unknown");
      assert.ok(!hGoFail.gdbMock.traces[0].commands.some((c) => /reset/i.test(c)));
    } finally {
      await hGoFail.close();
    }

    // detach failure -> MUST NOT send quit afterwards
    const hDetachFail = await createExperimentHarness({ gdb: { failDetach: true } });
    try {
      const { res, outcome } = await hDetachFail.callShortHalt({});
      assert.equal(res.isError, true);
      assert.equal(outcome?.goAcknowledged, true);
      assert.equal(outcome?.gdbDetached, false);
      assert.equal(outcome?.gdbProcessExited, true);
      assert.equal(outcome?.serverStopped, true);
      assert.equal(outcome?.finalMcuState, "unknown");
      const cmds = hDetachFail.gdbMock.traces[0].commands;
      assert.equal(cmds[cmds.length - 1], "detach");
      assert.ok(!cmds.includes("quit"), "must skip quit on failed detach so GDB never sends $vKill/$k");
    } finally {
      await hDetachFail.close();
    }
  });

  test("cleans up pre-warmed GDB when server startup fails (maxAttempts=1) and handles missing SEGGER log", async () => {
    const hSrvFail = await createExperimentHarness({ server: { failStart: true } });
    try {
      const { res, outcome } = await hSrvFail.callShortHalt({});
      assert.equal(res.isError, true);
      assert.equal(hSrvFail.srvMock.spawns.length, 1, "must never retry GDB Server start");
      assert.equal(outcome?.preWarmSucceeded, true);
      assert.equal(outcome?.serverStarted, false);
      assert.equal(outcome?.gdbProcessExited, true);
      assert.equal(outcome?.finalMcuState, "unknown");
      assert.ok(hSrvFail.gdbMock.traces[0].terminated);
    } finally {
      await hSrvFail.close();
    }

    // Server ran & succeeded, but SEGGER log missing -> budgetSatisfied MUST be false
    const hNoLog = await createExperimentHarness({ server: { seggerLogContent: null } });
    try {
      const { res, outcome } = await hNoLog.callShortHalt({});
      assert.equal(res.isError, true);
      assert.equal(outcome?.haltDurationMs, null);
      assert.equal(outcome?.budgetSatisfied, false);
      assert.equal(outcome?.finalMcuState, "unknown");
    } finally {
      await hNoLog.close();
    }
  });

  test("skips optional minimal-core read when soft budget approaches reserve, without skipping mandatory cleanup", async () => {
    const hTight = await createExperimentHarness({
      server: { startDelayMs: 60, seggerLogContent: defaultSeggerLog(100, 260) },
    });
    try {
      const { res, outcome } = await hTight.callShortHalt({
        inspectProfile: "minimal-core",
        haltBudgetMs: 600,
        minReserveForCleanupMs: 590,
      });
      assert.notEqual(res.isError, true);
      assert.ok(outcome?.skippedOptionalChecks.includes("minimal-core"));
      assert.equal(outcome?.breakpointsCleared, true);
      assert.equal(outcome?.debugHardwareDisarmed, true);
      assert.equal(outcome?.budgetSatisfied, true);
      assert.ok(!hTight.gdbMock.traces[0].commands.includes("info registers pc lr xpsr"));
    } finally {
      await hTight.close();
    }

    const hAmple = await createExperimentHarness({
      server: { seggerLogContent: defaultSeggerLog(100, 260) },
    });
    try {
      const { res, outcome } = await hAmple.callShortHalt({
        inspectProfile: "minimal-core",
        haltBudgetMs: 5000,
        minReserveForCleanupMs: 300,
      });
      assert.notEqual(res.isError, true);
      assert.equal(outcome?.skippedOptionalChecks.length, 0);
      assert.ok(outcome?.optionalReadSummary?.regs?.includes("0x8001234"));
      assert.ok(hAmple.gdbMock.traces[0].commands.includes("info registers pc lr xpsr"));
    } finally {
      await hAmple.close();
    }
  });

  test("rejects busy probe/session, aborts monitor go on delete-breakpoints failure, and flags SEGGER $vKill/reset violations", async () => {
    // 1. Busy session (pre-connected GDB client)
    const hBusy = await createExperimentHarness({});
    try {
      await hBusy.gdbClient.preWarm();
      const { res, outcome } = await hBusy.callShortHalt({});
      assert.equal(res.isError, true);
      assert.match(outcome?.errors.join("; ") ?? "", /already open/i);
      assert.equal(hBusy.srvMock.spawns.length, 0);
      await hBusy.gdbClient.discardPreWarmed({ sendQuit: true });
    } finally {
      await hBusy.close();
    }

    // 2. delete breakpoints failure -> must abort monitor go
    const hBpFail = await createExperimentHarness({ gdb: { failClearBreakpoints: true } });
    try {
      const { res, outcome } = await hBpFail.callShortHalt({});
      assert.equal(res.isError, true);
      assert.equal(outcome?.breakpointsCleared, false);
      assert.equal(outcome?.goIssued, false);
      assert.equal(outcome?.intendedMcuState, "halted");
      assert.equal(outcome?.serverStopped, true);
      assert.ok(!hBpFail.gdbMock.traces[0].commands.includes("monitor go"));
    } finally {
      await hBpFail.close();
    }

    // 3. SEGGER log fast Halt->Go (100ms) BUT recorded $vKill / JLINK_Reset -> must fail validation
    const hBadSegger = await createExperimentHarness({
      server: {
        seggerLogContent: defaultSeggerLog(100, 200, [
          "02-00000000-00-00000150-001E: T2CE0 000:150.000 JLINK_Reset()",
          "00-000003B8-00-00000280-0009: $vKill;1#00",
        ]),
      },
    });
    try {
      const { res, outcome } = await hBadSegger.callShortHalt({ haltBudgetMs: 2000 });
      assert.equal(res.isError, true);
      assert.equal(outcome?.budgetSatisfied, false);
      assert.equal(outcome?.seggerLog?.unintendedResetDetected, true);
      assert.equal(outcome?.seggerLog?.vKillOrKillPacketDetected, true);
    } finally {
      await hBadSegger.close();
    }
  });
});
