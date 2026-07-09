// aidlc-loop-writeback.ts — answer write-back for `aidlc-loop inbox`.
//
// Writes a human's answer into a questions file's `[Answer]:` line — the
// engine's sanctioned "Edit File" interaction mode, where the human fills the
// tags directly and the conductor re-reads on a completion signal. This
// module is the FILE half only; injecting the completion signal into a live
// session is the tmux module's job, and the inbox TUI composes the two.
//
// Guarantees:
//   - Only a PENDING tag (blank / underscores-only — the engine's own
//     predicate, see aidlc-loop-parker.ts PENDING_ANSWER_RE) is ever written.
//     An already-answered line is refused, never silently overwritten.
//   - Writes are atomic (tmp + rename via writeFileAtomic) and verified by
//     re-reading: the result reports the line as the engine will now see it.
//   - Gates are out of scope by construction: gates live in the state file's
//     checkboxes, not in questions files, and the state file is never touched
//     here. `never: auto_answer_questions` stays honest one level up — this
//     module runs only as the direct result of a human inbox action.

import { existsSync, readFileSync } from "node:fs";
import { PENDING_ANSWER_RE } from "./aidlc-loop-parker.ts";
import { writeFileAtomic } from "./aidlc-lib.js";

export class WritebackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WritebackError";
  }
}

export interface WritebackResult {
  file: string;
  /** 1-based line number of the `[Answer]:` tag that was filled. */
  line: number;
  /** The line as written, e.g. `[Answer]: B` — what the engine will read. */
  written: string;
  /** Heading of the question the tag sits under (null before any heading). */
  heading: string | null;
}

// Fill the pending `[Answer]:` tag at `line` (1-based). The caller names the
// exact line — inbox items carry it from derivation — so a file that changed
// underneath (answered in-session meanwhile) fails loudly instead of writing
// the wrong tag.
export function answerQuestionInFile(
  filePath: string,
  line: number,
  answer: string
): WritebackResult {
  const value = answer.trim();
  if (value.length === 0) throw new WritebackError("answer must not be empty");
  if (/[\r\n]/.test(value)) {
    throw new WritebackError("answer must be a single line (the [Answer]: tag is line-scoped)");
  }
  if (!existsSync(filePath)) throw new WritebackError(`questions file not found: ${filePath}`);

  const raw = readFileSync(filePath, "utf-8");
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  if (line < 1 || line > lines.length) {
    throw new WritebackError(`line ${line} is outside ${filePath} (${lines.length} lines)`);
  }
  const target = lines[line - 1];
  if (!PENDING_ANSWER_RE.test(target.trim())) {
    throw new WritebackError(
      `line ${line} of ${filePath} is not a pending [Answer]: tag ` +
        `(got "${target.trim()}") — the file changed since the inbox scan; re-scan and retry`
    );
  }

  lines[line - 1] = `[Answer]: ${value}`;
  writeFileAtomic(filePath, lines.join(newline));

  // Verify by re-reading — report what the engine will actually consume.
  const written = readFileSync(filePath, "utf-8").split(/\r?\n/)[line - 1];
  if (PENDING_ANSWER_RE.test(written.trim())) {
    throw new WritebackError(`write to ${filePath}:${line} did not stick — still pending`);
  }

  let heading: string | null = null;
  for (let i = line - 2; i >= 0; i--) {
    const h = lines[i].match(/^##\s+(Q.*)$/);
    if (h) {
      heading = h[1].trim();
      break;
    }
  }
  return { file: filePath, line, written, heading };
}

// The completion signal the engine's Edit File mode waits for ("send **done**
// or **ready** and I'll continue" — stage-protocol §3 Step 3b). The tmux
// module injects this into the live session AFTER the human's inbox action.
export const EDIT_FILE_COMPLETION_SIGNAL = "done";
