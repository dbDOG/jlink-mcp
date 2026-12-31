import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  DEMCR_ADDR,
  DEMCR_FAULT_VC_MASK,
  DEMCR_MON_MASK,
  DEMCR_SESSION_OWNED_CLEAR_MASK,
  DEMCR_TRCENA_MASK,
  DEMCR_VC_CORERESET_MASK,
  DisarmDebugResult,
  GdbBridge,
} from "../../src/probe/backend";
import { JLinkBackend, JLinkConfig } from "../../src/probe/jlink";
import { JLinkMcpServer, ExitOutcome, ShortHaltExperimentOutcome } from "../../src/mcp/server";
import { ProcessManager } from "../../src/utils/process-manager";
import { StubBackend } from "../helpers";

function leBytes(val: number): string {
  const u = val >>> 0;
  return [
    (u & 0xff).toString(16).padStart(2, "0"),
    ((u >>> 8) & 0xff).toString(16).padStart(2, "0"),
    ((u >>> 16) & 0xff).toString(16).padStart(2, "0"),
    ((u >>> 24) & 0xff).toString(16).padStart(2, "0"),
  ].join(" ");
}

function leGdbBytes(val: number): string {
  const u = val >>> 0;
  return [
    `0x${(u & 0xff).toString(16).padStart(2, "0")}`,
    `0x${((u >>> 8) & 0xff).toString(16).padStart(2, "0")}`,
    `0x${((u >>> 16) & 0xff).toString(16).padStart(2, "0")}`,
    `0x${((u >>> 24) & 0xff).toString(16).padStart(2, "0")}`,
  ].join("\\t");
}

class MockMemoryBackend extends StubBackend {
  readonly regs = new Map<number, number>();
  readonly writes: Array<{ addr: number; val: number }> = [];
  readonly reads: number[] = [];
  failReadAddrs = new Set<number>();
  unparseableReadAddrs = new Set<number>();
  throwReadAddrs = new Set<number>();
  failWriteAddrs = new Set<number>();
  throwWriteAddrs = new Set<number>();
  /** Optional scripted DEMCR read sequence (for simulating readback mutations/failures). */
  demcrReadScript: Array<number | "fail" | "unparseable"> = [];

  constructor(initial: Record<number, number> = {}) {
    super();
    this.regs.set(0xe0002000, 0x00000260); // FP_CTRL (6 code + 2 lit)
    this.regs.set(0xe0001000, 0x40000001); // DWT_CTRL (4 comp, CYCCNTENA=1)
    this.regs.set(0xe0001004, 0x12345678); // DWT_CYCCNT
    this.regs.set(0xe0001038, 0x00000200); // DWT_FUNCTION1 (LNK1ENA RO)
    for (const [k, v] of Object.entries(initial)) {
      this.regs.set(Number(k) >>> 0, v >>> 0);
    }
  }

  override async readMemory(addr: number) {
    const a = addr >>> 0;
    this.reads.push(a);
    if (this.throwReadAddrs.has(a)) throw new Error(`simulated read exception @ 0x${a.toString(16)}`);
    if (a === DEMCR_ADDR && this.demcrReadScript.length > 0) {
      const next = this.demcrReadScript.shift()!;
      if (next === "fail") return { success: false, rawOutput: "", output: "", error: "DEMCR read failed" };
      if (next === "unparseable") return { success: true, rawOutput: "garbage", output: "garbage" };
      const raw = `${a.toString(16).toUpperCase().padStart(8, "0")} = ${leBytes(next)}  ....`;
      return { success: true, rawOutput: raw, output: raw };
    }
    if (this.failReadAddrs.has(a)) {
      return { success: false, rawOutput: "", output: "", error: `read failed @ 0x${a.toString(16)}` };
    }
    if (this.unparseableReadAddrs.has(a)) {
      return { success: true, rawOutput: "(no dump)", output: "(no dump)" };
    }
    const val = this.regs.get(a) ?? 0;
    const raw = `${a.toString(16).toUpperCase().padStart(8, "0")} = ${leBytes(val)}  ....`;
    return { success: true, rawOutput: raw, output: raw };
  }

  override async writeMemory(addr: number, value: number) {
    const a = addr >>> 0;
    const v = value >>> 0;
    this.writes.push({ addr: a, val: v });
    if (this.throwWriteAddrs.has(a)) throw new Error(`simulated write exception @ 0x${a.toString(16)}`);
    if (this.failWriteAddrs.has(a)) {
      return { success: false, rawOutput: "", output: "", error: `write failed @ 0x${a.toString(16)}` };
    }
    if (a === 0xe0002000) this.regs.set(a, 0x00000260 | (v & 0x1));
    else if (a === 0xe0001038) this.regs.set(a, 0x00000200 | (v & 0xf));
    else this.regs.set(a, v);
    return { success: true, rawOutput: "", output: "" };
  }
}

