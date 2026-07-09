// covers: function:collectIntentItems
//
// t206 — the inbox chain: todo derivation (§6 task 7), answer write-back
// (§6 task 8), and space-scoped precedents (§6 task 10).
//
//   - derivation is a pure VIEW over state + questions + audit (no inbox
//     store), and the disk probe agrees with a hand-seeded fixture intent;
//   - write-back fills exactly the pending tag it was pointed at, refuses
//     answered/moved lines, and the engine's pending predicate flips;
//   - precedents: same-stage answered questions rank by similarity; strong
//     ones (and only strong ones) produce a draft; sourced from OTHER
//     intents only.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createTestProject,
  cleanupTestProject,
  DEFAULT_RECORD_DIR,
  seededAuditShard,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import {
  collectIntentItems,
  scanIntentInbox,
  scanSpaceInbox,
  stageSlugFromQuestionsPath,
} from "../../dist/claude/.claude/tools/aidlc-loop-inbox.ts";
import {
  answerQuestionInFile,
  WritebackError,
} from "../../dist/claude/.claude/tools/aidlc-loop-writeback.ts";
import {
  parseAnsweredQuestions,
  rankPrecedents,
  scoreSimilarity,
  strongPrecedent,
} from "../../dist/claude/.claude/tools/aidlc-loop-precedent.ts";
import { PENDING_ANSWER_RE } from "../../dist/claude/.claude/tools/aidlc-loop-parker.ts";

let proj: string | undefined;
afterEach(() => {
  cleanupTestProject(proj);
  proj = undefined;
});

const QUESTIONS = `# Questions

## Q1: 认证方式
选哪种认证方式？
A. Session
B. JWT
X. Other (please specify)

[Answer]:
`;

const AUDIT_WITH_SWARM = `# AI-DLC Audit Log

## Swarm Unit Failed
**Timestamp**: 2026-07-09T01:00:00Z
**Event**: SWARM_UNIT_FAILED
**Batch number**: 2
**Unit name**: export
**Reason**: budget-exhausted

---

## Swarm Unit Failed
**Timestamp**: 2026-07-09T01:05:00Z
**Event**: SWARM_UNIT_FAILED
**Batch number**: 2
**Unit name**: auth
**Reason**: error

---

## Swarm Unit Converged
**Timestamp**: 2026-07-09T02:00:00Z
**Event**: SWARM_UNIT_CONVERGED
**Batch number**: 3
**Unit name**: auth

---
`;

describe("inbox derivation (pure)", () => {
  test("derives gate + revision + question + unresolved swarm failure", () => {
    const items = collectIntentItems({
      intentDirName: "demo-00000001",
      stateContent:
        "## Stages\n- [?] requirements-analysis — EXECUTE\n- [R] application-design — EXECUTE\n",
      questionFiles: [
        { path: "ideation/intent-capture/intent-capture-questions.md", body: QUESTIONS },
      ],
      auditContent: AUDIT_WITH_SWARM,
    });
    const kinds = items.map((i) => i.kind).sort();
    expect(kinds).toEqual(["gate", "question", "revision", "swarm-failure"]);

    const gate = items.find((i) => i.kind === "gate");
    expect(gate?.stage).toBe("requirements-analysis");

    const q = items.find((i) => i.kind === "question");
    expect(q?.heading).toBe("Q1: 认证方式");
    expect(q?.stage).toBe("intent-capture");
    expect(q?.line).toBeGreaterThan(1);

    // auth failed then CONVERGED later → cleared; only export remains.
    const failures = items.filter((i) => i.kind === "swarm-failure");
    expect(failures.length).toBe(1);
    expect(failures[0].detail).toContain("export");
  });

  test("clean intent derives nothing", () => {
    expect(
      collectIntentItems({
        intentDirName: "x",
        stateContent: "## Stages\n- [x] a — EXECUTE\n",
        questionFiles: [],
        auditContent: "",
      })
    ).toEqual([]);
  });

  test("stage slug extraction from co-located questions paths", () => {
    expect(
      stageSlugFromQuestionsPath("construction/auth/functional-design/functional-design-questions.md")
    ).toBe("functional-design");
    expect(stageSlugFromQuestionsPath("notes.md")).toBeNull();
  });
});

describe("inbox derivation (disk probe agrees)", () => {
  test("scanIntentInbox + scanSpaceInbox over a seeded fixture intent", () => {
    proj = createTestProject();
    writeFileSync(seededStateFile(proj), "## Stages\n- [?] feasibility — EXECUTE\n", "utf-8");
    const qDir = join(seededRecordDir(proj), "ideation", "feasibility");
    mkdirSync(qDir, { recursive: true });
    writeFileSync(join(qDir, "feasibility-questions.md"), QUESTIONS, "utf-8");
    mkdirSync(join(seededRecordDir(proj), "audit"), { recursive: true });
    writeFileSync(seededAuditShard(proj), AUDIT_WITH_SWARM, "utf-8");

    const items = scanIntentInbox(proj, DEFAULT_RECORD_DIR);
    expect(items.map((i) => i.kind).sort()).toEqual(["gate", "question", "swarm-failure"]);

    const space = scanSpaceInbox(proj);
    expect(space.intents).toContain(DEFAULT_RECORD_DIR);
    expect(space.items.length).toBe(items.length);
  });
});

