// aidlc-loop-driver.ts — the outer loop: session orchestration, budgets, and
// the run ledger for aidlc-loop.
//
// The driver never routes the workflow (the engine does) and never answers
// anything (humans do, via the inbox). Its whole job is TIME: keep sessions
// running while the engine has work, stop the moment a human is owed a
// decision or a hard budget trips, and leave an auditable ledger of what ran
// and what it cost.
//
//   attached (primary): windows are created once with the harness CLI +
//     resume prompt; the interactive session inside quiesces at gates on its
//     own (HARD STOP RULE). The driver only WATCHES (poll state/questions)
//     and notifies on park — it never injects anything.
//   detached (overnight): one headless session per cycle, re-checked against
//     the park sources between cycles, bounded by max_sessions / max_cost /
//     stuck detection / per-session timeout.
//
// Ledger events (registered in aidlc-audit.ts): LOOP_RUN_STARTED,
// LOOP_SESSION_COMPLETED (per detached cycle), LOOP_PARKED (final, with
// totals). All append to the intent's existing audit shard — the run history
// is part of the same trail as everything else.

import { spawnSync } from "node:child_process";
import { appendAuditEntry } from "./aidlc-audit.ts";
import { readAllAuditShards, readStateFile, recordDir } from "./aidlc-lib.js";
import {
  type CycleResult,
  RESUME_PROMPT,
  runHeadlessCycle,
} from "./aidlc-loop-headless.ts";
import {
  type ParkReason,
  parkFromBudget,
  parkFromQuestions,
  parkFromStall,
  parkFromState,
  progressSignature,
  type QuestionsFileScan,
  scanQuestionsFiles,
} from "./aidlc-loop-parker.ts";
import type { LoopHarness, LoopSpec } from "./aidlc-loop-spec.ts";
import { ensureWindow, sendKeys, type TmuxExec } from "./aidlc-loop-tmux.ts";

// --- Shared intent probe (state + questions + audit, one read each) ---

export interface IntentSources {
  stateContent: string | null;
  questionFiles: QuestionsFileScan[];
  auditContent: string;
}

export function probeIntentSources(
  projectDir: string,
  intentDirName: string,
  space?: string
): IntentSources {
  let stateContent: string | null;
  try {
    stateContent = readStateFile(projectDir, intentDirName, space);
  } catch {
    stateContent = null;
  }
  const dir = recordDir(projectDir, intentDirName, space);
  return {
    stateContent,
    questionFiles: dir ? scanQuestionsFiles(dir) : [],
    auditContent: readAllAuditShards(projectDir, intentDirName, space),
  };
}

// The engine-side park check both modes share: a human-wait checkbox or an
// unanswered question means the intent is waiting on a person, full stop.
export function checkParkSources(sources: IntentSources): ParkReason | null {
  return parkFromState(sources.stateContent) ?? parkFromQuestions(sources.questionFiles);
}

// --- Ledger ---

function emitAudit(
  projectDir: string,
  intent: string,
  space: string | undefined,
  event: string,
  fields: Record<string, string>
): void {
  try {
    appendAuditEntry(event, fields, projectDir, intent, space);
  } catch {
    // The ledger must never take the run down (e.g. a fixture without an
    // audit dir). Park reasons still reach the user via return + notify.
  }
}

// --- Detached drive (one intent, headless cycles under budgets) ---

export interface DriveOutcome {
  intent: string;
  park: ParkReason;
  sessionsUsed: number;
  costUsd: number;
  /** false when any cycle failed to report cost — costUsd is then a floor. */
  costKnown: boolean;
}

export interface DriveDetachedOptions {
  space?: string;
  /** Injectable cycle runner for tests; default runs `claude -p`. */
  cycle?: (projectDir: string, spec: LoopSpec) => CycleResult;
  onEvent?: (message: string) => void;
}

