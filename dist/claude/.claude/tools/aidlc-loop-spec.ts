// aidlc-loop-spec.ts — loop spec schema, restricted-YAML parser, and the
// state → memory → environment defaults resolver for `aidlc-loop`.
//
// The spec file (`aidlc/spaces/<space>/loops/<intent>.loop.yaml`) is a
// GENERATED escape hatch, never a prerequisite: `aidlc-loop run` resolves a
// complete spec with no file on disk. Resolution precedence per field:
//
//   explicit loop.yaml → intent state (aidlc-state.md fields the engine
//   already records) → space memory `## Loop Defaults` (org → team →
//   project, most-specific layer wins) → environment detection (installed
//   harness, tmux availability) → hard defaults.
//
// Validation is strict and fail-closed: unknown fields and any attempt to
// LOOSEN engine autonomy are rejected WITH LINE NUMBERS (which is why this
// file carries its own line-tracking restricted-YAML reader instead of a
// full YAML parser: a parsed object has no lines left to point at). The
// subset accepted is exactly what `writeLoopSpecYaml` emits — scalars, one
// level of nested maps, and lists of scalars or single-key entries.
//
// The `never:` block is a defensive self-check, not configuration: the three
// runner invariants must all be present or the spec is rejected. They cannot
// be turned off by omission.
//
// Memory defaults are deliberately narrower than the spec: autonomy is NOT a
// memory-defaultable key. The engine records the human's Construction
// autonomy choice in aidlc-state.md at its own gate; letting a memory file
// pre-set it would be a loosening vector around that gate.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDirFor } from "./aidlc-graph.ts";
import {
  AUTONOMY_MODE_FIELD,
  activeSpace,
  extractMarkdownSection,
  getField,
  isAutonomousMode,
  isoTimestamp,
  readStateFile,
  replaceSection,
  writeFileAtomic,
} from "./aidlc-lib.js";

// --- Schema types ---

export type LoopMode = "attached" | "detached";
export type LoopHarness = "claude" | "codex" | "kiro-cli";
export type ConstructionAutonomy = "gated" | "autonomous";

export interface LoopDrive {
  max_sessions_per_run: number;
  max_cost_usd: number;
  stuck_after: number;
  session_timeout_min: number;
  rotate_session_per_stage: boolean;
}

export interface LoopAutonomy {
  // Only Construction may ever be autonomous — mirroring the engine's own
  // Construction Autonomy Mode. The other three phases accept only "gated";
  // the type enforces statically what validation reports with a line number:
  // a loop spec can tighten engine semantics, never loosen them.
  ideation: "gated";
  inception: "gated";
  construction: ConstructionAutonomy;
  operation: "gated";
}

export interface ParkOnSensorFailed {
  kind: "sensor_failed";
  sensors: string[];
}

export interface ParkOnReviewerVerdict {
  kind: "reviewer_verdict";
  verdict: string;
}

export type ParkCondition = ParkOnSensorFailed | ParkOnReviewerVerdict;

export interface LoopInbox {
  precedent_suggestions: boolean;
  batch_gate_summaries: boolean;
}

export interface LoopNotify {
  desktop: boolean;
  webhook: string | null;
}

export interface LoopSpec {
  version: 1;
  intent: string;
  harness: LoopHarness;
  mode: LoopMode;
  drive: LoopDrive;
  autonomy: LoopAutonomy;
  park_on: ParkCondition[];
  inbox: LoopInbox;
  notify: LoopNotify;
  never: string[];
}

// The runner invariants. A spec missing any of these is rejected — `never`
// entries are promises the runner re-checks at startup, and a generated or
// hand-edited spec must not be able to drop them silently.
export const REQUIRED_NEVER = [
  "auto_answer_questions",
  "fabricate_human_turn",
  "bypass_artifact_guard",
] as const;

export const LOOP_HARNESSES: ReadonlySet<string> = new Set(["claude", "codex", "kiro-cli"]);
export const LOOP_MODES: ReadonlySet<string> = new Set(["attached", "detached"]);

// --- Spec file location ---

// `aidlc/spaces/<space>/loops/<intent-dir-name>.loop.yaml` — beside the
// space's intents/, knowledge/, memory/ siblings.
export function loopsDir(projectDir: string, space?: string): string {
  const sp = space ?? activeSpace(projectDir);
  return join(projectDir, "aidlc", "spaces", sp, "loops");
}

export function loopSpecPath(projectDir: string, intentDirName: string, space?: string): string {
  return join(loopsDir(projectDir, space), `${intentDirName}.loop.yaml`);
}

// --- Restricted-YAML reader (line-tracking) ---
//
// Zero-dep by design, mirroring the scalarField()/listField() primitives in
// aidlc-lib.ts. Accepts exactly the shape this module emits:
//
//   top: scalar                    # inline comments stripped
//   section:
//     key: scalar
//   list:
//     - scalar
//     - key: scalar                # single-key entry
//     - key: [a, b]                # single-key entry with flow list
//
// Anything deeper is an error carrying the offending line number.

