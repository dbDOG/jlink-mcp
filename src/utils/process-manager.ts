import { ChildProcess, spawn, SpawnOptions } from "child_process";
import { log, logError } from "./logger";
import { EventEmitter } from "events";

export interface ManagedProcess {
  process: ChildProcess;
  name: string;
  kill(): void;
}

export interface ProcessTerminationResult {
  pid?: number;
  attempted: boolean;
  exited: boolean;
  forcedKill: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | string | null;
  error?: string;
}

interface TrackedProcess {
  managed: ManagedProcess;
  exited: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | string | null;
  exitPromise: Promise<{ exitCode: number | null; signal: NodeJS.Signals | string | null }>;
  escalateTimer?: ReturnType<typeof setTimeout>;
}

function isProcessAlreadyDead(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

/**
 * Manages spawned child processes with lifecycle tracking.
 */
export class ProcessManager extends EventEmitter {
  private processes = new Map<string, TrackedProcess>();
  private stopping = new Set<TrackedProcess>();
  private readonly spawnFn: typeof spawn;

  constructor(spawnFn: typeof spawn = spawn) {
    super();
    this.spawnFn = spawnFn;
  }

  spawn(
    name: string,
    command: string,
    args: string[],
    options?: SpawnOptions
  ): ManagedProcess {
    // Kill existing process with same name
    this.kill(name);

    log(`Spawning process "${name}": ${command} ${args.join(" ")}`);

    const proc = this.spawnFn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      ...options,
    });

    let resolveExit!: (info: { exitCode: number | null; signal: NodeJS.Signals | string | null }) => void;
    const exitPromise = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | string | null }>(
      (resolve) => { resolveExit = resolve; }
    );

    const managed: ManagedProcess = {
      process: proc,
      name,
      kill: () => {
        if (this.processes.get(name)?.managed === managed) {
          this.kill(name);
        } else {
          this.signalEntry(entry);
        }
      },
    };

    const entry: TrackedProcess = {
      managed,
      exited: isProcessAlreadyDead(proc),
      exitCode: proc.exitCode ?? null,
      signal: proc.signalCode ?? null,
      exitPromise,
    };

    const markFinished = (code: number | null, signal: NodeJS.Signals | string | null) => {
      if (entry.exited) return;
      entry.exited = true;
      entry.exitCode = code;
      entry.signal = signal;
      if (entry.escalateTimer) {
        clearTimeout(entry.escalateTimer);
        entry.escalateTimer = undefined;
      }
      if (this.processes.get(name) === entry) {
        this.processes.delete(name);
      }
      this.stopping.delete(entry);
      resolveExit({ exitCode: code, signal });
    };

    if (entry.exited) {
      resolveExit({ exitCode: entry.exitCode, signal: entry.signal });
    }

    proc.on("error", (err) => {
      logError(`Process "${name}" error`, err);
      markFinished(null, null);
      this.emit("processExit", name, null, err);
    });

    proc.on("exit", (code, signal) => {
      log(`Process "${name}" exited (code=${code}, signal=${signal})`);
      markFinished(code, signal);
      this.emit("processExit", name, code, signal);
    });

    this.processes.set(name, entry);
    return managed;
  }

  private signalEntry(entry: TrackedProcess, forceKillAfterMs = 3000): boolean {
    if (entry.exited || isProcessAlreadyDead(entry.managed.process)) {
      entry.exited = true;
      if (this.processes.get(entry.managed.name) === entry) {
        this.processes.delete(entry.managed.name);
      }
      this.stopping.delete(entry);
      return false;
    }

    if (this.processes.get(entry.managed.name) === entry) {
      this.processes.delete(entry.managed.name);
    }
    this.stopping.add(entry);

    log(`Killing process "${entry.managed.name}" (pid=${entry.managed.process.pid})`);
    try {
      entry.managed.process.kill("SIGTERM");
    } catch {
      // process may already be dead
    }

    if (!entry.exited && !entry.escalateTimer) {
      const timer = setTimeout(() => {
        entry.escalateTimer = undefined;
        if (entry.exited || isProcessAlreadyDead(entry.managed.process)) return;
        try {
          entry.managed.process.kill("SIGKILL");
        } catch {
          // already dead
        }
      }, forceKillAfterMs);
      if (typeof timer.unref === "function") timer.unref();
      entry.escalateTimer = timer;
    }
    return true;
  }

  kill(name: string): boolean {
    const existing = this.processes.get(name);
    if (!existing) return false;
    return this.signalEntry(existing);
  }

  /**
   * Terminate a specific managed process instance and wait for OS exit
   * confirmation. Never touches unrelated processes.
   */
  async killManagedAndWait(
    managed: ManagedProcess,
    opts: { termTimeoutMs?: number; killTimeoutMs?: number } = {}
  ): Promise<ProcessTerminationResult> {
    const termTimeoutMs = Math.max(20, opts.termTimeoutMs ?? 1500);
    const killTimeoutMs = Math.max(20, opts.killTimeoutMs ?? 1500);
    const pid = managed.process.pid;

    const tracked =
      (this.processes.get(managed.name)?.managed === managed
        ? this.processes.get(managed.name)
        : Array.from(this.stopping).find((e) => e.managed === managed)) ?? undefined;

    const alreadyDead =
      tracked?.exited || isProcessAlreadyDead(managed.process);

    if (alreadyDead) {
      if (tracked && this.processes.get(managed.name) === tracked) {
        this.processes.delete(managed.name);
      }
      if (tracked) this.stopping.delete(tracked);
      return {
        pid,
        attempted: false,
        exited: true,
        forcedKill: false,
        exitCode: tracked?.exitCode ?? managed.process.exitCode ?? null,
        signal: tracked?.signal ?? managed.process.signalCode ?? null,
      };
    }

    if (tracked && this.processes.get(managed.name) === tracked) {
      this.processes.delete(managed.name);
    }
    if (tracked) {
      if (tracked.escalateTimer) {
        clearTimeout(tracked.escalateTimer);
        tracked.escalateTimer = undefined;
      }
      this.stopping.add(tracked);
    }

    const waitExit = async (timeoutMs: number): Promise<boolean> => {
      if (tracked?.exited || isProcessAlreadyDead(managed.process)) return true;
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          managed.process.removeListener("exit", onExit);
          managed.process.removeListener("error", onErr);
          resolve(ok);
        };
        const onExit = () => done(true);
        const onErr = () => done(true);
        managed.process.once("exit", onExit);
        managed.process.once("error", onErr);
        tracked?.exitPromise.then(() => done(true), () => done(true));
        const timer = setTimeout(() => done(tracked?.exited || isProcessAlreadyDead(managed.process)), timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      });
    };

    let lastError: string | undefined;
    let forcedKill = false;

    try {
      log(`Stopping process "${managed.name}" (pid=${pid}) with SIGTERM`);
      managed.process.kill("SIGTERM");
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    let exited = await waitExit(termTimeoutMs);
    if (!exited) {
      forcedKill = true;
      try {
        log(`Escalating SIGKILL for process "${managed.name}" (pid=${pid})`);
        managed.process.kill("SIGKILL");
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      exited = await waitExit(killTimeoutMs);
    }

    if (exited && tracked) {
      this.stopping.delete(tracked);
    }

    return {
      pid,
      attempted: true,
      exited,
      forcedKill,
      exitCode: tracked?.exitCode ?? managed.process.exitCode ?? null,
      signal: tracked?.signal ?? managed.process.signalCode ?? null,
      ...(exited ? {} : { error: lastError ?? `process pid=${pid} did not confirm exit after SIGTERM/SIGKILL` }),
    };
  }

  async killAndWait(
    name: string,
    opts?: { termTimeoutMs?: number; killTimeoutMs?: number }
  ): Promise<ProcessTerminationResult> {
    const tracked = this.processes.get(name) ?? Array.from(this.stopping).find((e) => e.managed.name === name);
    if (!tracked) {
      return { attempted: false, exited: true, forcedKill: false, exitCode: null, signal: null };
    }
    return this.killManagedAndWait(tracked.managed, opts);
  }

  get(name: string): ManagedProcess | undefined {
    const entry = this.processes.get(name);
    if (!entry) return undefined;
    if (entry.exited || isProcessAlreadyDead(entry.managed.process)) {
      this.processes.delete(name);
      return undefined;
    }
    return entry.managed;
  }

  killAll(): void {
    for (const entry of Array.from(this.processes.values())) {
      this.signalEntry(entry);
    }
  }

  listRunning(): string[] {
    for (const [name, entry] of Array.from(this.processes.entries())) {
      if (entry.exited || isProcessAlreadyDead(entry.managed.process)) {
        this.processes.delete(name);
      }
    }
    return Array.from(this.processes.keys());
  }
}