describe("answer write-back", () => {
  test("fills exactly the pending tag; the engine's predicate flips", () => {
    proj = createTestProject();
    const file = join(seededRecordDir(proj), "q.md");
    writeFileSync(file, QUESTIONS, "utf-8");
    const line = QUESTIONS.split("\n").findIndex((l) => l.startsWith("[Answer]:")) + 1;

    const result = answerQuestionInFile(file, line, "B");
    expect(result.written).toBe("[Answer]: B");
    expect(result.heading).toBe("Q1: 认证方式");
    const after = readFileSync(file, "utf-8").split("\n")[line - 1];
    expect(PENDING_ANSWER_RE.test(after.trim())).toBe(false);

    // A second write to the now-answered line refuses (no silent overwrite).
    expect(() => answerQuestionInFile(file, line, "A")).toThrow(WritebackError);
  });

  test("refuses non-pending lines, empty and multi-line answers", () => {
    proj = createTestProject();
    const record = seededRecordDir(proj);
    const file = join(record, "q.md");
    writeFileSync(file, QUESTIONS, "utf-8");
    expect(() => answerQuestionInFile(file, 1, "B")).toThrow(/not a pending/);
    expect(() => answerQuestionInFile(file, 9, "")).toThrow(/empty/);
    expect(() => answerQuestionInFile(file, 9, "A\nB")).toThrow(/single line/);
    expect(() => answerQuestionInFile(join(record, "no.md"), 1, "B")).toThrow(/not found/);
  });
});

describe("precedents", () => {
  const ANSWERED = QUESTIONS.replace("[Answer]:\n", "[Answer]: B\n");

  test("parseAnsweredQuestions extracts answered blocks only", () => {
    const answered = parseAnsweredQuestions(ANSWERED);
    expect(answered.length).toBe(1);
    expect(answered[0].heading).toBe("Q1: 认证方式");
    expect(answered[0].answer).toBe("B");
    expect(parseAnsweredQuestions(QUESTIONS)).toEqual([]);
  });

  test("similarity separates same topic from different topic (CJK included)", () => {
    const same = scoreSimilarity("Q1: 认证方式 选哪种认证方式", "Q2: 认证方式 认证方式选哪个");
    const diff = scoreSimilarity("Q1: 认证方式", "Q7: 部署区域");
    expect(same).toBeGreaterThan(diff);
    expect(same).toBeGreaterThanOrEqual(0.6);
  });

  test("ranking is stage-scoped", () => {
    const scans = [
      {
        intent: "other-1",
        files: [
          { path: "ideation/feasibility/feasibility-questions.md", body: ANSWERED },
          { path: "inception/requirements-analysis/requirements-analysis-questions.md", body: ANSWERED },
        ],
      },
    ];
    const ranked = rankPrecedents({ stageSlug: "feasibility", text: "Q1: 认证方式" }, scans);
    expect(ranked.length).toBe(1);
    expect(ranked[0].stage).toBe("feasibility");
  });

  test("strongPrecedent drafts from OTHER intents; excludes self; weak → null", () => {
    proj = createTestProject();
    // A second on-disk intent (orphan record — listIntents surfaces it).
    const other = join(proj, "aidlc", "spaces", "default", "intents", "prior-11111111");
    const qDir = join(other, "ideation", "feasibility");
    mkdirSync(qDir, { recursive: true });
    writeFileSync(join(other, "aidlc-state.md"), "# State\n", "utf-8");
    writeFileSync(join(qDir, "feasibility-questions.md"), ANSWERED, "utf-8");

    const hit = strongPrecedent(
      proj,
      { stageSlug: "feasibility", text: "Q1: 认证方式" },
      { excludeIntent: DEFAULT_RECORD_DIR }
    );
    expect(hit?.answer).toBe("B");
    expect(hit?.intent).toBe("prior-11111111");

    // Excluding the only source intent → nothing.
    expect(
      strongPrecedent(
        proj,
        { stageSlug: "feasibility", text: "Q1: 认证方式" },
        { excludeIntent: "prior-11111111" }
      )
    ).toBeNull();

    // A dissimilar question does not draft.
    expect(
      strongPrecedent(
        proj,
        { stageSlug: "feasibility", text: "Q9: 数据库选型与容量规划" },
        { excludeIntent: DEFAULT_RECORD_DIR }
      )
    ).toBeNull();
  });
});