function createFastBatchJLink(initialRegs: Record<number, number>, opts: {
  demcrReadScript?: Array<number | "fail" | "unparseable">;
  failWriteAddrs?: number[];
  failReadAddrs?: number[];
} = {}) {
  const regs = new Map<number, number>([
    [0xe0002000, 0x00000260], // 6 code + 2 lit = 8 comparators
    [0xe0001000, 0x40000001], // 4 comparators, CYCCNTENA=1
    [0xe0001004, 0xcf9c15e5], // DWT_CYCCNT
    [0xe0001038, 0x00000200], // DWT_FUNCTION1 RO LNK1ENA
  ]);
  for (const [k, v] of Object.entries(initialRegs)) {
    regs.set(Number(k) >>> 0, v >>> 0);
  }
  const script = [...(opts.demcrReadScript ?? [])];
  const sent: string[] = [];
  const writes: Array<{ addr: number; val: number }> = [];

  const bridge: GdbBridge = {
    isConnected: () => true,
    command: async (cmd: string) => {
      sent.push(cmd);
      const wm = cmd.match(/^set \{unsigned int\}0x([0-9a-fA-F]+) = 0x([0-9a-fA-F]+)$/);
      if (wm) {
        const addr = parseInt(wm[1], 16) >>> 0;
        const val = parseInt(wm[2], 16) >>> 0;
        writes.push({ addr, val });
        if (opts.failWriteAddrs?.includes(addr)) {
          return { success: false, output: "", error: `write failed @ 0x${addr.toString(16)}` };
        }
        if (addr === 0xe0002000) regs.set(addr, 0x00000260 | (val & 0x1));
        else if (addr === 0xe0001038) regs.set(addr, 0x00000200 | (val & 0xf));
        else regs.set(addr, val);
        return { success: true, output: "" };
      }
      const xm = cmd.match(/^x\/(\d+)wx 0x([0-9a-fA-F]+)$/);
      if (xm) {
        const count = parseInt(xm[1], 10);
        const base = parseInt(xm[2], 16) >>> 0;
        if (count === 1 && base === DEMCR_ADDR && script.length > 0) {
          const next = script.shift()!;
          if (next === "fail") return { success: false, output: "", error: "DEMCR read failed" };
          if (next === "unparseable") return { success: true, output: "unparseable" };
          return { success: true, output: `0xe000edfc:\t0x${(next >>> 0).toString(16).padStart(8, "0")}` };
        }
        if (opts.failReadAddrs?.includes(base)) {
          return { success: false, output: "", error: `read failed @ 0x${base.toString(16)}` };
        }
        const words = Array.from({ length: count }, (_, i) => {
          const v = regs.get((base + i * 4) >>> 0) ?? 0;
          return `0x${(v >>> 0).toString(16).padStart(8, "0")}`;
        });
        return { success: true, output: `0x${base.toString(16).padStart(8, "0")}:\t${words.join("\t")}` };
      }
      return { success: true, output: "" };
    },
  };

  const backend = new JLinkBackend({ device: "CORTEX_M4_SIM", interface: "SWD", speed: 100 }, new ProcessManager());
  backend.setGdbBridge(bridge);
  return { backend, regs, sent, writes };
}

