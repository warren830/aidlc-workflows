// aidlc-loop-parker.ts — park/quiescence judgment for `aidlc-loop`.
//
// The runner drives harness sessions between human decision points; this
// module answers ONE question: "should this intent stop advancing, and why?"
// It reads the same three engine sources the Stop hook trusts — the state
// file's checkboxes, questions files' `[Answer]:` tags, and the engine's
// typed directives — plus three runner-local signals (swarm exit, progress
// stall, budget). Every positive answer is a ParkReason that names its
// source, so the inbox and the run ledger can say WHY an intent parked.
//
// Design: pure classifiers over caller-supplied content. The only disk
// access lives in scanQuestionsFiles (a directory walk callers may replace).
// Nothing here mutates state, emits audit, or talks to a session — parking
// is a judgment, not an action.

import type { DirectiveKind } from "./aidlc-directive.ts";
import { VALID_KINDS } from "./aidlc-directive.ts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getField, parseCheckboxes } from "./aidlc-lib.js";

// --- ParkReason ---

export type ParkReasonKind =
  | "gate-open" // state file has a stage at [?] awaiting-approval
  | "revision-requested" // state file has a stage at [R] revising
  | "pending-question" // a questions file has an unanswered [Answer]: tag
  | "engine-ask" // directive kind "ask"
  | "engine-parked" // directive kind "parked"
  | "workflow-done" // directive kind "done"
  | "engine-error" // directive kind "error"
  | "engine-unknown" // directive kind this runner build does not know
  | "swarm-failed" // swarm finalize handed the baton back (exit 2)
  | "stuck" // progress signature unchanged for stuck_after cycles
  | "budget-exhausted"; // session or cost cap reached

export interface ParkReason {
  kind: ParkReasonKind;
  /** Stage slug when the source names one; null otherwise. */
  stage: string | null;
  detail: string;
}

// --- Source 1: the state file (checkbox human-wait states) ---

// Mirrors the Stop hook's isHumanWaitStop: `[?]` (awaiting-approval) and
// `[R]` (revising) are the two checkbox states that mean "a human owes this
// workflow a decision". Both park the runner and surface in the inbox.
export function parkFromState(stateContent: string | null): ParkReason | null {
  if (!stateContent) return null;
  for (const line of parseCheckboxes(stateContent)) {
    if (line.state === "awaiting-approval") {
      return {
        kind: "gate-open",
        stage: line.slug,
        detail: `stage "${line.slug}" is at [?] awaiting approval`,
      };
    }
    if (line.state === "revising") {
      return {
        kind: "revision-requested",
        stage: line.slug,
        detail: `stage "${line.slug}" is at [R] revising after requested changes`,
      };
    }
  }
  return null;
}

// --- Source 2: questions files (unanswered [Answer]: tags) ---

// Pending means: after the colon, only whitespace or underscores remain.
// This is the SAME predicate the engine's Stop hook applies (per-line form
// of hasPendingQuestion's regex in core/hooks/aidlc-stop.ts) — the runner
// must never call "answered" what the engine still calls pending. The
// contract test pins the two sources against each other.
export const PENDING_ANSWER_RE = /^\[Answer\]:[ \t]*_*[ \t]*$/;

export const QUESTIONS_FILE_SUFFIX = "-questions.md";

export interface QuestionsFileScan {
  /** Path as the caller wants it reported (absolute or record-relative). */
  path: string;
  body: string;
}

export interface PendingQuestion {
  path: string;
  /** The nearest preceding `## Q...` heading, or null before any heading. */
  heading: string | null;
  /** 1-based line number of the unanswered `[Answer]:` tag. */
  line: number;
}

export function findPendingQuestions(files: QuestionsFileScan[]): PendingQuestion[] {
  const pending: PendingQuestion[] = [];
  for (const file of files) {
    const lines = file.body.replace(/\r\n/g, "\n").split("\n");
    let heading: string | null = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const h = line.match(/^##\s+(Q.*)$/);
      if (h) heading = h[1].trim();
      if (PENDING_ANSWER_RE.test(line.trim())) {
        pending.push({ path: file.path, heading, line: i + 1 });
      }
    }
  }
  return pending;
}

