# Software Factory Dashboard

[![GitHub](https://img.shields.io/badge/GitHub-chetan--coditas%2Fai--software--factory-181717?logo=github)](https://github.com/chetan-coditas/ai-software-factory)

A local, Coditas-branded web dashboard that connects to any git repository on
disk, takes a plain-text problem statement, and drives it through a governed
six-agent pipeline — **Business Analyst → Architect (plan approval) →
Development → Testing → Code Review → Documentation → Done → Push & PR →
Merge** — using [OpenCode](https://opencode.ai) against free (or paid, with a
warning) OpenRouter models. Progress shows live on a phase-columns board with
no manual refresh needed.

You don't write code yourself here — you connect a repo, describe what you
want, answer the occasional clarifying question, approve (or revise) the
plan, and watch the rest run. See `../PLAN.md` for the one-page plan (agents /
checks / status reporting); this file is the implementation detail
underneath it.

## What it does

1. **Connect a repo** — paste an absolute path, or use the **Browse...**
   button (a server-side folder picker — a plain `<input type=file>` can't
   expose an absolute path, so this lists real directories from the backend
   instead, flagging which ones are already git repos). The dashboard
   records the repo's real default branch (via `origin/HEAD`, or a live
   `ls-remote` if that's not cached locally — never just "whatever's
   currently checked out," which was the source of a real bug: see "Lessons
   learned" below).
2. **Submit a problem statement** — a project is created and the pipeline
   starts immediately.
3. **Business Analyst** — reads the problem statement and either asks
   **exactly one** short clarifying question (never a batch) or, once it has
   enough information, writes a full requirements document. Capped at 3
   clarification rounds (`MAX_CLARIFICATION_ROUNDS`) — after that it proceeds
   using its best judgement, explicitly flagged as an assumption.
4. **Architect** — writes a technical plan (`SF_PLAN_<slug>.md`, one file per
   project — deliberately not a single shared filename, after an earlier
   version caused real merge conflicts between unrelated projects) and
   **pauses for human approval**. Approve it, or request changes with
   feedback; a rejection feeds your feedback back to the Architect for a
   revised draft, capped at 3 revision rounds (`MAX_PLAN_REVISIONS`).
5. **Development** implements the approved plan. **Testing** reviews/extends
   test coverage, then runs the repo's auto-detected test command for real,
   feeding failures back to Development for a fix (up to
   `MAX_TEST_RETRIES` = 2) before giving up and marking the project
   **Blocked**. **Code Review** checks the real diff, returns CLEAN/ISSUES,
   and gets one fix-and-re-review retry on ISSUES (`MAX_REVIEW_RETRIES` = 1)
   before proceeding to Done regardless — the verdict is always visible, not
   a silent pass-through. **Documentation** makes one consolidated pass
   (not one call per phase, to keep free-tier usage bounded) producing the
   human-readable narrative used in the final report.
6. **Push, Create PR, and Merge — fully automatic** the moment a project
   reaches Done. No click, no confirmation dialog. This was **not** the
   original design (see "Design choices"); if the repo has no remote, this
   step is skipped and logged, not treated as an error. Manual
   `/pr`/`/merge` endpoints remain as a fallback.
7. **Final report**, once Done: a 12-section human-readable report
   (overview, requirements, clarifications, plan, phase-by-phase detail,
   architecture, development summary, testing, code review, documentation,
   pending issues, final status) with a **Download PDF** button that
   generates a real PDF on demand via `pdfkit`.
8. **Settings page**: per-agent model selection (Business Analyst, Architect,
   Development, Testing, Code Review, Documentation each independently
   configurable), populated from OpenRouter's live catalog. Picking a
   non-free model shows an explicit cost warning before you can save it.
9. **Everything streams live** over Server-Sent Events — phase transitions,
   every line of agent/test output, model swaps — pushed to the browser as
   they happen.

Only Push/Create PR/Merge ever touch a remote, and only for the repo you
explicitly connected.

## Resumability (a real bug, fixed, not a hypothetical)

Each paused project (`awaiting_clarification`/`awaiting_approval`) used to be
held open purely by an in-memory JavaScript `Promise`. Restarting the server
killed that Promise while the project's *persisted* state still said
"waiting for you" — clicking Approve/Answer reached the server correctly but
had nothing left to resume, so it silently did nothing. Fixed for real: on
every startup, the server re-enters the pipeline for any non-terminal
project; the Business Analyst/Architect phases detect they're resuming into
an already-active pause and skip straight back to waiting instead of
re-asking or redrafting. Verified against a real stuck project, not a
synthetic one.

## Design choices (and why)

- **Business Analyst and Architect gate; Development/Testing/Code
  Review/Documentation don't.** This is a deliberate split, not an
  oversight: a human should see and approve *what* gets built and *how*
  before any code is written, but once that's settled, the execution phases
  run unattended for speed.
- **Review gates once, then stops insisting.** An `ISSUES` verdict triggers
  exactly one fix-and-re-review cycle. If still `ISSUES` after that, the
  project proceeds to Done anyway — recorded and visible, never hidden, but
  not a quality bar that can block a project forever.
- **Push/PR/Merge run fully automatically — this was explicitly requested,
  reversing an earlier manual-gate design.** Pushing to a remote and merging
  into a shared branch are the two actions in this whole system that are
  genuinely hard to fully undo. That gate was removed at explicit user
  request, for repos the user owns and connects deliberately. If you connect
  a repo with other collaborators, or one where a bad merge actually
  matters, know that this tool merges to the default branch with **zero**
  review step the moment a project finishes.
- **One Documentation pass, not one per phase.** Real rate limits have been
  observed on this session's free-tier usage; an extra LLM call per phase
  for documentation wasn't worth the added exposure to those limits.
- **Per-project plan filenames (`SF_PLAN_<slug>.md`), not a shared
  `SF_PLAN.md`.** A shared filename meant every project's Architect phase
  rewrote the exact same file, which merged fine the first time and then
  produced a real, reproduced merge conflict the moment two projects'
  branches diverged even slightly. Fixed by giving every project its own
  plan file.

## Pipeline internals (what's actually running)

- **OpenCode invocation**: `opencode run -m <model> --auto --dir <repoPath>
  "<prompt>"`, spawned with `cwd` also set to the repo path and `stdin`
  closed. `--auto` is required — without it, OpenCode can hang indefinitely
  waiting for a permission approval that never arrives over a plain spawned
  process (confirmed: an early version hung the full 5-minute timeout).
  `--dir` is required defensively in addition to `cwd` — without it, a real
  run once wrote files into the dashboard's own source tree instead of the
  connected repo.
- **Per-agent model + automatic free-model fallback**: each phase reads its
  own configured model from `agentModels` (backed by
  `dashboard/data/agent-models.json`, editable via Settings). If a call
  fails with a rate-limit-shaped error on that agent's *configured* model
  specifically, it swaps to `FALLBACK_MODEL` for the rest of that phase —
  confirmed triggering on the very first request of multiple real runs, not
  a hypothetical path.
- **Test detection** (`detectTestCommand`): `package.json` → `npm test`;
  `Package.swift` → `swift test`; `go.mod` → `go test ./...`; `Gemfile` →
  `bundle exec rspec`; `pytest.ini`/`pyproject.toml`/`setup.cfg` → `pytest`
  (or `unittest discover` if `pytest` isn't actually installed); any
  `test_*.py`/`*_test.py` in the repo root → `unittest discover`; otherwise
  Testing's execution step is skipped (not failed).
- **Push / PR / Merge** (`pushBranch`, `createPullRequest`,
  `mergePullRequest`, wrapped by `pushAndCreatePR`/`mergeExistingPR`): plain
  `git push` plus the `gh` CLI, requiring `gh` installed and authenticated.
  `syncLocalBranch` fast-forwards the local default branch after every merge
  — without it, the next project would branch off stale content, which is
  exactly what caused the `SF_PLAN.md` conflict mentioned above.
- **Optional per-repo GitHub identity override** (`GITHUB_PAT_OVERRIDE` in
  `.env`): lets `gh`/`git push` operate as a different GitHub account than
  whatever `gh auth status` shows as globally active, via a per-command
  token/header, never touching that global session. Built so this tool could
  operate on a personal account's repo without ever touching a separate
  client-project account's session — verified untouched before and after,
  repeatedly.

## Architecture / layers

```
Browser (Coditas-branded board + detail/settings/report views)
   │  fetch() for repos/tasks/models/agent-config, EventSource for live updates
   ▼
Express HTTP + SSE layer   (server.js: app.get/post/delete, /events)
   │
   ▼
Pipeline orchestration     (server.js: runTask + 6 phase functions, enqueueTask, repoQueues)
   │  one queue per connected repo — projects on the same repo run
   │  sequentially; different repos run concurrently
   │  pause/resume via pendingResolvers Map, re-armed on server startup
   ▼
┌─────────────┬─────────────────┬──────────────────┬─────────────┐
│ OpenCode     │ Test runner      │ Git layer         │ PDF/report   │
│ runner       │ (detect + run    │ (branch, commit,  │ generation   │
│ (+ fallback) │  shell command)  │  push/PR/merge)   │ (pdfkit)     │
└─────────────┴─────────────────┴──────────────────┴─────────────┘
   │
   ▼
Local filesystem: the connected repo + dashboard/data/*.json (repos/tasks/agent-models state)
```

- **Frontend**: vanilla HTML/CSS/JS, no framework (`public/`) — a
  single-page app with four views (Dashboard, Project Detail, Settings,
  Report) toggled client-side, live via one `EventSource` connection.
  Coditas brand CSS variables/fonts/logo throughout, pulled from the
  official brand guidelines, not invented.
- **Backend**: a single Node.js file, `server.js` — Express for HTTP/static
  serving, `child_process.spawn`/`execSync` for every external process
  (OpenCode, git, gh, the repo's own test command), `pdfkit` for report
  generation, no database — state is three flat JSON files
  (`data/repos.json`, `data/tasks.json`, `data/agent-models.json`), reloaded
  into memory on startup and rewritten on every mutation.

## Directory structure

```
software-factory/
├── .claude/settings.local.json   — disables the Claude Code auto-mode
│                                    classifier for this folder only; gitignored
├── .env / .env.example           — OPENROUTER_API_KEY, optional GITHUB_PAT_OVERRIDE
├── .gitignore
├── PLAN.md                       — the paper plan: agents / checks / status reporting
├── README.md                     — this file
└── dashboard/
    ├── server.js                 — everything described above
    ├── package.json              — express, pdfkit
    └── public/
        ├── index.html            — page shell: Dashboard / Detail / Settings / Report views
        ├── app.js                — view switching, fetch/SSE wiring, rendering, forms
        └── style.css             — Coditas-branded styling
    └── data/                     — runtime state, gitignored
        ├── repos.json
        ├── tasks.json
        └── agent-models.json
```

## Quickstart

```bash
cd dashboard
npm install
npm start
```

Open http://localhost:4747. Requires `OPENROUTER_API_KEY` in `.env` at this
folder's root (copy `.env.example` and fill it in).

## HTTP API

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/api/browse` | — | `?dir=<path>` lists real subdirectories server-side, flags git repos; defaults to home directory |
| GET | `/api/repos` | — | list connected repos |
| POST | `/api/repos` | `{ repoPath, name? }` | validates path exists and has `.git`; captures real `defaultBranch` |
| DELETE | `/api/repos/:id` | — | removes from the dashboard's list only |
| GET | `/api/tasks` | — | list projects (log truncated to last 20 lines) |
| GET | `/api/tasks/:id` | — | full project detail, including complete log |
| POST | `/api/tasks` | `{ repoId, problemStatement }` | creates and immediately starts the project |
| POST | `/api/tasks/:id/answer` | `{ answer }` | resolves a pending Business Analyst clarification |
| POST | `/api/tasks/:id/approve` | `{ approved, feedback? }` | resolves a pending plan approval; feedback triggers a revision round |
| POST | `/api/tasks/:id/pr` | — | manual fallback — `runTask` already calls this automatically on Done |
| POST | `/api/tasks/:id/merge` | — | manual fallback — `runTask` already calls this automatically right after |
| GET | `/api/tasks/:id/report` | — | structured report JSON |
| GET | `/api/tasks/:id/report.pdf` | — | generates and streams a real PDF via `pdfkit` |
| GET | `/api/models` | — | live OpenRouter model catalog, flags `:free` vs. paid |
| GET | `/api/agent-config` | — | current per-agent model assignments |
| POST | `/api/agent-config` | `{ agent, model }` | update one agent's model |
| GET | `/events` | — | Server-Sent Events: `task-created`, `task-updated`, `log` |

## Models

Default model for all 6 agents (independently overridable via Settings):
`openrouter/meta/muse-ember-1.1:free`, with automatic fallback to
`openrouter/recursive/flint-v1.1:free` on rate-limit.

(Previously `particle-ai/particle-1:free` as primary — pulled from
OpenRouter's free tier entirely on 2026-12-10, confirmed live against their
API, not just a rate limit. Swapped to the model that had already proven
reliable across many real runs.) OpenRouter's free-model catalog changes
often — the Settings page always reflects the live catalog, not a hardcoded
list.

## Verified vs. not yet exercised

Confirmed working end-to-end through real execution — not just code review:
- Full 6-phase pipeline on a real project, including a genuine Business
  Analyst clarifying question and a plan **rejection + revision** round
  where the revised plan was confirmed to actually incorporate the feedback
  (visible in real git history: `plan (round 1)`, `plan (round 2)` commits)
- Automatic Push → PR → Merge against a real GitHub repo
  (`chetan-coditas/ai-software-factory_cg`), independently verified via
  `gh pr view` (`state: MERGED`), with the `chetan-allhealth` identity
  confirmed untouched throughout
- The server-restart resumability fix, against a real project that was
  genuinely stuck (not synthetic) after a restart
- The `SF_PLAN_<slug>.md`-per-project fix for the merge-conflict bug it was
  built to prevent, confirmed via a clean automatic merge on the next run
- PDF report generation, including catching and fixing a real glyph
  rendering bug (`→` rendered as mojibake under PDFKit's default font)
- Node and Python test-detection paths; the `/api/browse` folder picker
  against real directories

Implemented but **not yet exercised for real**:
- Swift, Go, and Ruby test-detection paths
- The Business Analyst's clarification-round cap and the Architect's
  revision-round cap actually being hit (every real run so far resolved
  well before the cap)
- The Settings page's paid-model warning banner, visually (the underlying
  `free` flag from `/api/models` is confirmed correct; the UI behavior
  hasn't been clicked through in a real browser by the agent building it —
  only verified by the end user)