describe("Cortex-M4 DEMCR constants & safe RMW disarm (normal + fastBatch)", () => {
  test("DEMCR bit masks strictly match CMSIS core_cm4.h and clear ONLY session-owned VC_CORERESET", () => {
    assert.equal(DEMCR_ADDR, 0xe000edfc);
    assert.equal(DEMCR_VC_CORERESET_MASK, 0x00000001);
    assert.equal(DEMCR_FAULT_VC_MASK, 0x000007f0);
    assert.equal(DEMCR_MON_MASK, 0x000f0000);
    assert.equal(DEMCR_TRCENA_MASK, 0x01000000);
    assert.equal(DEMCR_SESSION_OWNED_CLEAR_MASK, 0x00000001);
    assert.equal(DEMCR_SESSION_OWNED_CLEAR_MASK & DEMCR_TRCENA_MASK, 0);
    assert.equal(DEMCR_SESSION_OWNED_CLEAR_MASK & DEMCR_MON_MASK, 0);
    assert.equal(DEMCR_SESSION_OWNED_CLEAR_MASK & DEMCR_FAULT_VC_MASK, 0);
  });

  for (const fastBatch of [false, true]) {
    const mode = fastBatch ? "fastBatch" : "normal";

    test(`[${mode}] DEMCR=0x01000001 clears VC_CORERESET and preserves 0x01000000 (TRCENA=1)`, async () => {
      let res: DisarmDebugResult;
      let writes: Array<{ addr: number; val: number }>;
      let regs: Map<number, number>;

      if (fastBatch) {
        const ctx = createFastBatchJLink({ [DEMCR_ADDR]: 0x01000001, 0xe0001000: 0x40000001, 0xe0001004: 0xabcdef01 });
        res = await ctx.backend.disarmDebugState({ skipHalt: true, verifyReadBack: true, fastBatch: true });
        writes = ctx.writes;
        regs = ctx.regs;
      } else {
        const b = new MockMemoryBackend({ [DEMCR_ADDR]: 0x01000001, 0xe0001000: 0x40000001, 0xe0001004: 0xabcdef01 });
        res = await b.disarmDebugState({ skipHalt: true, verifyReadBack: true });
        writes = b.writes;
        regs = b.regs;
      }

      assert.equal(res.ok, true);
      const demcrWrites = writes.filter((w) => w.addr === DEMCR_ADDR);
      assert.equal(demcrWrites.length, 1);
      assert.equal(demcrWrites[0].val, 0x01000000);
      assert.equal(regs.get(DEMCR_ADDR), 0x01000000);
      assert.equal(res.demcrState?.preAttachRaw, "unknown");
      assert.equal(res.demcrState?.beforeCleanup, "0x01000001");
      assert.equal(res.demcrState?.targetValue, "0x01000000");
      assert.equal(res.demcrState?.writePerformed, true);
      assert.equal(res.demcrState?.afterCleanup, "0x01000000");
      assert.equal(res.demcrState?.trcenaPreserved, true);
      assert.equal(res.demcrState?.nonOwnedBitsPreserved, true);
      // DWT_CTRL (CYCCNTENA=1) & DWT_CYCCNT never written
      assert.equal(writes.filter((w) => w.addr === 0xe0001000).length, 0);
      assert.equal(writes.filter((w) => w.addr === 0xe0001004).length, 0);
      assert.equal(regs.get(0xe0001000), 0x40000001);
      assert.equal(regs.get(0xe0001004), 0xabcdef01);
    });

    test(`[${mode}] DEMCR=0x01000000 preserves TRCENA=1 with zero DEMCR writes`, async () => {
      let res: DisarmDebugResult;
      let writes: Array<{ addr: number; val: number }>;
      let regs: Map<number, number>;

      if (fastBatch) {
        const ctx = createFastBatchJLink({ [DEMCR_ADDR]: 0x01000000 });
        res = await ctx.backend.disarmDebugState({ skipHalt: true, verifyReadBack: true, fastBatch: true });
        writes = ctx.writes;
        regs = ctx.regs;
      } else {
        const b = new MockMemoryBackend({ [DEMCR_ADDR]: 0x01000000 });
        res = await b.disarmDebugState({ skipHalt: true, verifyReadBack: true });
        writes = b.writes;
        regs = b.regs;
      }

      assert.equal(res.ok, true);
      assert.equal(writes.filter((w) => w.addr === DEMCR_ADDR).length, 0);
      assert.equal(regs.get(DEMCR_ADDR), 0x01000000);
      assert.equal(res.demcrState?.beforeCleanup, "0x01000000");
      assert.equal(res.demcrState?.writePerformed, false);
      assert.equal(res.demcrState?.afterCleanup, "0x01000000");
      assert.equal(res.demcrState?.trcenaPreserved, true);
    });

    test(`[${mode}] DEMCR=0x00000000 does NOT force TRCENA on and preserves DWT_CTRL.CYCCNTENA=0`, async () => {
      let res: DisarmDebugResult;
      let writes: Array<{ addr: number; val: number }>;
      let regs: Map<number, number>;

      if (fastBatch) {
        const ctx = createFastBatchJLink({ [DEMCR_ADDR]: 0x00000000, 0xe0001000: 0x40000000, 0xe0001004: 0x00004242 });
        res = await ctx.backend.disarmDebugState({ skipHalt: true, verifyReadBack: true, fastBatch: true });
        writes = ctx.writes;
        regs = ctx.regs;
      } else {
        const b = new MockMemoryBackend({ [DEMCR_ADDR]: 0x00000000, 0xe0001000: 0x40000000, 0xe0001004: 0x00004242 });
        res = await b.disarmDebugState({ skipHalt: true, verifyReadBack: true });
        writes = b.writes;
        regs = b.regs;
      }

      assert.equal(res.ok, true);
      assert.equal(writes.filter((w) => w.addr === DEMCR_ADDR).length, 0);
      assert.equal(writes.filter((w) => w.addr === 0xe0001000).length, 0);
      assert.equal(writes.filter((w) => w.addr === 0xe0001004).length, 0);
      assert.equal(regs.get(DEMCR_ADDR), 0x00000000);
      assert.equal(regs.get(0xe0001000), 0x40000000);
      assert.equal(regs.get(0xe0001004), 0x00004242);
      assert.equal(res.demcrState?.beforeCleanup, "0x00000000");
      assert.equal(res.demcrState?.afterCleanup, "0x00000000");
      assert.equal(res.demcrState?.writePerformed, false);
      assert.equal(res.demcrState?.trcenaPreserved, true);
    });

    test(`[${mode}] preserves non-owned DebugMonitor (MON_*) and fault VC_* bits (never masks 0x000FFFFF)`, async () => {
      // TRCENA (bit 24) + MON_EN|MON_PEND|MON_STEP|MON_REQ (0x000F0000) + VC_HARDERR|VC_BUSERR (0x00000500) + VC_CORERESET (0x1)
      const initial = 0x010f0501;
      const expected = 0x010f0500;
      let res: DisarmDebugResult;
      let writes: Array<{ addr: number; val: number }>;
      let regs: Map<number, number>;

      if (fastBatch) {
        const ctx = createFastBatchJLink({ [DEMCR_ADDR]: initial });
        res = await ctx.backend.disarmDebugState({ skipHalt: true, verifyReadBack: true, fastBatch: true });
        writes = ctx.writes;
        regs = ctx.regs;
      } else {
        const b = new MockMemoryBackend({ [DEMCR_ADDR]: initial });
        res = await b.disarmDebugState({ skipHalt: true, verifyReadBack: true });
        writes = b.writes;
        regs = b.regs;
      }

      assert.equal(res.ok, true);
      const dw = writes.filter((w) => w.addr === DEMCR_ADDR);
      assert.equal(dw.length, 1);
      assert.equal(dw[0].val, expected);
      assert.equal(regs.get(DEMCR_ADDR), expected);
      assert.equal(res.demcrState?.beforeCleanup, "0x010f0501");
      assert.equal(res.demcrState?.afterCleanup, "0x010f0500");
      assert.equal(res.demcrState?.trcenaPreserved, true);
      assert.equal(res.demcrState?.nonOwnedBitsPreserved, true);
    });

    test(`[${mode}] DEMCR read failure refuses all writes to 0xE000EDFC and returns ok=false`, async () => {
      let res: DisarmDebugResult;
      let writes: Array<{ addr: number; val: number }>;

      if (fastBatch) {
        const ctx = createFastBatchJLink({ [DEMCR_ADDR]: 0x01000001 }, { failReadAddrs: [DEMCR_ADDR] });
        res = await ctx.backend.disarmDebugState({ skipHalt: true, verifyReadBack: true, fastBatch: true });
        writes = ctx.writes;
      } else {
        const b = new MockMemoryBackend({ [DEMCR_ADDR]: 0x01000001 });
        b.failReadAddrs.add(DEMCR_ADDR);
        res = await b.disarmDebugState({ skipHalt: true, verifyReadBack: true });
        writes = b.writes;
      }

      assert.equal(res.ok, false);
      assert.equal(writes.filter((w) => w.addr === DEMCR_ADDR).length, 0, "must NEVER write DEMCR when pre-read fails");
      assert.ok(res.writeFailures?.some((f) => f.includes("DEMCR")));
      assert.equal(res.demcrState?.beforeCleanup, "unknown");
      assert.equal(res.demcrState?.writePerformed, false);
      assert.equal(res.demcrState?.afterCleanup, "unknown");
      assert.equal(res.demcrState?.trcenaPreserved, null);
    });

    test(`[${mode}] DEMCR write failure returns ok=false with no fallback write to 0x0`, async () => {
      let res: DisarmDebugResult;
      let writes: Array<{ addr: number; val: number }>;

      if (fastBatch) {
        const ctx = createFastBatchJLink({ [DEMCR_ADDR]: 0x01000001 }, { failWriteAddrs: [DEMCR_ADDR] });
        res = await ctx.backend.disarmDebugState({ skipHalt: true, verifyReadBack: true, fastBatch: true });
        writes = ctx.writes;
      } else {
        const b = new MockMemoryBackend({ [DEMCR_ADDR]: 0x01000001 });
        b.failWriteAddrs.add(DEMCR_ADDR);
        res = await b.disarmDebugState({ skipHalt: true, verifyReadBack: true });
        writes = b.writes;
      }

      assert.equal(res.ok, false);
      const dw = writes.filter((w) => w.addr === DEMCR_ADDR);
      assert.equal(dw.length, 1, "must attempt exactly one RMW write and never fall back to zeroing");
      assert.equal(dw[0].val, 0x01000000);
      assert.ok(res.writeFailures?.includes("DEMCR"));
      assert.equal(res.demcrState?.writePerformed, false);
      assert.equal(res.demcrState?.afterCleanup, "unknown");
    });

    test(`[${mode}] DEMCR readback mismatch fails when VC_CORERESET stays armed OR when TRCENA/non-owned bits mutate`, async () => {
      // Case A: VC_CORERESET stays 1
      let resArmed: DisarmDebugResult;
      if (fastBatch) {
        const ctx = createFastBatchJLink({}, { demcrReadScript: [0x01000001, 0x01000001] });
        resArmed = await ctx.backend.disarmDebugState({ skipHalt: true, verifyReadBack: true, fastBatch: true });
      } else {
        const b = new MockMemoryBackend();
        b.demcrReadScript = [0x01000001, 0x01000001];
        resArmed = await b.disarmDebugState({ skipHalt: true, verifyReadBack: true });
      }
      assert.equal(resArmed.ok, false);
      assert.ok(resArmed.verifyFailures?.some((f) => f.includes("DEMCR") && f.includes("VC_CORERESET")));

      // Case B: TRCENA unexpectedly cleared to 0 during write
      let resTrcenaLost: DisarmDebugResult;
      if (fastBatch) {
        const ctx = createFastBatchJLink({}, { demcrReadScript: [0x01000001, 0x00000000] });
        resTrcenaLost = await ctx.backend.disarmDebugState({ skipHalt: true, verifyReadBack: true, fastBatch: true });
      } else {
        const b = new MockMemoryBackend();
        b.demcrReadScript = [0x01000001, 0x00000000];
        resTrcenaLost = await b.disarmDebugState({ skipHalt: true, verifyReadBack: true });
      }
      assert.equal(resTrcenaLost.ok, false);
      assert.equal(resTrcenaLost.demcrState?.trcenaPreserved, false);
      assert.equal(resTrcenaLost.demcrState?.nonOwnedBitsPreserved, false);
      assert.ok(resTrcenaLost.verifyFailures?.some((f) => f.includes("non-owned bits mutated")));

      // Case C: Readback unreadable -> fails cleanly without zero fallback
      let resUnreadable: DisarmDebugResult;
      let writesC: Array<{ addr: number; val: number }>;
      if (fastBatch) {
        const ctx = createFastBatchJLink({}, { demcrReadScript: [0x01000001, "fail"] });
        resUnreadable = await ctx.backend.disarmDebugState({ skipHalt: true, verifyReadBack: true, fastBatch: true });
        writesC = ctx.writes;
      } else {
        const b = new MockMemoryBackend();
        b.demcrReadScript = [0x01000001, "fail"];
        resUnreadable = await b.disarmDebugState({ skipHalt: true, verifyReadBack: true });
        writesC = b.writes;
      }
      assert.equal(resUnreadable.ok, false);
      assert.equal(writesC.filter((w) => w.addr === DEMCR_ADDR).length, 1);
      assert.ok(resUnreadable.verifyFailures?.some((f) => f.includes("DEMCR (readback failed)")));
    });
  }
});

