import * as fs from "fs";

export interface SeggerHaltTimingResult {
  logPath: string | null;
  logExists: boolean;
  validSingleHaltGoSequence: boolean;
  haltCallCount: number;
  goCallCount: number;
  haltCallMs: number | null;
  haltReturnMs: number | null;
  goCallMs: number | null;
  goReturnMs: number | null;
  haltDurationMs: number | null;
  haltToGoCompleteMs: number | null;
  withinBudget: boolean | null;
  detachPacketDetected: boolean;
  vKillOrKillPacketDetected: boolean;
  unintendedResetDetected: boolean;
  secondaryHaltDetected: boolean;
  resetEvents: string[];
  warnings: string[];
  errors: string[];
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Parse a SEGGER J-Link GDB Server `-log` file and compute the actual target
 * halt duration between `JLINK_Halt(...)` and `JLINK_Go(...)`/`JLINK_GoEx(...)`.
 *
 * Also checks for `$D` detach packets, forbidden `$vKill`/`$k` packets,
 * unexpected `JLINK_Reset*` calls, and secondary halts.
 */
export function analyzeSeggerHaltLogText(
  raw: string,
  logPath: string | null,
  haltBudgetMs?: number
): SeggerHaltTimingResult {
  const warnings: string[] = [];
  const errors: string[] = [];
  const resetEvents: string[] = [];

  let haltCallCount = 0;
  let goCallCount = 0;
  let haltCallMs: number | null = null;
  let haltReturnMs: number | null = null;
  let haltTid: string | null = null;
  let waitingHaltReturn = false;

  let goCallMs: number | null = null;
  let goReturnMs: number | null = null;
  let goTid: string | null = null;
  let waitingGoReturn = false;

  let detachPacketDetected = false;
  let vKillOrKillPacketDetected = false;
  let unintendedResetDetected = false;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (
      /^\d{2}-[0-9A-Fa-f-]+:\s*\$D(?:#[0-9A-Fa-f]{2})?$/.test(line) ||
      /^\$D#[0-9A-Fa-f]{2}$/.test(line) ||
      /\bReceived(?:\s+packet)?:\s*\$?D(?:#|$)/.test(line)
    ) {
      detachPacketDetected = true;
    }

    if (
      /^\d{2}-[0-9A-Fa-f-]+:\s*\$(?:vKill\b|k(?:#[0-9A-Fa-f]{2})?$)/i.test(line) ||
      /\$(?:vKill\b|k#[0-9A-Fa-f]{2})/i.test(line)
    ) {
      vKillOrKillPacketDetected = true;
    }

    if (/\bReceived monitor command:\s*reset\b/i.test(line)) {
      unintendedResetDetected = true;
      resetEvents.push(line);
    }

    const apiMatch = line.match(
      /^(?:\d{2}-[0-9A-Fa-f-]+:\s+)?T([0-9A-Fa-f]+)\s+(\d+):(\d+(?:\.\d+)?)\s+(.*)$/
    );
    if (!apiMatch) continue;

    const tid = apiMatch[1];
    const tsMs = parseInt(apiMatch[2], 10) * 1000 + parseFloat(apiMatch[3]);
    const rest = apiMatch[4].trim();

    if (/^JLINK_Halt\s*\(/.test(rest)) {
      haltCallCount += 1;
      if (haltCallCount === 1) {
        haltCallMs = roundMs(tsMs);
        haltTid = tid;
        waitingHaltReturn = true;
      } else {
        waitingHaltReturn = false;
      }
      continue;
    }

    if (waitingHaltReturn && tid === haltTid && /^-\s+\d+(?:\.\d+)?ms\b/.test(rest)) {
      haltReturnMs = roundMs(tsMs);
      waitingHaltReturn = false;
      continue;
    }

    if (/^JLINK_Go(?:Ex)?\s*\(/.test(rest)) {
      goCallCount += 1;
      if (goCallCount === 1) {
        goCallMs = roundMs(tsMs);
        goTid = tid;
        waitingGoReturn = true;
      } else {
        waitingGoReturn = false;
      }
      continue;
    }

    if (waitingGoReturn && tid === goTid && /^-\s+\d+(?:\.\d+)?ms\b/.test(rest)) {
      goReturnMs = roundMs(tsMs);
      waitingGoReturn = false;
      continue;
    }

    if (/^JLINK_Reset(?:TRST)?\s*\(/.test(rest)) {
      unintendedResetDetected = true;
      resetEvents.push(rest);
    }
  }

  const secondaryHaltDetected = haltCallCount > 1;
  if (haltCallCount === 0) {
    errors.push("SEGGER log missing JLINK_Halt() timestamp");
  }
  if (goCallCount === 0) {
    errors.push("SEGGER log missing JLINK_Go()/JLINK_GoEx() timestamp");
  }
  if (secondaryHaltDetected) {
    errors.push(`SEGGER log recorded ${haltCallCount} JLINK_Halt() calls; expected exactly 1`);
  }
  if (goCallCount > 1) {
    errors.push(`SEGGER log recorded ${goCallCount} JLINK_Go/JLINK_GoEx calls; expected exactly 1`);
  }
  if (unintendedResetDetected) {
    errors.push(`SEGGER log recorded unexpected target reset activity (${resetEvents.length} event(s))`);
  }
  if (vKillOrKillPacketDetected) {
    errors.push("SEGGER log recorded forbidden GDB $vKill or $k packet");
  }

  let haltDurationMs: number | null = null;
  let haltToGoCompleteMs: number | null = null;
  if (haltCallMs !== null && goCallMs !== null) {
    if (goCallMs > haltCallMs) {
      haltDurationMs = roundMs(goCallMs - haltCallMs);
      if (goReturnMs !== null && goReturnMs >= haltCallMs) {
        haltToGoCompleteMs = roundMs(goReturnMs - haltCallMs);
      }
    } else {
      errors.push(`Invalid Halt/Go timestamp order: JLINK_Go (${goCallMs}ms) did not follow JLINK_Halt (${haltCallMs}ms)`);
    }
  }

  if (!detachPacketDetected && haltCallCount > 0 && goCallCount > 0) {
    warnings.push("SEGGER log did not contain an explicit $D detach packet entry");
  }

  const validSingleHaltGoSequence =
    haltCallCount === 1 &&
    goCallCount === 1 &&
    haltDurationMs !== null &&
    !secondaryHaltDetected &&
    !unintendedResetDetected &&
    !vKillOrKillPacketDetected;

  let withinBudget: boolean | null = null;
  if (haltBudgetMs !== undefined && haltDurationMs !== null) {
    withinBudget = validSingleHaltGoSequence && haltDurationMs <= haltBudgetMs;
    if (haltDurationMs > haltBudgetMs) {
      errors.push(
        `Measured SEGGER halt duration ${haltDurationMs}ms exceeded haltBudgetMs ${haltBudgetMs}ms`
      );
    }
  } else if (haltBudgetMs !== undefined && haltDurationMs === null) {
    withinBudget = false;
  }

  return {
    logPath,
    logExists: true,
    validSingleHaltGoSequence,
    haltCallCount,
    goCallCount,
    haltCallMs,
    haltReturnMs,
    goCallMs,
    goReturnMs,
    haltDurationMs,
    haltToGoCompleteMs,
    withinBudget,
    detachPacketDetected,
    vKillOrKillPacketDetected,
    unintendedResetDetected,
    secondaryHaltDetected,
    resetEvents,
    warnings,
    errors,
  };
}

export function analyzeSeggerHaltLogFile(
  logPath: string | undefined,
  haltBudgetMs?: number
): SeggerHaltTimingResult {
  if (!logPath) {
    return {
      logPath: null,
      logExists: false,
      validSingleHaltGoSequence: false,
      haltCallCount: 0,
      goCallCount: 0,
      haltCallMs: null,
      haltReturnMs: null,
      goCallMs: null,
      goReturnMs: null,
      haltDurationMs: null,
      haltToGoCompleteMs: null,
      withinBudget: false,
      detachPacketDetected: false,
      vKillOrKillPacketDetected: false,
      unintendedResetDetected: false,
      secondaryHaltDetected: false,
      resetEvents: [],
      warnings: [],
      errors: ["SEGGER log path was not recorded"],
    };
  }

  try {
    if (!fs.existsSync(logPath)) {
      return {
        logPath,
        logExists: false,
        validSingleHaltGoSequence: false,
        haltCallCount: 0,
        goCallCount: 0,
        haltCallMs: null,
        haltReturnMs: null,
        goCallMs: null,
        goReturnMs: null,
        haltDurationMs: null,
        haltToGoCompleteMs: null,
        withinBudget: false,
        detachPacketDetected: false,
        vKillOrKillPacketDetected: false,
        unintendedResetDetected: false,
        secondaryHaltDetected: false,
        resetEvents: [],
        warnings: [],
        errors: [`SEGGER log file not found: ${logPath}`],
      };
    }
    const raw = fs.readFileSync(logPath, "utf8");
    if (!raw.trim()) {
      return {
        logPath,
        logExists: true,
        validSingleHaltGoSequence: false,
        haltCallCount: 0,
        goCallCount: 0,
        haltCallMs: null,
        haltReturnMs: null,
        goCallMs: null,
        goReturnMs: null,
        haltDurationMs: null,
        haltToGoCompleteMs: null,
        withinBudget: false,
        detachPacketDetected: false,
        vKillOrKillPacketDetected: false,
        unintendedResetDetected: false,
        secondaryHaltDetected: false,
        resetEvents: [],
        warnings: [],
        errors: [`SEGGER log file is empty: ${logPath}`],
      };
    }
    return analyzeSeggerHaltLogText(raw, logPath, haltBudgetMs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      logPath,
      logExists: false,
      validSingleHaltGoSequence: false,
      haltCallCount: 0,
      goCallCount: 0,
      haltCallMs: null,
      haltReturnMs: null,
      goCallMs: null,
      goReturnMs: null,
      haltDurationMs: null,
      haltToGoCompleteMs: null,
      withinBudget: false,
      detachPacketDetected: false,
      vKillOrKillPacketDetected: false,
      unintendedResetDetected: false,
      secondaryHaltDetected: false,
      resetEvents: [],
      warnings: [],
      errors: [`Failed to read SEGGER log file ${logPath}: ${msg}`],
    };
  }
}
