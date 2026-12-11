# Software Factory — Plan

The paper plan: agents, checks, status reporting. One page, meant to be read
before the course, not just filed away. Implementation detail lives in
`dashboard/README.md`; this is the "what and why."

## Agents

One coding agent (**OpenCode**), driven six different ways by prompt alone —
six roles, not six separately-built agents:

| Role | When | Prompt does | Pauses for human? |
|---|---|---|---|
| Business Analyst | First | Understand the requirement, ask at most one clarifying question at a time (capped at 3 rounds), then write a requirements document | Yes — on each question |
| Architect | After requirements | Write a technical design + implementation plan to a per-project file (`SF_PLAN_<slug>.md`) | Yes — on every draft, until approved |
| Development | After plan approval | Implement the approved plan | No |
| Testing | After implementation | Review/extend test coverage, then run the repo's real test command; feeds failures back to Development for a fix | No (retries internally, up to 2) |
| Code Review | After tests pass | Check the real diff for stub code, missing error handling, secrets, coding standards; returns CLEAN/ISSUES | No (one retry internally, then proceeds either way) |
| Documentation | Last, one pass | Consolidate everything into the human-readable report narrative | No |

**Model**: all six default to `openrouter/meta/muse-ember-1.1:free`, with
automatic fallback to `openrouter/recursive/flint-v1.1:free` on rate-limit —
per agent, per phase. Independently overridable per agent via the Settings
page, which warns explicitly before letting you save a non-free model.
(Previously `particle-ai/particle-1:free` as the single shared default —
pulled from OpenRouter's free tier entirely on 2026-12-10, confirmed live
against their API, not a rate limit; swapped to the model already proven
reliable.)

## Pipeline

```
Business      Architect       Development  Testing   Code     Documentation   Done   Push & PR   Merge
Analyst   ──►  (plan +     ──► ──────────► ────────► Review  ───────────► ──► ───────► (automatic,
(Q&A loop)     approval)                                 ──►                              no click)
   │               │                           │          │
   │ question      │ changes requested          │ fail     │ ISSUES
   └───────────────┘ (up to 3 revision rounds)  └──────────┘ (1 retry, then
   capped at 3 rounds                            up to 2 retries   proceeds anyway)
```

- **Business Analyst and Architect gate on a human.** Nothing gets
  implemented until a human has approved the plan — this is the course's
  explicit requirement, and it's the one place in this factory where a
  human decision is structurally required, not optional.
- **Development → Testing → Code Review → Documentation → Done is
  unattended.** Once the plan is approved, execution runs without further
  checkpoints, for speed.
- **Push, PR creation, and Merge are fully automatic**, immediately on
  Done — no click, no confirmation. This reverses an earlier, deliberately
  manual design, at explicit later request. It is the most consequential
  design choice in this whole factory: a repo you connect can have its
  default branch changed with zero review step the moment a project
  finishes. Only connect repos you're genuinely willing to have this happen
  to.
- **Resumable across restarts.** A project paused awaiting a clarification
  or an approval survives a server restart — confirmed against a real
  project that was genuinely stuck after a restart, not a hypothetical.

## Checks

| Check | What it actually verifies | Gates? |
|---|---|---|
| Business Analyst clarification | Is anything genuinely ambiguous or missing? | Yes — pauses for an answer, one question at a time |
| Plan approval | Does the human agree with the Architect's approach? | Yes — pauses until approved or revised, capped at 3 rounds |
| Testing | Auto-detected repo test command, run for real | Yes — blocks Done, retries the fix up to 2x, then Blocked |
| Code Review | Second agent pass reads the actual diff | Partially — one retry on ISSUES, then proceeds to Done regardless with the verdict visibly attached |
| Push/PR | Repo must have a git remote configured | If not: skipped and logged, project still shows Done |
| Merge | A PR must already exist | Runs automatically right after PR creation |

No linting, no security scanner, no coverage floor — this factory checks
"does it work, did a human approve the approach, and does an agent think the
result is clean," not a full enterprise quality bar. Known limitation, not
an oversight.

## Status report

No separate static status file per project — the dashboard **is** the status
report, and a structured **Report view + PDF export** is generated once
Done, covering: project overview, original requirements, the Business
Analyst clarification transcript, the approved plan (including any revision
rounds), phase-by-phase detail (agent, model, status, output), architecture,
development summary, testing results, code review findings, the
Documentation agent's narrative, pending issues, and final status. The PDF
is generated on demand via `pdfkit` — real content, not a placeholder "DONE"
page.

Per project, the dashboard also shows: model(s) used and any fallback swaps,
every phase reached, the full agent log, the actual test command and
output, the review verdict and findings, and the PR link/merge state — all
live, clickable at any time including mid-run.

## What this factory does NOT do (named gaps, not hidden ones)

- No distinct specialist roles beyond these six — no dedicated security
  pass separate from Code Review, no product/business-value check beyond
  what the Business Analyst captures
- No audit trail of cross-project learning — the decision log explains the
  *why* within one project, but nothing persists or improves across
  projects
- No learnings loop — the pipeline doesn't get smarter across runs
- **No human gate on the merge into the connected repo's default branch.**
  This is the most consequential gap on this list, and is the direct result
  of an explicit later request to automate what was originally the one
  deliberately-manual step in the whole system.
