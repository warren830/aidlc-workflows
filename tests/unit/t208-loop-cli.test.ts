// covers: subcommand:aidlc-loop:status
// covers: subcommand:aidlc-loop:inbox
// covers: subcommand:aidlc-loop:log
// covers: subcommand:aidlc-loop:run
// covers: subcommand:aidlc-loop:attach
//
// t208 — the aidlc-loop CLI surface (spawned like a user would run it):
// usage text, status table, inbox --json (machine view + non-TTY listing),
// log without a ledger, and the run/attach failure modes that must not
// depend on a live tmux server or harness. Everything interactive
// (interview, TUI answering, real windows) is covered at the module level
// (t203/t206/t207); this file pins the process-level contract: exit codes,
// stdout shape, and --project-dir handling.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AIDLC_SRC,
  createTestProject,
  cleanupTestProject,
  DEFAULT_RECORD_DIR,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";

const BUN = process.execPath;
const TOOL = join(AIDLC_SRC, "tools", "aidlc-loop.ts");

let proj: string | undefined;
afterEach(() => {
  cleanupTestProject(proj);
  proj = undefined;
});

function cli(args: string[], projectDir?: string) {
  const full = projectDir ? [...args, "--project-dir", projectDir] : args;
  return spawnSync(BUN, [TOOL, ...full], { encoding: "utf-8" });
}

describe("aidlc-loop CLI", () => {
  test("no arguments prints usage and exits 0", () => {
    const r = cli([]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("aidlc-loop run");
    expect(r.stdout).toContain("inbox");
  });

  test("unknown subcommand fails with the valid list", () => {
    const r = cli(["frobnicate"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("run, inbox, attach, status, log");
  });

  test("status renders the fleet table for a seeded intent", () => {
    proj = createTestProject();
    writeFileSync(
      seededStateFile(proj),
      "# State\n\n- **Current Stage**: feasibility\n\n## Stages\n- [?] feasibility — EXECUTE\n",
      "utf-8"
    );
    const r = cli(["status"], proj);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(DEFAULT_RECORD_DIR);
    expect(r.stdout).toContain("feasibility");
    expect(r.stdout).toContain("gate");
  });

  test("inbox --json emits the machine view", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), "## Stages\n- [?] feasibility — EXECUTE\n", "utf-8");
    const qDir = join(seededRecordDir(proj), "ideation", "feasibility");
    mkdirSync(qDir, { recursive: true });
    writeFileSync(
      join(qDir, "feasibility-questions.md"),
      "## Q1: 部署区域\n选哪个区域？\nA. us-east-1\nX. Other (please specify)\n\n[Answer]:\n",
      "utf-8"
    );
    const r = cli(["inbox", "--json"], proj);
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout) as { items: Array<{ kind: string }> };
    expect(parsed.items.map((i) => i.kind).sort()).toEqual(["gate", "question"]);
  });

  test("inbox without items says so", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), "## Stages\n- [-] feasibility — EXECUTE\n", "utf-8");
    const r = cli(["inbox"], proj);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("空");
  });

  test("log without ledger events reports none", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), "# State\n", "utf-8");
    const r = cli(["log", DEFAULT_RECORD_DIR], proj);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("no loop ledger events");
  });

  test("run with an unknown intent lists the known ones and fails", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), "# State\n", "utf-8");
    const r = cli(["run", "no-such-intent"], proj);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("no-such-intent");
    expect(r.stderr).toContain(DEFAULT_RECORD_DIR);
  });

  test("attach without a fleet session fails with a next-step hint", () => {
    proj = createTestProject();
    const r = cli(["attach"], proj);
    expect(r.status).toBe(1);
    // With tmux installed: "no aidlc-loop tmux session — start one with:
    // aidlc-loop run". Without tmux: the TmuxUnavailableError message. Both
    // must point at a next step, never a bare failure.
    expect(r.stderr).toMatch(/aidlc-loop run|--detached/);
  });
});