export interface SpecScalar {
  kind: "scalar";
  value: string;
  line: number;
}

export interface SpecSection {
  kind: "section";
  entries: Record<string, SpecScalar>;
  line: number;
}

export interface SpecListItem {
  // `- value` → key null; `- key: value` / `- key: [a, b]` → key set.
  key: string | null;
  value: string | string[];
  line: number;
}

export interface SpecList {
  kind: "list";
  items: SpecListItem[];
  line: number;
}

export type SpecNode = SpecScalar | SpecSection | SpecList;

export interface ParsedSpecFile {
  nodes: Record<string, SpecNode>;
  /** Duplicate-key occurrences, reported as errors by validation. */
  duplicates: Array<{ key: string; line: number }>;
}

export class LoopSpecError extends Error {
  readonly line: number | null;

  constructor(message: string, line: number | null = null) {
    super(line === null ? message : `line ${line}: ${message}`);
    this.name = "LoopSpecError";
    this.line = line;
  }
}

// Strip a trailing ` # comment` (requires whitespace before `#`, so values
// containing `#` without a preceding space survive; quoted values are not
// part of the accepted subset).
function stripInlineComment(raw: string): string {
  const idx = raw.search(/\s#/);
  return (idx === -1 ? raw : raw.slice(0, idx)).trim();
}

function parseFlowList(raw: string, line: number): string[] {
  const inner = raw.slice(1, -1).trim();
  if (inner.length === 0) return [];
  return inner.split(",").map((s) => {
    const v = s.trim();
    if (v.length === 0) throw new LoopSpecError("empty entry in [...] list", line);
    return v;
  });
}

export function parseLoopSpecText(text: string): ParsedSpecFile {
  const nodes: Record<string, SpecNode> = {};
  const duplicates: Array<{ key: string; line: number }> = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  let current: { key: string; node: SpecSection | SpecList } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const noComment = lines[i].replace(/^\s*#.*$/, "");
    if (noComment.trim().length === 0) continue;

    const indent = noComment.length - noComment.trimStart().length;
    const body = stripInlineComment(noComment.trimStart());
    if (body.length === 0) continue;

    if (indent === 0) {
      current = null;
      const m = body.match(/^([A-Za-z_][A-Za-z0-9_]*):(.*)$/);
      if (!m) throw new LoopSpecError(`expected "key:" or "key: value", got "${body}"`, lineNo);
      const key = m[1];
      const rest = m[2].trim();
      if (key in nodes) duplicates.push({ key, line: lineNo });
      if (rest.length > 0) {
        nodes[key] = { kind: "scalar", value: rest, line: lineNo };
      } else {
        // Section or list — decided by the first indented child; recorded as
        // an empty section meanwhile so an empty block is still addressable.
        const section: SpecSection = { kind: "section", entries: {}, line: lineNo };
        nodes[key] = section;
        current = { key, node: section };
      }
      continue;
    }

    if (current === null) {
      throw new LoopSpecError(`indented line outside any block: "${body}"`, lineNo);
    }

    if (body.startsWith("- ") || body === "-") {
      // First list item retypes an empty section into a list.
      let listNode: SpecList;
      if (current.node.kind === "section") {
        if (Object.keys(current.node.entries).length > 0) {
          throw new LoopSpecError(
            `cannot mix "key: value" entries and "- " list items under "${current.key}"`,
            lineNo
          );
        }
        listNode = { kind: "list", items: [], line: current.node.line };
        nodes[current.key] = listNode;
        current = { key: current.key, node: listNode };
      } else {
        listNode = current.node;
      }
      const item = body.slice(1).trim();
      if (item.length === 0) throw new LoopSpecError("empty list item", lineNo);
      const m = item.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.+)$/);
      if (m) {
        const val = m[2].trim();
        if (val.startsWith("[") && val.endsWith("]")) {
          listNode.items.push({ key: m[1], value: parseFlowList(val, lineNo), line: lineNo });
        } else {
          listNode.items.push({ key: m[1], value: val, line: lineNo });
        }
      } else {
        listNode.items.push({ key: null, value: item, line: lineNo });
      }
      continue;
    }

    // Nested `key: value` under a section.
    if (current.node.kind === "list") {
      throw new LoopSpecError(
        `cannot mix "- " list items and "key: value" entries under "${current.key}"`,
        lineNo
      );
    }
    const m = body.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
    if (!m) throw new LoopSpecError(`expected "key: value", got "${body}"`, lineNo);
    const val = m[2].trim();
    if (val.length === 0) {
      throw new LoopSpecError(
        `nesting deeper than one level under "${current.key}.${m[1]}" is not supported`,
        lineNo
      );
    }
    if (m[1] in current.node.entries) {
      duplicates.push({ key: `${current.key}.${m[1]}`, line: lineNo });
    }
    current.node.entries[m[1]] = { kind: "scalar", value: val, line: lineNo };
  }

  return { nodes, duplicates };
}

