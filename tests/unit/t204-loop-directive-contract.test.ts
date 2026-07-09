// covers: function:parkFromDirective
//
// t204 — CONTRACT: the loop runner's directive consumption (§6 task 2, half
// one). The runner never routes — it only classifies each engine directive
// as advance / rerun / park. Two properties are pinned:
//
//   1. EXHAUSTIVENESS: the runner's classification covers exactly the
//      engine's VALID_KINDS. A new engine kind turns this test red BEFORE any
//      runner misroutes it (the "CI goes red first" replacement for a
//      version pin).
//   2. FAIL-SAFE: a kind this runner build does not know parks (never
//      guesses "advance" past a gate a new kind might represent).
//
// Mechanism: in-process imports of BOTH sides from the shipped dist tree.

import { describe, expect, test } from "bun:test";
import {
  validateDirective,
  VALID_KINDS,
} from "../../dist/claude/.claude/tools/aidlc-directive.ts";
import {
  DIRECTIVE_CLASSES,
  isKnownDirectiveKind,
  parkFromDirective,
} from "../../dist/claude/.claude/tools/aidlc-loop-parker.ts";

describe("exhaustive classification over the engine's kinds", () => {
  test("DIRECTIVE_CLASSES covers exactly VALID_KINDS", () => {
    expect(new Set(Object.keys(DIRECTIVE_CLASSES))).toEqual(new Set(VALID_KINDS));
  });

  test("work kinds advance; print reruns; terminal kinds park", () => {
    expect(DIRECTIVE_CLASSES["run-stage"]).toBe("advance");
    expect(DIRECTIVE_CLASSES["dispatch-subagent"]).toBe("advance");
    expect(DIRECTIVE_CLASSES["invoke-swarm"]).toBe("advance");
    expect(DIRECTIVE_CLASSES["present-gate"]).toBe("advance");
    expect(DIRECTIVE_CLASSES.print).toBe("rerun");
    expect(DIRECTIVE_CLASSES.ask).toBe("park");
    expect(DIRECTIVE_CLASSES.parked).toBe("park");
    expect(DIRECTIVE_CLASSES.done).toBe("park");
    expect(DIRECTIVE_CLASSES.error).toBe("park");
  });
});

describe("park payload mapping per terminal kind", () => {
  test("ask → engine-ask carrying the question", () => {
    const park = parkFromDirective({ kind: "ask", question: "Resume or start fresh?" });
    expect(park?.kind).toBe("engine-ask");
    expect(park?.detail).toBe("Resume or start fresh?");
  });

  test("parked → engine-parked carrying stage + reason", () => {
    const park = parkFromDirective({
      kind: "parked",
      stage: "feasibility",
      reason: "Workflow parked. Resume with /aidlc --resume.",
    });
    expect(park?.kind).toBe("engine-parked");
    expect(park?.stage).toBe("feasibility");
    expect(park?.detail).toContain("--resume");
  });

  test("done → workflow-done", () => {
    const park = parkFromDirective({ kind: "done", reason: "Workflow complete" });
    expect(park?.kind).toBe("workflow-done");
  });

  test("error → engine-error carrying the message", () => {
    const park = parkFromDirective({ kind: "error", message: 'Unknown scope: "frobnicate"' });
    expect(park?.kind).toBe("engine-error");
    expect(park?.detail).toContain("frobnicate");
  });

  test("work kinds do not park", () => {
    expect(parkFromDirective({ kind: "run-stage" })).toBeNull();
    expect(parkFromDirective({ kind: "print", message: "v" })).toBeNull();
  });

  test("an UNKNOWN kind parks fail-safe instead of advancing", () => {
    expect(isKnownDirectiveKind("hologram")).toBe(false);
    const park = parkFromDirective({ kind: "hologram" });
    expect(park?.kind).toBe("engine-unknown");
    expect(park?.detail).toContain("hologram");
  });
});

describe("wire-shape sanity against the engine's own validator", () => {
  test("a directive the runner classifies is one the engine can emit", () => {
    const ask = { kind: "ask", question: "Which region?" };
    const result = validateDirective(ask);
    expect(result.valid).toBe(true);
    expect(parkFromDirective(ask)).not.toBeNull();
  });
});
