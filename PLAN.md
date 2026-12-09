# Software Factory — Plan

The paper plan: agents, checks, status reporting. One page, meant to be read
before the course, not just filed away. Implementation detail lives in
`dashboard/README.md`; this is the "what and why."

## Agent

One coding agent (**OpenCode**), driven three different ways by prompt alone —
not three separate agents:

| Role | When | Prompt does |
|---|---|---|
| Developer | Coding stage, first attempt | Implement the problem statement |
| Developer (fix) | Test failure, or review flagged an issue | Given the failure/finding, make the minimal fix |
| Reviewer | Review stage | Check the diff against the problem statement, return CLEAN/ISSUES |

**Model**: `openrouter/particle-ai/particle-1:free`, with automatic fallback
to `openrouter/meta/muse-ember-1.1:free` on rate-limit — every call, any
role. (Verified: the fallback has triggered on the very first request of
multiple real runs — it's a real path, not a hypothetical one.)

## Pipeline

```
Coding ──► Testing ──► Review ──► Done ──► [human click] Push & PR ──► [human click] Merge
  ▲           │            │
  │           │ fail       │ ISSUES
  └───────────┴────────────┘
   up to 2 test-fix retries,
   1 review-fix retry
```

- **Coding → Testing → Review → Done** is fully automatic — no human
  checkpoint in between. Deliberate choice: speed over governance, suited to
  free-tier experimentation on disposable branches, not production repos.
- **Push, PR creation, and Merge are never automatic.** Each requires an
  explicit button click in the dashboard, with a confirmation dialog, every
  single time. This is the one place a human gate is non-negotiable — pushing
  to a remote and merging into a shared branch are hard to fully undo and
  visible to anyone else with access to that repo.

## Checks

| Check | What it actually verifies | Gates? |
|---|---|---|
| Testing | Auto-detected repo test command (npm/Swift/Go/Ruby/pytest), run for real | Yes — blocks Done, retries the fix up to 2x, then Blocked |
| Review | Second agent pass reads the actual diff, flags stub code / missing error handling / hardcoded secrets / spec mismatch | Partially — one retry on ISSUES, then proceeds to Done regardless with the verdict visibly attached |
| Push/PR | Repo must have a git remote configured | Hard stop with a clear error if not |
| Merge | A PR must already exist for this task | Hard stop with a clear error if not |

No linting, no security scanner, no coverage floor, no architecture review —
this factory checks "does it work and does an agent think it's clean," not a
full quality bar. Known limitation, not an oversight.

## Status report

There is no separate static status file per task in this version — the
dashboard **is** the status report. Per task, the detail panel shows:
model(s) used and any fallback swaps, every stage reached, the full agent
log, the actual test command and output, the review verdict and findings,
and (once triggered) the PR link and merge state. All of it is live — click
a card any time, including mid-run.

## What this factory does NOT do (named gaps, not hidden ones)

- No explicit Intake/Plan stage — the raw problem statement goes straight
  into the Coding prompt with no restatement or ambiguity check first
- No distinct specialist roles (architect/security/product) — one agent
  wears the Developer and Reviewer hats by prompt alone
- No audit trail of *why* a decision was made — logs show *what* happened,
  not rationale
- No learnings loop — the pipeline doesn't get smarter across runs