// --- Scalar coercions (each names its line on failure) ---

function asPositiveInt(field: string, s: SpecScalar): number {
  const n = Number(s.value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new LoopSpecError(`${field} must be a positive integer, got "${s.value}"`, s.line);
  }
  return n;
}

function asPositiveNumber(field: string, s: SpecScalar): number {
  const n = Number(s.value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new LoopSpecError(`${field} must be a positive number, got "${s.value}"`, s.line);
  }
  return n;
}

function asBool(field: string, s: SpecScalar): boolean {
  if (s.value === "true") return true;
  if (s.value === "false") return false;
  throw new LoopSpecError(`${field} must be true or false, got "${s.value}"`, s.line);
}

function asEnum<T extends string>(field: string, s: SpecScalar, allowed: ReadonlySet<string>): T {
  if (!allowed.has(s.value)) {
    throw new LoopSpecError(
      `${field} must be one of ${[...allowed].join(" | ")}, got "${s.value}"`,
      s.line
    );
  }
  return s.value as T;
}

function expectScalar(key: string, node: SpecNode): SpecScalar {
  if (node.kind !== "scalar") {
    throw new LoopSpecError(`"${key}" must be a scalar value, not a block`, node.line);
  }
  return node;
}

function expectSection(key: string, node: SpecNode): SpecSection {
  if (node.kind !== "section") {
    throw new LoopSpecError(`"${key}" must be an indented block of key: value lines`, node.line);
  }
  return node;
}

function rejectUnknown(
  scope: string,
  entries: Record<string, { line: number }>,
  allowed: ReadonlySet<string>
): void {
  for (const [key, v] of Object.entries(entries)) {
    if (!allowed.has(key)) {
      const label = scope.length > 0 ? `${scope}.${key}` : key;
      throw new LoopSpecError(`unknown field "${label}"`, v.line);
    }
  }
}

// --- Validation: parsed file → LoopSpec ---

const TOP_LEVEL_FIELDS: ReadonlySet<string> = new Set([
  "version",
  "intent",
  "harness",
  "mode",
  "drive",
  "autonomy",
  "park_on",
  "inbox",
  "notify",
  "never",
]);
const DRIVE_FIELDS: ReadonlySet<string> = new Set([
  "max_sessions_per_run",
  "max_cost_usd",
  "stuck_after",
  "session_timeout_min",
  "rotate_session_per_stage",
]);
const AUTONOMY_FIELDS: ReadonlySet<string> = new Set([
  "ideation",
  "inception",
  "construction",
  "operation",
]);
const INBOX_FIELDS: ReadonlySet<string> = new Set([
  "precedent_suggestions",
  "batch_gate_summaries",
]);
const NOTIFY_FIELDS: ReadonlySet<string> = new Set(["desktop", "webhook"]);
const PARK_ON_KEYS: ReadonlySet<string> = new Set(["sensor_failed", "reviewer_verdict"]);
const GATED_ONLY: ReadonlySet<string> = new Set(["gated"]);
const CONSTRUCTION_AUTONOMY: ReadonlySet<string> = new Set(["gated", "autonomous"]);

export interface LoadedLoopSpec {
  spec: LoopSpec;
  /** Source line of `autonomy.construction`, for the loosening-rejection
   *  message; null when the field was not present in the file. */
  autonomyConstructionLine: number | null;
}

function requireNode(parsed: ParsedSpecFile, key: string): SpecNode {
  const node = parsed.nodes[key];
  if (!node) throw new LoopSpecError(`missing required field "${key}"`);
  return node;
}

