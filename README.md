# Software Factory Dashboard

[![GitHub](https://img.shields.io/badge/GitHub-chetan--coditas%2Fai--software--factory-181717?logo=github)](https://github.com/chetan-coditas/ai-software-factory)

A local web dashboard that connects to any git repository on disk, accepts a
plain-text problem statement, and drives it through a full pipeline —
**Coding → Testing → Review → Done → Push & PR → Merge** — using
[OpenCode](https://opencode.ai) against free OpenRouter models. Progress
shows up live on a kanban board with no manual refresh needed.

This is the actual "factory": you don't write code yourself here — you point
it at a repo, describe what you want, and watch it work. See `../PLAN.md` for
the one-page plan (agents / checks / status reporting); this file is the
implementation detail underneath it.

## What it does

1. **Connect a repo** — paste an absolute path to any existing local git
   repository. The dashboard records that repo's current branch as its
   `defaultBranch`, so every future task on it always starts from a known,
   clean base, regardless of what a previous run left behind.
2. **Submit a problem statement** — a task is created and immediately starts
   running, with no human approval gate in between stages (an explicit design
   choice — see "Design choices" below).
3. **The pipeline runs automatically**, per task:
   - **Coding** — creates a dedicated branch (`sf/<slug>`) off the repo's
     default branch, then runs OpenCode non-interactively against that exact
     checkout to implement the problem statement. Commits if anything
     changed.
   - **Testing** — auto-detects the repo's test command (see "Test
     detection" below) and runs it for real. If it fails, the failure output
     is fed back to the agent as a fix prompt and it retries — up to 2 fix
     attempts — before giving up and moving the task to **Blocked** instead
     of pretending success.
   - **Review** — a second, independent OpenCode call reviews the actual
     `git diff` against the original problem statement, checking for stub
     code, missing error handling, hardcoded secrets, and whether the diff
     actually satisfies what was asked. It returns a `CLEAN` or `ISSUES`
     verdict. On `ISSUES`, the findings are fed back for one fix attempt and
     tests are re-run before re-reviewing — but after that one retry, the
     task proceeds to Done regardless of verdict (recorded and shown on the
     card, not hidden).
   - **Done** (or **Blocked** / **Error** if something didn't work out).
4. **Push & Create PR, then Merge** — both require an explicit button click
   on a Done card, each with its own confirmation dialog. Neither is ever
   triggered automatically by the pipeline. Push & Create PR fails clearly
   if the repo has no git remote configured; Merge requires a PR to already
   exist. Uses the `gh` CLI, which must be installed and authenticated.
5. **Everything streams live** over Server-Sent Events: stage changes, every
   line of agent/test output, model swaps — all pushed to the browser as they
   happen. Click any card for the full log, test output, and review findings.

Coding/Testing/Review/Done never touch a remote — only the explicit Push/PR/
Merge actions do, and only when you click them.

## Design choices (and why)

These were deliberate decisions, not defaults that happened to be easiest:

- **Auto-advance, no human gate between stages.** Once you submit a problem
  statement, it runs start to finish unattended. This trades the safety of a
  human checkpoint for speed — appropriate for free-tier experimentation, not
  necessarily for production-critical repos.
- **Review gates once, then stops insisting.** An `ISSUES` verdict triggers
  exactly one fix-and-re-review cycle (`MAX_REVIEW_RETRIES = 1`). If still
  `ISSUES` after that, the task proceeds to Done anyway — the verdict is
  recorded and visible, never hidden, but this isn't a hard quality bar that
  can block a task forever. A capped retry, not unlimited gating or silent
  pass-through.
- **Auto-detected test command**, not a per-repo manual prompt — lower
  friction connecting a new repo, at the cost of silently skipping Testing
  (straight to Review) if detection finds nothing it recognizes.
- **Branch isolation per task.** Every task works on its own `sf/<slug>`
  branch, never the branch you had checked out. The pipeline always starts by
  checking out the repo's *recorded* default branch before branching again —
  this was added after a real bug where a crashed task left the repo on a
  dead branch and the next task silently built on top of it.
- **Push/PR/Merge are human-gated, deliberately, even though everything
  else auto-advances.** Pushing to a remote and merging into a shared branch
  are the two actions in this whole system that are genuinely hard to fully
  undo and visible to anyone else with access to the repo. Every other stage
  trades governance for speed; these two don't, on purpose — each requires
  its own explicit click and confirmation dialog, every single time, never a
  standing "auto-merge" setting.

## Pipeline internals (what's actually running)

- **OpenCode invocation**: `opencode run -m <model> --auto --dir <repoPath> "<prompt>"`,
  spawned with `cwd` also set to the repo path and `stdin` closed.
  - `--auto` is required — without it, OpenCode can block indefinitely
    waiting for a permission approval that never arrives over a plain spawned
    process (no TTY attached). This was a real bug found during testing: the
    first version hung for the full 5-minute timeout before being killed.
  - `--dir <repoPath>` is also required, defensively, in addition to `cwd` —
    OpenCode can attach to an already-running local server/session rather
    than always starting fresh scoped to the invocation's `cwd`. Without
    `--dir`, a real test run wrote files into the dashboard's own source tree
    instead of the connected repo. The agent actually caught and
    self-corrected that specific failure on its own retry — but the fix was
    still needed so it doesn't happen at all.
  - A 5-minute timeout (`OPENCODE_TIMEOUT_MS`) kills a hung call.
- **Automatic free-model fallback**: if a call fails and the combined
  stdout/stderr matches a rate-limit pattern, the task automatically retries
  the same prompt on `FALLBACK_MODEL` and records the swap
  (`task.modelSwaps`). This isn't a hypothetical — it has triggered on the
  very first request of multiple test runs.
- **Test detection** (`detectTestCommand`), in order:
  1. `package.json` with a real `scripts.test` → `npm test`
  2. `Package.swift` → `swift test`
  3. `go.mod` → `go test ./...`
  4. `Gemfile` → `bundle exec rspec`
  5. `pytest.ini` / `pyproject.toml` / `setup.cfg` → `python3 -m pytest` (or
     `python3 -m unittest discover` if `pytest` isn't actually installed)
  6. Any `test_*.py` / `*_test.py` file in the repo root → `python3 -m unittest discover`
  7. Otherwise: no test command detected, Testing stage is skipped (not
     failed) and the task proceeds straight to Review.
- **Git helpers**: thin wrappers around `git` via `execSync` — branch
  creation (`checkout -b`, with a timestamp-suffixed retry if the branch name
  collides), commit-if-dirty, and diff-against-base for the Review stage's
  input.
- **Fix-retry loop**: on test failure, `buildFixPrompt` feeds the actual test
  output back to the agent (truncated to 3000 chars) and asks for a minimal
  fix, not a rewrite. Up to `MAX_TEST_RETRIES` (2) attempts before Blocked.
- **Review-fix retry loop**: on an `ISSUES` verdict, `buildReviewFixPrompt`
  feeds the reviewer's findings back for one fix attempt
  (`MAX_REVIEW_RETRIES = 1`), re-commits, **re-runs tests** (a review-driven
  fix can break something tests already covered — if it does, the task goes
  to Blocked rather than silently losing that regression), then re-reviews
  once before proceeding to Done either way.
- **Push / PR / Merge** (`pushBranch`, `createPullRequest`,
  `mergePullRequest`): plain `git push` plus the `gh` CLI (`gh pr create`,
  `gh pr merge --delete-branch`), requiring `gh` installed and authenticated.
  Explicitly **not** wired into `runTask` — these only run from their own
  HTTP endpoints, called only by a button click in the browser. `hasRemote()`
  checks `git remote` is non-empty before attempting anything.

## Architecture / layers

```
Browser (kanban UI)
   │  fetch() for repos/tasks, EventSource for live updates
   ▼
Express HTTP + SSE layer   (server.js: app.get/post/delete, /events)
   │
   ▼
Pipeline orchestration     (server.js: runTask, enqueueTask, repoQueues)
   │  one queue per connected repo — tasks on the same repo run
   │  sequentially (can't have two tasks fighting over one checkout);
   │  different repos run concurrently
   ▼
┌─────────────┬─────────────────┬──────────────────┐
│ OpenCode     │ Test runner      │ Git layer         │
│ runner       │ (detect + run    │ (branch, commit,  │
│ (+ fallback) │  shell command)  │  diff)            │
└─────────────┴─────────────────┴──────────────────┘
   │
   ▼
Local filesystem: the connected repo + dashboard/data/*.json (task/repo state)
```

- **Frontend**: no framework — vanilla HTML/CSS/JS (`public/`). `app.js`
  polls the REST API once on load, then stays live via a single `EventSource`
  connection; `style.css` is a dark-themed kanban grid.
- **Backend**: a single Node.js file, `server.js` — Express for HTTP/static
  serving, `child_process.spawn`/`execSync` for every external process
  (OpenCode, git, the repo's own test command), no database — state is two
  flat JSON files (`data/repos.json`, `data/tasks.json`), reloaded into memory
  on startup and rewritten on every mutation.
- **Why this stack**: Node v24 and npm were already present and modern on
  this machine; the alternative (Python) would have meant installing
  packages into Xcode's bundled system Python rather than an isolated
  `node_modules`, which was the deciding factor.

## Directory structure

```
software-factory/
├── .claude/settings.local.json   — disables the Claude Code auto-mode
│                                    classifier for this folder only (needed
│                                    because writing an orchestration server
│                                    that spawns processes/git commands trips
│                                    the classifier's autonomous-execution
│                                    check); gitignored, personal to this
│                                    machine
├── .env / .env.example           — OPENROUTER_API_KEY
├── .gitignore
├── PLAN.md                       — the paper plan: agents / checks / status reporting
├── README.md                     — this file
└── dashboard/
    ├── server.js                 — everything described above
    ├── package.json
    └── public/
        ├── index.html            — page shell, kanban columns, detail modal
        ├── app.js                — fetch/SSE wiring, rendering, forms
        └── style.css             — dark kanban theme
    └── data/                     — runtime state, gitignored
        ├── repos.json
        └── tasks.json
```

## Quickstart

```bash
cd dashboard
npm install
npm start
```

Open http://localhost:4747. Requires `OPENROUTER_API_KEY` in `.env` at this
folder's root (copy `.env.example` and fill it in) — loaded by `server.js` on
startup via a tiny hand-rolled parser (no `dotenv` dependency).

## HTTP API

| Method | Path             | Body                              | Notes |
|---|---|---|---|
| GET    | `/api/repos`     | —                                  | list connected repos |
| POST   | `/api/repos`     | `{ repoPath, name? }`              | validates path exists and has `.git`; captures `defaultBranch` |
| DELETE | `/api/repos/:id` | —                                  | removes from the dashboard's list only — never touches the filesystem |
| GET    | `/api/tasks`     | —                                  | list tasks (log truncated to last 20 lines) |
| GET    | `/api/tasks/:id` | —                                  | full task detail, including complete log |
| POST   | `/api/tasks`     | `{ repoId, problemStatement }`     | creates and immediately starts the task |
| POST   | `/api/tasks/:id/pr` | —                               | task must be `done`, no existing PR, repo must have a remote; pushes + `gh pr create` |
| POST   | `/api/tasks/:id/merge` | —                             | task must already have a PR, not yet merged; `gh pr merge --delete-branch` |
| GET    | `/events`        | —                                  | Server-Sent Events stream: `task-created`, `task-updated`, `log` |

## Models

Hardcoded as constants in `server.js` (`PRIMARY_MODEL` / `FALLBACK_MODEL`):
- Primary: `openrouter/particle-ai/particle-1:free` — purpose-built for
  agentic coding, full tool-calling support, 1M context.
- Fallback: `openrouter/meta/muse-ember-1.1:free` — also tool-calling
  capable, 1M context.

Both were verified live against OpenRouter's actual `/api/v1/models` JSON
endpoint (not the website, which doesn't always render cleanly for a
text-fetch) on 2026-12-09. OpenRouter's free-model catalog changes often — if
both stop working, re-check https://openrouter.ai/models?max_price=0 and
update the two constants.

## Verified vs. not yet exercised

Confirmed working end-to-end, through the real API, with real git/file
side-effects independently checked (not just the agent's self-report):
- Repo connect → task create → Coding → rate-limit → automatic fallback
  swap → Testing (npm, auto-detected) → Review (real verdict) → Done
- Branch-per-task isolation, correct default-branch base even after a prior
  task crashed mid-run
- Fix-retry loop (a task that failed Testing on attempt 1, got the failure
  fed back, and passed on attempt 2)
- Review-gate loop's non-retry path (`CLEAN` verdict on first pass proceeds
  straight to Done with the new code in place, no regression)
- `POST /api/tasks/:id/pr`'s no-remote error path, and `POST
  /api/tasks/:id/merge`'s no-PR error path — both return a clear 400

Implemented but **not yet exercised against a real repo**:
- Swift, Go, Ruby, and Python test-detection paths (only the Node/`npm test`
  path has been proven)
- The Blocked state's actual UI treatment under sustained real failures
  (only triggered and inspected via the API so far)
- The review-gate's actual retry path (an `ISSUES` verdict triggering the
  fix-and-re-review cycle) — every real test run so far has come back
  `CLEAN` on the first pass, so the retry branch is implemented and read
  through carefully, but not yet observed firing for real
- The **real success path** of Push/PR/Merge — pushing an actual branch,
  opening a real PR, and merging it. Testing this needs a repo with a real
  GitHub remote, which the throwaway scratch repos used so far deliberately
  don't have. This is also, by design, not something to trigger without you
  directly choosing a real repo and clicking the buttons yourself.