export function driveDetached(
  projectDir: string,
  intentDirName: string,
  spec: LoopSpec,
  opts: DriveDetachedOptions = {}
): DriveOutcome {
  const say = opts.onEvent ?? (() => {});
  const runCycle =
    opts.cycle ??
    ((pd: string, s: LoopSpec) =>
      runHeadlessCycle(pd, { harness: s.harness, timeoutMin: s.drive.session_timeout_min }));

  emitAudit(projectDir, intentDirName, opts.space, "LOOP_RUN_STARTED", {
    Intent: intentDirName,
    Mode: "detached",
    "Max sessions": String(spec.drive.max_sessions_per_run),
    "Max cost USD": String(spec.drive.max_cost_usd),
  });

  let sessions = 0;
  let cost = 0;
  let costKnown = true;
  const signatures: string[] = [];
  let park: ParkReason;

  for (;;) {
    const sources = probeIntentSources(projectDir, intentDirName, opts.space);
    const enginePark = checkParkSources(sources);
    if (enginePark) {
      park = enginePark;
      break;
    }
    const budgetPark = parkFromBudget({
      sessionsUsed: sessions,
      maxSessions: spec.drive.max_sessions_per_run,
      costUsd: costKnown ? cost : null,
      maxCostUsd: spec.drive.max_cost_usd,
    });
    if (budgetPark) {
      park = budgetPark;
      break;
    }

    say(`cycle ${sessions + 1}: starting headless ${spec.harness} session`);
    const cycle = runCycle(projectDir, spec);
    sessions++;
    if (cycle.costUsd !== null) cost += cycle.costUsd;
    else costKnown = false;
    emitAudit(projectDir, intentDirName, opts.space, "LOOP_SESSION_COMPLETED", {
      Intent: intentDirName,
      Session: cycle.sessionId ?? "(unknown)",
      "Cost USD": cycle.costUsd === null ? "(unknown)" : cycle.costUsd.toFixed(4),
      "Exit code": cycle.exitCode === null ? "(none)" : String(cycle.exitCode),
    });

    if (cycle.timedOut) {
      park = {
        kind: "stuck",
        stage: null,
        detail: `headless session timed out after ${spec.drive.session_timeout_min} min`,
      };
      break;
    }
    if (!cycle.ok) {
      park = {
        kind: "engine-error",
        stage: null,
        detail: `headless session exited ${cycle.exitCode ?? "(killed)"} — see run log`,
      };
      break;
    }

    const after = probeIntentSources(projectDir, intentDirName, opts.space);
    signatures.push(progressSignature(after.stateContent, after.auditContent));
    const stall = parkFromStall(signatures, spec.drive.stuck_after);
    if (stall) {
      park = stall;
      break;
    }
  }

  emitAudit(projectDir, intentDirName, opts.space, "LOOP_PARKED", {
    Intent: intentDirName,
    Mode: "detached",
    Reason: park.kind,
    Stage: park.stage ?? "(none)",
    Detail: park.detail,
    Sessions: String(sessions),
    "Cost USD": costKnown ? cost.toFixed(4) : `>=${cost.toFixed(4)} (partial)`,
  });
  return { intent: intentDirName, park, sessionsUsed: sessions, costUsd: cost, costKnown };
}

// --- Attached drive (windows + a watch loop; the driver never types) ---

// The window's launch command: the interactive harness CLI with the resume
// prompt as its initial input — no post-launch injection race, and nothing
// is ever typed into a session a human may already be using.
export function harnessLaunchCommand(harness: LoopHarness): string {
  const bin = harness === "claude" ? "claude" : harness === "codex" ? "codex" : "kiro";
  const prompt = harness === "codex" ? RESUME_PROMPT.replace("/aidlc", "$aidlc") : RESUME_PROMPT;
  return `${bin} ${JSON.stringify(prompt)}`;
}

export function startAttached(
  projectDir: string,
  intents: Array<{ intentDirName: string; spec: LoopSpec }>,
  opts: { space?: string; exec?: TmuxExec } = {}
): { created: string[]; existing: string[] } {
  const created: string[] = [];
  const existing: string[] = [];
  for (const { intentDirName, spec } of intents) {
    const w = ensureWindow(
      projectDir,
      intentDirName,
      harnessLaunchCommand(spec.harness),
      opts.exec
    );
    (w.created ? created : existing).push(intentDirName);
    emitAudit(projectDir, intentDirName, opts.space, "LOOP_RUN_STARTED", {
      Intent: intentDirName,
      Mode: "attached",
      Window: w.name,
      "Window created": String(w.created),
    });
  }
  return { created, existing };
}

export interface MonitorOptions {
  space?: string;
  pollMs?: number;
  /** Stop after this many polls even if intents are still running (tests). */
  maxPolls?: number;
  sleep?: (ms: number) => Promise<void>;
  onPark?: (intent: string, park: ParkReason) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Watch attached intents until each reaches a human-wait point. Interactive
// sessions quiesce on their own; parking here is pure observation.
export async function monitorAttached(
  projectDir: string,
  intents: string[],
  opts: MonitorOptions = {}
): Promise<Map<string, ParkReason>> {
  const pollMs = opts.pollMs ?? 5000;
  const sleep = opts.sleep ?? defaultSleep;
  const parked = new Map<string, ParkReason>();
  let polls = 0;
  while (parked.size < intents.length && polls < (opts.maxPolls ?? Number.POSITIVE_INFINITY)) {
    for (const intent of intents) {
      if (parked.has(intent)) continue;
      const park = checkParkSources(probeIntentSources(projectDir, intent, opts.space));
      if (park) {
        parked.set(intent, park);
        emitAudit(projectDir, intent, opts.space, "LOOP_PARKED", {
          Intent: intent,
          Mode: "attached",
          Reason: park.kind,
          Stage: park.stage ?? "(none)",
          Detail: park.detail,
        });
        opts.onPark?.(intent, park);
      }
    }
    if (parked.size >= intents.length) break;
    polls++;
    await sleep(pollMs);
  }
  return parked;
}

// --- Notifications (fail-open: a notifier must never take the run down) ---

export function notifyDesktop(title: string, message: string): void {
  try {
    if (process.platform === "darwin") {
      const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      spawnSync("osascript", [
        "-e",
        `display notification "${esc(message)}" with title "${esc(title)}"`,
      ]);
    } else if (process.platform === "linux") {
      spawnSync("notify-send", [title, message]);
    }
  } catch {
    // no notifier available → the inbox still shows everything
  }
}

export async function notifyWebhook(url: string, payload: unknown): Promise<void> {
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    // fire-and-forget
  }
}