export function validateLoopSpec(parsed: ParsedSpecFile, defaults: LoopSpec): LoadedLoopSpec {
  if (parsed.duplicates.length > 0) {
    const d = parsed.duplicates[0];
    throw new LoopSpecError(`duplicate field "${d.key}"`, d.line);
  }
  rejectUnknown("", parsed.nodes, TOP_LEVEL_FIELDS);

  const versionNode = expectScalar("version", requireNode(parsed, "version"));
  if (versionNode.value !== "1") {
    throw new LoopSpecError(`version must be 1, got "${versionNode.value}"`, versionNode.line);
  }
  const intentNode = expectScalar("intent", requireNode(parsed, "intent"));

  const spec: LoopSpec = structuredClone(defaults);
  spec.intent = intentNode.value;
  let autonomyConstructionLine: number | null = null;

  const harness = parsed.nodes["harness"];
  if (harness) spec.harness = asEnum("harness", expectScalar("harness", harness), LOOP_HARNESSES);
  const mode = parsed.nodes["mode"];
  if (mode) spec.mode = asEnum("mode", expectScalar("mode", mode), LOOP_MODES);

  const drive = parsed.nodes["drive"];
  if (drive) {
    const sec = expectSection("drive", drive);
    rejectUnknown("drive", sec.entries, DRIVE_FIELDS);
    const e = sec.entries;
    if (e.max_sessions_per_run) {
      spec.drive.max_sessions_per_run = asPositiveInt(
        "drive.max_sessions_per_run",
        e.max_sessions_per_run
      );
    }
    if (e.max_cost_usd) {
      spec.drive.max_cost_usd = asPositiveNumber("drive.max_cost_usd", e.max_cost_usd);
    }
    if (e.stuck_after) spec.drive.stuck_after = asPositiveInt("drive.stuck_after", e.stuck_after);
    if (e.session_timeout_min) {
      spec.drive.session_timeout_min = asPositiveInt(
        "drive.session_timeout_min",
        e.session_timeout_min
      );
    }
    if (e.rotate_session_per_stage) {
      spec.drive.rotate_session_per_stage = asBool(
        "drive.rotate_session_per_stage",
        e.rotate_session_per_stage
      );
    }
  }

  const autonomy = parsed.nodes["autonomy"];
  if (autonomy) {
    const sec = expectSection("autonomy", autonomy);
    rejectUnknown("autonomy", sec.entries, AUTONOMY_FIELDS);
    const e = sec.entries;
    // gated is the only legal value outside Construction: a loop spec that
    // says `ideation: autonomous` is trying to loosen engine semantics and is
    // rejected at the exact line.
    if (e.ideation) asEnum(`autonomy.ideation (only "gated" is legal)`, e.ideation, GATED_ONLY);
    if (e.inception) asEnum(`autonomy.inception (only "gated" is legal)`, e.inception, GATED_ONLY);
    if (e.operation) asEnum(`autonomy.operation (only "gated" is legal)`, e.operation, GATED_ONLY);
    if (e.construction) {
      spec.autonomy.construction = asEnum(
        "autonomy.construction",
        e.construction,
        CONSTRUCTION_AUTONOMY
      );
      autonomyConstructionLine = e.construction.line;
    }
  }

  const parkOn = parsed.nodes["park_on"];
  if (parkOn) {
    if (parkOn.kind !== "list") {
      throw new LoopSpecError(`"park_on" must be a "- " list`, parkOn.line);
    }
    spec.park_on = parkOn.items.map((item) => {
      if (item.key === null || !PARK_ON_KEYS.has(item.key)) {
        throw new LoopSpecError(
          `park_on entries must be "- sensor_failed: [...]" or "- reviewer_verdict: <verdict>"`,
          item.line
        );
      }
      if (item.key === "sensor_failed") {
        const sensors = Array.isArray(item.value) ? item.value : [item.value];
        return { kind: "sensor_failed", sensors } satisfies ParkOnSensorFailed;
      }
      if (Array.isArray(item.value)) {
        throw new LoopSpecError(`reviewer_verdict takes a single value, not a list`, item.line);
      }
      return { kind: "reviewer_verdict", verdict: item.value } satisfies ParkOnReviewerVerdict;
    });
  }

  const inbox = parsed.nodes["inbox"];
  if (inbox) {
    const sec = expectSection("inbox", inbox);
    rejectUnknown("inbox", sec.entries, INBOX_FIELDS);
    if (sec.entries.precedent_suggestions) {
      spec.inbox.precedent_suggestions = asBool(
        "inbox.precedent_suggestions",
        sec.entries.precedent_suggestions
      );
    }
    if (sec.entries.batch_gate_summaries) {
      spec.inbox.batch_gate_summaries = asBool(
        "inbox.batch_gate_summaries",
        sec.entries.batch_gate_summaries
      );
    }
  }

  const notify = parsed.nodes["notify"];
  if (notify) {
    const sec = expectSection("notify", notify);
    rejectUnknown("notify", sec.entries, NOTIFY_FIELDS);
    if (sec.entries.desktop) spec.notify.desktop = asBool("notify.desktop", sec.entries.desktop);
    if (sec.entries.webhook) {
      spec.notify.webhook = sec.entries.webhook.value === "null" ? null : sec.entries.webhook.value;
    }
  }

  const never = parsed.nodes["never"];
  if (never) {
    if (never.kind !== "list") throw new LoopSpecError(`"never" must be a "- " list`, never.line);
    spec.never = never.items.map((item) => {
      if (item.key !== null || Array.isArray(item.value)) {
        throw new LoopSpecError(`never entries must be plain "- <invariant>" items`, item.line);
      }
      return item.value;
    });
  }
  for (const required of REQUIRED_NEVER) {
    if (!spec.never.includes(required)) {
      throw new LoopSpecError(
        `never block must include "${required}" — runner invariants cannot be dropped`,
        never?.line ?? null
      );
    }
  }

  return { spec, autonomyConstructionLine };
}

