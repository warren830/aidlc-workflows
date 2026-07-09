// aidlc-loop.ts — CLI entry for the aidlc-loop fleet cockpit.
//
//   bun {{HARNESS_DIR}}/tools/aidlc-loop.ts run [--all|<intent>] [--detached] [--yes]
//   bun {{HARNESS_DIR}}/tools/aidlc-loop.ts inbox [--json]
//   bun {{HARNESS_DIR}}/tools/aidlc-loop.ts attach
//   bun {{HARNESS_DIR}}/tools/aidlc-loop.ts status
//   bun {{HARNESS_DIR}}/tools/aidlc-loop.ts log <intent>
//
// The runner is a CLIENT of the engine: it opens sessions, watches the three
// park sources, and routes the human's attention. It never routes the
// workflow (aidlc-orchestrate.ts does), never answers anything by itself
// (every write-back is the direct result of a keystroke in `inbox`), and
// never loosens engine autonomy (see aidlc-loop-spec.ts).
//
// Unlike the engine tools (JSON-directive contract), this is a HUMAN-facing
// cockpit: output is plain text; `--json` gives scripts the machine view.

import { createInterface } from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  auditBlockField,
  errorMessage,
  findAllEvents,
  getField,
  listIntents,
  readAllAuditShards,
  readStateFile,
  resolveProjectDir,
  writeFileAtomic,
} from "./aidlc-lib.js";
import {
  applyInterviewAnswers,
  detectEnvironment,
  type InterviewQuestion,
  type LoopSpec,
  resolveLoopSpec,
  saveLoopSpec,
  writeLoopDefaults,
} from "./aidlc-loop-spec.ts";
import { hasOpenGate } from "./aidlc-lib.js";
import { type InboxItem, scanSpaceInbox } from "./aidlc-loop-inbox.ts";
import {
  answerQuestionInFile,
  EDIT_FILE_COMPLETION_SIGNAL,
  WritebackError,
} from "./aidlc-loop-writeback.ts";
import { type Precedent, strongPrecedent } from "./aidlc-loop-precedent.ts";
import {
  driveDetached,
  monitorAttached,
  notifyDesktop,
  notifyWebhook,
  startAttached,
} from "./aidlc-loop-driver.ts";
import {
  attachCommand,
  listWindows,
  LOOP_SESSION,
  paneContains,
  selectWindow,
  sendKeys,
  sessionExists,
  TmuxUnavailableError,
  windowName,
} from "./aidlc-loop-tmux.ts";

// --- Flag parsing (booleans + valued flags; mirrors the tool-local parsers) ---

const BOOLEAN_FLAGS = new Set(["all", "detached", "yes", "json", "help"]);

interface Cli {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseCli(args: string[]): Cli {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const name = a.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    const val = args[i + 1];
    if (val === undefined || val.startsWith("--")) {
      fail(`--${name} expects a value`);
    }
    flags[name] = val;
    i++;
  }
  return { positional, flags };
}

function fail(msg: string): never {
  console.error(`aidlc-loop: ${msg}`);
  process.exit(1);
}

// --- Intent resolution ---

function resolveTargetIntents(
  projectDir: string,
  cli: Cli,
  space: string | undefined
): string[] {
  const infos = listIntents(projectDir, space).filter((i) => i.dirName !== null);
  if (infos.length === 0) {
    fail("no intents found in this space — start one with /aidlc first");
  }
  if (cli.flags.all === true) return infos.map((i) => i.dirName as string);
  const named = cli.positional[1];
  if (named) {
    const hit = infos.find((i) => i.dirName === named || i.slug === named);
    if (!hit) {
      fail(
        `intent "${named}" not found. Known intents:\n  ${infos
          .map((i) => i.dirName)
          .join("\n  ")}`
      );
    }
    return [hit.dirName as string];
  }
  const active = infos.find((i) => i.active);
  if (active) return [active.dirName as string];
  fail(`no active intent — name one (or --all). Known intents:\n  ${infos.map((i) => i.dirName).join("\n  ")}`);
}

// --- First-run interview (chat prompt; --yes takes the defaults) ---

