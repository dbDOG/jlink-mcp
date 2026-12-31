import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  JLinkBackend,
  JLinkConfig,
  classifyGdbServerOutput,
  validateMaxGdbServerAttempts,
} from "../../src/probe/jlink";
import { ProbeState } from "../../src/probe/backend";
import { ProcessManager } from "../../src/utils/process-manager";
import { JLinkMcpServer } from "../../src/mcp/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

type StreamTarget = "out" | "err";

interface MockStep {
  delayMs?: number;
  out?: string;
  err?: string;
  rawOut?: string | Buffer;
  rawErr?: string | Buffer;
  exit?: number;
  signal?: NodeJS.Signals;
  error?: Error;
}

interface FakeProcBehavior {
  pid?: number;
  steps?: MockStep[];
  ignoreTerm?: boolean;
  ignoreKill?: boolean;
  exitDelayOnKillMs?: number;
  onSignal?: (signal?: NodeJS.Signals | number) => void;
}

function createFakeChildProcess(behavior: FakeProcBehavior = {}) {
  const proc: any = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = new EventEmitter();
  proc.pid = behavior.pid ?? 12340;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;

  const timers: ReturnType<typeof setTimeout>[] = [];
  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    proc.exitCode = code;
    proc.signalCode = signal;
    for (const t of timers) clearTimeout(t);
    proc.emit("exit", code, signal);
  };

  proc.kill = (sig?: NodeJS.Signals | number) => {
    proc.killed = true;
    behavior.onSignal?.(sig);
    if (sig === "SIGKILL" && !behavior.ignoreKill) {
      const t = setTimeout(() => finish(null, "SIGKILL"), behavior.exitDelayOnKillMs ?? 5);
      t.unref?.();
      timers.push(t);
      return true;
    }
    if ((sig === undefined || sig === "SIGTERM") && !behavior.ignoreTerm) {
      const t = setTimeout(() => finish(null, "SIGTERM"), behavior.exitDelayOnKillMs ?? 5);
      t.unref?.();
      timers.push(t);
      return true;
    }
    return true;
  };

  let offsetMs = 10;
  for (const step of behavior.steps ?? []) {
    offsetMs += step.delayMs ?? 0;
    const t = setTimeout(() => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      if (step.out !== undefined) proc.stdout.emit("data", Buffer.from(step.out + "\n"));
      if (step.err !== undefined) proc.stderr.emit("data", Buffer.from(step.err + "\n"));
      if (step.rawOut !== undefined) {
        proc.stdout.emit("data", Buffer.isBuffer(step.rawOut) ? step.rawOut : Buffer.from(step.rawOut));
      }
      if (step.rawErr !== undefined) {
        proc.stderr.emit("data", Buffer.isBuffer(step.rawErr) ? step.rawErr : Buffer.from(step.rawErr));
      }
      if (step.error !== undefined) {
        proc.emit("error", step.error);
      }
      if (step.exit !== undefined || step.signal !== undefined) {
        finish(step.exit ?? null, step.signal ?? null);
      }
    }, offsetMs);
    t.unref?.();
    timers.push(t);
  }

  return proc;
}

function makeTestBackend(
  behaviors: FakeProcBehavior[],
  configOverrides: Partial<JLinkConfig> = {}
) {
  const spawns: Array<{ name: string; command: string; args: string[]; proc: any }> = [];
  const fakeSpawn = (command: string, args: string[]) => {
    const idx = Math.min(spawns.length, behaviors.length - 1);
    const proc = createFakeChildProcess({
      pid: 20000 + spawns.length + 1,
      ...behaviors[idx],
    });
    spawns.push({ name: "jlink-gdb-server", command, args: [...args], proc });
    return proc;
  };
  const pm = new ProcessManager(fakeSpawn as any);
  const backend = new JLinkBackend(
    {
      device: "CORTEX_M4_SIM",
      interface: "SWD",
      speed: 100,
      serialNumber: "12345678",
      gdbPort: 2331,
      rttTelnetPort: 19021,
      swoTelnetPort: 2332,
      gdbServerRetryDelayMs: 15,
      gdbServerErrorExitGraceMs: 30,
      gdbServerCleanupTimeoutMs: 60,
      ...configOverrides,
    },
    pm
  );
  return { backend, pm, spawns };
}