// The engine records the human's Construction autonomy choice in
// aidlc-state.md. A spec may TIGHTEN it (state autonomous → spec gated) but
// never loosen it (state gated/absent → spec autonomous): the runner must not
// grant an autonomy the human never approved at an engine gate.
export function validateAgainstState(loaded: LoadedLoopSpec, stateContent: string | null): void {
  if (loaded.spec.autonomy.construction !== "autonomous") return;
  const stateMode = stateContent ? getField(stateContent, AUTONOMY_MODE_FIELD) : null;
  if (stateMode?.toLowerCase() !== "autonomous") {
    throw new LoopSpecError(
      `autonomy.construction: autonomous, but the intent's state file records ` +
        `"${AUTONOMY_MODE_FIELD}: ${stateMode ?? "(unset)"}" — a loop spec can only ` +
        `tighten engine autonomy, never loosen it. Approve autonomous Construction ` +
        `at the engine's own gate first.`,
      loaded.autonomyConstructionLine
    );
  }
}

// --- Hard defaults ---

export function hardDefaultSpec(intentDirName: string): LoopSpec {
  return {
    version: 1,
    intent: intentDirName,
    harness: "claude",
    mode: "attached",
    drive: {
      max_sessions_per_run: 12,
      max_cost_usd: 25,
      stuck_after: 2,
      session_timeout_min: 40,
      rotate_session_per_stage: true,
    },
    autonomy: { ideation: "gated", inception: "gated", construction: "gated", operation: "gated" },
    park_on: [{ kind: "reviewer_verdict", verdict: "NOT-READY-after-budget" }],
    inbox: { precedent_suggestions: true, batch_gate_summaries: true },
    notify: { desktop: true, webhook: null },
    never: [...REQUIRED_NEVER],
  };
}

// --- Space-memory `## Loop Defaults` (read + write) ---

export const LOOP_DEFAULTS_HEADING = "## Loop Defaults";

// The memory-defaultable subset. Deliberately excludes version/intent
// (per-file identity), autonomy.* (engine-owned, see header), park_on
// (per-intent judgment for v1), and never (invariants, not configuration).
export const MEMORY_DEFAULT_KEYS: ReadonlySet<string> = new Set([
  "mode",
  "harness",
  "drive.max_sessions_per_run",
  "drive.max_cost_usd",
  "drive.stuck_after",
  "drive.session_timeout_min",
  "drive.rotate_session_per_stage",
  "inbox.precedent_suggestions",
  "inbox.batch_gate_summaries",
  "notify.desktop",
  "notify.webhook",
]);

// org → team → project, most-specific wins — the same layer order the rule
// resolver assigns (SCOPE_PRIORITY in aidlc-graph.ts), applied here with
// override (not additive) semantics because these are defaults, not prose.
const MEMORY_LAYERS = ["org.md", "team.md", "project.md"] as const;

const DEFAULTS_LINE_RE = /^-\s+([A-Za-z][A-Za-z0-9_.]*):\s*(.*?)\s*(?:<!--.*?-->)?\s*$/;

export interface MemoryDefaults {
  /** key → raw string value; later (more specific) layers overrode earlier. */
  values: Record<string, string>;
  /** key → memory file that supplied the winning value. */
  origins: Record<string, string>;
  /** Lines under the heading that were not usable, with the reason. */
  ignored: Array<{ file: string; text: string; reason: string }>;
}

export function readLoopDefaults(projectDir: string, space?: string): MemoryDefaults {
  const dir = memoryDirFor(projectDir, space);
  const values: Record<string, string> = {};
  const origins: Record<string, string> = {};
  const ignored: Array<{ file: string; text: string; reason: string }> = [];

  for (const layer of MEMORY_LAYERS) {
    const path = join(dir, layer);
    if (!existsSync(path)) continue;
    const section = extractMarkdownSection(readFileSync(path, "utf-8"), LOOP_DEFAULTS_HEADING);
    for (const raw of section.split("\n")) {
      const text = raw.trim();
      if (text.length === 0) continue;
      const m = text.match(DEFAULTS_LINE_RE);
      if (!m) {
        ignored.push({ file: layer, text, reason: `not a "- key: value" line` });
        continue;
      }
      const [, key, value] = m;
      if (!MEMORY_DEFAULT_KEYS.has(key)) {
        ignored.push({ file: layer, text, reason: `"${key}" is not a memory-defaultable key` });
        continue;
      }
      values[key] = value;
      origins[key] = layer;
    }
  }
  return { values, origins, ignored };
}

// Persist interview answers as space defaults in project.md, replace-style
// (re-running the interview updates the section rather than accumulating).
// Creates the file/heading when absent — mirrors ensureHeading in
// aidlc-learnings.ts, since replaceSection throws on a missing heading.
export function writeLoopDefaults(
  projectDir: string,
  entries: Record<string, string>,
  space?: string
): string {
  const dir = memoryDirFor(projectDir, space);
  const path = join(dir, "project.md");
  let content = existsSync(path) ? readFileSync(path, "utf-8") : "# Project Memory\n";

  const existing = readLoopDefaults(projectDir, space);
  const merged: Record<string, string> = {};
  // Keep prior project.md-scoped defaults the new answers don't touch.
  for (const [key, value] of Object.entries(existing.values)) {
    if (existing.origins[key] === "project.md") merged[key] = value;
  }
  Object.assign(merged, entries);

  const stamp = isoTimestamp().slice(0, 10);
  const body = `${Object.entries(merged)
    .map(([key, value]) => `- ${key}: ${value} <!-- aidlc-loop interview ${stamp} -->`)
    .join("\n")}\n\n`;

  const headingRe = new RegExp(`^${LOOP_DEFAULTS_HEADING.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*$`, "m");
  if (!headingRe.test(content)) {
    if (!content.endsWith("\n")) content += "\n";
    content += `\n${LOOP_DEFAULTS_HEADING}\n\n`;
  }
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(path, replaceSection(content, LOOP_DEFAULTS_HEADING, body));
  return path;
}