async function runInterview(
  questions: InterviewQuestion[],
  rl: ReturnType<typeof createInterface>
): Promise<Record<string, string>> {
  const answers: Record<string, string> = {};
  console.log(`\n首次在这个 space 运行，${questions.length} 个问题（答案会沉淀为 space 默认值）：\n`);
  for (const q of questions) {
    console.log(`## ${q.title}`);
    console.log(q.question);
    for (const o of q.options) console.log(`${o.letter}. ${o.label}`);
    console.log("X. Other (please specify)");
    const raw = (await rl.question("[Answer]: ")).trim();
    answers[q.id] = raw.length === 0 ? q.options[0].letter : raw;
  }
  return answers;
}

// --- run ---

async function handleRun(projectDir: string, cli: Cli): Promise<void> {
  const space = typeof cli.flags.space === "string" ? cli.flags.space : undefined;
  const intents = resolveTargetIntents(projectDir, cli, space);

  // Resolve each intent's spec; run the interview once (space-level
  // decisions) if any resolution still has open questions.
  const specs = new Map<string, LoopSpec>();
  let interviewed = false;
  for (const intent of intents) {
    const resolved = resolveLoopSpec(projectDir, intent, { space });
    for (const w of resolved.warnings) console.error(`warning: ${w}`);
    let spec = resolved.spec;
    if (resolved.interview.length > 0 && cli.flags.yes !== true && !interviewed) {
      if (!process.stdin.isTTY) {
        console.error("warning: first-run interview skipped (no TTY) — using defaults; pass --yes to silence");
      } else {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          const answers = await runInterview(resolved.interview, rl);
          const applied = applyInterviewAnswers(resolved, answers);
          spec = applied.spec;
          const memoryPath = writeLoopDefaults(projectDir, applied.memoryEntries, space);
          const specPath = saveLoopSpec(projectDir, spec, { space, sources: resolved.sources });
          console.log(`✓ 生成 ${specPath}`);
          console.log(`✓ 默认值已沉淀 ${memoryPath} — 本 space 下个 intent 零提问`);
        } finally {
          rl.close();
        }
        interviewed = true;
      }
    }
    // Runner-local CLI overrides (tighten/bound only — never autonomy).
    if (typeof cli.flags["max-cost"] === "string") {
      spec = { ...spec, drive: { ...spec.drive, max_cost_usd: Number(cli.flags["max-cost"]) } };
    }
    if (typeof cli.flags["max-sessions"] === "string") {
      spec = {
        ...spec,
        drive: { ...spec.drive, max_sessions_per_run: Number(cli.flags["max-sessions"]) },
      };
    }
    if (cli.flags.detached === true) spec = { ...spec, mode: "detached" };
    specs.set(intent, spec);
  }

  const webhook = typeof cli.flags.webhook === "string" ? cli.flags.webhook : null;
  const notifyPark = (intent: string, kind: string, detail: string) => {
    const spec = specs.get(intent);
    if (spec?.notify.desktop) notifyDesktop(`aidlc-loop: ${intent}`, `${kind} — ${detail}`);
    const hook = webhook ?? specs.get(intent)?.notify.webhook ?? null;
    if (hook) void notifyWebhook(hook, { intent, kind, detail });
  };

  const detachedIntents = intents.filter((i) => specs.get(i)?.mode === "detached");
  const attachedIntents = intents.filter((i) => specs.get(i)?.mode === "attached");

  for (const intent of detachedIntents) {
    const spec = specs.get(intent) as LoopSpec;
    console.log(`\n▶ ${intent} · detached（预算 $${spec.drive.max_cost_usd} / ${spec.drive.max_sessions_per_run} sessions）`);
    const outcome = driveDetached(projectDir, intent, spec, {
      space,
      onEvent: (m) => console.log(`  ${m}`),
    });
    console.log(
      `⏸ ${intent} parked: ${outcome.park.kind}${outcome.park.stage ? ` @ ${outcome.park.stage}` : ""} — ${outcome.park.detail}`
    );
    console.log(`  sessions ${outcome.sessionsUsed} · cost $${outcome.costUsd.toFixed(2)}${outcome.costKnown ? "" : "+"}`);
    notifyPark(intent, outcome.park.kind, outcome.park.detail);
  }

  if (attachedIntents.length > 0) {
    try {
      const started = startAttached(
        projectDir,
        attachedIntents.map((i) => ({ intentDirName: i, spec: specs.get(i) as LoopSpec })),
        { space }
      );
      for (const i of started.created) console.log(`▶ ${i} · 新窗口已启动`);
      for (const i of started.existing) console.log(`▶ ${i} · 窗口已在运行（未打扰）`);
      const iterm = process.env.TERM_PROGRAM === "iTerm.app";
      console.log(`\n编队视图：${attachCommand(iterm)}`);
      console.log("监控中（Ctrl-C 退出监控不影响编队；随时 aidlc-loop inbox 清待办）…\n");
      await monitorAttached(projectDir, attachedIntents, {
        space,
        onPark: (intent, park) => {
          console.log(`⏸ ${intent} parked: ${park.kind}${park.stage ? ` @ ${park.stage}` : ""} — ${park.detail}`);
          notifyPark(intent, park.kind, park.detail);
        },
      });
      console.log("\n全部 intent 已到达人类决策点 — 用 aidlc-loop inbox 清收件箱。");
    } catch (e) {
      if (e instanceof TmuxUnavailableError) fail(e.message);
      throw e;
    }
  }
}

