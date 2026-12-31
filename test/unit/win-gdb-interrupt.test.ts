import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { GDBClient } from "../../src/gdb/gdb-client";
import { JLinkBackend } from "../../src/probe/jlink";
import { ProcessManager } from "../../src/utils/process-manager";

interface MockAsyncGdbOptions {
  rejectMiAsync?: boolean;
  interruptMode?:
    | "normal"
    | "done_without_stop"
    | "breakpoint_race"
    | "crash_on_interrupt"
    | "remote_drop_on_interrupt"
    | "reject_interrupt_error"
    | "duplicate_stops"
    | "out_of_order_stop_before_running";
  delayStopMs?: number;
  immediateBreakpointOnContinue?: boolean;
  lateReplyOnCmd?: string;
}

interface MockGdbInstanceTrace {
  pid: number;
  commands: string[];
  signals: string[];
  detached: boolean;
  quitSent: boolean;
  emitOut: (text: string) => void;
  crash: (code?: number | null, signal?: NodeJS.Signals | null) => void;
}

function createAsyncMockGdbSpawn(opts: MockAsyncGdbOptions = {}) {
  let nextPid = 41000;
  const traces: MockGdbInstanceTrace[] = [];

  const spawnFn = (_cmd: string, _args: string[]) => {
    const proc = new EventEmitter() as any;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const pid = nextPid++;

    proc.pid = pid;
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.exitCode = null;
    proc.signalCode = null;

    let running = false;
    let partial = "";
    const timers: ReturnType<typeof setTimeout>[] = [];

    const schedule = (fn: () => void, ms: number) => {
      const t = setTimeout(() => {
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        fn();
      }, ms);
      t.unref?.();
      timers.push(t);
    };

    const emitOut = (text: string) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      stdout.write(text);
    };

    const crash = (code: number | null = 1, signal: NodeJS.Signals | null = null) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      for (const t of timers) clearTimeout(t);
      proc.exitCode = code;
      proc.signalCode = signal;
      proc.emit("exit", code, signal);
    };

    const trace: MockGdbInstanceTrace = {
      pid,
      commands: [],
      signals: [],
      detached: false,
      quitSent: false,
      emitOut,
      crash,
    };
    traces.push(trace);

    proc.kill = (sig: NodeJS.Signals = "SIGTERM") => {
      trace.signals.push(String(sig));
      if (sig === "SIGINT" && opts.rejectMiAsync) {
        // POSIX SIGINT fallback in non-mi-async tests
        running = false;
        schedule(() => emitOut('*stopped,reason="signal-received",signal-name="SIGINT"\n(gdb)\n'), 10);
        return true;
      }
      schedule(() => crash(null, sig), 5);
      return true;
    };

    stdin.on("data", (chunk: Buffer) => {
      partial += chunk.toString();
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line === "quit") {
          trace.quitSent = true;
          schedule(() => crash(0, null), 5);
          continue;
        }
        const m = line.match(/^(\d+)\s*(.+)$/);
        if (!m) continue;
        const tok = m[1];
        const cmd = m[2].trim();
        trace.commands.push(cmd);

        if (cmd === "set mi-async on") {
          if (opts.rejectMiAsync) {
            schedule(() => emitOut(`${tok}^error,msg="Undefined set command: mi-async"\n(gdb)\n`), 5);
          } else {
            schedule(() => emitOut(`${tok}^done\n(gdb)\n`), 5);
          }
          continue;
        }
        if (cmd.startsWith("target remote")) {
          schedule(() => emitOut(`~"Remote debugging using localhost:2331\\n"\n${tok}^done\n(gdb)\n`), 5);
          continue;
        }
        if (cmd === "-exec-continue" || cmd === "continue") {
          running = true;
          if (opts.immediateBreakpointOnContinue) {
            running = false;
            schedule(() => {
              emitOut(
                `${tok}^running\n*running,thread-id="all"\n*stopped,reason="breakpoint-hit",bkptno="1",frame={addr="0x08004100",func="demo_tick"}\n(gdb)\n`
              );
            }, 10);
          } else if (opts.interruptMode === "out_of_order_stop_before_running") {
            running = false;
            schedule(() => {
              // *stopped lands before ^running in an out-of-order chunk
              emitOut(
                `*stopped,reason="breakpoint-hit",bkptno="2",frame={addr="0x08004120",func="demo_isr"}\n${tok}^running\n(gdb)\n`
              );
            }, 10);
          } else {
            schedule(() => emitOut(`${tok}^running\n*running,thread-id="all"\n`), 5);
          }
          continue;
        }
        if (cmd === "-exec-interrupt") {
          const mode = opts.interruptMode ?? "normal";
          if (mode === "done_without_stop") {
            // Acknowledges command ^done but target NEVER emits *stopped!
            schedule(() => emitOut(`${tok}^done\n(gdb)\n`), 5);
          } else if (mode === "crash_on_interrupt") {
            schedule(() => crash(1, null), 10);
          } else if (mode === "remote_drop_on_interrupt") {
            running = false;
            schedule(() => emitOut(`${tok}^done\n~"Remote connection closed\\n"\n(gdb)\n`), 10);
          } else if (mode === "reject_interrupt_error") {
            schedule(() => emitOut(`${tok}^error,msg="Cannot execute interrupt on target"\n(gdb)\n`), 5);
          } else if (mode === "breakpoint_race") {
            running = false;
            schedule(() => {
              emitOut(
                `*stopped,reason="breakpoint-hit",bkptno="1",frame={addr="0x08004200",func="demo_loop"}\n${tok}^done\n(gdb)\n`
              );
            }, 10);
          } else if (mode === "duplicate_stops") {
            running = false;
            schedule(() => {
              emitOut(
                `${tok}^done\n*stopped,reason="signal-received",signal-name="SIGINT",frame={addr="0x08004204"}\n*stopped,reason="signal-received",signal-name="SIGINT",frame={addr="0x08004204"}\n(gdb)\n`
              );
            }, 10);
          } else {
            running = false;
            schedule(() => {
              emitOut(
                `${tok}^done\n*stopped,reason="signal-received",signal-name="SIGINT",frame={addr="0x08004200",func="demo_loop"}\n(gdb)\n`
              );
            }, opts.delayStopMs ?? 15);
          }
          continue;
        }
        if (cmd === "detach") {
          trace.detached = true;
          running = false;
          schedule(() => emitOut(`${tok}^done\n(gdb)\n`), 5);
          continue;
        }
        if (opts.lateReplyOnCmd && cmd === opts.lateReplyOnCmd) {
          // Deliberately reply AFTER the caller's short timeout expires
          schedule(() => emitOut(`~"late-stale-reply\\n"\n${tok}^done\n(gdb)\n`), 120);
          continue;
        }
        if (cmd.startsWith("info registers")) {
          schedule(() => emitOut(`~"pc             0x8004200\\n"\n${tok}^done\n(gdb)\n`), 5);
          continue;
        }
        schedule(() => emitOut(`~"OK\\n"\n${tok}^done\n(gdb)\n`), 5);
      }
    });

    schedule(() => emitOut("=thread-group-added,id=\"i1\"\n(gdb)\n"), 5);
    return proc;
  };

  return { spawnFn, traces };
}