// --- Environment detection ---

const HARNESS_DIR_TO_LOOP: Record<string, LoopHarness> = {
  ".claude": "claude",
  ".codex": "codex",
  ".kiro": "kiro-cli",
};

export function detectInstalledHarness(projectDir: string): LoopHarness | null {
  for (const [dir, harness] of Object.entries(HARNESS_DIR_TO_LOOP)) {
    if (existsSync(join(projectDir, dir, "tools"))) return harness;
  }
  return null;
}

export function tmuxAvailable(): boolean {
  try {
    return spawnSync("tmux", ["-V"], { encoding: "utf-8" }).status === 0;
  } catch {
    return false;
  }
}

export interface LoopEnvironment {
  harness: LoopHarness | null;
  tmux: boolean;
}

export function detectEnvironment(projectDir: string): LoopEnvironment {
  return { harness: detectInstalledHarness(projectDir), tmux: tmuxAvailable() };
}

// --- First-run interview (≤3 structured questions) ---
//
// Questions follow the stage-protocol §3 shape: lettered options plus the
// mandatory `X. Other (please specify)`. Only fields with no memory default
// are asked — a space that has answered once asks nothing on the next intent.
//
// Deliberately NOT asked: Construction autonomy. That decision belongs to the
// engine's own autonomy gate and is read from aidlc-state.md; asking it here
// would create a path around the gate (see validateAgainstState).

export interface InterviewOption {
  letter: string;
  label: string;
  value: string;
}

export interface InterviewQuestion {
  id: "budget" | "mode" | "notify";
  title: string;
  question: string;
  options: InterviewOption[];
}

const INTERVIEW_QUESTIONS: Record<InterviewQuestion["id"], InterviewQuestion> = {
  budget: {
    id: "budget",
    title: "Run budget cap",
    question:
      "Unattended sessions spend real tokens. What is the per-run cost ceiling " +
      "(the runner parks the intent when it is reached)?",
    options: [
      { letter: "A", label: "$10 — short interactive stretches", value: "10" },
      { letter: "B", label: "$25 — typical working-day run", value: "25" },
      { letter: "C", label: "$50 — deep Construction sessions", value: "50" },
      { letter: "D", label: "$100 — overnight autonomous Bolt work", value: "100" },
    ],
  },
  mode: {
    id: "mode",
    title: "Default run mode",
    question: "How should intents run by default?",
    options: [
      {
        letter: "A",
        label: "attached — one visible tmux window per intent, take over any time",
        value: "attached",
      },
      {
        letter: "B",
        label: "detached — headless sessions, for overnight/CI use",
        value: "detached",
      },
    ],
  },
  notify: {
    id: "notify",
    title: "Park notifications",
    question: "How should the runner tell you an intent parked and needs you?",
    options: [
      { letter: "A", label: "Desktop notification", value: "desktop" },
      { letter: "B", label: "No notifications — I'll check the inbox", value: "none" },
    ],
  },
};

// Maps a raw interview reply to the option value: a bare option letter picks
// that option; anything else is an "X. Other" free-text value.
export function interviewAnswerValue(question: InterviewQuestion, raw: string): string {
  const trimmed = raw.trim();
  const byLetter = question.options.find((o) => o.letter === trimmed.toUpperCase());
  return byLetter ? byLetter.value : trimmed;
}

// --- Resolution pipeline ---

export interface ResolveOptions {
  space?: string;
  /** Injectable for tests; `undefined` → read the intent's state from disk. */
  stateContent?: string | null;
  /** Injectable for tests; `undefined` → probe the real environment. */
  env?: LoopEnvironment;
}

export interface ResolvedLoopSpec {
  spec: LoopSpec;
  /** Path of the loop.yaml the spec came from; null when built from defaults. */
  specFile: string | null;
  /** Field → provenance ("spec-file" | "state" | "memory:<file>" | "env" | "default"). */
  sources: Record<string, string>;
  warnings: string[];
  /** Decisions still needing the first-run interview (empty on a warmed space). */
  interview: InterviewQuestion[];
}

function readIntentState(
  projectDir: string,
  intentDirName: string,
  space?: string
): string | null {
  try {
    return readStateFile(projectDir, intentDirName, space);
  } catch {
    return null;
  }
}

