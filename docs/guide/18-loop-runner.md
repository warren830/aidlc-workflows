# The Loop Runner (`aidlc-loop`, experimental)

Every AI-DLC workflow assumes a live interactive session with you present — questions
are answered in-session, gates wait for you to be watching, and autonomous
Construction only survives while its conductor session does. `aidlc-loop` is the
**asynchronous execution layer** that removes the "you must be present" constraint
without changing a single gate, guard, or audit semantic: your intents keep
advancing between your decisions, and you clear the decisions in batches, on your
own schedule.

One sentence: **`aidlc-loop` turns "N terminals + you polling them" into "one
fleet of visible tabs + one inbox".**

```
you ──> aidlc-loop run --all      # one tmux window per intent (iTerm2: native tabs)
           └─> each window runs a NORMAL interactive session (/aidlc --resume)
you ──> aidlc-loop inbox          # everything waiting on you, in one keyboard flow
you ──> aidlc-loop run <intent> --detached --max-cost 25   # overnight mode
```

## What it never does

The runner is a *client* of the engine, bound by three invariants it re-checks
from every loop spec (`never:` block):

| Invariant | Meaning |
| --- | --- |
| `auto_answer_questions` | Nothing is ever answered for you. Prefilled drafts still require your explicit keystroke, one per question. |
| `fabricate_human_turn` | Text is injected into a session only as the direct result of your inbox action — presence stays honest. |
| `bypass_artifact_guard` | Engine guards, gates, and the swarm referee are untouched; the engine remains the only router. |

Gates additionally **never prefill and never show precedents** — approvals are
judgment calls you make in the session, not keystrokes you rubber-stamp.

## Running a fleet (attached, the default)

```bash
bun .claude/tools/aidlc-loop.ts run --all
```

Each intent gets a tmux window running the interactive harness with
`/aidlc --resume`. Sessions quiesce at gates and questions on their own (the HARD
STOP RULE); the runner only watches and notifies. Open the fleet with:

```bash
bun .claude/tools/aidlc-loop.ts attach     # iTerm2: tmux -CC → native tabs
```

Click into any tab and type at any time — you are in a normal session; taking
over is just typing. Closing your terminal changes nothing (the fleet lives on
the tmux server). No tmux on the machine? `run` errors with a `--detached` hint
rather than silently degrading an explicit request.

## Zero config

`run` needs no configuration file. Defaults resolve per field from:

1. the intent's own state (`Construction Autonomy Mode` is read from
   `aidlc-state.md` — the runner never sets it),
2. the space memory's `## Loop Defaults` section (org → team → project),
3. environment detection (installed harness, tmux availability).

The first run in a space asks at most three structured questions (cost ceiling,
default mode, notifications), writes the generated spec to
`aidlc/spaces/<space>/loops/<intent>.loop.yaml`, and persists the answers to the
space memory — **the second intent in the space asks nothing**. The generated
spec is an escape hatch for review and fine-tuning, never a prerequisite; illegal
fields and any attempt to *loosen* engine autonomy are rejected with line numbers.

## The inbox

```bash
bun .claude/tools/aidlc-loop.ts inbox          # keyboard flow
bun .claude/tools/aidlc-loop.ts inbox --json   # machine view
```

The inbox is a **view, derived on demand** from the same three sources the engine
trusts — never a store that can drift:

| Item | Source |
| --- | --- |
| Unanswered question | a questions file `[Answer]:` tag still pending |
| Open gate / revision | a state checkbox at `[?]` / `[R]` |
| Swarm failure | `SWARM_UNIT_FAILED` audit events not superseded by a later convergence |

Answering a question writes the answer into the questions file (the sanctioned
Edit File mode) and then pokes the live session to continue. When another intent
in the space answered a strongly similar question at the same stage, the inbox
prefills that answer as a **draft** — Enter confirms it, `e` edits, `s` skips,
`u` undoes your last write. Gates offer only `g` (jump to the window and decide
there).

## Overnight mode (detached)

```bash
bun .claude/tools/aidlc-loop.ts run <intent> --detached --max-cost 25
```

Headless sessions (`claude -p "/aidlc --resume"`) run one cycle at a time under
hard bounds — session cap, cost cap, per-session timeout, and stuck detection
(N cycles without engine progress parks the run). Meaningful mainly for intents
whose Construction you already approved as autonomous at the engine's own gate;
everything else quiesces at its first question. Detached supports the claude
harness in v1. For unattended overnight runs, prefer executing inside a
devcontainer — worktree isolation protects the repository, not the machine.

## The ledger

Every run leaves a trail in the intent's existing audit shard: `LOOP_RUN_STARTED`,
one `LOOP_SESSION_COMPLETED` per detached cycle (with cost), and a final
`LOOP_PARKED` with the cause and totals. Inspect with:

```bash
bun .claude/tools/aidlc-loop.ts status         # fleet at a glance
bun .claude/tools/aidlc-loop.ts log <intent>   # this intent's run ledger
```

## When NOT to use it

A single intent with a small scope you want to watch end-to-end is better served
by plain `/aidlc` — the runner's value scales with intent count and workflow
depth. Both use the same state and audit files, so switching between the runner
and a plain interactive session is free, in either direction, at any time.

## See also

- [Interaction Modes](07-interaction-modes.md) — the questions-file contract the inbox writes into
- [State and Audit](10-state-and-audit.md) — the checkboxes and shards the runner watches
- [Session Management](11-session-management.md) — session resume and compaction, which the runner builds on
