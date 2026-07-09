// aidlc-loop-headless.ts — the detached (overnight) session backend.
//
// One drive cycle = one headless harness session (`claude -p`) that resumes
// the workflow, runs the forwarding loop as far as the engine allows, and
// exits. The driver (aidlc-loop-driver.ts) strings cycles together under
// hard budgets; this module only knows how to run ONE cycle and report what
// it cost.
//
// v1 scope: the claude harness. Kiro CLI / Codex adapters are follow-ups —
// requesting them errors loudly instead of pretending (`codex exec` has a
// different output contract; wiring it untested would be worse than absent).
//
// Test seam: AIDLC_LOOP_HEADLESS_CMD replaces the real command line (split on
// whitespace; the resume prompt is appended as the final argument), so tests
// exercise the full cycle path against a stub that prints canned JSON.

import { spawnSync } from "node:child_process";
import type { LoopHarness } from "./aidlc-loop-spec.ts";

// The stock resume phrase — the same one the engine's own `parked` directive
// tells humans to use. The headless session picks the workflow up from state
// and runs the forwarding loop; the Stop hook's autonomous block cap bounds
// each session's tail.
export const RESUME_PROMPT = "/aidlc --resume";

export class HeadlessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HeadlessError";
  }
}

export interface CycleResult {
  ok: boolean;
  timedOut: boolean;
  exitCode: number | null;
  /** Total cost reported by the harness for this session, when parseable. */
  costUsd: number | null;
  sessionId: string | null;
  /** Last chunk of stdout, for the run log / debugging. */
  stdoutTail: string;
}

export function headlessCommand(harness: LoopHarness, prompt: string): string[] {
  const override = process.env.AIDLC_LOOP_HEADLESS_CMD;
  if (override && override.trim().length > 0) {
    return [...override.trim().split(/\s+/), prompt];
  }
  if (harness === "claude") {
    return ["claude", "-p", prompt, "--output-format", "json"];
  }
  throw new HeadlessError(
    `detached mode supports the claude harness in v1 — "${harness}" sessions ` +
      `must run attached (tmux) for now`
  );
}

// Claude Code's -p --output-format json result shape (the fields we consume).
interface HeadlessJson {
  total_cost_usd?: unknown;
  session_id?: unknown;
}

export function parseCycleStdout(stdout: string): { costUsd: number | null; sessionId: string | null } {
  try {
    const parsed = JSON.parse(stdout) as HeadlessJson;
    const cost = typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : null;
    const session = typeof parsed.session_id === "string" ? parsed.session_id : null;
    return { costUsd: cost, sessionId: session };
  } catch {
    return { costUsd: null, sessionId: null };
  }
}

export function runHeadlessCycle(
  projectDir: string,
  opts: { harness: LoopHarness; prompt?: string; timeoutMin: number }
): CycleResult {
  const cmd = headlessCommand(opts.harness, opts.prompt ?? RESUME_PROMPT);
  const r = spawnSync(cmd[0], cmd.slice(1), {
    cwd: projectDir,
    encoding: "utf-8",
    timeout: Math.max(1, opts.timeoutMin) * 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });

  if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") {
    throw new HeadlessError(
      `harness binary "${cmd[0]}" not found — is the ${opts.harness} CLI installed?`
    );
  }
  const timedOut = r.error?.message?.includes("ETIMEDOUT") || r.signal === "SIGTERM";
  const stdout = r.stdout ?? "";
  const { costUsd, sessionId } = parseCycleStdout(stdout);
  return {
    ok: r.status === 0 && !timedOut,
    timedOut: Boolean(timedOut),
    exitCode: r.status,
    costUsd,
    sessionId,
    stdoutTail: stdout.slice(-2000),
  };
}