// Memory-default application table: key → setter + coercion. Coercion
// failures downgrade to warnings (memory files are hand-edited prose; a typo
// must not brick the runner) and the hard default stays in place.
type MemoryApplier = (spec: LoopSpec, scalar: SpecScalar) => void;
const MEMORY_APPLIERS: Record<string, MemoryApplier> = {
  mode: (spec, s) => {
    spec.mode = asEnum("mode", s, LOOP_MODES);
  },
  harness: (spec, s) => {
    spec.harness = asEnum("harness", s, LOOP_HARNESSES);
  },
  "drive.max_sessions_per_run": (spec, s) => {
    spec.drive.max_sessions_per_run = asPositiveInt("drive.max_sessions_per_run", s);
  },
  "drive.max_cost_usd": (spec, s) => {
    spec.drive.max_cost_usd = asPositiveNumber("drive.max_cost_usd", s);
  },
  "drive.stuck_after": (spec, s) => {
    spec.drive.stuck_after = asPositiveInt("drive.stuck_after", s);
  },
  "drive.session_timeout_min": (spec, s) => {
    spec.drive.session_timeout_min = asPositiveInt("drive.session_timeout_min", s);
  },
  "drive.rotate_session_per_stage": (spec, s) => {
    spec.drive.rotate_session_per_stage = asBool("drive.rotate_session_per_stage", s);
  },
  "inbox.precedent_suggestions": (spec, s) => {
    spec.inbox.precedent_suggestions = asBool("inbox.precedent_suggestions", s);
  },
  "inbox.batch_gate_summaries": (spec, s) => {
    spec.inbox.batch_gate_summaries = asBool("inbox.batch_gate_summaries", s);
  },
  "notify.desktop": (spec, s) => {
    spec.notify.desktop = asBool("notify.desktop", s);
  },
  "notify.webhook": (spec, s) => {
    spec.notify.webhook = s.value === "null" ? null : s.value;
  },
};

export function resolveLoopSpec(
  projectDir: string,
  intentDirName: string,
  opts: ResolveOptions = {}
): ResolvedLoopSpec {
  const warnings: string[] = [];
  const state =
    opts.stateContent !== undefined
      ? opts.stateContent
      : readIntentState(projectDir, intentDirName, opts.space);

  const specPath = loopSpecPath(projectDir, intentDirName, opts.space);
  if (existsSync(specPath)) {
    const loaded = validateLoopSpec(
      parseLoopSpecText(readFileSync(specPath, "utf-8")),
      hardDefaultSpec(intentDirName)
    );
    if (loaded.spec.intent !== intentDirName) {
      throw new LoopSpecError(
        `spec file is for intent "${loaded.spec.intent}" but was resolved for ` +
          `"${intentDirName}" — one loop.yaml per intent`
      );
    }
    validateAgainstState(loaded, state);
    return {
      spec: loaded.spec,
      specFile: specPath,
      sources: { "*": "spec-file" },
      warnings,
      interview: [],
    };
  }

  const spec = hardDefaultSpec(intentDirName);
  const sources: Record<string, string> = {};

  // Layer 1 — space memory `## Loop Defaults`.
  const memory = readLoopDefaults(projectDir, opts.space);
  for (const entry of memory.ignored) {
    warnings.push(`memory ${entry.file} ${LOOP_DEFAULTS_HEADING}: ignored "${entry.text}" (${entry.reason})`);
  }
  for (const [key, value] of Object.entries(memory.values)) {
    const apply = MEMORY_APPLIERS[key];
    if (!apply) continue; // unreachable: readLoopDefaults filters to MEMORY_DEFAULT_KEYS
    try {
      apply(spec, { kind: "scalar", value, line: 0 });
      sources[key] = `memory:${memory.origins[key]}`;
    } catch (e) {
      warnings.push(
        `memory ${memory.origins[key]} ${LOOP_DEFAULTS_HEADING}: "${key}: ${value}" ignored ` +
          `(${e instanceof Error ? e.message.replace(/^line 0: /, "") : String(e)})`
      );
    }
  }

  // Layer 2 — intent state. The engine's own record always wins for autonomy.
  spec.autonomy.construction = isAutonomousMode(state) ? "autonomous" : "gated";
  sources["autonomy.construction"] = "state";

  // Layer 3 — environment detection for anything memory didn't decide.
  const env = opts.env ?? detectEnvironment(projectDir);
  if (!("harness" in memory.values)) {
    if (env.harness) {
      spec.harness = env.harness;
      sources["harness"] = "env";
    } else {
      warnings.push(
        `no installed harness detected under the project (.claude/.codex/.kiro) — defaulting to "claude"`
      );
      sources["harness"] = "default";
    }
  }
  if (!("mode" in memory.values)) {
    spec.mode = env.tmux ? "attached" : "detached";
    sources["mode"] = "env";
    if (!env.tmux) {
      warnings.push("tmux not available — attached mode degraded to detached");
    }
  } else if (spec.mode === "attached" && !env.tmux) {
    spec.mode = "detached";
    sources["mode"] = "env";
    warnings.push("tmux not available — attached mode degraded to detached");
  }

  // First-run interview: only the decisions memory has not answered.
  const interview: InterviewQuestion[] = [];
  if (!("drive.max_cost_usd" in memory.values)) interview.push(INTERVIEW_QUESTIONS.budget);
  if (!("mode" in memory.values)) interview.push(INTERVIEW_QUESTIONS.mode);
  if (!("notify.desktop" in memory.values)) interview.push(INTERVIEW_QUESTIONS.notify);

  return { spec, specFile: null, sources, warnings, interview };
}