// Walk an intent record dir for `*-questions.md` files. Questions files are
// co-located with their stage artifacts (`<record>/<phase>/<stage>/`, and
// per-unit under construction/<unit>/<stage>/) — never centralized — so this
// is a bounded recursive walk, not a glob of one directory.
export function scanQuestionsFiles(recordDir: string): QuestionsFileScan[] {
  const out: QuestionsFileScan[] = [];
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      let isDir: boolean;
      try {
        isDir = statSync(path).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        walk(path);
      } else if (name.endsWith(QUESTIONS_FILE_SUFFIX)) {
        try {
          out.push({ path, body: readFileSync(path, "utf-8") });
        } catch {
          // unreadable file → skip; the state/directive sources still park
        }
      }
    }
  };
  walk(recordDir);
  return out;
}

export function parkFromQuestions(files: QuestionsFileScan[]): ParkReason | null {
  const pending = findPendingQuestions(files);
  if (pending.length === 0) return null;
  const first = pending[0];
  const label = first.heading ?? `line ${first.line}`;
  return {
    kind: "pending-question",
    stage: null,
    detail:
      pending.length === 1
        ? `1 unanswered question (${label}) in ${first.path}`
        : `${pending.length} unanswered questions across ` +
          `${new Set(pending.map((p) => p.path)).size} file(s), first: ${label} in ${first.path}`,
  };
}

// --- Source 3: engine directives ---

// What the runner does with each directive kind. Typed as an exhaustive
// Record over DirectiveKind: a new engine kind fails the tsc build AND the
// contract test (which checks the keys against VALID_KINDS at runtime), so
// the classification can never silently lag the engine.
export type DirectiveClass = "advance" | "rerun" | "park";

export const DIRECTIVE_CLASSES: Record<DirectiveKind, DirectiveClass> = {
  "run-stage": "advance",
  "dispatch-subagent": "advance",
  "invoke-swarm": "advance",
  "present-gate": "advance",
  print: "rerun",
  ask: "park",
  error: "park",
  done: "park",
  parked: "park",
};

export function isKnownDirectiveKind(kind: string): kind is DirectiveKind {
  return (VALID_KINDS as readonly string[]).includes(kind);
}

// A minimal structural view of a parsed directive — the runner only needs
// the routing fields, and only the ones its park kinds carry.
export interface DirectiveView {
  kind: string;
  stage?: string;
  reason?: string;
  question?: string;
  message?: string;
}

export function parkFromDirective(directive: DirectiveView): ParkReason | null {
  if (!isKnownDirectiveKind(directive.kind)) {
    // Fail safe: an engine newer than this runner emitted a kind we cannot
    // route. Parking (instead of guessing "advance") is the only move that
    // cannot violate a gate the new kind might represent.
    return {
      kind: "engine-unknown",
      stage: directive.stage ?? null,
      detail: `engine emitted unknown directive kind "${directive.kind}" — update aidlc-loop`,
    };
  }
  if (DIRECTIVE_CLASSES[directive.kind] !== "park") return null;
  switch (directive.kind) {
    case "ask":
      return {
        kind: "engine-ask",
        stage: null,
        detail: directive.question ?? "engine asked a question",
      };
    case "parked":
      return {
        kind: "engine-parked",
        stage: directive.stage ?? null,
        detail: directive.reason ?? "engine parked the workflow",
      };
    case "done":
      return {
        kind: "workflow-done",
        stage: null,
        detail: directive.reason ?? "workflow complete",
      };
    default:
      return {
        kind: "engine-error",
        stage: null,
        detail: directive.message ?? "engine emitted an error directive",
      };
  }
}

// --- Runner-local signal: swarm finalize hand-back ---

