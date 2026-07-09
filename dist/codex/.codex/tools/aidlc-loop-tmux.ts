// aidlc-loop-tmux.ts — the attached (primary) session backend for aidlc-loop.
//
// One tmux window per intent, all under one session; iTerm2's `tmux -CC`
// control mode renders the windows as native tabs. Each window runs a normal
// INTERACTIVE harness session executing the stock forwarding loop — the
// runner never drives the conversation, it only:
//
//   - creates/locates windows (`ensureWindow`)
//   - injects text AFTER a real human inbox action (`sendKeys` — the
//     injected text lands as a genuine prompt submit in that session, so
//     presence minting stays honest; the caller enforces the human-first
//     ordering, see aidlc-loop-writeback.ts header)
//   - reads the pane as a SECONDARY quiescence signal (`capturePane` — the
//     state/questions files are primary, see aidlc-loop-parker.ts)
//
// Every function takes an injectable `exec` so tests run against a fake tmux
// without a server. Real invocations shell out to the `tmux` binary; a
// missing binary raises TmuxUnavailableError, which `run` handles by
// degrading to detached mode with an explicit message (never silently).

import { spawnSync } from "node:child_process";

export const LOOP_SESSION = "aidlc-loop";

export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type TmuxExec = (args: string[]) => ExecResult;

export class TmuxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TmuxError";
  }
}

export class TmuxUnavailableError extends TmuxError {
  constructor() {
    super(
      "tmux is not available on this machine — attached mode needs it. " +
        "Install tmux, or run with --detached (headless sessions, no fleet tabs)."
    );
    this.name = "TmuxUnavailableError";
  }
}

const realExec: TmuxExec = (args) => {
  try {
    const r = spawnSync("tmux", args, { encoding: "utf-8" });
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new TmuxUnavailableError();
    }
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  } catch (e) {
    if (e instanceof TmuxUnavailableError) throw e;
    throw new TmuxError(`tmux invocation failed: ${e instanceof Error ? e.message : String(e)}`);
  }
};

function run(args: string[], exec: TmuxExec = realExec): ExecResult {
  return exec(args);
}

function must(args: string[], exec: TmuxExec = realExec): ExecResult {
  const r = run(args, exec);
  if (r.status !== 0) {
    throw new TmuxError(`tmux ${args.join(" ")} failed (${r.status}): ${r.stderr.trim()}`);
  }
  return r;
}

// tmux window names: keep the intent record-dir name (already
// `<slug>-<id8>`, lowercase + hyphens) but strip anything tmux-hostile.
export function windowName(intentDirName: string): string {
  return intentDirName.replace(/[^A-Za-z0-9._-]/g, "-");
}

// `=` prefix pins exact session-name match (no prefix matching surprises).
function windowTarget(name: string): string {
  return `=${LOOP_SESSION}:${name}`;
}

export function sessionExists(exec: TmuxExec = realExec): boolean {
  return run(["has-session", "-t", `=${LOOP_SESSION}`], exec).status === 0;
}

export function ensureSession(projectDir: string, exec: TmuxExec = realExec): void {
  if (sessionExists(exec)) return;
  must(["new-session", "-d", "-s", LOOP_SESSION, "-c", projectDir], exec);
}

export interface WindowInfo {
  name: string;
  id: string;
}

export function listWindows(exec: TmuxExec = realExec): WindowInfo[] {
  if (!sessionExists(exec)) return [];
  const r = must(
    ["list-windows", "-t", `=${LOOP_SESSION}`, "-F", "#{window_name}\t#{window_id}"],
    exec
  );
  return r.stdout
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => {
      const [name, id] = l.split("\t");
      return { name, id };
    });
}

// Create the intent's window running `command` (the interactive harness CLI,
// e.g. `claude`) if absent. Returns whether a new window was created — the
// caller injects the resume prompt only on creation, never into a session a
// human may be mid-conversation with.
export function ensureWindow(
  projectDir: string,
  intentDirName: string,
  command: string,
  exec: TmuxExec = realExec
): { name: string; created: boolean } {
  ensureSession(projectDir, exec);
  const name = windowName(intentDirName);
  if (listWindows(exec).some((w) => w.name === name)) return { name, created: false };
  must(
    ["new-window", "-d", "-t", `=${LOOP_SESSION}`, "-n", name, "-c", projectDir, command],
    exec
  );
  return { name, created: true };
}

// Inject literal text (then Enter) into the intent's window. `-l` sends the
// text literally so option letters / slashes are never interpreted as key
// names. Caller contract: only invoked as the direct result of a real human
// action (inbox keystroke / CLI command) — never from an unattended loop.
export function sendKeys(
  intentDirName: string,
  text: string,
  opts: { enter?: boolean } = {},
  exec: TmuxExec = realExec
): void {
  const target = windowTarget(windowName(intentDirName));
  must(["send-keys", "-t", target, "-l", "--", text], exec);
  if (opts.enter !== false) must(["send-keys", "-t", target, "Enter"], exec);
}

export function capturePane(
  intentDirName: string,
  opts: { lines?: number } = {},
  exec: TmuxExec = realExec
): string {
  const target = windowTarget(windowName(intentDirName));
  const lines = opts.lines ?? 200;
  return must(["capture-pane", "-p", "-t", target, "-S", `-${lines}`], exec).stdout;
}

// Read-back confirmation for send-keys: the injected text should appear in
// the pane. Weaker than a protocol ack, but catches the common failures
// (dead window, wrong target, harness not accepting input).
export function paneContains(
  intentDirName: string,
  needle: string,
  exec: TmuxExec = realExec
): boolean {
  try {
    return capturePane(intentDirName, {}, exec).includes(needle);
  } catch {
    return false;
  }
}

export function selectWindow(intentDirName: string, exec: TmuxExec = realExec): void {
  must(["select-window", "-t", windowTarget(windowName(intentDirName))], exec);
}

export function killWindow(intentDirName: string, exec: TmuxExec = realExec): void {
  run(["kill-window", "-t", windowTarget(windowName(intentDirName))], exec);
}

// The command a human runs to see the fleet. iTerm2 users get native tabs
// via control mode; everyone else gets plain tmux.
export function attachCommand(iterm: boolean): string {
  return iterm ? `tmux -CC attach -t ${LOOP_SESSION}` : `tmux attach -t ${LOOP_SESSION}`;
}