// Fold interview answers (id → value, see interviewAnswerValue) into the
// resolved spec and produce the memory entries that make the NEXT intent in
// this space zero-question. Invalid answers throw LoopSpecError.
export function applyInterviewAnswers(
  resolved: ResolvedLoopSpec,
  answers: Record<string, string>
): { spec: LoopSpec; memoryEntries: Record<string, string> } {
  const spec = structuredClone(resolved.spec);
  const memoryEntries: Record<string, string> = {};

  for (const question of resolved.interview) {
    const raw = answers[question.id];
    if (raw === undefined || raw.trim().length === 0) {
      throw new LoopSpecError(`interview answer missing for "${question.id}"`);
    }
    const value = interviewAnswerValue(question, raw);
    switch (question.id) {
      case "budget": {
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0) {
          throw new LoopSpecError(`budget must be a positive dollar amount, got "${value}"`);
        }
        spec.drive.max_cost_usd = n;
        memoryEntries["drive.max_cost_usd"] = String(n);
        break;
      }
      case "mode": {
        if (!LOOP_MODES.has(value)) {
          throw new LoopSpecError(`mode must be attached or detached, got "${value}"`);
        }
        spec.mode = value as LoopMode;
        memoryEntries["mode"] = value;
        break;
      }
      case "notify": {
        if (value === "desktop") {
          spec.notify = { desktop: true, webhook: null };
        } else if (value === "none") {
          spec.notify = { desktop: false, webhook: null };
        } else if (/^https?:\/\//.test(value)) {
          spec.notify = { desktop: true, webhook: value };
        } else {
          throw new LoopSpecError(
            `notify must be "desktop", "none", or a webhook URL, got "${value}"`
          );
        }
        memoryEntries["notify.desktop"] = String(spec.notify.desktop);
        memoryEntries["notify.webhook"] = spec.notify.webhook ?? "null";
        break;
      }
    }
  }
  return { spec, memoryEntries };
}

// --- Spec emission (the GENERATED escape hatch) ---

export function writeLoopSpecYaml(spec: LoopSpec, sources: Record<string, string> = {}): string {
  const provenance = Object.entries(sources)
    .map(([field, source]) => `#   ${field}: ${source}`)
    .join("\n");
  const parkOn = spec.park_on
    .map((c) =>
      c.kind === "sensor_failed"
        ? `  - sensor_failed: [${c.sensors.join(", ")}]`
        : `  - reviewer_verdict: ${c.verdict}`
    )
    .join("\n");
  return `# GENERATED by aidlc-loop (${isoTimestamp()})
# Hand-editing is an escape hatch, not a prerequisite — with no spec file,
# \`aidlc-loop run\` resolves the same defaults (state → memory → environment).
${provenance.length > 0 ? `# Field sources:\n${provenance}\n` : ""}version: 1
intent: ${spec.intent}
harness: ${spec.harness}

mode: ${spec.mode}

drive:
  max_sessions_per_run: ${spec.drive.max_sessions_per_run}
  max_cost_usd: ${spec.drive.max_cost_usd}
  stuck_after: ${spec.drive.stuck_after}
  session_timeout_min: ${spec.drive.session_timeout_min}
  rotate_session_per_stage: ${spec.drive.rotate_session_per_stage}

autonomy:
  ideation: ${spec.autonomy.ideation}
  inception: ${spec.autonomy.inception}
  construction: ${spec.autonomy.construction}
  operation: ${spec.autonomy.operation}

park_on:
${parkOn}

inbox:
  precedent_suggestions: ${spec.inbox.precedent_suggestions}
  batch_gate_summaries: ${spec.inbox.batch_gate_summaries}

notify:
  desktop: ${spec.notify.desktop}
  webhook: ${spec.notify.webhook ?? "null"}

never:
${spec.never.map((n) => `  - ${n}`).join("\n")}
`;
}

export function saveLoopSpec(
  projectDir: string,
  spec: LoopSpec,
  opts: { space?: string; sources?: Record<string, string> } = {}
): string {
  const path = loopSpecPath(projectDir, spec.intent, opts.space);
  mkdirSync(loopsDir(projectDir, opts.space), { recursive: true });
  writeFileAtomic(path, writeLoopSpecYaml(spec, opts.sources ?? {}));
  return path;
}