describe("Windows & cross-platform async GDB interrupt state machine (0.8.0-local.2-rc.1)", () => {
  test("1. enables mi-async BEFORE target remote and interrupts in-place with same PID & zero SIGINT on win32", async () => {
    const mock = createAsyncMockGdbSpawn({ interruptMode: "normal" });
    const client = new GDBClient("mock-gdb", mock.spawnFn as any, "win32");

    const conn = await client.connect("127.0.0.1", 2331);
    assert.equal(conn.success, true);
    assert.equal(client.isMiAsyncEnabled(), true);
    const pidBefore = client.getPid();
    assert.ok(pidBefore !== null);
    assert.deepEqual(mock.traces[0].commands.slice(0, 2), ["set mi-async on", "target remote 127.0.0.1:2331"]);

    const run = await client.command("continue", 40);
    assert.equal(run.success, true);
    assert.equal(run.stopReason, "running");
    assert.equal(client.isTargetRunning(), true);

    const intr = await client.interrupt(500);
    assert.equal(intr.success, true);
    assert.match(intr.stopReason ?? "", /signal-received/i);
    assert.equal(client.getPid(), pidBefore, "must keep the exact same GDB PID");
    assert.equal(mock.traces.length, 1, "must NOT spawn a second GDB process");
    assert.ok(!mock.traces[0].signals.includes("SIGINT"), "must NEVER call proc.kill('SIGINT') on Windows");
    assert.ok(mock.traces[0].commands.includes("-exec-continue"));
    assert.ok(mock.traces[0].commands.includes("-exec-interrupt"));

    const pc = await client.command("info registers pc", 500);
    assert.equal(pc.success, true);
    assert.match(pc.output, /0x8004200/);

    await client.disconnectGracefully({ detach: true });
    assert.equal(mock.traces[0].detached, true);
  });

  test("2. in-flight long continue does NOT deadlock out-of-band interrupt()", async () => {
    const mock = createAsyncMockGdbSpawn({ interruptMode: "normal", delayStopMs: 20 });
    const client = new GDBClient("mock-gdb", mock.spawnFn as any, "win32");
    await client.connect("127.0.0.1", 2331);

    // Start a long-timeout continue without awaiting yet, then interrupt concurrently
    const contPromise = client.command("continue", 5000);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(client.isTargetRunning(), true);

    const t0 = Date.now();
    const [intrRes, contRes] = await Promise.all([client.interrupt(1000), contPromise]);
    const elapsed = Date.now() - t0;

    assert.equal(intrRes.success, true);
    assert.equal(contRes.success, true);
    assert.ok(elapsed < 1000, `interrupt deadlocked on continue queue (${elapsed}ms)`);
    assert.equal(mock.traces.length, 1);

    await client.disconnectGracefully({ detach: true });
  });

  test("3. ^done on -exec-interrupt WITHOUT *stopped is NEVER falsely reported as halted", async () => {
    const mock = createAsyncMockGdbSpawn({ interruptMode: "done_without_stop" });
    const client = new GDBClient("mock-gdb", mock.spawnFn as any, "win32");
    await client.connect("127.0.0.1", 2331);
    await client.command("continue", 40);

    const intr = await client.interrupt(120);
    assert.equal(intr.success, false, "^done alone must NOT count as target halted");
    assert.match(intr.error ?? "", /did not stop/i);
    assert.match(intr.error ?? "", /unknown/i);
    assert.equal(client.isTargetRunning(), true);

    await client.disconnectGracefully({ detach: false, timeoutMs: 200 });
  });

  test("4. concurrent natural breakpoint hit racing with interrupt() settles cleanly without error", async () => {
    const mock = createAsyncMockGdbSpawn({ interruptMode: "breakpoint_race" });
    const client = new GDBClient("mock-gdb", mock.spawnFn as any, "win32");
    await client.connect("127.0.0.1", 2331);
    await client.command("continue", 40);

    const intr = await client.interrupt(500);
    assert.equal(intr.success, true);
    assert.match(intr.stopReason ?? "", /breakpoint-hit/i);
    assert.equal(client.isTargetRunning(), false);

    await client.disconnectGracefully({ detach: true });
  });

  test("5. out-of-order *stopped before ^running and duplicate *stopped notifications stay consistent", async () => {
    const mock1 = createAsyncMockGdbSpawn({ interruptMode: "out_of_order_stop_before_running" });
    const c1 = new GDBClient("mock-gdb", mock1.spawnFn as any, "win32");
    await c1.connect("127.0.0.1", 2331);
    const run1 = await c1.command("continue", 500);
    assert.equal(run1.success, true);
    assert.match(run1.stopReason ?? "", /breakpoint-hit/i);
    assert.equal(c1.isTargetRunning(), false);
    await c1.disconnectGracefully({ detach: true });

    const mock2 = createAsyncMockGdbSpawn({ interruptMode: "duplicate_stops" });
    const c2 = new GDBClient("mock-gdb", mock2.spawnFn as any, "win32");
    await c2.connect("127.0.0.1", 2331);
    await c2.command("continue", 40);
    const intr2 = await c2.interrupt(500);
    assert.equal(intr2.success, true);
    // Calling interrupt again on already-stopped target is idempotent
    const intrAgain = await c2.interrupt(200);
    assert.equal(intrAgain.success, true);
    assert.match(intrAgain.output, /already stopped/i);
    await c2.disconnectGracefully({ detach: true });
  });

  test("6. late MI response from timed-out prior command does NOT pollute next command", async () => {
    const mock = createAsyncMockGdbSpawn({ lateReplyOnCmd: "slow_probe" });
    const client = new GDBClient("mock-gdb", mock.spawnFn as any, "win32");
    await client.connect("127.0.0.1", 2331);

    // Override sendCommand timeout by running slow_probe with a short run timeout via continue? No, use command() with run token or direct sendCommand
    const stale = await (client as any).sendCommand("slow_probe", 30);
    assert.equal(stale, "");
    // Wait until the late reply for token N arrives, then issue token N+1
    await new Promise((r) => setTimeout(r, 150));
    const next = await client.command("info registers pc", 500);
    assert.equal(next.success, true);
    assert.match(next.output, /0x8004200/);
    assert.ok(!next.output.includes("late-stale-reply"), "stale reply must not leak into newer command");

    await client.disconnectGracefully({ detach: true });
  });

  test("7. JLinkBackend.halt() NEVER silently reconnects, NEVER spawns second GDB, and NEVER reports false CPU halted", async () => {
    const mock = createAsyncMockGdbSpawn({ interruptMode: "crash_on_interrupt" });
    const gdb = new GDBClient("mock-gdb", mock.spawnFn as any, "win32");
    const backend = new JLinkBackend({ device: "CORTEX_M4_SIM" }, new ProcessManager());
    backend.setGdbBridge(gdb);

    await gdb.connect("127.0.0.1", 2331);
    const pidBefore = gdb.getPid();
    await backend.resume();
    assert.equal(gdb.isTargetRunning(), true);

    const haltRes = await backend.halt();
    assert.equal(haltRes.success, false, "halt must NOT report false success when GDB crashes");
    assert.match(haltRes.error ?? "", /exited or disconnected/i);
    assert.equal(mock.traces.length, 1, "must NEVER silently respawn a second GDB process");
    assert.equal(gdb.getPid(), null);
    assert.equal(gdb.getDisconnectReason(), "unexpected_exit");
    assert.notEqual(pidBefore, null);

    // Subsequent halt/resume/step MUST also refuse without falling back to JLinkExe or respawning GDB
    const secondHalt = await backend.halt();
    assert.equal(secondHalt.success, false);
    assert.match(secondHalt.error ?? "", /refusing halt|unexpected_exit/i);
    assert.equal(mock.traces.length, 1);
  });

  test("8. wait() immediately fails on GDB death or remote disconnect (never waits full timeout or returns running)", async () => {
    // Case A: GDB process crashes mid-wait
    const mockA = createAsyncMockGdbSpawn({ interruptMode: "normal" });
    const gdbA = new GDBClient("mock-gdb", mockA.spawnFn as any, "win32");
    await gdbA.connect("127.0.0.1", 2331);
    await gdbA.command("continue", 40);

    const t0 = Date.now();
    const waitA = gdbA.wait(4000);
    setTimeout(() => mockA.traces[0].crash(1, null), 60);
    const resA = await waitA;
    const elapsedA = Date.now() - t0;

    assert.equal(resA.success, false, "wait() must return failure when GDB dies");
    assert.notEqual(resA.stopReason, "running", "must NEVER misreport dead GDB as running");
    assert.ok(elapsedA < 1000, `wait() must wake immediately on crash, took ${elapsedA}ms`);
    assert.equal(gdbA.getDisconnectReason(), "unexpected_exit");

    // Case B: Remote GDB server closes connection asynchronously mid-wait
    const mockB = createAsyncMockGdbSpawn({ interruptMode: "normal" });
    const gdbB = new GDBClient("mock-gdb", mockB.spawnFn as any, "win32");
    await gdbB.connect("127.0.0.1", 2331);
    await gdbB.command("continue", 40);

    const t1 = Date.now();
    const waitB = gdbB.wait(4000);
    setTimeout(() => mockB.traces[0].emitOut('~"Remote connection closed\\n"\n(gdb)\n'), 60);
    const resB = await waitB;
    const elapsedB = Date.now() - t1;

    assert.equal(resB.success, false, "wait() must fail immediately on remote disconnect");
    assert.notEqual(resB.stopReason, "running");
    assert.ok(elapsedB < 1000, `wait() must wake immediately on remote loss, took ${elapsedB}ms`);
    assert.equal(gdbB.getDisconnectReason(), "remote_lost");
    await gdbB.disconnectGracefully({ detach: false, timeoutMs: 200 });

    // Case C: Genuine running target timeout (GDB alive + connected) -> accurately reports running
    const mockC = createAsyncMockGdbSpawn({ interruptMode: "normal" });
    const gdbC = new GDBClient("mock-gdb", mockC.spawnFn as any, "win32");
    await gdbC.connect("127.0.0.1", 2331);
    await gdbC.command("continue", 40);
    const resC = await gdbC.wait(120);
    assert.equal(resC.success, true);
    assert.equal(resC.stopReason, "running");
    assert.equal(gdbC.isConnected(), true);
    await gdbC.interrupt(500);
    await gdbC.disconnectGracefully({ detach: true });
  });

  test("9. unsupported mi-async mode refuses SIGINT on win32 while preserving POSIX fallback on linux", async () => {
    // Windows without mi-async: MUST refuse proc.kill('SIGINT')
    const mockWin = createAsyncMockGdbSpawn({ rejectMiAsync: true });
    const gdbWin = new GDBClient("mock-gdb", mockWin.spawnFn as any, "win32");
    await gdbWin.connect("127.0.0.1", 2331);
    assert.equal(gdbWin.isMiAsyncEnabled(), false);
    await gdbWin.command("continue", 40);
    const intrWin = await gdbWin.interrupt(200);
    assert.equal(intrWin.success, false);
    assert.match(intrWin.error ?? "", /mi-async.*not active|SIGINT terminates GDB on Windows/i);
    assert.ok(!mockWin.traces[0].signals.includes("SIGINT"), "must NEVER send SIGINT on Windows");
    await gdbWin.disconnectGracefully({ detach: false, timeoutMs: 200 });

    // POSIX (linux) without mi-async: preserves SIGINT fallback cleanly
    const mockPosix = createAsyncMockGdbSpawn({ rejectMiAsync: true });
    const gdbPosix = new GDBClient("mock-gdb", mockPosix.spawnFn as any, "linux");
    await gdbPosix.connect("127.0.0.1", 2331);
    assert.equal(gdbPosix.isMiAsyncEnabled(), false);
    await gdbPosix.command("continue", 40);
    const intrPosix = await gdbPosix.interrupt(500);
    assert.equal(intrPosix.success, true);
    assert.ok(mockPosix.traces[0].signals.includes("SIGINT"), "POSIX fallback should still work");
    await gdbPosix.disconnectGracefully({ detach: true });
  });

  test("10. concurrent disconnectGracefully() during in-flight interrupt() exits cleanly without hanging or $vKill", async () => {
    const mock = createAsyncMockGdbSpawn({ interruptMode: "done_without_stop" });
    const gdb = new GDBClient("mock-gdb", mock.spawnFn as any, "win32");
    await gdb.connect("127.0.0.1", 2331);
    await gdb.command("continue", 40);

    const intrPromise = gdb.interrupt(3000);
    await new Promise((r) => setTimeout(r, 30));
    const discPromise = gdb.disconnectGracefully({ detach: true, timeoutMs: 200 });

    const [intrRes, discRes] = await Promise.all([intrPromise, discPromise]);
    assert.equal(intrRes.success, false);
    assert.equal(discRes.quitSent, false, "must NOT send quit while still running/un-detached");
    assert.equal(discRes.processExited, true);
    assert.equal(mock.traces[0].quitSent, false);
  });
});