function makeTempDir(prefix = "jlink-mcp-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("GDB server arguments", () => {
  test("uses -nogui instead of '-NoGui', '1' and preserves SWD/device/speed/ports", () => {
    const pm = new ProcessManager();
    const backend = new JLinkBackend(
      {
        device: "CORTEX_M4_SIM",
        interface: "SWD",
        speed: 100,
        serialNumber: "12345678",
        gdbPort: 2331,
        rttTelnetPort: 19021,
        swoTelnetPort: 2332,
      },
      pm
    );
    const args = backend.buildGDBServerArgs();
    assert.ok(args.includes("-nogui"), "must pass -nogui");
    assert.ok(!args.includes("-NoGui"), "must not pass JLink.exe -NoGui flag");
    const noguiIdx = args.indexOf("-nogui");
    assert.notEqual(args[noguiIdx + 1], "1", "-nogui takes no '1' operand");

    assert.deepEqual(args, [
      "-device", "CORTEX_M4_SIM",
      "-if", "SWD",
      "-speed", "100",
      "-port", "2331",
      "-RTTTelnetPort", "19021",
      "-SWOPort", "2332",
      "-vd", "-noir", "-LocalhostOnly", "1", "-nogui",
      "-select", "USB=12345678",
    ]);
    assert.ok(!args.includes("-singlerun"));
    assert.ok(!args.includes("-log"));
  });

  test("appends unique SEGGER -log file without overwriting existing logs", async () => {
    const dir = makeTempDir();
    try {
      const existingH1D2 = path.join(dir, "h1_d2_gdbserver_20261202.log");
      fs.writeFileSync(existingH1D2, "DO_NOT_OVERWRITE", "utf8");

      const { backend, spawns } = makeTestBackend([
        { steps: [{ out: "Waiting for GDB connection..." }] },
      ]);
      const r1 = await backend.startGDBServer({ seggerLog: true, logDir: dir });
      assert.equal(r1.success, true, r1.message);
      backend.stopGDBServer();

      const r2 = await backend.startGDBServer({ seggerLog: true, logDir: dir });
      assert.equal(r2.success, true, r2.message);
      backend.stopGDBServer();

      assert.equal(spawns.length, 2);
      const log1 = spawns[0].args[spawns[0].args.indexOf("-log") + 1];
      const log2 = spawns[1].args[spawns[1].args.indexOf("-log") + 1];
      assert.ok(log1 && log2);
      assert.notEqual(log1, log2, "each launch must allocate a unique SEGGER log path");
      assert.notEqual(path.basename(log1), "h1_d2_gdbserver_20261202.log");
      assert.equal(fs.readFileSync(existingH1D2, "utf8"), "DO_NOT_OVERWRITE");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("GDB server startup and classification", () => {
  test("succeeds once the server says it is waiting for a connection", async () => {
    const { backend, spawns } = makeTestBackend([
      { steps: [{ out: "Listening on TCP/IP port 2331" }, { out: "Waiting for GDB connection..." }] },
    ]);
    const r = await backend.startGDBServer();
    assert.equal(r.success, true, r.message);
    assert.equal(spawns.length, 1, "single attempt needed");
    assert.equal(backend.state, ProbeState.GDB_RUNNING);
    backend.stopGDBServer();
  });

  test("single-attempt default spawns strictly once even when probe is busy or errors", async () => {
    const { backend, spawns } = makeTestBackend([
      { steps: [{ out: "Connecting to J-Link failed. Connected correctly?" }, { exit: 249 }] },
    ]);
    const r = await backend.startGDBServer();
    assert.equal(r.success, false);
    assert.equal(spawns.length, 1, "default mode must be strictly single-attempt");
    assert.match(r.message, /holding the probe/i, "must name the likely cause");
  });

  test("does not report success for a server that died on startup", async () => {
    const { backend } = makeTestBackend([
      { steps: [{ out: "Connecting to J-Link failed. Connected correctly?" }, { exit: 249 }] },
    ]);
    const r = await backend.startGDBServer({ maxAttempts: 1 });
    assert.equal(r.success, false);
    assert.match(r.message, /holding the probe/i);
  });

  test("retries a busy probe when maxAttempts=3 and succeeds when it frees up", async () => {
    const { backend, spawns } = makeTestBackend(
      [
        { steps: [{ out: "Connecting to J-Link failed. Connected correctly?" }, { exit: 249 }] },
        { steps: [{ out: "Waiting for GDB connection..." }] },
      ],
      { gdbServerMaxAttempts: 3 }
    );
    const r = await backend.startGDBServer();
    assert.equal(r.success, true, r.message);
    assert.equal(spawns.length, 2, "should have taken a second attempt");
    backend.stopGDBServer();
  });

  test("gives up after configured maxAttempts=3 rather than spinning", async () => {
    const { backend, spawns } = makeTestBackend(
      [{ steps: [{ out: "Connecting to J-Link failed. Connected correctly?" }, { exit: 249 }] }],
      { gdbServerMaxAttempts: 3 }
    );
    const r = await backend.startGDBServer();
    assert.equal(r.success, false);
    assert.equal(spawns.length, 3);
  });

  test("fails promptly on target connection error and distinguishes it from normal VTref", async () => {
    const started = Date.now();
    const { backend, spawns } = makeTestBackend(
      [
        {
          steps: [
            { out: "Target voltage: 3.31 V" },
            { out: "Listening on TCP/IP port 2331" },
            { out: "Connecting to target..." },
            { out: "ERROR: Could not connect to target." },
            { err: "Could not connect to target.\r\nPlease check power, connection and settings.", delayMs: 5 },
            { exit: 4294967293, delayMs: 5 },
          ],
        },
      ],
      { gdbServerMaxAttempts: 3, gdbServerReadyTimeoutMs: 5000 }
    );
    const r = await backend.startGDBServer();
    const elapsed = Date.now() - started;

    assert.equal(r.success, false);
    assert.ok(elapsed < 1000, `expected prompt failure, took ${elapsed}ms`);
    assert.equal(spawns.length, 1, "target_error must not auto-retry blind connections");
    assert.match(r.message, /\[target_error\]/);
    assert.match(r.message, /listening on TCP port does not prove MCU attachment/i);
    const diag = backend.getLastGDBServerDiagnostics();
    assert.equal(diag?.failureKind, "target_error");
    assert.equal(diag?.attempts[0].exitCode, 4294967293);
    assert.equal(diag?.attempts[0].milestones.listeningOnPort, true);
    assert.match(diag?.attempts[0].stderr ?? "", /Please check power/);
  });

  test("fails immediately on argument parse errors even when maxAttempts=3", async () => {
    const { backend, spawns } = makeTestBackend(
      [
        {
          steps: [
            { out: "WARNING: Unknown command line parameter 1 found." },
            { exit: 0, delayMs: 5 },
          ],
        },
      ],
      { gdbServerMaxAttempts: 3, gdbServerReadyTimeoutMs: 5000 }
    );
    const r = await backend.startGDBServer();
    assert.equal(r.success, false);
    assert.equal(spawns.length, 1, "argument parse error must not retry");
    assert.match(r.message, /\[arg_error\]/);
  });

  test("fails immediately on TCP port contention", async () => {
    const { backend, spawns } = makeTestBackend(
      [
        {
          steps: [
            { err: "ERROR: Can not open TCP/IP port 2331 (Address already in use)" },
            { exit: 250, delayMs: 5 },
          ],
        },
      ],
      { gdbServerMaxAttempts: 3, gdbServerReadyTimeoutMs: 5000 }
    );
    const r = await backend.startGDBServer();
    assert.equal(r.success, false);
    assert.equal(spawns.length, 1);
    assert.match(r.message, /\[port_in_use\]/);
  });

  test("fails on early child exit without banner and preserves diagnostics", async () => {
    const { backend } = makeTestBackend([
      { steps: [{ out: "SEGGER J-Link GDB Server V9.84" }, { exit: 1, delayMs: 5 }] },
    ]);
    const r = await backend.startGDBServer();
    assert.equal(r.success, false);
    assert.match(r.message, /\[exited_early\]/);
    const diag = backend.getLastGDBServerDiagnostics();
    assert.equal(diag?.attempts[0].exitCode, 1);
    assert.ok(backend.getGDBServerOutput().some((l) => l.includes("SEGGER J-Link GDB Server")));
  });

  test("handles spawn error (e.g. missing binary) immediately", async () => {
    const { backend } = makeTestBackend([
      { steps: [{ error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) }] },
    ]);
    const r = await backend.startGDBServer({ readyTimeoutMs: 5000 });
    assert.equal(r.success, false);
    assert.match(r.message, /\[spawn_error\]/);
  });

  test("normal Target voltage line does not trigger target_error", () => {
    assert.equal(classifyGdbServerOutput("Target voltage: 3.31 V\nListening on TCP/IP port 2331\n", ""), null);
  });
});

describe("stdout/stderr chunk fragmentation and log retention", () => {
  test("recognizes readiness banner split across tiny chunks without trailing newline", async () => {
    const chunks = ["Listen", "ing on TCP/IP port 2331\r", "\nWait", "ing for ", "GDB connect", "ion..."];
    const steps: MockStep[] = chunks.map((rawOut, i) => ({ rawOut, delayMs: i === 0 ? 0 : 3 }));
    const { backend } = makeTestBackend([{ steps }]);

    const r = await backend.startGDBServer({ readyTimeoutMs: 2000 });
    assert.equal(r.success, true, r.message);
    assert.match(
      backend.getLastGDBServerDiagnostics()?.attempts[0].stdout ?? "",
      /Waiting for GDB connection\.\.\./
    );
    backend.stopGDBServer();
  });

  test("recognizes target error split across CRLF chunks and does not split words in gdbOutputBuffer", async () => {
    const steps: MockStep[] = [
      { rawOut: "Listening on TCP/IP port 2331\r" },
      { rawOut: "\nConnecting to tar", delayMs: 3 },
      { rawOut: "get...\r\nERROR: Could not ", delayMs: 3 },
      { rawOut: "connect to target.\r\n", delayMs: 3 },
      { rawErr: "Could not con", delayMs: 3 },
      { rawErr: "nect to target.", delayMs: 3 },
      { exit: 253, delayMs: 5 },
    ];
    const { backend } = makeTestBackend([{ steps }]);
    const r = await backend.startGDBServer({ readyTimeoutMs: 2000 });
    assert.equal(r.success, false);
    assert.match(r.message, /\[target_error\]/);
    const lines = backend.getGDBServerOutput(100);
    assert.ok(lines.includes("ERROR: Could not connect to target."), `lines=${JSON.stringify(lines)}`);
    assert.ok(lines.includes("[ERR] Could not connect to target."), `lines=${JSON.stringify(lines)}`);
  });

  test("retains args, stdout/stderr, PID, elapsedMs, failure reason, and log path after timeout", async () => {
    const logDir = makeTempDir();
    try {
      const { backend } = makeTestBackend([
        {
          pid: 44556,
          steps: [
            { out: "SEGGER J-Link GDB Server V9.84" },
            { out: "Listening on TCP/IP port 2331" },
            { rawOut: "Connecting to target..." }, // no trailing newline + never finishes
            { rawErr: "partial stderr note" },
          ],
        },
      ]);
      const r = await backend.startGDBServer({
        maxAttempts: 1,
        readyTimeoutMs: 90,
        seggerLog: true,
        logDir,
      });
      assert.equal(r.success, false);
      assert.match(r.message, /\[timeout\]/);
      assert.match(r.message, /does not confirm target MCU connection/i);

      const output = backend.getGDBServerOutput(200);
      assert.ok(output.length > 0, "gdbOutputBuffer must remain readable after timeout");
      assert.ok(output.some((l) => l.includes("Connecting to target...")));
      assert.ok(output.some((l) => l.includes("[ERR] partial stderr note")));
      assert.ok(output.some((l) => l.includes("pid=44556")));

      const diag = backend.getLastGDBServerDiagnostics();
      assert.ok(diag);
      assert.equal(diag.outcome, "failed");
      assert.equal(diag.failureKind, "timeout");
      assert.equal(diag.attempts[0].pid, 44556);
      assert.ok(diag.attempts[0].args.includes("-nogui"));
      assert.ok(diag.attempts[0].args.includes("-log"));
      assert.ok(diag.attempts[0].elapsedMs >= 70);
      assert.equal(diag.attempts[0].cleanup.exited, true);
      assert.equal(diag.seggerLogPaths.length, 1);
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  test("old session failure or readiness logs never leak into a new launch", async () => {
    const { backend } = makeTestBackend([
      { steps: [{ out: "Connecting to J-Link failed." }, { exit: 249 }] },
      { steps: [{ out: "Listening on TCP/IP port 2331" }] }, // Run 2 hangs without ready or error
    ]);

    const r1 = await backend.startGDBServer({ maxAttempts: 1, readyTimeoutMs: 80 });
    assert.equal(r1.success, false);
    assert.match(r1.message, /\[probe_busy\]/);

    // Launch #2 must NOT classify Run 1's "Connecting to J-Link failed." as Run 2's cause!
    const r2 = await backend.startGDBServer({ maxAttempts: 1, readyTimeoutMs: 80 });
    assert.equal(r2.success, false);
    assert.match(r2.message, /\[timeout\]/);
    assert.ok(!backend.getGDBServerOutput(200).some((l) => l.includes("Connecting to J-Link failed")));
  });

  test("caps gdbOutputBuffer length cleanly even under noisy output", async () => {
    const bigStdout = Array.from({ length: 1300 }, (_, i) => `stdout-line-${i}`).join("\n");
    const bigStderr = Array.from({ length: 1300 }, (_, i) => `stderr-line-${i}`).join("\n");
    const { backend } = makeTestBackend([
      {
        steps: [
          { rawOut: bigStdout + "\n" },
          { rawErr: bigStderr + "\n" },
          { out: "Waiting for GDB connection...", delayMs: 5 },
        ],
      },
    ]);

    const r = await backend.startGDBServer({ readyTimeoutMs: 2000 });
    assert.equal(r.success, true, r.message);
    const lines = backend.getGDBServerOutput(5000);
    assert.ok(lines.length <= 1000, `expected <= 1000 buffered lines, got ${lines.length}`);
    assert.ok(lines.some((l) => l.includes("Waiting for GDB connection...")));
    backend.stopGDBServer();
  });
});

describe("managed process cleanup and isolation", () => {
  test("escalates SIGTERM -> SIGKILL on hung child and preserves unrelated processes", async () => {
    const signals: Array<NodeJS.Signals | number | undefined> = [];
    const unrelatedProc = createFakeChildProcess({ pid: 99999 });
    const gdbProc = createFakeChildProcess({
      pid: 77777,
      ignoreTerm: true,
      onSignal: (s) => signals.push(s),
      steps: [{ out: "Listening on TCP/IP port 2331" }],
    });

    let count = 0;
    const pm = new ProcessManager(((command: string) => {
      count++;
      if (command === "unrelated-tool") return unrelatedProc;
      return gdbProc;
    }) as any);

    pm.spawn("unrelated-tool", "unrelated-tool", []);
    const backend = new JLinkBackend(
      { device: "CORTEX_M4_SIM", gdbServerReadyTimeoutMs: 70, gdbServerCleanupTimeoutMs: 40 },
      pm
    );

    const r = await backend.startGDBServer();
    assert.equal(r.success, false);
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(backend.getLastGDBServerDiagnostics()?.attempts[0].cleanup.exited, true);
    assert.equal(backend.getLastGDBServerDiagnostics()?.attempts[0].cleanup.forcedKill, true);
    assert.ok(pm.get("unrelated-tool"), "unrelated process must remain untouched");
    assert.equal(unrelatedProc.killed, false);
    pm.killAll();
  });

  test("aborts remaining attempts if cleanup fails to confirm child exit", async () => {
    const { backend, spawns } = makeTestBackend(
      [
        {
          pid: 55555,
          ignoreTerm: true,
          ignoreKill: true,
          steps: [{ out: "Connecting to J-Link failed." }], // hangs without exiting
        },
        { steps: [{ out: "Waiting for GDB connection..." }] },
      ],
      { gdbServerMaxAttempts: 3, gdbServerReadyTimeoutMs: 120 }
    );

    const r = await backend.startGDBServer();
    assert.equal(r.success, false);
    assert.equal(spawns.length, 1, "must NEVER start attempt #2 when attempt #1 cleanup failed");
    assert.match(r.message, /\[cleanup_failed\]/);
    assert.equal(backend.getLastGDBServerDiagnostics()?.attempts[0].cleanup.exited, false);
  });
});

describe("invalid configuration validation", () => {
  test("rejects illegal maxAttempts values without spawning or looping infinitely", async () => {
    for (const bad of [0, -1, 1.5, 6, 999, NaN, Infinity, -Infinity, "3" as any, null as any]) {
      const check = validateMaxGdbServerAttempts(bad);
      assert.equal(check.ok, false, `expected invalid check for ${String(bad)}`);

      const { backend, spawns } = makeTestBackend(
        [{ steps: [{ out: "Waiting for GDB connection..." }] }],
        { gdbServerMaxAttempts: bad }
      );
      const r = await backend.startGDBServer();
      assert.equal(r.success, false);
      assert.equal(spawns.length, 0, `must not spawn on bad config gdbServerMaxAttempts=${String(bad)}`);
      assert.equal(backend.getLastGDBServerDiagnostics()?.outcome, "invalid_config");
    }
  });

  test("rejects invalid runtime options (readyTimeoutMs, logDir) cleanly with 0 spawns", async () => {
    const { backend, spawns } = makeTestBackend([{ steps: [{ out: "Waiting for GDB connection..." }] }]);
    const rTimeout = await backend.startGDBServer({ readyTimeoutMs: 10 });
    assert.equal(rTimeout.success, false);
    assert.equal(spawns.length, 0);

    const rLogDir = await backend.startGDBServer({ seggerLog: true, logDir: "   " });
    assert.equal(rLogDir.success, false);
    assert.equal(spawns.length, 0);

    const rNullByte = await backend.startGDBServer({ seggerLog: true, logDir: "bad\0dir" });
    assert.equal(rNullByte.success, false);
    assert.equal(spawns.length, 0);
  });
});

describe("MCP surface diagnostics and non-GDB preservation", () => {
  test("gdb_server_start, gdb_server_status, and probe://gdb-server-log preserve failure diagnostics via MCP", async () => {
    const srv = new JLinkMcpServer({
      type: "jlink",
      jlink: {
        device: "CORTEX_M4_SIM",
        serialNumber: "12345678",
        gdbServerErrorExitGraceMs: 25,
        gdbServerCleanupTimeoutMs: 50,
      },
    });

    const spawned: Array<{ command: string; args: string[] }> = [];
    (srv as any).processManager.spawnFn = (command: string, args: string[]) => {
      spawned.push({ command, args: [...args] });
      return createFakeChildProcess({
        pid: 31337,
        steps: [
          { out: "Listening on TCP/IP port 2331" },
          { out: "Connecting to target..." },
          { out: "ERROR: Could not connect to target." },
          { err: "Could not connect to target.\r\nPlease check power, connection and settings.", delayMs: 5 },
          { exit: 4294967293, delayMs: 5 },
        ],
      });
    };

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "startup-test-client", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([
      (srv as any).server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const startRes = await client.callTool({ name: "gdb_server_start", arguments: {} });
      const startText = (startRes.content as Array<{ text: string }>).map((c) => c.text).join("\n");
      assert.equal(spawned.length, 1, "MCP gdb_server_start {} must spawn strictly once by default");
      assert.ok(spawned[0].args.includes("-nogui"));
      assert.match(startText, /\[target_error\]/);
      assert.match(startText, /pid=31337/);

      const statusRes = await client.callTool({ name: "gdb_server_status", arguments: {} });
      const statusJson = JSON.parse((statusRes.content as Array<{ text: string }>).map((c) => c.text).join("\n"));
      assert.equal(statusJson.probeState.state, "probe_connected");
      assert.equal(statusJson.probeState.gdbServer.running, false);
      assert.equal(statusJson.lastStartDiagnostics.failureKind, "target_error");
      assert.equal(statusJson.lastStartDiagnostics.attempts[0].pid, 31337);
      assert.ok(statusJson.gdbServerRecentOutput.some((l: string) => l.includes("ERROR: Could not connect to target.")));

      const logResource = await client.readResource({ uri: "probe://gdb-server-log" });
      const logText = (logResource.contents[0] as { text: string }).text;
      assert.match(logText, /ERROR: Could not connect to target\./);

      const invalidRes = await client.callTool({ name: "gdb_server_start", arguments: { maxAttempts: 0 } });
      assert.equal(invalidRes.isError, true, "Zod schema must reject maxAttempts=0");
      assert.equal(spawned.length, 1, "rejected schema call must not spawn");

      const cfgRes = await client.callTool({ name: "get_config", arguments: {} });
      const cfgJson = JSON.parse((cfgRes.content as Array<{ text: string }>).map((c) => c.text).join("\n"));
      assert.equal(cfgJson.device, "CORTEX_M4_SIM");
      assert.equal(cfgJson.serialNumber, "12345678");
    } finally {
      await client.close().catch(() => {});
      srv.dispose();
    }
  });

  test("preserves non-GDB backend configuration and parsing behavior", () => {
    const { backend } = makeTestBackend([{ steps: [] }]);
    assert.equal(backend.isDeviceConfigured(), true);
    assert.equal(backend.getDeviceName(), "CORTEX_M4_SIM");
    backend.setDevice("STM32F407VG");
    assert.equal(backend.getDeviceName(), "STM32F407VG");
    backend.setSerialNumber("  12345678 ");
    assert.equal(backend.getSerialNumber(), "12345678");
    assert.equal(backend.supportsRTT(), true);
    const regs = backend.parseRegisters("PC = 08001234, SP(R13)= 20004000\nXPSR = 01000000: APSR = nZcvq");
    assert.equal(regs?.PC, "0x08001234");
    assert.equal(regs?.SP, "0x20004000");
    assert.equal(backend.isGDBServerRunning(), false);
  });
});
