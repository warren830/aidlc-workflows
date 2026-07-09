// covers: function:findPendingQuestions
//
// t205 — CONTRACT: the loop runner's questions-file consumption + the parker's
// remaining park sources (§6 task 2 half two, and task 3's acceptance list:
// [?] gate / unanswered [Answer]: / swarm exit 2 / stuck / budget — each
// returning a ParkReason with its cause).
//
// The load-bearing pin: the runner's pending-answer predicate must MATCH the
// engine's own (the Stop hook's hasPendingQuestion regex) — the runner must
// never call "answered" what the engine still treats as pending. The pin
// reads the shipped hook SOURCE and asserts the same regex body, so an
// engine-side change turns CI red here first.

import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AIDLC_SRC } from "../harness/fixtures.ts";
import {
  findPendingQuestions,
  parkFromBudget,
  parkFromQuestions,
  parkFromStall,
  parkFromState,
  parkFromSwarm,
  PENDING_ANSWER_RE,
  progressSignature,
  scanQuestionsFiles,
} from "../../dist/claude/.claude/tools/aidlc-loop-parker.ts";

// The documented questions-file shape (stage-protocol §3 / worked examples).
const QUESTIONS_BODY = `# Requirements Verification Questions

## Q1: Bug Severity Classification
How severe is this bug for your users?
A. Critical — causes data loss or security exposure
B. High — blocks a core workflow for affected users
X. Other (please specify)

[Answer]:

## Q2: Rollout Region (select all that apply)
Which regions ship first?
A. us-east-1
B. eu-west-1
X. Other (please specify)

[Answer]: A, B
`;

describe("pending-answer predicate parity with the engine", () => {
  test("the shipped Stop hook carries the SAME regex body the runner uses", () => {
    const hookSource = readFileSync(join(AIDLC_SRC, "hooks", "aidlc-stop.ts"), "utf-8");
    // PENDING_ANSWER_RE is the per-line anchor form of the hook's multiline
    // regex — identical body between ^/[ and $ .
    const body = "\\[Answer\\]:[ \\t]*_*[ \\t]*$";
    expect(hookSource).toContain(body);
    expect(PENDING_ANSWER_RE.source).toBe(`^${body}`);
  });

  test.each([
    ["[Answer]:", true],
    ["[Answer]:   ", true],
    ["[Answer]: ____", true],
    ["[Answer]: B", false],
    ["[Answer]: A, B, E", false],
    ["[Answer]: B — 2026-07-09 **Mode:** chat", false],
  ])("%p pending=%p", (line, pending) => {
    expect(PENDING_ANSWER_RE.test(line.trim())).toBe(pending);
  });
});