// Contract (core/tools/aidlc-swarm.ts finalize): exit 0 = every unit
// converged AND merged; exit 2 = the conductor must take the baton, with a
// JSON envelope on stdout naming the failed units and merge failures.
export interface SwarmEnvelopeView {
  units?: Array<{ unit?: string; status?: string; reason?: string; detail?: string }>;
  merge_failures?: Array<{ unit?: string; detail?: string }>;
}

export function parkFromSwarm(exitCode: number, stdout: string): ParkReason | null {
  if (exitCode === 0) return null;
  let detail = `swarm finalize exited ${exitCode}`;
  try {
    const envelope = JSON.parse(stdout) as SwarmEnvelopeView;
    const failed = (envelope.units ?? [])
      .filter((u) => u.status === "failed")
      .map((u) => `${u.unit ?? "?"} (${u.reason ?? "unknown"})`);
    const merges = (envelope.merge_failures ?? []).map((m) => m.unit ?? "?");
    const parts: string[] = [];
    if (failed.length > 0) parts.push(`failed units: ${failed.join(", ")}`);
    if (merges.length > 0) parts.push(`merge failures: ${merges.join(", ")}`);
    if (parts.length > 0) detail = `swarm handed the baton back — ${parts.join("; ")}`;
  } catch {
    // no parseable envelope → keep the exit-code detail
  }
  return { kind: "swarm-failed", stage: null, detail };
}

// --- Runner-local signal: progress stall ---

// Same signature concept as the Stop hook's no-progress guard: current stage
// slug + audit growth. A `report` that advances pivots the stage and/or
// appends audit rows, so the signature moves whenever real progress happens.
//
// The runner's OWN ledger events (LOOP_*) are excluded — the driver appends
// them to the same shard after every cycle, and counting them would make
// every cycle look like progress, silently disabling stall detection
// (self-pollution; pinned by t207).
export function progressSignature(
  stateContent: string | null,
  auditContent: string
): string {
  const stage = (stateContent && getField(stateContent, "Current Stage")) ?? "(none)";
  const kept = auditContent
    .replace(/\r\n/g, "\n")
    .split(/\n---\n/)
    .filter((block) => !/^\*\*Event\*\*:\s*LOOP_/m.test(block))
    .join("\n---\n");
  const auditLines = kept.length === 0 ? 0 : kept.split("\n").length;
  return `${stage}::${auditLines}`;
}

// `signatures` is the per-cycle observation log, oldest first. Stuck means
// the LAST stuckAfter+1 observations are identical — i.e. stuckAfter full
// drive cycles ran without moving the signature.
export function parkFromStall(signatures: string[], stuckAfter: number): ParkReason | null {
  if (stuckAfter <= 0 || signatures.length < stuckAfter + 1) return null;
  const tail = signatures.slice(-(stuckAfter + 1));
  const first = tail[0];
  if (!tail.every((s) => s === first)) return null;
  return {
    kind: "stuck",
    stage: null,
    detail: `no progress for ${stuckAfter} consecutive cycles (signature "${first}")`,
  };
}

// --- Runner-local signal: budgets ---

export interface BudgetSnapshot {
  sessionsUsed: number;
  maxSessions: number;
  /** Accumulated run cost when the runner can price sessions; null when not. */
  costUsd: number | null;
  maxCostUsd: number;
}

export function parkFromBudget(budget: BudgetSnapshot): ParkReason | null {
  if (budget.sessionsUsed >= budget.maxSessions) {
    return {
      kind: "budget-exhausted",
      stage: null,
      detail: `session cap reached (${budget.sessionsUsed}/${budget.maxSessions} sessions)`,
    };
  }
  if (budget.costUsd !== null && budget.costUsd >= budget.maxCostUsd) {
    return {
      kind: "budget-exhausted",
      stage: null,
      detail: `cost cap reached ($${budget.costUsd.toFixed(2)} of $${budget.maxCostUsd} max)`,
    };
  }
  return null;
}