// --- inbox ---

function describeItem(item: InboxItem): string {
  const kind =
    item.kind === "question" ? "问" : item.kind === "gate" ? "门" : item.kind === "revision" ? "改" : "败";
  const loc = item.file ? ` (${item.file}:${item.line})` : "";
  return `[${kind}] ${item.intent}${item.stage ? ` · ${item.stage}` : ""} · ${item.detail}${loc}`;
}

async function handleInbox(projectDir: string, cli: Cli): Promise<void> {
  const space = typeof cli.flags.space === "string" ? cli.flags.space : undefined;
  const inbox = scanSpaceInbox(projectDir, space);

  if (cli.flags.json === true) {
    console.log(JSON.stringify(inbox, null, 2));
    return;
  }
  if (inbox.items.length === 0) {
    console.log("收件箱是空的 — 编队不需要你。");
    return;
  }
  const counts = { question: 0, gate: 0, revision: 0, "swarm-failure": 0 } as Record<string, number>;
  for (const item of inbox.items) counts[item.kind]++;
  console.log(
    `${inbox.items.length} 项待办 · 问题 ${counts.question} · 门 ${counts.gate} · 返工 ${counts.revision} · swarm 失败 ${counts["swarm-failure"]}\n`
  );

  if (!process.stdin.isTTY) {
    for (const item of inbox.items) console.log(describeItem(item));
    console.log("\n(非交互终端 — 用 --json 取机器视图，或在 TTY 里运行以逐项作答)");
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const windows = safeListWindowNames();
  let lastWrite: { file: string; line: number } | null = null;
  try {
    for (const item of inbox.items) {
      console.log(describeItem(item));
      if (item.kind === "question" && item.file && item.line) {
        // Precedent drafts for QUESTIONS only — gates never prefill.
        const draft: Precedent | null = strongPrecedent(
          projectDir,
          { stageSlug: item.stage, text: item.heading ?? item.detail },
          { space, excludeIntent: item.intent }
        );
        if (draft) console.log(`  草稿: ${draft.answer}   ← 先例: ${draft.intent}（相似度 ${draft.score.toFixed(2)}）`);
        const hint = draft
          ? "[Enter]确认草稿  或输入答案  [s]跳过 [g]跳窗 [u]撤销上一条 [q]退出"
          : "输入答案  [s]跳过 [g]跳窗 [u]撤销上一条 [q]退出";
        const raw = (await rl.question(`  ${hint} > `)).trim();
        if (raw === "q") break;
        if (raw === "s") continue;
        if (raw === "g") {
          jumpToWindow(item.intent, windows);
          continue;
        }
        if (raw === "u") {
          undoLast(lastWrite);
          lastWrite = null;
          continue;
        }
        const answer = raw.length === 0 ? draft?.answer : raw;
        if (!answer) {
          console.log("  （无草稿可确认，已跳过）");
          continue;
        }
        try {
          const result = answerQuestionInFile(item.file, item.line, answer);
          lastWrite = { file: result.file, line: result.line };
          console.log(`  ✓ ${result.written} → ${result.file}:${result.line}`);
          resumeWindowAfterAnswer(item.intent, windows);
        } catch (e) {
          if (e instanceof WritebackError) console.log(`  ✗ ${e.message}`);
          else throw e;
        }
      } else {
        // Gates / revisions / swarm failures: judgment calls — never
        // prefilled, never answered here. Jump into the session.
        const raw = (await rl.question("  [g]跳窗处理 [s]跳过 [q]退出 > ")).trim();
        if (raw === "q") break;
        if (raw === "g") jumpToWindow(item.intent, windows);
      }
    }
  } finally {
    rl.close();
  }
}

function safeListWindowNames(): Set<string> {
  try {
    return new Set(listWindows().map((w) => w.name));
  } catch {
    return new Set();
  }
}

function jumpToWindow(intent: string, windows: Set<string>): void {
  if (!windows.has(windowName(intent))) {
    console.log(`  （${intent} 没有活动窗口 — 先 aidlc-loop run ${intent}）`);
    return;
  }
  try {
    selectWindow(intent);
    const iterm = process.env.TERM_PROGRAM === "iTerm.app";
    console.log(`  ✓ 已切到窗口 — ${attachCommand(iterm)}`);
  } catch (e) {
    console.log(`  ✗ ${errorMessage(e)}`);
  }
}

// After a real human answer landed in the questions file, poke the live
// session with the engine's Edit File completion signal so it re-reads and
// continues. Human keystroke first, injection second — always.
function resumeWindowAfterAnswer(intent: string, windows: Set<string>): void {
  if (!windows.has(windowName(intent))) return;
  try {
    sendKeys(intent, EDIT_FILE_COMPLETION_SIGNAL);
    if (paneContains(intent, EDIT_FILE_COMPLETION_SIGNAL)) {
      console.log(`  ✓ 已通知会话继续（${EDIT_FILE_COMPLETION_SIGNAL}）`);
    } else {
      console.log("  ⚠ 注入未在窗格中确认 — 请检查该窗口");
    }
  } catch (e) {
    console.log(`  ⚠ 无法通知会话（${errorMessage(e)}）— 会话下次读取文件时会看到答案`);
  }
}

function undoLast(lastWrite: { file: string; line: number } | null): void {
  if (!lastWrite) {
    console.log("  （没有可撤销的写入）");
    return;
  }
  try {
    const raw = readFileSync(lastWrite.file, "utf-8");
    const newline = raw.includes("\r\n") ? "\r\n" : "\n";
    const lines = raw.split(/\r?\n/);
    lines[lastWrite.line - 1] = "[Answer]:";
    writeFileAtomic(lastWrite.file, lines.join(newline));
    console.log(`  ✓ 已撤销 ${lastWrite.file}:${lastWrite.line}（恢复为待答）`);
  } catch (e) {
    console.log(`  ✗ 撤销失败：${errorMessage(e)}`);
  }
}

// --- status / log / attach ---

function handleStatus(projectDir: string, cli: Cli): void {
  const space = typeof cli.flags.space === "string" ? cli.flags.space : undefined;
  const infos = listIntents(projectDir, space).filter((i) => i.dirName !== null);
  if (infos.length === 0) {
    console.log("这个 space 还没有 intent。");
    return;
  }
  const windows = safeListWindowNames();
  const env = detectEnvironment(projectDir);
  console.log(`space 编队状态（harness: ${env.harness ?? "未检测到"} · tmux: ${env.tmux ? "可用" : "不可用"}）\n`);
  for (const info of infos) {
    const intent = info.dirName as string;
    let stage = "(no state)";
    let flag = "·";
    try {
      const state = readStateFile(projectDir, intent, space);
      stage = getField(state, "Current Stage") ?? "(unset)";
      if (hasOpenGate(state)) flag = "⏸ gate";
    } catch {
      // no state yet
    }
    const cost = ledgerCost(projectDir, intent, space);
    const win = windows.has(windowName(intent)) ? "tab✓" : "tab—";
    console.log(
      `  ${info.active ? "▸" : " "} ${intent}  ${stage}  ${flag}  ${win}  ${cost === null ? "" : `$${cost.toFixed(2)}`}`
    );
  }
}

function ledgerCost(projectDir: string, intent: string, space?: string): number | null {
  const audit = readAllAuditShards(projectDir, intent, space);
  if (audit.length === 0) return null;
  let sum = 0;
  let any = false;
  for (const ev of findAllEvents(audit, "LOOP_SESSION_COMPLETED")) {
    const c = Number.parseFloat(auditBlockField(ev.block, "Cost USD") ?? "");
    if (Number.isFinite(c)) {
      sum += c;
      any = true;
    }
  }
  return any ? sum : null;
}

function handleLog(projectDir: string, cli: Cli): void {
  const space = typeof cli.flags.space === "string" ? cli.flags.space : undefined;
  const intent = cli.positional[1];
  if (!intent) fail("usage: aidlc-loop log <intent>");
  const audit = readAllAuditShards(projectDir, intent, space);
  const events = ["LOOP_RUN_STARTED", "LOOP_SESSION_COMPLETED", "LOOP_PARKED"]
    .flatMap((e) => findAllEvents(audit, e))
    .sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1));
  if (events.length === 0) {
    console.log(`no loop ledger events for ${intent} yet`);
    return;
  }
  for (const ev of events) console.log(`${ev.block.trim()}\n---`);
}

