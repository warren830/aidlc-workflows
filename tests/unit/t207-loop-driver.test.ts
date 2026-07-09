// covers: function:driveDetached
//
// t207 — the driver's outer loop (§6 task 6 acceptance, deterministic half):
// on a fixture intent the drive advances while the engine has work and
// quiesces at the first human decision point, run-ledger events land in the
// existing audit shard, and every hard boundary (budget / timeout / failure /
// stall) parks with its cause. The attached path is covered through a fake
// tmux exec (window lifecycle + launch commands) and a poll-driven monitor.
//
// Mechanism: in-process imports from the shipped dist tree; headless cycles
// are injected fakes (no LLM, no tmux server).

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import {
  createTestProject,
  cleanupTestProject,
  DEFAULT_RECORD_DIR,
  seededAuditShard,
  seededStateFile,
} from "../harness/fixtures.ts";
import {
  checkParkSources,
  driveDetached,
  harnessLaunchCommand,
  monitorAttached,
  probeIntentSources,
  startAttached,
} from "../../dist/claude/.claude/tools/aidlc-loop-driver.ts";
import type { CycleResult } from "../../dist/claude/.claude/tools/aidlc-loop-headless.ts";
import {
  headlessCommand,
  parseCycleStdout,
  RESUME_PROMPT,
} from "../../dist/claude/.claude/tools/aidlc-loop-headless.ts";
import { hardDefaultSpec } from "../../dist/claude/.claude/tools/aidlc-loop-spec.ts";
import type { ExecResult } from "../../dist/claude/.claude/tools/aidlc-loop-tmux.ts";

let proj: string | undefined;
afterEach(() => {
  cleanupTestProject(proj);
  proj = undefined;
});

const RUNNING_STATE = "## Stages\n- [-] feasibility — EXECUTE\n";
const GATED_STATE = "## Stages\n- [?] feasibility — EXECUTE\n";

function okCycle(cost = 1.25): CycleResult {
  return {
    ok: true,
    timedOut: false,
    exitCode: 0,
    costUsd: cost,
    sessionId: "sess-1",
    stdoutTail: "",
  };
}

describe("detached drive", () => {
  test("advances until the engine opens a gate, ledgering every step", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), RUNNING_STATE, "utf-8");
    const spec = hardDefaultSpec(DEFAULT_RECORD_DIR);
    let calls = 0;
    const outcome = driveDetached(proj, DEFAULT_RECORD_DIR, spec, {
      cycle: () => {
        calls++;
        if (calls === 2) writeFileSync(seededStateFile(proj as string), GATED_STATE, "utf-8");
        return okCycle();
      },
    });
    expect(outcome.park.kind).toBe("gate-open");
    expect(outcome.park.stage).toBe("feasibility");
    expect(outcome.sessionsUsed).toBe(2);
    expect(outcome.costUsd).toBeCloseTo(2.5);
    expect(outcome.costKnown).toBe(true);

    const shard = readFileSync(seededAuditShard(proj), "utf-8");
    expect(shard).toContain("LOOP_RUN_STARTED");
    expect((shard.match(/LOOP_SESSION_COMPLETED/g) ?? []).length).toBe(2);
    expect(shard).toContain("LOOP_PARKED");
    expect(shard).toContain("**Reason**: gate-open");
  });

  test("an already-waiting intent parks without spending a session", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), GATED_STATE, "utf-8");
    const outcome = driveDetached(proj, DEFAULT_RECORD_DIR, hardDefaultSpec(DEFAULT_RECORD_DIR), {
      cycle: () => {
        throw new Error("must not run a session");
      },
    });
    expect(outcome.park.kind).toBe("gate-open");
    expect(outcome.sessionsUsed).toBe(0);
  });

  test("session cap parks budget-exhausted", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), RUNNING_STATE, "utf-8");
    const spec = hardDefaultSpec(DEFAULT_RECORD_DIR);
    spec.drive.max_sessions_per_run = 1;
    const outcome = driveDetached(proj, DEFAULT_RECORD_DIR, spec, { cycle: () => okCycle() });
    expect(outcome.park.kind).toBe("budget-exhausted");
    expect(outcome.sessionsUsed).toBe(1);
  });

  test("cost cap parks budget-exhausted", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), RUNNING_STATE, "utf-8");
    const spec = hardDefaultSpec(DEFAULT_RECORD_DIR);
    spec.drive.max_cost_usd = 2;
    const outcome = driveDetached(proj, DEFAULT_RECORD_DIR, spec, {
      cycle: () => okCycle(1.5),
    });
    expect(outcome.park.kind).toBe("budget-exhausted");
    expect(outcome.park.detail).toContain("$2");
    expect(outcome.sessionsUsed).toBe(2);
  });

  test("a timed-out session parks stuck; a failed session parks engine-error", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), RUNNING_STATE, "utf-8");
    const spec = hardDefaultSpec(DEFAULT_RECORD_DIR);

    const timedOut = driveDetached(proj, DEFAULT_RECORD_DIR, spec, {
      cycle: () => ({ ...okCycle(), ok: false, timedOut: true }),
    });
    expect(timedOut.park.kind).toBe("stuck");
    expect(timedOut.park.detail).toContain("timed out");

    const failed = driveDetached(proj, DEFAULT_RECORD_DIR, spec, {
      cycle: () => ({ ...okCycle(), ok: false, exitCode: 1 }),
    });
    expect(failed.park.kind).toBe("engine-error");
  });

  test("no progress for stuck_after cycles parks stuck", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), RUNNING_STATE, "utf-8");
    const spec = hardDefaultSpec(DEFAULT_RECORD_DIR);
    spec.drive.stuck_after = 2;
    const outcome = driveDetached(proj, DEFAULT_RECORD_DIR, spec, { cycle: () => okCycle() });
    expect(outcome.park.kind).toBe("stuck");
    expect(outcome.sessionsUsed).toBe(3); // stuck_after+1 identical signatures
  });
});

