# INSTRUCTION.md — how to run this factory

A stranger should be able to follow these steps and get a working feature out of it.

---

## 1. Prerequisites

```bash
node -v      # 22 or later
pnpm -v      # 10, if the target repo is a pnpm workspace
docker -v    # if the target repo needs a database
gh auth status
```

- **[OpenCode](https://opencode.ai)** must be installed — this is what runs the agents.
- **[GitHub CLI](https://cli.github.com)**, authenticated. Needed to clone a private repo, open a pull request, merge it, and read issues.

## 2. Install

```bash
git clone <this repo> && cd ai-software-factory/dashboard && npm install
```

## 3. Point it at a model

Any OpenAI-compatible endpoint works. Put three lines in `.env` at the repo root:

```bash
MODEL_BASE_URL=https://your-endpoint/v1
MODEL_API_KEY=your-key
MODEL_NAME=qwen3-coder
```

On boot the factory registers that endpoint with OpenCode and points every agent at it. Your previous OpenCode config is copied to `opencode.jsonc.before-factory` first.

Confirm from the startup line:

```
Model provider: factory/qwen3-coder via https://your-endpoint/v1
```

To switch endpoints mid-event, change those three lines and restart. Nothing else.

## 4. Start it

```bash
cd dashboard && npm start
```

Open <http://localhost:4747>.

---

## Starting a job

1. **Connect the repo.** Paste an absolute path, use **Browse...**, or paste a clone URL. Private repos work through your `gh` login.
2. **Paste the problem statement** into the box, or upload a `.md` file.
3. **Press Start.** That is the last thing a person needs to do.

The factory immediately cuts a branch (`sf/<slug>`) from the repo's default branch and begins. New projects are **Hands-Off**: no approval gates, plans auto-approve, and anything ambiguous is decided and written down rather than blocking on a question.

## Following the job

**The board** shows one card per job, moving across phase columns:

```
Business Analyst → Architect → Development → Testing →
Browser Check → Code Review → Documentation → Done
```

**Click a card** for that job's live view: the agent's output as it streams, the requirements document, the plan, every decision with its reasoning, test output, and the review verdict.

**Each phase in plain terms:**

| Phase | What it does |
|---|---|
| Business Analyst | Writes requirements, acceptance criteria and an explicit edge-case list |
| Architect | Writes a technical plan to `SF_PLAN_<slug>.md`, saying where each edge case is handled |
| Development | Implements it, and writes the tests in the same pass |
| Testing | Runs tests, then types, then build. Fixes and retries up to twice |
| Browser Check | Starts the real app (and its database), writes a Playwright test and clicks through the feature in Chromium, keeping screenshots |
| Code Review | A second agent reviews the diff before anything is pushed |
| Documentation | Summarises what was built |

Then: commit → push → pull request → merge to the default branch.

## While it runs

- **It asks questions.** If it needs something, the card shows the question and an answer box. In Hands-Off mode it decides instead and records the assumption.
- **Change requests.** Type a new requirement into the box on the job page. The existing work is kept and the pipeline re-enters at Development on the same branch.
- **New GitHub issues are picked up automatically.** Any issue opened in the repo *after* the job starts is folded in the same way, within a minute. Issues that already existed are left alone.
- **Finish now** stops it where it stands, commits what exists, and still pushes and opens the PR.

## What you get

| | |
|---|---|
| `sf/<slug>` branch | One commit per phase, authored by the factory, merged to the default branch |
| `FACTORY.md` | How the factory works, how it checked its own work, what it decided and why, where it got stuck |
| `factory-logs/` | Every agent call: the exact prompt it was given and everything it replied |
| `factory-logs/screenshots/` | What the browser actually saw at each step |
| `e2e/factory.spec.ts` | The browser test it wrote for this feature |
| `factory-logs/run-log.md` | The whole run in one file |
| `SF_PLAN_<slug>.md` | The Architect's plan |
| Report | 16 sections in the app, or **Download PDF** |

Nothing in the run requires a person to write code, edit a file, or commit. The git history shows the factory as the author of every commit.

## Reporting to a live screen

If you are running this at an event with a status screen, add:

```bash
FACTORY_FLOOR_SERVER=<host>
FACTORY_TOKEN=<your token>
```

It then sends its stage list at startup, a heartbeat every 60 seconds with what it is doing right now, a message whenever a person steps in, and a final `done`. Leave them unset and reporting is off; the factory runs identically. A reporting failure can never interrupt a run.

## If something goes wrong

| Symptom | Cause |
|---|---|
| Every run dies in the first phase | No working model. Check the boot line, then `opencode run -m <your model> "say ok"` |
| `reporting off` but the token is set | It must be in `.env` at the repo root, and the server restarted since |
| Nothing was tested | The repo had no test command and one could not be set up. Said plainly rather than implied as a pass |
| Browser check skipped | The repo has no dev/start script, or Playwright is not a dependency. It will not install a browser stack mid-run — add `@playwright/test` to the repo first |
| The app never came up | Set `APP_URL` if it does not listen on 5173/3000/4173/8080/4000. Its output is in the job log |
| PR step failed | `gh auth status`. The branch and commits are intact; retry from the job page |

Full configuration reference: [README.md](README.md).