function handleAttach(): void {
  if (!sessionExists()) {
    fail(`no ${LOOP_SESSION} tmux session — start one with: aidlc-loop run`);
  }
  const iterm = process.env.TERM_PROGRAM === "iTerm.app";
  const args = iterm ? ["-CC", "attach", "-t", LOOP_SESSION] : ["attach", "-t", LOOP_SESSION];
  const r = spawnSync("tmux", args, { stdio: "inherit" });
  process.exitCode = r.status ?? 0;
}

// --- Entry ---

const USAGE = `aidlc-loop — AIDLC 的异步执行层（编队驾驶舱）

用法:
  aidlc-loop run [<intent>|--all] [--detached] [--yes]
                 [--max-cost N] [--max-sessions N] [--webhook URL]
  aidlc-loop inbox [--json]
  aidlc-loop attach
  aidlc-loop status
  aidlc-loop log <intent>

run     每个 intent 一个 tmux window（attached 默认）；--detached 走夜间 headless
inbox   跨 intent 收件箱：未答问题 / 审批门 / swarm 失败（gate 永不预填）
attach  打开编队 tmux 视图（iTerm2 下渲染为原生 tab）
status  一屏编队状态
log     该 intent 的 run ledger（audit 中的 LOOP_* 事件）`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // --project-dir is stripped before dispatch, engine-tool convention.
  let projectDirFlag: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--project-dir") {
      projectDirFlag = argv[i + 1];
      i++;
    } else {
      rest.push(argv[i]);
    }
  }
  const cli = parseCli(rest);
  const subcommand = cli.positional[0];
  if (!subcommand || cli.flags.help === true) {
    console.log(USAGE);
    return;
  }
  const projectDir = resolveProjectDir(projectDirFlag);
  try {
    switch (subcommand) {
      case "run":
        await handleRun(projectDir, cli);
        break;
      case "inbox":
        await handleInbox(projectDir, cli);
        break;
      case "status":
        handleStatus(projectDir, cli);
        break;
      case "log":
        handleLog(projectDir, cli);
        break;
      case "attach":
        handleAttach();
        break;
      default:
        fail(`unknown subcommand: ${subcommand}. Valid: run, inbox, attach, status, log`);
    }
  } catch (e) {
    fail(errorMessage(e));
  }
}

if (import.meta.main) {
  void main();
}
