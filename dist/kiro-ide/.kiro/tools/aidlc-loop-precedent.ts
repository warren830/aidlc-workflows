// aidlc-loop-precedent.ts — space-scoped precedent retrieval for the inbox.
//
// "You answered this same question B on your last three intents" — the inbox
// prefills a DRAFT from strong precedents so a recurring decision costs one
// keystroke instead of re-reading five options. Hard boundaries:
//
//   - Prefill ≠ auto-answer: this module only RETRIEVES; every answer still
//     requires an explicit human keystroke (inbox TUI), and the write path
//     (aidlc-loop-writeback.ts) runs only on that action.
//   - Questions only, never gates: gates are state-file checkboxes and never
//     reach this module; the inbox additionally never renders precedents on
//     gate items (anti rubber-stamping).
//   - Space-scoped: retrieval walks this space's other intents' questions
//     files. Cross-team org-ai-kb retrieval is explicitly out of v1 scope.
//
// Matching is deliberately simple (v0): same stage slug + token-Jaccard
// title similarity, threshold-gated. Embedding retrieval is a non-goal.

import { listIntents, recordDir } from "./aidlc-lib.js";
import {
  PENDING_ANSWER_RE,
  type QuestionsFileScan,
  scanQuestionsFiles,
} from "./aidlc-loop-parker.ts";
import { stageSlugFromQuestionsPath } from "./aidlc-loop-inbox.ts";

// A strong precedent prefills a draft; anything weaker is not shown at all
// (a wall of weak "maybes" trains the user to stop reading).
export const STRONG_PRECEDENT_THRESHOLD = 0.6;

export interface AnsweredQuestion {
  /** Heading text after `## `, e.g. `Q3: 认证方式`. */
  heading: string;
  /** Question body (first non-empty line under the heading). */
  question: string;
  /** The recorded answer (text after `[Answer]:`). */
  answer: string;
}

export interface Precedent {
  intent: string;
  file: string;
  stage: string | null;
  heading: string;
  answer: string;
  /** Similarity in [0,1]; ≥ STRONG_PRECEDENT_THRESHOLD ⇒ prefill draft. */
  score: number;
}

// --- Pure parsing / scoring ---

// Extract ANSWERED questions from one questions-file body. A question block
// is `## Q...` heading → prose/options → `[Answer]: <value>`; blocks whose
// tag is still pending are skipped (they are inbox items, not precedents).
export function parseAnsweredQuestions(body: string): AnsweredQuestion[] {
  const out: AnsweredQuestion[] = [];
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let heading: string | null = null;
  let question = "";
  for (const raw of lines) {
    const line = raw.trim();
    const h = line.match(/^##\s+(Q.*)$/);
    if (h) {
      heading = h[1].trim();
      question = "";
      continue;
    }
    if (heading && question.length === 0 && line.length > 0 && !line.startsWith("[Answer]:")) {
      // First non-empty line under the heading — the question sentence
      // (options lines like "A. ..." only reach here when no sentence exists).
      question = line;
      continue;
    }
    if (heading && line.startsWith("[Answer]:")) {
      if (!PENDING_ANSWER_RE.test(line)) {
        out.push({ heading, question, answer: line.slice("[Answer]:".length).trim() });
      }
      heading = null;
      question = "";
    }
  }
  return out;
}

// Token-set Jaccard over heading + question sentence. CJK has no spaces, so
// tokenize as: latin/digit runs + individual CJK characters — crude but
// stable, and enough to separate "认证方式" from "部署区域".
export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  const normalized = text.toLowerCase();
  for (const m of normalized.matchAll(/[a-z0-9]+/g)) tokens.add(m[0]);
  for (const m of normalized.matchAll(/[㐀-鿿]/g)) tokens.add(m[0]);
  return tokens;
}

export function scoreSimilarity(a: string, b: string): number {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

export interface PrecedentQuery {
  stageSlug: string | null;
  /** Heading + question text of the pending question needing a draft. */
  text: string;
}

// Rank answered questions from OTHER intents' scans against the query.
// Same-stage is a hard filter (a "budget" question in requirements is not
// precedent for one in deployment); similarity ranks within it.
export function rankPrecedents(
  query: PrecedentQuery,
  scans: Array<{ intent: string; files: QuestionsFileScan[] }>
): Precedent[] {
  const out: Precedent[] = [];
  for (const scan of scans) {
    for (const file of scan.files) {
      const stage = stageSlugFromQuestionsPath(file.path);
      if (query.stageSlug !== null && stage !== query.stageSlug) continue;
      for (const q of parseAnsweredQuestions(file.body)) {
        const score = scoreSimilarity(query.text, `${q.heading} ${q.question}`);
        if (score <= 0) continue;
        out.push({ intent: scan.intent, file: file.path, stage, heading: q.heading, answer: q.answer, score });
      }
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

// --- Disk probe ---

export function findPrecedents(
  projectDir: string,
  query: PrecedentQuery,
  opts: { space?: string; excludeIntent?: string } = {}
): Precedent[] {
  const scans: Array<{ intent: string; files: QuestionsFileScan[] }> = [];
  for (const info of listIntents(projectDir, opts.space)) {
    if (info.dirName === null || info.dirName === opts.excludeIntent) continue;
    const dir = recordDir(projectDir, info.dirName, opts.space);
    if (!dir) continue;
    scans.push({ intent: info.dirName, files: scanQuestionsFiles(dir) });
  }
  return rankPrecedents(query, scans);
}

// The single call the inbox TUI makes per question item: the best strong
// precedent (draft to prefill), or null (render the question bare).
export function strongPrecedent(
  projectDir: string,
  query: PrecedentQuery,
  opts: { space?: string; excludeIntent?: string } = {}
): Precedent | null {
  const ranked = findPrecedents(projectDir, query, opts);
  return ranked.length > 0 && ranked[0].score >= STRONG_PRECEDENT_THRESHOLD ? ranked[0] : null;
}
