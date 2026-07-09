// aidlc-loop-inbox.ts — cross-intent todo derivation for `aidlc-loop inbox`.
//
// The inbox is a VIEW, never a store: every item is derived on demand from
// the three sources the engine itself trusts — the state file's checkboxes,
// questions files' `[Answer]:` tags, and the audit shards (for swarm
// failures, whose stdout envelope is ephemeral; the durable trail is the
// SWARM_UNIT_FAILED/CONVERGED events). Answering happens elsewhere
// (aidlc-loop-writeback.ts / the live session); re-deriving after any action
// reflects it automatically. No inbox file exists to drift.
//
// Pure core (collectIntentItems) + thin disk probes (scanIntentInbox /
// scanSpaceInbox), mirroring aidlc-loop-parker.ts's shape so tests can feed
// content directly.

import {
  auditBlockField,
  findAllEvents,
  listIntents,
  parseCheckboxes,
  readAllAuditShards,
  recordDir,
  readStateFile,
} from "./aidlc-lib.js";
import {
  findPendingQuestions,
  type QuestionsFileScan,
  scanQuestionsFiles,
} from "./aidlc-loop-parker.ts";

export type InboxItemKind = "question" | "gate" | "revision" | "swarm-failure";

export interface InboxItem {
  /** Stable identity for TUI selection / undo bookkeeping within one scan. */
  id: string;
  kind: InboxItemKind;
  /** Intent record dir name this item belongs to. */
  intent: string;
  /** Stage slug when the source names one (gate/revision), else null. */
  stage: string | null;
  /** Questions file path + location (question items only). */
  file: string | null;
  heading: string | null;
  line: number | null;
  detail: string;
}

export interface IntentInboxSources {
  intentDirName: string;
  stateContent: string | null;
  questionFiles: QuestionsFileScan[];
  auditContent: string;
}

// --- Pure derivation ---

// Latest terminal swarm status per unit: a unit is "failed" when its most
// recent SWARM_UNIT_FAILED is not superseded by a later SWARM_UNIT_CONVERGED
// (a retried batch that converged clears the failure). findAllEvents returns
// blocks in chronological order, so a simple last-writer-wins map suffices.
function failedSwarmUnits(
  auditContent: string
): Array<{ unit: string; reason: string; timestamp: string }> {
  if (auditContent.length === 0) return [];
  const last = new Map<string, { failed: boolean; reason: string; timestamp: string }>();
  for (const ev of findAllEvents(auditContent, "SWARM_UNIT_FAILED")) {
    const unit = auditBlockField(ev.block, "Unit name") ?? "(unknown)";
    const reason = auditBlockField(ev.block, "Reason") ?? "unknown";
    last.set(unit, { failed: true, reason, timestamp: ev.timestamp });
  }
  for (const ev of findAllEvents(auditContent, "SWARM_UNIT_CONVERGED")) {
    const unit = auditBlockField(ev.block, "Unit name") ?? "(unknown)";
    const prior = last.get(unit);
    if (prior && ev.timestamp >= prior.timestamp) {
      last.set(unit, { failed: false, reason: "", timestamp: ev.timestamp });
    }
  }
  const failures: Array<{ unit: string; reason: string; timestamp: string }> = [];
  for (const [unit, s] of last) {
    if (s.failed) failures.push({ unit, reason: s.reason, timestamp: s.timestamp });
  }
  failures.sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1));
  return failures;
}

export function collectIntentItems(sources: IntentInboxSources): InboxItem[] {
  const items: InboxItem[] = [];
  const intent = sources.intentDirName;

  // Source 1 — state checkboxes: [?] gates and [R] revisions.
  if (sources.stateContent) {
    for (const line of parseCheckboxes(sources.stateContent)) {
      if (line.state === "awaiting-approval") {
        items.push({
          id: `${intent}:gate:${line.slug}`,
          kind: "gate",
          intent,
          stage: line.slug,
          file: null,
          heading: null,
          line: null,
          detail: `stage "${line.slug}" awaits approval at its gate`,
        });
      } else if (line.state === "revising") {
        items.push({
          id: `${intent}:revision:${line.slug}`,
          kind: "revision",
          intent,
          stage: line.slug,
          file: null,
          heading: null,
          line: null,
          detail: `stage "${line.slug}" is revising after requested changes`,
        });
      }
    }
  }

  // Source 2 — unanswered [Answer]: tags across the intent's questions files.
  for (const pending of findPendingQuestions(sources.questionFiles)) {
    items.push({
      id: `${intent}:question:${pending.path}:${pending.line}`,
      kind: "question",
      intent,
      stage: stageSlugFromQuestionsPath(pending.path),
      file: pending.path,
      heading: pending.heading,
      line: pending.line,
      detail: pending.heading ?? `unanswered [Answer]: at line ${pending.line}`,
    });
  }

  // Source 3 — swarm failure envelopes' durable trail in the audit shards.
  for (const failure of failedSwarmUnits(sources.auditContent)) {
    items.push({
      id: `${intent}:swarm-failure:${failure.unit}`,
      kind: "swarm-failure",
      intent,
      stage: null,
      file: null,
      heading: null,
      line: null,
      detail: `swarm unit "${failure.unit}" failed (${failure.reason})`,
    });
  }

  return items;
}

// `<record>/<phase>/<stage>/<stage>-questions.md` → stage slug from the
// filename (works for construction's extra per-unit nesting too).
export function stageSlugFromQuestionsPath(path: string): string | null {
  const base = path.replace(/\\/g, "/").split("/").pop() ?? "";
  return base.endsWith("-questions.md") ? base.slice(0, -"-questions.md".length) : null;
}

// --- Disk probes ---

export function scanIntentInbox(
  projectDir: string,
  intentDirName: string,
  space?: string
): InboxItem[] {
  let stateContent: string | null;
  try {
    stateContent = readStateFile(projectDir, intentDirName, space);
  } catch {
    stateContent = null;
  }
  const dir = recordDir(projectDir, intentDirName, space);
  const questionFiles = dir ? scanQuestionsFiles(dir) : [];
  const auditContent = readAllAuditShards(projectDir, intentDirName, space);
  return collectIntentItems({ intentDirName, stateContent, questionFiles, auditContent });
}

export interface SpaceInbox {
  items: InboxItem[];
  /** Intents scanned (record-dir names), for the TUI's per-intent grouping. */
  intents: string[];
}

export function scanSpaceInbox(projectDir: string, space?: string): SpaceInbox {
  const items: InboxItem[] = [];
  const intents: string[] = [];
  for (const info of listIntents(projectDir, space)) {
    if (info.dirName === null) continue;
    intents.push(info.dirName);
    items.push(...scanIntentInbox(projectDir, info.dirName, space));
  }
  return { items, intents };
}
