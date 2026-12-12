# Software Factory — Teen Tigada

A local dashboard that turns a plain-English problem statement into a reviewed,
tested, merged pull request. You connect a git repo, describe what you want, and
six AI agents do the rest on a branch of their own.

```
Business Analyst → Architect → Development → Testing → Code Review → Documentation
                                      ↓
                        branch → commits → PR → merge
```

Every run is autonomous by default. You watch it on a live board; you don't have
to touch it.

---

## What each agent does

| Agent | Produces |
|---|---|
| **Business Analyst** | Requirements doc: restated problem, numbered acceptance criteria, an explicit edge-case and failure-mode list, and any assumptions it had to make. Asks at most one clarifying question at a time, max 3 rounds. |
| **Architect** | A technical plan written to `SF_PLAN_<slug>.md`, including where each edge case is handled. Max 3 revision rounds. |
| **Development** | The implementation **and its tests**, in one pass. |
| **Testing** | Runs the suite. Fills coverage gaps only if Development didn't write tests. Sets up a test runner if the repo has none. Up to 2 fix attempts on failure. |
| **Code Review** | Reviews the diff and must name the line handling each edge case, or flag it. 1 fix round. |
| **Documentation** | Summarises what was built and why. |

**A run never halts.** If tests are still red at the end, the run finishes anyway
and the failure is flagged on the PR title, the PR body, the report and the live
status. A halted run delivers nothing; a finished one with honest red tests is
reviewable.

---

## Requirements

- **Node 22.5+** — the token-usage reader needs `node:sqlite`. It runs on older Node; usage reporting just stays empty.
- **[OpenCode](https://opencode.ai)** — the CLI that actually runs the agents
- **[GitHub CLI](https://cli.github.com)**, authenticated (`gh auth login`) — for push, PR and merge
- A model: a Therix AI key, an OpenRouter key, or both

## Setup

**1. Install**

```bash
cd dashboard && npm install
```

**2. Register the model provider with OpenCode**

Add this to `~/.config/opencode/opencode.jsonc`. The singular `provider` key with
`npm`/`options` is the form that works — a `providers`/`package`/`settings` block
also validates against the schema but never resolves.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "therixai": {
      "name": "Therix AI",
      "npm": "@ai-sdk/openai-compatible",
      "env": ["THERIXAI_API_KEY"],
      "options": {
        "baseURL": "https://tokens.therixai.com/v1",
        "apiKey": "{env:THERIXAI_API_KEY}"
      },
      "models": { "qwen3-coder-next": { "name": "Qwen3 Coder Next" } }
    }
  }
}
```

Check it registered:

```bash
opencode models | grep therixai
```

**3. Add your keys**

```bash
cp .env.example .env
```

Fill in `THERIXAI_API_KEY` and/or `OPENROUTER_API_KEY`. `.env` is gitignored.

**4. Run**

```bash
cd dashboard && npm start
```

Open <http://localhost:4747>.

> The server reads `.env` once at boot. After any change to it, restart — the
> startup line tells you what it picked up.

---

## Using it

**Connect a repo** — paste an absolute path, use **Browse...**, or clone from a
URL. The dashboard records the repo's real default branch from `origin/HEAD`,
never whatever happens to be checked out.

**Describe the work** — plain English, or upload a `.md` requirements file. The
run starts immediately on a fresh `sf/<slug>` branch cut from the default branch.

**Watch the board** — each project is a card that moves across phase columns.
Click one for the live agent log, the plan, decisions and test output.

**Hands-Off vs Interactive** — new projects are Hands-Off: no gates, plans
auto-approve, assumptions get recorded instead of blocking on a question. Untick
the box at submit time to approve the plan and answer questions yourself.

**Change requests** — the box on the project page takes a mid-run amendment. The
existing work is kept; the pipeline re-enters at Development on the same branch.
It's recorded with the stage it arrived in, and appears in the report and the PR.

**Finish now** — stops where it stands, commits whatever exists, and still pushes
and opens the PR. Meant for a deadline.

**Settings** — pick a different model per agent. Free models are the default and
a paid one warns before saving.

---

## What a run leaves behind

| | |
|---|---|
| `sf/<slug>` branch | One commit per phase, pushed |
| Pull request | Opened and merged automatically, titled `[TESTS FAILING]` when red |
| `FACTORY-RUN-LOG.md` | **Committed into the repo** — the full run: problem statement, change requests, phases, decisions, assumptions, test output and the raw agent log |
| `SF_PLAN_<slug>.md` | The Architect's plan |
| Report | 16 sections in-app, or **Download PDF** |

---

## Configuration

All optional except the keys. Set in `.env`.

| Variable | Default | What it does |
|---|---|---|
| `THERIXAI_API_KEY` | — | Key for the default agent model (`therixai/qwen3-coder-next`) |
| `OPENROUTER_API_KEY` | — | Key for OpenRouter models, including the rate-limit fallback |
| `OPENCODE_BIN_DIR` | `~/.opencode/bin` | Where the `opencode` binary lives |
| `SF_DASHBOARD_PORT` | `4747` | Port to serve on |
| `SF_CLONE_DIR` | `~/Documents/AIPractice` | Where **Clone & Connect** puts repos |
| `OPENCODE_TIMEOUT_MINUTES` | `30` | Ceiling on **one** agent call, not the whole run |
| `AUTONOMOUS` | `true` | `false` makes Interactive the default for new projects |
| `HUMAN_GATE_TIMEOUT_MS` | `900000` | How long an interactive run waits at a gate before proceeding on its own |
| `GITHUB_PAT_OVERRIDE` | — | Push as a different GitHub account than `gh auth status` shows |
| `CLONE_IDLE_TIMEOUT_MS` | `120000` | Abort a clone that stops producing output |
| `CLONE_MAX_MS` | `3600000` | Hard ceiling on a clone |

If a model hits its rate limit mid-phase the factory swaps to
`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` and resumes the same phase.

---

## Factory Floor reporting

For an event with a live organisers' screen. Set both and restart:

```bash
FACTORY_FLOOR_SERVER=<host or IP>   # → http://<host>:8787/v1/events
FACTORY_TOKEN=<your team token>
```

Use `FACTORY_FLOOR_URL` instead if you're given a full URL.

It then sends the stage list at startup, a `stage_change` on every transition, a
heartbeat a minute carrying the newest line of agent output plus progress, tests
and token usage, a `human_intervention` whenever a person steps in, and a final
`done`.

Leave either blank and reporting is off — the factory runs identically. It is
capped at 24 messages a minute with a 5-second timeout, and **a reporting failure
can never break a run**: if the server disappears mid-run the factory carries on
and logs one line.

Confirm which mode you're in from the startup line:

```
[factory-floor] reporting to http://.../v1/events every 60s
[factory-floor] reporting off (no FACTORY_FLOOR_URL/FACTORY_FLOOR_SERVER)
```

---

## Troubleshooting

**Every run dies in the first phase** — no working model. Check the boot warning,
then `opencode run -m therixai/qwen3-coder-next "say ok"`. `invalid or missing
team token` means the key is wrong; this one does *not* trigger the fallback.

**`Rate limit exceeded: free-models-per-day`** — OpenRouter's free tier is 50
requests/day and resets at 00:00 UTC.

**Reporting says "off" but the token is set** — the value didn't reach the
process. It must be in `.env` at the repo root (not `dashboard/.env`), and the
server must have been restarted since.

**PR step fails** — `gh auth status`. The run still reaches Done; the branch and
commits are intact and Push/Merge can be retried from the project page.

**No tests ran** — the repo had no test command and the agent couldn't set one up.
The report and the run log both say so rather than implying a green run.