describe("MCP end-to-end DEMCR/DWT protection across exit policies and gdb_short_halt_experiment", () => {
  function createMockEnv(opts: {
    initialDemcr?: number;
    initialDwtCtrl?: number;
    initialDwtCyccnt?: number;
    failDemcrRead?: boolean;
  } = {}) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "jlink-demcr-e2e-"));
    const regs = new Map<number, number>([
      [0xe000edf0, 0x00030003],
      [0xe0002000, 0x00000260],
      [0xe0001038, 0x00000200],
      [0xe0001000, opts.initialDwtCtrl ?? 0x40000001],
      [0xe0001004, opts.initialDwtCyccnt ?? 0xcf9c15e5],
      [DEMCR_ADDR, opts.initialDemcr ?? 0x01000001],
    ]);
    const gdbCommands: string[] = [];
    const writes: Array<{ addr: number; val: number }> = [];

    const gdbSpawn = () => {
      const proc = new EventEmitter() as any;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      proc.stdin = stdin;
      proc.stdout = stdout;
      proc.stderr = stderr;
      proc.pid = 48100;
      proc.exitCode = null;
      proc.signalCode = null;
      proc.killed = false;
      const finish = (code: number | null, sig: string | null) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        proc.exitCode = code;
        proc.signalCode = sig;
        proc.emit("exit", code, sig);
      };
      proc.kill = (sig?: string) => {
        proc.killed = true;
        if (sig === "SIGINT") {
          setImmediate(() => stdout.write('*stopped,reason="signal-received",signal-name="SIGINT"\n(gdb)\n'));
          return true;
        }
        setImmediate(() => finish(null, sig ?? "SIGTERM"));
        return true;
      };
      setImmediate(() => stdout.write("(gdb)\n"));

      let buf = "";
      stdin.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          if (line === "quit") {
            setImmediate(() => finish(0, null));
            continue;
          }
          const m = line.match(/^(\d+)\s+(.+)$/);
          const token = m ? m[1] : "";
          const cmd = m ? m[2].trim() : line;
          gdbCommands.push(cmd);

          setImmediate(() => {
            if (cmd.startsWith("target remote")) {
              stdout.write(`~"Remote debugging using localhost:2331\\n"\n*stopped,reason="signal-received",signal-name="SIGTRAP"\n${token}^done\n(gdb)\n`);
              return;
            }
            const wm = cmd.match(/^set \{unsigned int\}0x([0-9a-fA-F]+) = 0x([0-9a-fA-F]+)$/);
            if (wm) {
              const addr = parseInt(wm[1], 16) >>> 0;
              const val = parseInt(wm[2], 16) >>> 0;
              writes.push({ addr, val });
              if (addr === 0xe0002000) regs.set(addr, 0x00000260 | (val & 0x1));
              else if (addr === 0xe0001038) regs.set(addr, 0x00000200 | (val & 0xf));
              else regs.set(addr, val);
              stdout.write(`${token}^done\n(gdb)\n`);
              return;
            }
            const xbx = cmd.match(/^x\/4bx 0x([0-9a-fA-F]+)$/);
            if (xbx) {
              const addr = parseInt(xbx[1], 16) >>> 0;
              if (opts.failDemcrRead && addr === DEMCR_ADDR) {
                stdout.write(`${token}^error,msg="Cannot read DEMCR"\n(gdb)\n`);
                return;
              }
              const val = regs.get(addr) ?? 0;
              stdout.write(`~"0x${addr.toString(16)}:\\t${leGdbBytes(val)}\\n"\n${token}^done\n(gdb)\n`);
              return;
            }
            const xwx = cmd.match(/^x\/(\d+)wx 0x([0-9a-fA-F]+)$/);
            if (xwx) {
              const count = parseInt(xwx[1], 10);
              const base = parseInt(xwx[2], 16) >>> 0;
              if (opts.failDemcrRead && base === DEMCR_ADDR) {
                stdout.write(`${token}^error,msg="Cannot read DEMCR"\n(gdb)\n`);
                return;
              }
              const outLines: string[] = [];
              for (let i = 0; i < count; i += 4) {
                const rowAddr = (base + i * 4) >>> 0;
                const chunk: string[] = [];
                for (let j = i; j < Math.min(i + 4, count); j++) {
                  const v = regs.get((base + j * 4) >>> 0) ?? 0;
                  chunk.push(`0x${(v >>> 0).toString(16).padStart(8, "0")}`);
                }
                outLines.push(`~"0x${rowAddr.toString(16).padStart(8, "0")}:\\t${chunk.join("\\t")}\\n"`);
              }
              stdout.write(`${outLines.join("\n")}\n${token}^done\n(gdb)\n`);
              return;
            }
            if (cmd === "quit") {
              stdout.write(`${token}^exit\n`);
              setImmediate(() => finish(0, null));
              return;
            }
            stdout.write(`${token}^done\n(gdb)\n`);
          });
        }
      });
      return proc;
    };

    const serverSpawn = (_exe: string, args: string[]) => {
      const proc = new EventEmitter() as any;
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new PassThrough();
      proc.pid = 58100;
      proc.exitCode = null;
      proc.signalCode = null;
      const logIdx = args.indexOf("-log");
      const logPath = logIdx >= 0 ? args[logIdx + 1] : null;
      proc.kill = (sig?: string) => {
        if (logPath) {
          fs.mkdirSync(path.dirname(logPath), { recursive: true });
          fs.writeFileSync(
            logPath,
            [
              "02-00000000-00-00000100-001E: T2CE0 000:100.000 JLINK_Halt()",
              "02-00000000-00-00000150-0025: T2CE0 000:145.000 - 45.000ms returns 0x00",
              "02-00000000-00-00000280-003D: T16B4 000:280.000 JLINK_GoEx(MaxEmulInsts = -1, Flags = 0x00)",
              "02-00000000-00-00000295-001D: T16B4 000:295.000 - 15.000ms ",
              "00-000003B8-00-00000300-0005: $D#44",
              "01-000003B8-00-00000300-0006: $OK#9a",
            ].join("\n"),
            "utf8"
          );
        }
        setImmediate(() => {
          if (proc.exitCode !== null || proc.signalCode !== null) return;
          proc.exitCode = sig === "SIGKILL" ? null : 0;
          proc.signalCode = sig === "SIGKILL" ? "SIGKILL" : null;
          proc.emit("exit", proc.exitCode, proc.signalCode);
        });
        return true;
      };
      setTimeout(() => {
        proc.stdout.write("Connected to target\nListening on TCP/IP port 2331\nWaiting for GDB connection...\n");
      }, 5);
      return proc;
    };

    const cfg: Partial<JLinkConfig> = {
      device: "CORTEX_M4_SIM",
      interface: "SWD",
      speed: 100,
      serialNumber: "12345678",
      gdbPort: 2331,
      gdbServerCleanupTimeoutMs: 100,
      gdbServerReadyTimeoutMs: 1000,
    };
    const srv = new JLinkMcpServer({ type: "jlink", jlink: cfg });
    // Patch spawnFn in place so both registerTools() closures and class methods share the same mock instances.
    (srv as any).processManager.spawnFn = serverSpawn;
    (srv as any).gdb.spawnFn = gdbSpawn;

    return { srv, tempDir, regs, gdbCommands, writes };
  }

  test("gdb_short_halt_experiment fastBatch clears VC_CORERESET, preserves DEMCR.TRCENA=1 and DWT_CTRL/CYCCNT", async () => {
    const env = createMockEnv({ initialDemcr: 0x01000001, initialDwtCtrl: 0x40000001, initialDwtCyccnt: 0xcf9c15e5 });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "demcr-e2e-sh", version: "1.0.0" });
    await Promise.all([(env.srv as any).server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const res = await client.callTool({
        name: "gdb_short_halt_experiment",
        arguments: {
          haltBudgetMs: 2000,
          inspectProfile: "none",
          expectedDevice: "CORTEX_M4_SIM",
          expectedInterface: "SWD",
          expectedSpeedKHz: 100,
          expectedSerialNumber: "12345678",
          requireSerialNumber: true,
          logDir: env.tempDir,
        },
      });
      assert.notEqual(res.isError, true);
      const text = (res.content as Array<{ text: string }>)[0].text;
      const outcome = JSON.parse(text.slice(text.indexOf("\n\n{") + 2)) as ShortHaltExperimentOutcome;
      assert.equal(outcome.experimentSucceeded, true);
      assert.equal(outcome.debugHardwareDisarmed, true);
      assert.equal(outcome.finalMcuState, "unknown");
      assert.equal(outcome.demcrState?.preAttachRaw, "unknown");
      assert.equal(outcome.demcrState?.beforeCleanup, "0x01000001");
      assert.equal(outcome.demcrState?.afterCleanup, "0x01000000");
      assert.equal(outcome.demcrState?.trcenaPreserved, true);
      assert.equal(env.regs.get(DEMCR_ADDR), 0x01000000);
      assert.equal(env.regs.get(0xe0001000), 0x40000001);
      assert.equal(env.regs.get(0xe0001004), 0xcf9c15e5);
      assert.equal(env.writes.filter((w) => w.addr === 0xe0001000).length, 0);
      assert.equal(env.writes.filter((w) => w.addr === 0xe0001004).length, 0);
      assert.ok(!env.gdbCommands.includes("set {unsigned int}0xe000edfc = 0x0"));
    } finally {
      await client.close().catch(() => {});
      env.srv.dispose();
      fs.rmSync(env.tempDir, { recursive: true, force: true });
    }
  });

  test("gdb_short_halt_experiment aborts before monitor go when DEMCR pre-read fails (no zero fallback)", async () => {
    const env = createMockEnv({ initialDemcr: 0x01000001, failDemcrRead: true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "demcr-e2e-fail", version: "1.0.0" });
    await Promise.all([(env.srv as any).server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const res = await client.callTool({
        name: "gdb_short_halt_experiment",
        arguments: { haltBudgetMs: 2000, inspectProfile: "none", logDir: env.tempDir },
      });
      assert.equal(res.isError, true);
      const text = (res.content as Array<{ text: string }>)[0].text;
      const outcome = JSON.parse(text.slice(text.indexOf("\n\n{") + 2)) as ShortHaltExperimentOutcome;
      assert.equal(outcome.experimentSucceeded, false);
      assert.equal(outcome.debugHardwareDisarmed, false);
      assert.equal(outcome.goIssued, false);
      assert.equal(outcome.serverStopped, true);
      assert.equal(outcome.probeReleased, true);
      assert.equal(outcome.demcrState?.beforeCleanup, "unknown");
      assert.equal(outcome.demcrState?.writePerformed, false);
      assert.equal(env.writes.filter((w) => w.addr === DEMCR_ADDR).length, 0);
      assert.ok(!env.gdbCommands.includes("monitor go"));
    } finally {
      await client.close().catch(() => {});
      env.srv.dispose();
      fs.rmSync(env.tempDir, { recursive: true, force: true });
    }
  });

  test("leave-halted and leave-running both preserve TRCENA + MON_* + DWT_CTRL/CYCCNT and propagate demcrState across handoff", async () => {
    const env = createMockEnv({ initialDemcr: 0x01010001, initialDwtCtrl: 0x40000001, initialDwtCyccnt: 0x55aa1234 });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "demcr-e2e-exit", version: "1.0.0" });
    await Promise.all([(env.srv as any).server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await client.callTool({ name: "gdb_server_start", arguments: {} });
      await client.callTool({ name: "gdb_connect", arguments: {} });

      // Disconnect with leave-halted -> clears only VC_CORERESET (0x01010001 -> 0x01010000)
      const dRes = await client.callTool({ name: "gdb_disconnect", arguments: { exitPolicy: "leave-halted" } });
      assert.notEqual(dRes.isError, true);
      const dText = (dRes.content as Array<{ text: string }>)[0].text;
      const dOut = JSON.parse(dText.slice(dText.indexOf("\n\n{") + 2)) as ExitOutcome;
      assert.equal(dOut.exitRequestSucceeded, true);
      assert.equal(dOut.demcrState?.beforeCleanup, "0x01010001");
      assert.equal(dOut.demcrState?.afterCleanup, "0x01010000");
      assert.equal(dOut.demcrState?.trcenaPreserved, true);
      assert.equal(dOut.demcrState?.nonOwnedBitsPreserved, true);
      assert.equal(env.regs.get(DEMCR_ADDR), 0x01010000);
      assert.equal(env.regs.get(0xe0001000), 0x40000001);
      assert.equal(env.regs.get(0xe0001004), 0x55aa1234);

      // Follow-up gdb_server_stop preserves demcrState via handoff and stops server cleanly
      const sRes = await client.callTool({ name: "gdb_server_stop", arguments: {} });
      assert.notEqual(sRes.isError, true);
      const sText = (sRes.content as Array<{ text: string }>)[0].text;
      const sOut = JSON.parse(sText.slice(sText.indexOf("\n\n{") + 2)) as ExitOutcome;
      assert.equal(sOut.exitRequestSucceeded, true);
      assert.equal(sOut.demcrState?.afterCleanup, "0x01010000");
      assert.equal(sOut.probeReleased, true);
      assert.equal(env.writes.filter((w) => w.addr === 0xe0001000).length, 0);
      assert.equal(env.writes.filter((w) => w.addr === 0xe0001004).length, 0);
    } finally {
      await client.close().catch(() => {});
      env.srv.dispose();
      fs.rmSync(env.tempDir, { recursive: true, force: true });
    }
  });

  test("clear_breakpoints and leave-running preserve DEMCR.TRCENA + DWT_CTRL=0/1 and abort safely on DEMCR read failure", async () => {
    // Part A: clear_breakpoints with DEMCR=0x01000001, DWT_CTRL=0x40000000 (CYCCNTENA=0)
    const envA = createMockEnv({ initialDemcr: 0x01000001, initialDwtCtrl: 0x40000000, initialDwtCyccnt: 0x00009999 });
    const [ctA, stA] = InMemoryTransport.createLinkedPair();
    const clientA = new Client({ name: "demcr-e2e-bp", version: "1.0.0" });
    await Promise.all([(envA.srv as any).server.connect(stA), clientA.connect(ctA)]);
    try {
      await clientA.callTool({ name: "gdb_server_start", arguments: {} });
      await clientA.callTool({ name: "gdb_connect", arguments: {} });

      const bpRes = await clientA.callTool({ name: "clear_breakpoints", arguments: {} });
      assert.notEqual(bpRes.isError, true);
      assert.equal(envA.regs.get(DEMCR_ADDR), 0x01000000);
      assert.equal(envA.regs.get(0xe0001000), 0x40000000);
      assert.equal(envA.regs.get(0xe0001004), 0x00009999);
      assert.equal(envA.writes.filter((w) => w.addr === 0xe0001000).length, 0);
      assert.equal(envA.writes.filter((w) => w.addr === 0xe0001004).length, 0);

      // Now leave-running with DEMCR already 0x01000000 -> zero extra DEMCR writes, monitor go runs cleanly
      const prevDemcrWriteCount = envA.writes.filter((w) => w.addr === DEMCR_ADDR).length;
      const stopRes = await clientA.callTool({ name: "gdb_server_stop", arguments: { exitPolicy: "leave-running" } });
      assert.notEqual(stopRes.isError, true);
      const stopText = (stopRes.content as Array<{ text: string }>)[0].text;
      const stopOut = JSON.parse(stopText.slice(stopText.indexOf("\n\n{") + 2)) as ExitOutcome;
      assert.equal(stopOut.exitRequestSucceeded, true);
      assert.equal(stopOut.intendedMcuState, "running");
      assert.equal(stopOut.finalMcuState, "unknown");
      assert.equal(stopOut.demcrState?.beforeCleanup, "0x01000000");
      assert.equal(stopOut.demcrState?.writePerformed, false);
      assert.equal(stopOut.demcrState?.afterCleanup, "0x01000000");
      assert.equal(envA.writes.filter((w) => w.addr === DEMCR_ADDR).length, prevDemcrWriteCount);
    } finally {
      await clientA.close().catch(() => {});
      envA.srv.dispose();
      fs.rmSync(envA.tempDir, { recursive: true, force: true });
    }

    // Part B: leave-running aborts before monitor go if DEMCR pre-read fails
    const envB = createMockEnv({ initialDemcr: 0x01000001, failDemcrRead: true });
    const [ctB, stB] = InMemoryTransport.createLinkedPair();
    const clientB = new Client({ name: "demcr-e2e-lr-fail", version: "1.0.0" });
    await Promise.all([(envB.srv as any).server.connect(stB), clientB.connect(ctB)]);
    try {
      await clientB.callTool({ name: "gdb_server_start", arguments: {} });
      await clientB.callTool({ name: "gdb_connect", arguments: {} });

      const stopRes = await clientB.callTool({ name: "gdb_server_stop", arguments: { exitPolicy: "leave-running" } });
      assert.equal(stopRes.isError, true);
      const stopText = (stopRes.content as Array<{ text: string }>)[0].text;
      const stopOut = JSON.parse(stopText.slice(stopText.indexOf("\n\n{") + 2)) as ExitOutcome;
      assert.equal(stopOut.exitRequestSucceeded, false);
      assert.equal(stopOut.debugHardwareDisarmed, false);
      assert.equal(stopOut.probeReleased, true);
      assert.equal(stopOut.demcrState?.beforeCleanup, "unknown");
      assert.equal(envB.writes.filter((w) => w.addr === DEMCR_ADDR).length, 0);
      assert.ok(!envB.gdbCommands.includes("monitor go"));
    } finally {
      await clientB.close().catch(() => {});
      envB.srv.dispose();
      fs.rmSync(envB.tempDir, { recursive: true, force: true });
    }
  });
});