describe("attached drive", () => {
  // A stateful fake tmux: enough of has-session / new-session / list-windows /
  // new-window to exercise the window lifecycle without a server.
  function fakeTmux(): { exec: (args: string[]) => ExecResult; commands: string[][] } {
    const commands: string[][] = [];
    let session = false;
    const windows: Array<{ name: string; cmd: string }> = [];
    const exec = (args: string[]): ExecResult => {
      commands.push(args);
      const ok = { status: 0, stdout: "", stderr: "" };
      switch (args[0]) {
        case "has-session":
          return session ? ok : { status: 1, stdout: "", stderr: "no session" };
        case "new-session":
          session = true;
          return ok;
        case "list-windows":
          return { status: 0, stdout: windows.map((w, i) => `${w.name}\t@${i}`).join("\n"), stderr: "" };
        case "new-window":
          windows.push({ name: args[args.indexOf("-n") + 1], cmd: args[args.length - 1] });
          return ok;
        default:
          return ok;
      }
    };
    return { exec, commands };
  }

  test("startAttached creates windows once with the harness launch command", () => {
    proj = createTestProject();
    const tmux = fakeTmux();
    const spec = hardDefaultSpec(DEFAULT_RECORD_DIR);
    const first = startAttached(proj, [{ intentDirName: DEFAULT_RECORD_DIR, spec }], {
      exec: tmux.exec,
    });
    expect(first.created).toEqual([DEFAULT_RECORD_DIR]);
    const newWindow = tmux.commands.find((c) => c[0] === "new-window");
    expect(newWindow?.[newWindow.length - 1]).toBe(harnessLaunchCommand("claude"));

    const second = startAttached(proj, [{ intentDirName: DEFAULT_RECORD_DIR, spec }], {
      exec: tmux.exec,
    });
    expect(second.created).toEqual([]);
    expect(second.existing).toEqual([DEFAULT_RECORD_DIR]);

    const shard = readFileSync(seededAuditShard(proj), "utf-8");
    expect(shard).toContain("**Mode**: attached");
  });

  test("launch commands carry the resume prompt per harness dialect", () => {
    expect(harnessLaunchCommand("claude")).toBe(`claude "/aidlc --resume"`);
    expect(harnessLaunchCommand("codex")).toBe(`codex "$aidlc --resume"`);
  });

  test("monitorAttached observes quiescence without touching the session", async () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), RUNNING_STATE, "utf-8");
    let sleeps = 0;
    const sleep = async (): Promise<void> => {
      sleeps++;
      if (sleeps === 2) writeFileSync(seededStateFile(proj as string), GATED_STATE, "utf-8");
    };
    const parked = await monitorAttached(proj, [DEFAULT_RECORD_DIR], {
      pollMs: 1,
      maxPolls: 10,
      sleep,
    });
    expect(parked.get(DEFAULT_RECORD_DIR)?.kind).toBe("gate-open");
    expect(sleeps).toBeGreaterThanOrEqual(2);
    const shard = readFileSync(seededAuditShard(proj), "utf-8");
    expect(shard).toContain("LOOP_PARKED");
  });

  test("monitorAttached maxPolls bounds a never-parking intent", async () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), RUNNING_STATE, "utf-8");
    const parked = await monitorAttached(proj, [DEFAULT_RECORD_DIR], {
      pollMs: 1,
      maxPolls: 3,
      sleep: async () => {},
    });
    expect(parked.size).toBe(0);
  });
});

describe("probe + headless adapters", () => {
  test("probeIntentSources reads all three sources; checkParkSources routes", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), GATED_STATE, "utf-8");
    const sources = probeIntentSources(proj, DEFAULT_RECORD_DIR);
    expect(sources.stateContent).toContain("[?]");
    expect(checkParkSources(sources)?.kind).toBe("gate-open");
  });

  test("headlessCommand: claude wiring, v1 refusal for others, env override", () => {
    expect(headlessCommand("claude", RESUME_PROMPT)).toEqual([
      "claude",
      "-p",
      RESUME_PROMPT,
      "--output-format",
      "json",
    ]);
    expect(() => headlessCommand("kiro-cli", RESUME_PROMPT)).toThrow(/attached/);
    process.env.AIDLC_LOOP_HEADLESS_CMD = "bun fake-harness.ts --cycle";
    try {
      expect(headlessCommand("kiro-cli", "p")).toEqual(["bun", "fake-harness.ts", "--cycle", "p"]);
    } finally {
      delete process.env.AIDLC_LOOP_HEADLESS_CMD;
    }
  });

  test("parseCycleStdout tolerates non-JSON and partial fields", () => {
    expect(parseCycleStdout('{"total_cost_usd": 1.5, "session_id": "s"}')).toEqual({
      costUsd: 1.5,
      sessionId: "s",
    });
    expect(parseCycleStdout("garbage")).toEqual({ costUsd: null, sessionId: null });
    expect(parseCycleStdout('{"session_id": 4}')).toEqual({ costUsd: null, sessionId: null });
  });
});