describe("questions file scanning", () => {
  test("finds the pending question with its heading and line", () => {
    const pending = findPendingQuestions([{ path: "q.md", body: QUESTIONS_BODY }]);
    expect(pending.length).toBe(1);
    expect(pending[0].heading).toBe("Q1: Bug Severity Classification");
    expect(pending[0].line).toBe(9);
    expect(parkFromQuestions([{ path: "q.md", body: QUESTIONS_BODY }])?.kind).toBe(
      "pending-question"
    );
  });

  test("fully answered file parks nothing", () => {
    const answered = QUESTIONS_BODY.replace("[Answer]:\n", "[Answer]: B\n");
    expect(findPendingQuestions([{ path: "q.md", body: answered }])).toEqual([]);
    expect(parkFromQuestions([{ path: "q.md", body: answered }])).toBeNull();
  });

  test("scanQuestionsFiles walks nested per-unit construction dirs", () => {
    const dir = mkdtempSync(join(tmpdir(), "aidlc-loop-scan-"));
    try {
      const deep = join(dir, "construction", "auth", "functional-design");
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, "functional-design-questions.md"), QUESTIONS_BODY, "utf-8");
      writeFileSync(join(dir, "notes.md"), "not a questions file", "utf-8");
      const scans = scanQuestionsFiles(dir);
      expect(scans.length).toBe(1);
      expect(scans[0].path.endsWith("functional-design-questions.md")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("state-file park source", () => {
  test("[?] parks gate-open naming the stage", () => {
    const state = "## Stages\n- [x] intent-capture — EXECUTE\n- [?] requirements-analysis — EXECUTE\n";
    const park = parkFromState(state);
    expect(park?.kind).toBe("gate-open");
    expect(park?.stage).toBe("requirements-analysis");
  });

  test("[R] parks revision-requested", () => {
    const state = "## Stages\n- [R] application-design — EXECUTE\n";
    expect(parkFromState(state)?.kind).toBe("revision-requested");
  });

  test("no human-wait checkbox → null", () => {
    const state = "## Stages\n- [x] a — EXECUTE\n- [-] b — EXECUTE\n";
    expect(parkFromState(state)).toBeNull();
    expect(parkFromState(null)).toBeNull();
  });
});

describe("swarm hand-back park source", () => {
  const envelope = JSON.stringify({
    batch: 2,
    units: [
      { unit: "auth", status: "converged" },
      { unit: "export", status: "failed", reason: "budget-exhausted" },
    ],
    merge_failures: [{ unit: "billing", detail: "conflict" }],
  });

  test("exit 0 → null", () => {
    expect(parkFromSwarm(0, envelope)).toBeNull();
  });

  test("exit 2 → swarm-failed naming failed units and merge failures", () => {
    const park = parkFromSwarm(2, envelope);
    expect(park?.kind).toBe("swarm-failed");
    expect(park?.detail).toContain("export (budget-exhausted)");
    expect(park?.detail).toContain("billing");
  });

  test("exit 2 with unparseable stdout still parks with the exit code", () => {
    const park = parkFromSwarm(2, "not json");
    expect(park?.kind).toBe("swarm-failed");
    expect(park?.detail).toContain("2");
  });
});

describe("stall + budget park sources", () => {
  test("stuck_after N parks after N unchanged cycles", () => {
    expect(parkFromStall(["s1::10", "s1::10"], 2)).toBeNull();
    const park = parkFromStall(["s1::10", "s1::10", "s1::10"], 2);
    expect(park?.kind).toBe("stuck");
    expect(parkFromStall(["s1::10", "s1::12", "s1::12"], 2)).toBeNull();
  });

  test("session cap and cost cap each park budget-exhausted", () => {
    expect(
      parkFromBudget({ sessionsUsed: 12, maxSessions: 12, costUsd: 1, maxCostUsd: 25 })?.kind
    ).toBe("budget-exhausted");
    expect(
      parkFromBudget({ sessionsUsed: 1, maxSessions: 12, costUsd: 25.01, maxCostUsd: 25 })?.detail
    ).toContain("$25");
    expect(
      parkFromBudget({ sessionsUsed: 1, maxSessions: 12, costUsd: null, maxCostUsd: 25 })
    ).toBeNull();
  });

  test("progress signature moves with stage or audit growth", () => {
    const state = "- **Current Stage**: feasibility\n";
    const a = progressSignature(state, "line1\nline2");
    expect(a).toBe("feasibility::2");
    expect(progressSignature(state, "line1\nline2\nline3")).not.toBe(a);
    expect(progressSignature(null, "")).toBe("(none)::0");
  });

  test("the runner's own LOOP_* ledger events do NOT count as progress", () => {
    const state = "- **Current Stage**: feasibility\n";
    const engineBlock = "## Stage Start\n**Timestamp**: 2026-07-09T01:00:00Z\n**Event**: STAGE_STARTED\n";
    const loopBlock =
      "## Loop Session Completed\n**Timestamp**: 2026-07-09T01:05:00Z\n**Event**: LOOP_SESSION_COMPLETED\n**Cost USD**: 1.2500\n";
    const before = progressSignature(state, engineBlock);
    // Appending only runner ledger blocks leaves the signature unchanged…
    expect(progressSignature(state, `${engineBlock}\n---\n${loopBlock}`)).toBe(before);
    // …while a real engine event moves it.
    expect(progressSignature(state, `${engineBlock}\n---\n${engineBlock}`)).not.toBe(before);
  });
});
