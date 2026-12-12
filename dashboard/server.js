const express = require('express');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const os = require('os');
const PDFDocument = require('pdfkit');

const ROOT = __dirname;
const WORKSPACE_ROOT = path.join(ROOT, '..');
const DATA_DIR = path.join(ROOT, 'data');
const REPOS_FILE = path.join(DATA_DIR, 'repos.json');
const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');
const AGENTS_FILE = path.join(DATA_DIR, 'agent-models.json');
const ENV_FILE = path.join(WORKSPACE_ROOT, '.env');

// ---------- env ----------
// Loaded here, immediately after ENV_FILE is known and before anything else
// reads process.env — FactoryFloor's constructor (below) and the clone
// timeouts both read env synchronously at module-load time, so loading late
// would freeze them with whatever the shell happened to already have set,
// never what .env says.
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadEnvFile(ENV_FILE);

// Default model as of 2026-12-12: the buildathon's own dedicated endpoint
// (qwen3-coder-next via tokens.therixai.com), registered as a custom
// "therixai" provider in opencode's global config
// (~/.config/opencode/opencode.jsonc) with THERIXAI_API_KEY supplying the
// team token. Shared across all teams on two GPUs for the event window
// only — not a general-purpose default outside the buildathon.
// Fallback stays on the previous OpenRouter default: if the shared
// buildathon GPUs are briefly down, a rate-limited/busy response swaps the
// phase to a working OpenRouter free model rather than stalling the run.
// (OpenRouter's free catalog churns constantly; re-check
// https://openrouter.ai/models?max_price=0 if the fallback itself starts
// failing. Per-agent overrides can also be set from the dashboard's
// Settings page.)
const DEFAULT_AGENT_MODEL = 'therixai/qwen3-coder-next';
const FALLBACK_MODEL = 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free';
const RATE_LIMIT_PATTERNS = [
  /rate-?limited/i,
  /rate limit exceeded/i,
  /free-models-per-day/i,
  /no endpoints found that support tool use/i,
  /unavailable for free/i,
];
const MAX_TEST_RETRIES = 2;
const MAX_REVIEW_RETRIES = 1;
const MAX_CLARIFICATION_ROUNDS = 3;
const MAX_PLAN_REVISIONS = 3;
// The ceiling on ONE agent call, not on a whole run: each phase gets its own.
// Five minutes killed a Development phase with 8 of its 11 steps done, because
// that phase writes a whole feature in a single call. Thirty is a ceiling
// nothing reaches unless it genuinely needs to — lower it with
// OPENCODE_TIMEOUT_MINUTES if an agent is wedged and you want it to fail fast.
const OPENCODE_TIMEOUT_MS = (Number(process.env.OPENCODE_TIMEOUT_MINUTES) || 30) * 60 * 1000;
const TEST_TIMEOUT_MS = 2 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const GH_TIMEOUT_MS = 60 * 1000;
// A clone is killed for going QUIET, never for taking a while. The first
// version capped total wall-clock at five minutes, which killed a healthy
// 0.6 GB clone mid-download and then deleted everything it had fetched.
// Size is not a fault; silence is.
const CLONE_IDLE_TIMEOUT_MS = Number(process.env.CLONE_IDLE_TIMEOUT_MS || 2 * 60 * 1000);
const CLONE_MAX_MS = Number(process.env.CLONE_MAX_MS || 60 * 60 * 1000);

// A clone URL may carry a token (https://user:token@host/...). It reaches
// the log, the error message and the stored repo record, so strip the
// credential at every exit rather than trusting each caller to remember.
function redactSecrets(text) {
  return String(text == null ? '' : text)
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/(ghp_|gho_|github_pat_)[A-Za-z0-9_]+/g, '$1***')
    .replace(/(sk-or-v1-)[A-Za-z0-9]+/g, '$1***');
}
const MAX_LOG_LINES = 500;

const AGENT_KEYS = ['businessAnalyst', 'architect', 'development', 'testing', 'codeReview', 'documentation'];
const AGENT_LABELS = {
  businessAnalyst: 'Business Analyst',
  architect: 'Architect',
  development: 'Development',
  testing: 'Testing',
  codeReview: 'Code Review',
  documentation: 'Documentation',
};

// ---------- Factory Floor reporting ----------
//
// Tells the organisers' big screen where this factory is. Every call below is
// fire-and-forget: the reporter swallows its own errors, so nothing in the
// pipeline has to guard these, and a dead reporting server cannot stop a run.

const { FactoryFloor } = require('./factory-floor');
const { createUsageReader, parseTestCounts } = require('./usage');

const FACTORY_START = Date.now();
const floor = new FactoryFloor({ statePath: path.join(DATA_DIR, 'factory-floor.json') });
// Usage is counted from this process's start, so a restart mid-event does not
// re-report yesterday's tokens.
floor.setUsageSource(createUsageReader({ since: FACTORY_START }));

// Before every heartbeat, look at whatever is actually running. With nothing
// running the last picture stands — which matters after a "done", because
// reporting "working" again would clear our finish time.
const LIVE_STAGES = ['queued', 'businessAnalysis', 'awaiting_clarification', 'architecture',
  'awaiting_approval', 'development', 'testing', 'codeReview', 'documentation'];
floor.setSnapshotSource(() => {
  const live = tasks
    .filter((t) => LIVE_STAGES.includes(t.stage))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  if (live) syncFloor(live, false);
  else floor.update({ agents_active: runningAgents.size });
});

// Our stage names are the six agents. The server rejects a stage that is not in
// the list it was given, so these two must stay in step.
const REPORT_STAGES = AGENT_KEYS.map((k) => AGENT_LABELS[k]);

// A pipeline stage is where the work is; a gate is the same place, waiting.
const STAGE_TO_AGENT = {
  queued: 'businessAnalyst',
  businessAnalysis: 'businessAnalyst',
  awaiting_clarification: 'businessAnalyst',
  architecture: 'architect',
  awaiting_approval: 'architect',
  development: 'development',
  testing: 'testing',
  codeReview: 'codeReview',
  documentation: 'documentation',
  done: 'documentation',
};
const WAITING_STAGES = ['awaiting_clarification', 'awaiting_approval'];

function reportStatusFor(task) {
  if (!task) return 'working';
  if (task.stage === 'done') return 'done';
  if (task.stage === 'error' || task.stage === 'blocked') return 'blocked';
  if (WAITING_STAGES.includes(task.stage)) return 'waiting_on_human';
  return 'working';
}

function reportNowFor(task) {
  if (!task) return '';
  const agentKey = STAGE_TO_AGENT[task.stage];
  const phase = agentKey && (task.phases || []).find((ph) => ph.key === agentKey || ph.name === agentKey);
  const label = AGENT_LABELS[agentKey] || task.stage;
  if (task.stage === 'awaiting_clarification') return `Waiting on an answer — ${task.slug || ''}`.trim();
  if (task.stage === 'awaiting_approval') return `Waiting on plan approval — ${task.slug || ''}`.trim();
  if (task.stage === 'done') return `Finished ${task.slug || ''}`.trim();
  if (task.stage === 'error' || task.stage === 'blocked') {
    return `Stopped in ${label}: ${task.blockedReason || task.error || 'see the log'}`;
  }
  const live = liveLogLine(task.id);
  if (live) return `${label}: ${live}`;
  if (phase && phase.output) return `${label}: ${phase.output}`;
  return `${label} on ${task.slug || task.id || 'a project'}`;
}

function reportProgressFor(task) {
  const phases = (task && task.phases) || [];
  if (!phases.length) return null;
  const done = phases.filter((ph) => ph.status === 'complete').length;
  return { done, total: phases.length };
}

function reportLinksFor(task) {
  const links = {};
  if (task && task.prUrl) links.repo = task.prUrl;
  return links;
}

// Pushes the current picture into the reporter. `announce` sends it straight
// away (a stage or status change); otherwise it just updates what the next
// heartbeat will say.
function syncFloor(task, announce) {
  try {
    if (!task) return;
    const agentKey = STAGE_TO_AGENT[task.stage];
    const fields = {
      status: reportStatusFor(task),
      now: reportNowFor(task),
      agents_active: runningAgents.size,
      links: reportLinksFor(task),
    };
    if (agentKey) fields.stage = AGENT_LABELS[agentKey];
    const progress = reportProgressFor(task);
    if (progress) fields.progress = progress;
    if (task.testResult && !task.testResult.skipped) {
      const counts = parseTestCounts(task.testResult.output);
      if (counts) fields.tests = counts;
      else if (Number.isFinite(task.testResult.code)) {
        // No parseable counts, but an exit code still says pass or fail.
        fields.tests = task.testResult.code === 0 ? { passed: 1, failed: 0 } : { passed: 0, failed: 1 };
      }
    }
    floor.update(fields);
    if (announce) floor.heartbeat({ type: 'stage_change' });
  } catch (e) { /* reporting must never break the pipeline */ }
}

// Declared after loadEnvFile (moved up top, near ENV_FILE) so OPENCODE_BIN_DIR can be set in .env.
const OPENCODE_BIN_DIR = process.env.OPENCODE_BIN_DIR || path.join(os.homedir(), '.opencode', 'bin');

// AUTONOMOUS mode removes every human gate: the Business Analyst commits to
// documented assumptions instead of asking, and the Architect's plan is
// auto-approved. Required for an unattended run — with the gates in place a
// hands-off pipeline stops at the Architect and never resumes.
// Default ON; set AUTONOMOUS=false in .env for the supervised behaviour.
const AUTONOMOUS = String(process.env.AUTONOMOUS ?? 'true').toLowerCase() !== 'false';

// Hands-off is the project's own setting, chosen when it was started, and
// nothing else overrides it. AUTONOMOUS only decides how the checkbox
// starts out for a NEW project — it must not force an existing one, or
// unticking the box would do nothing and the choice would be a lie.
// Asked in one place so the Business Analyst and the Architect can never
// disagree about it mid-run.
function isHandsOff(task) {
  return !!(task && task.handsOff);
}
// Even when supervised, a gate must not wait forever: an unanswered prompt
// used to hang the task for the life of the process.
const HUMAN_GATE_TIMEOUT_MS = Number(process.env.HUMAN_GATE_TIMEOUT_MS || 15 * 60 * 1000);

console.log(
  AUTONOMOUS
    ? 'New projects default to Hands-Off (no gates; plans auto-approve). Untick the box to run one interactively.'
    : `New projects default to Interactive — human gates active, each timing out after ${Math.round(HUMAN_GATE_TIMEOUT_MS / 60000)} min.`
);

if (!process.env.THERIXAI_API_KEY) {
  console.warn('WARNING: THERIXAI_API_KEY not set (checked env and ' + ENV_FILE + '). The default model (therixai/qwen3-coder-next) calls will fail.');
}
if (!process.env.OPENROUTER_API_KEY) {
  console.warn('WARNING: OPENROUTER_API_KEY not set (checked env and ' + ENV_FILE + '). The fallback model will fail too if the default one is ever rate-limited.');
}

// ---------- persistence ----------

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

let repos = loadJson(REPOS_FILE, []);
let tasks = loadJson(TASKS_FILE, []);
// Merge with defaults so adding a new agent key later doesn't break an
// existing saved config file missing that key.
let agentModels = Object.assign(
  Object.fromEntries(AGENT_KEYS.map((k) => [k, DEFAULT_AGENT_MODEL])),
  loadJson(AGENTS_FILE, {})
);

function saveRepos() { saveJson(REPOS_FILE, repos); }
function saveTasks() { saveJson(TASKS_FILE, tasks); }
function saveAgentModels() { saveJson(AGENTS_FILE, agentModels); }

// ---------- SSE ----------

const sseClients = new Set();

function broadcast(event, data) {
  const payload = `data: ${JSON.stringify({ event, data })}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}

function serializeTask(task, { includeLog } = {}) {
  const out = { ...task };
  if (!includeLog) {
    out.log = task.log.slice(-20);
    out.logTruncated = task.log.length > 20;
  }
  return out;
}

function broadcastTask(task) {
  broadcast('task-updated', serializeTask(task));
}

function setStage(task, stage) {
  task.stage = stage;
  task.updatedAt = Date.now();
  saveTasks();
  broadcastTask(task);
  // "Send an extra message straight away when your stage or status changes."
  syncFloor(task, true);
}

// Real progress, not an animation.
//
// opencode prints its plan as a todo block and REPRINTS it every time an
// item changes state:
//
//   # Todos
//   [\u2713] Define shared types
//   [\u2022] Implement GitExecutor      <- in progress
//   [ ] Add unit tests
//
// So the last block in a phase's output is that phase's current state, and
// counting it gives a percentage that means something. A spinner only ever
// says "not dead yet"; this says how far in it is, which is the difference
// between waiting and knowing whether to hit Finish now.
function parseTodoProgress(text) {
  const start = text.lastIndexOf('Todos');
  if (start === -1) return null;

  let done = 0;
  let total = 0;
  for (const raw of text.slice(start).split('\n').slice(1)) {
    // Strip ANSI colour before looking for the marker.
    const line = raw.replace(/\u001b\[[0-9;]*m/g, '').trim();
    const m = line.match(/^\[(.)\]\s*(.*)$/);
    if (!m) {
      if (total) break;   // block ended
      continue;           // blank lines between heading and first item
    }
    total += 1;
    if (m[1] === '\u2713' || m[1].toLowerCase() === 'x') done += 1;
  }
  return total ? { done, total } : null;
}

function updateTodoProgress(task, stage) {
  const phase = getPhase(task, stage);
  if (!phase) return false;
  const text = task.log.filter((l) => l.stage === stage).map((l) => l.text).join('');
  const parsed = parseTodoProgress(text);
  if (!parsed) return false;
  if (phase.todoDone === parsed.done && phase.todoTotal === parsed.total) return false;
  phase.todoDone = parsed.done;
  phase.todoTotal = parsed.total;
  return true;
}

// The organisers' screen only ever sees the one-line `now` field. Before
// this it held the phase's closing summary, which is empty until the phase
// ENDS — so a long phase sat frozen on "Development on <slug>" for minutes.
// The newest real line of agent output goes there instead. Kept in memory,
// not on the task: it changes constantly and does not belong in tasks.json.
const lastLogLine = new Map();

function liveLogLine(taskId) {
  return lastLogLine.get(taskId) || '';
}

function rememberLogLine(task, text) {
  const lines = String(text)
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    // Box-drawing rules and spinner frames say nothing to a reader.
    .filter((l) => l.length > 2 && !/^[\s\-=_*#.|+>\u2500-\u257f]+$/.test(l));
  if (!lines.length) return;
  const line = lines[lines.length - 1];
  lastLogLine.set(task.id, line.length > 140 ? line.slice(0, 137) + '...' : line);
}

function appendLog(task, stage, text) {
  if (!text) return;
  const entry = { ts: Date.now(), stage, text: String(text) };
  rememberLogLine(task, entry.text);
  task.log.push(entry);
  if (task.log.length > MAX_LOG_LINES) task.log = task.log.slice(-MAX_LOG_LINES);
  saveTasks();
  broadcast('log', { taskId: task.id, stage, text: entry.text, ts: entry.ts });

  // Only re-parse when the chunk could have changed the plan, so ordinary
  // output does not pay for this on every line.
  if (entry.text.includes('Todos') || entry.text.includes('[\u2713]') || entry.text.includes('[\u2022]')) {
    if (updateTodoProgress(task, stage)) broadcastTask(task);
  }
}

// Audit trail: WHY something happened, distinct from appendLog's raw output
// (WHAT happened). Kept separate and short — this is meant to be read at a
// glance, not scrolled through like the log.
function recordDecision(task, stage, decision, rationale) {
  task.decisionLog = task.decisionLog || [];
  task.decisionLog.push({ ts: Date.now(), stage, decision, rationale: rationale || '' });
  saveTasks();
  broadcastTask(task);
}

// An assumption is a decision the factory made WITHOUT being asked, because
// nobody was there to answer. Kept as its own list, not buried in the log:
// an unattended run is only trustworthy if every unprompted call it made is
// visible afterwards.
function recordAssumption(task, stage, assumption, rationale) {
  task.assumptions = task.assumptions || [];
  task.assumptions.push({ ts: Date.now(), stage, assumption, rationale: rationale || '' });
  recordDecision(task, stage, `Assumption: ${assumption}`, rationale);
}

// What every agent should actually build: the original statement plus any
// change requests that have landed since. Change requests are kept as their
// own records rather than concatenated into problemStatement, so the report
// can show WHEN each one arrived and which phase absorbed it — but the
// agents always see one combined brief.
function effectiveBrief(task) {
  const crs = task.changeRequests || [];
  if (!crs.length) return task.problemStatement;
  const amendments = crs
    .map((cr, i) => `CHANGE REQUEST ${i + 1} (received after work had already started):\n${cr.text}`)
    .join('\n\n');
  return `${task.problemStatement}\n\n--- AMENDMENTS ---\n\nThese arrived mid-build. The existing implementation stays; apply these changes on top of it. Do not restart from scratch.\n\n${amendments}`;
}

// ---------- phase tracking ----------

function initPhases(task) {
  task.phases = AGENT_KEYS.map((key) => ({
    name: key,
    agent: AGENT_LABELS[key],
    model: agentModels[key] || DEFAULT_AGENT_MODEL,
    status: 'pending',
    startedAt: null,
    completedAt: null,
    output: null,
  }));
}

function getPhase(task, name) {
  return (task.phases || []).find((p) => p.name === name);
}

function setPhase(task, name, status) {
  const phase = getPhase(task, name);
  if (!phase) return;
  phase.status = status;
  if (status === 'active' && !phase.startedAt) phase.startedAt = Date.now();
  if (status === 'complete' || status === 'blocked' || status === 'skipped') phase.completedAt = Date.now();
  saveTasks();
  broadcastTask(task);
}

function setPhaseOutput(task, name, output) {
  const phase = getPhase(task, name);
  if (!phase) return;
  phase.output = output;
  saveTasks();
}

// ---------- pause / resume (clarification + plan approval) ----------

const pendingResolvers = new Map();

function waitForResume(taskId, onTimeout) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingResolvers.get(taskId) !== wrapped) return;
      pendingResolvers.delete(taskId);
      resolve(typeof onTimeout === 'function' ? onTimeout() : onTimeout);
    }, HUMAN_GATE_TIMEOUT_MS);
    const wrapped = (payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    pendingResolvers.set(taskId, wrapped);
  });
}

function resumeTask(taskId, payload) {
  const resolve = pendingResolvers.get(taskId);
  if (!resolve) return false;
  pendingResolvers.delete(taskId);
  resolve(payload);
  return true;
}

// ---------- git helpers ----------

function git(repoPath, args) {
  return execSync(`git ${args}`, { cwd: repoPath, encoding: 'utf8' });
}

function isGitRepo(repoPath) {
  return fs.existsSync(path.join(repoPath, '.git'));
}

// Determine the repo's REAL default branch — never just "whatever happens
// to be checked out right now". That used to be the fallback, and it broke
// for real: if a connected repo is reconnected while sitting on a leftover
// task branch from a prior run, the wrong branch got permanently stored as
// defaultBranch, and every future task on that repo branched from a
// dead-end branch instead of main.
function detectDefaultBranch(repoPath) {
  try {
    const ref = git(repoPath, 'symbolic-ref refs/remotes/origin/HEAD').trim();
    return ref.split('/').pop();
  } catch (e) {
    // Not cached locally — ask the remote directly.
  }
  try {
    const out = git(repoPath, 'ls-remote --symref origin HEAD');
    const match = /ref: refs\/heads\/(\S+)\s+HEAD/.exec(out);
    if (match) return match[1];
  } catch (e) {
    // No remote at all (or unreachable) — fall through.
  }
  return git(repoPath, 'rev-parse --abbrev-ref HEAD').trim();
}

function slugify(text) {
  return (text || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 40) || 'task';
}

// A project must start from a clean tree, or it commits work that is not
// its own.
//
// This is not hypothetical: a run killed by the phase timeout leaves the
// files it had written sitting untracked. Untracked files survive a
// checkout, so they follow the NEXT project onto its branch, and
// commitIfChanges (`git add -A`) sweeps them into that project's commit.
// With automatic merge on Done, they go straight to the default branch.
// That is how 975 lines of an abandoned run reached main as PR #1.
//
// Stashed rather than deleted. `git clean -fd` would be simpler and would
// also destroy, irrecoverably, any uncommitted work of the user's own that
// happened to be in the repo. A stash can be recovered with `git stash
// list` / `git stash pop`; the log says so, with the stash's name.
function setAsideLeftovers(repoPath, task) {
  let status = '';
  try {
    status = git(repoPath, 'status --porcelain').trim();
  } catch (e) {
    return false;
  }
  if (!status) return false;

  const label = `sf-leftovers-${Date.now()}`;
  const fileCount = status.split('\n').length;
  try {
    git(repoPath, `stash push --include-untracked -m "${label}"`);
  } catch (e) {
    // Better to say so loudly than to build on a dirty tree in silence.
    appendLog(task, 'businessAnalysis',
      `[factory] WARNING: the repo had ${fileCount} uncommitted file(s) and they could not be stashed (${String((e && e.message) || e)}). This project may commit work that is not its own.\n`);
    return false;
  }

  appendLog(task, 'businessAnalysis',
    `[factory] Found ${fileCount} uncommitted file(s) left in the repo and stashed them as "${label}" before starting, so this project commits only its own work.\n` +
    `[factory] Recover them with: git stash list | grep ${label}\n`);
  return true;
}

function createTaskBranch(repoPath, slug) {
  let branch = `sf/${slug}`;
  try {
    git(repoPath, `checkout -b ${branch}`);
    return branch;
  } catch (e) {
    branch = `sf/${slug}-${Date.now()}`;
    git(repoPath, `checkout -b ${branch}`);
    return branch;
  }
}

function commitIfChanges(repoPath, message) {
  const status = git(repoPath, 'status --porcelain').trim();
  if (!status) return false;
  git(repoPath, 'add -A');
  const safeMessage = message.replace(/"/g, '\\"');
  git(repoPath, `commit -m "${safeMessage}"`);
  return true;
}

function diffAgainstBase(repoPath, baseBranch) {
  try {
    return git(repoPath, `diff ${baseBranch}...HEAD`);
  } catch (e) {
    return '';
  }
}

// The Development agent now writes tests alongside the implementation, so the
// separate coverage pass is often an LLM call that finds nothing to do. Look
// at what the branch actually changed and skip it when the tests are there.
function changedFiles(repoPath, baseBranch) {
  try {
    return git(repoPath, `diff --name-only ${baseBranch}...HEAD`).split('\n').map((f) => f.trim()).filter(Boolean);
  } catch (e) {
    return [];
  }
}

const TEST_FILE_PATTERNS = [
  /(^|\/)(tests?|__tests__|spec|specs)\//i,
  /\.(test|spec)\.[a-z0-9]+$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.(py|go|rb|ts|js)$/i,
  /Tests?\.(java|kt|cs|swift)$/i,
];

function testFilesChanged(repoPath, baseBranch) {
  return changedFiles(repoPath, baseBranch).filter((f) => TEST_FILE_PATTERNS.some((re) => re.test(f)));
}

// ---------- run log, committed into the repo ----------
// The dashboard keeps the log in data/tasks.json, which nobody reviewing the
// work will ever open. Writing it into the repository and committing it means
// the whole run travels with the branch and is readable straight from the PR.
const RUN_LOG_FILE = 'FACTORY-RUN-LOG.md';

function renderRunLog(task, repo) {
  const when = (ts) => (ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 19) : '--');
  const out = [];
  const h = (t) => out.push('', `## ${t}`, '');

  out.push(`# Factory run log — ${task.slug || task.id}`, '');
  out.push(`- Repository: ${repo ? repo.name : 'n/a'}`);
  out.push(`- Branch: ${task.branch || 'n/a'} (from ${task.baseBranch || 'n/a'})`);
  out.push(`- Status: ${task.stage}${task.testsFailing ? ' — TESTS FAILING' : ''}`);
  out.push(`- Run mode: ${task.handsOff ? 'Hands-Off (fully autonomous)' : 'Interactive'}`);
  out.push(`- Started: ${when(task.createdAt)}`);
  out.push(`- Last update: ${when(task.updatedAt)}`);
  if (task.prUrl) out.push(`- Pull request: ${task.prUrl}`);

  h('Problem statement');
  out.push(task.problemStatement || '(none)');

  if ((task.changeRequests || []).length) {
    h('Change requests received mid-run');
    task.changeRequests.forEach((cr, i) => {
      out.push(`**${i + 1}. Received ${when(cr.ts)}, during ${cr.receivedAtStage || 'unknown stage'}**`, '', cr.text, '');
    });
  }

  h('Phases');
  for (const ph of task.phases || []) {
    out.push(`- **${ph.agent}** — ${ph.status}${ph.model ? ` (${ph.model})` : ''}`
      + (ph.startedAt ? ` — ${when(ph.startedAt)} to ${when(ph.completedAt)}` : ''));
  }

  if ((task.decisionLog || []).length) {
    h('Decisions');
    for (const d of task.decisionLog) {
      out.push(`- \`${when(d.ts)}\` **${d.stage || '-'}** — ${d.decision}${d.rationale ? `  \n  ${d.rationale.replace(/\n/g, ' ')}` : ''}`);
    }
  }

  if ((task.assumptions || []).length) {
    h('Assumptions made without being asked');
    for (const a of task.assumptions) {
      out.push(`- **${a.stage || '-'}** — ${a.assumption}${a.rationale ? `  \n  ${a.rationale.replace(/\n/g, ' ')}` : ''}`);
    }
  }

  h('Tests');
  if (!task.testResult) out.push('Did not reach the testing phase.');
  else if (task.testResult.skipped) out.push('No test command could be set up for this repository.');
  else {
    out.push(`Command: \`${task.testResult.command}\``, `Exit code: ${task.testResult.code}`, '', '```', task.testResult.output || '', '```');
  }

  // The raw output, which is the point of the file.
  h(`Full log (last ${MAX_LOG_LINES} entries)`);
  let lastStage = null;
  out.push('```');
  for (const entry of task.log || []) {
    if (entry.stage !== lastStage) {
      out.push('', `--- ${AGENT_LABELS[entry.stage] || entry.stage} ---`);
      lastStage = entry.stage;
    }
    out.push(String(entry.text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').replace(/\n+$/, ''));
  }
  out.push('```');

  out.push('', '_Written by the Software Factory at the end of the run._', '');
  return out.join('\n');
}

// Never allowed to break a run: a missing log is an annoyance, a thrown
// exception here would cost the push and the PR.
function writeAndCommitRunLog(repo, task) {
  try {
    fs.writeFileSync(path.join(repo.path, RUN_LOG_FILE), renderRunLog(task, repo));
    const committed = commitIfChanges(repo.path, `SF: ${task.slug} - run log`);
    appendLog(task, task.stage, `[factory] Run log written to ${RUN_LOG_FILE}${committed ? ' and committed.' : ' (nothing new to commit).'}\n`);
    return true;
  } catch (e) {
    appendLog(task, task.stage, `[factory] Could not write the run log: ${String((e && e.message) || e)}\n`);
    return false;
  }
}

// ---------- push / PR / merge ----------
// Fully automatic — fires right after a project reaches Done, no human
// click. This was a later, explicit change from an original manual-gate
// design; see PLAN.md for the full reasoning. Manual endpoints remain below
// as a fallback for when the automatic attempt fails (e.g. no remote yet).

function hasRemote(repoPath) {
  try {
    return git(repoPath, 'remote').trim().length > 0;
  } catch (e) {
    return false;
  }
}

// Optional per-process credential override — lets `gh`/`git push` operate as
// a DIFFERENT GitHub account than whatever `gh auth status` shows as active
// on this machine, without ever touching that global/keyring state.
function githubTokenOverride() {
  return process.env.GITHUB_PAT_OVERRIDE || null;
}

function runGhCommand(repoPath, args, timeoutMs) {
  return new Promise((resolve) => {
    const token = githubTokenOverride();
    const env = token ? { ...buildEnv(), GH_TOKEN: token } : buildEnv();
    const child = spawn('gh', args, { cwd: repoPath, env });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs || GH_TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, stdout: out, stderr: err });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: '', stderr: String(e) });
    });
  });
}

function pushBranch(repoPath, branch) {
  return new Promise((resolve, reject) => {
    const token = githubTokenOverride();
    const args = ['push', '-u', 'origin', branch];
    if (token) {
      const basicAuth = Buffer.from(`${token}:x-oauth-basic`).toString('base64');
      args.unshift('-c', `http.extraheader=AUTHORIZATION: basic ${basicAuth}`);
    }
    const child = spawn('git', args, { cwd: repoPath, env: buildEnv() });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`git push failed: ${out.slice(-500)}`));
    });
    child.on('error', reject);
  });
}

async function createPullRequest(repoPath, branch, baseBranch, title, body) {
  // `gh pr create` has no --json flag (that's only for read commands like
  // `gh pr view`) — on success it just prints the plain PR URL to stdout.
  const result = await runGhCommand(
    repoPath,
    ['pr', 'create', '--head', branch, '--base', baseBranch, '--title', title, '--body', body],
    GH_TIMEOUT_MS
  );
  if (result.code !== 0) {
    throw new Error(`gh pr create failed: ${(result.stderr || result.stdout).slice(-500)}`);
  }
  const urlMatch = /https:\/\/github\.com\/[^\s]+\/pull\/(\d+)/.exec(result.stdout);
  if (!urlMatch) {
    throw new Error(`gh pr create succeeded but no PR URL found in output: ${result.stdout.slice(-500)}`);
  }
  return { url: urlMatch[0], number: parseInt(urlMatch[1], 10) };
}

async function mergePullRequest(repoPath, prNumber) {
  const result = await runGhCommand(repoPath, ['pr', 'merge', String(prNumber), '--merge', '--delete-branch'], GH_TIMEOUT_MS);
  if (result.code !== 0) {
    throw new Error(`gh pr merge failed: ${(result.stderr || result.stdout).slice(-500)}`);
  }
  return result.stdout;
}

async function pushAndCreatePR(repo, task) {
  if (task.prUrl) return;
  // Before the remote check, so the log is committed locally even when there
  // is nowhere to push it.
  writeAndCommitRunLog(repo, task);
  if (!hasRemote(repo.path)) {
    throw new Error('This repo has no git remote configured — nothing to push to.');
  }
  appendLog(task, task.stage, `\n[factory] Pushing ${task.branch} to origin...\n`);
  await pushBranch(repo.path, task.branch);

  const title = `${task.testsFailing ? '[TESTS FAILING] ' : ''}SF: ${task.problemStatement.slice(0, 72)}`;
  const body = [
    task.testsFailing ? `> **Tests are failing on this branch.** ${task.testFailureReason}.\n> The run finished and is reported as-is rather than halted \u2014 read the test output below before merging.\n` : null,
    `Problem statement:\n${task.problemStatement}`,
    (task.changeRequests || []).length
      ? `\nChange requests applied mid-run:\n${task.changeRequests.map((cr, i) => `${i + 1}. (during ${cr.receivedAtStage}) ${cr.text}`).join('\n')}`
      : null,
    '',
    `Review verdict: ${task.reviewResult ? task.reviewResult.verdict : 'N/A'}`,
    task.testResult && !task.testResult.skipped
      ? `Tests: \`${task.testResult.command}\` exit ${task.testResult.code}`
      : 'Tests: skipped (no test command could be set up)',
    '',
    '_Opened by the local Software Factory dashboard._',
  ].filter((line) => line !== null).join('\n');

  appendLog(task, task.stage, `[factory] Creating PR (base: ${task.baseBranch})...\n`);
  try {
    const pr = await createPullRequest(repo.path, task.branch, task.baseBranch, title, body);
    task.prUrl = pr.url;
    floor.artifact(`Pull request opened for ${task.slug || task.id}`, { repo: pr.url });
    task.prNumber = pr.number;
    task.prStatus = 'open';
    appendLog(task, task.stage, `[factory] PR opened: ${pr.url}\n`);
    saveTasks();
    broadcastTask(task);
  } catch (e) {
    const message = String((e && e.message) || e);
    appendLog(task, task.stage, `[factory] PR creation failed: ${message}\n`);
    task.prError = message;
    saveTasks();
    broadcastTask(task);
    throw e;
  }
}

// After a merge, the local base branch (e.g. main) is NOT automatically
// fast-forwarded — only the branch actually checked out would be, and we're
// still on the task branch at this point. Without this, the NEXT task
// branches off stale content, which guarantees real conflicts given every
// task's plan file lives in the repo root.
function syncLocalBranch(repoPath, branch) {
  return new Promise((resolve) => {
    const token = githubTokenOverride();
    const args = ['fetch'];
    if (token) {
      const basicAuth = Buffer.from(`${token}:x-oauth-basic`).toString('base64');
      args.push('-c', `http.extraheader=AUTHORIZATION: basic ${basicAuth}`);
    }
    args.push('origin', `${branch}:${branch}`);
    const child = spawn('git', args, { cwd: repoPath, env: buildEnv() });
    child.on('close', () => resolve());
    child.on('error', () => resolve());
  });
}

async function mergeExistingPR(repo, task) {
  if (!task.prNumber) throw new Error('No PR exists for this task yet');
  if (task.prStatus === 'merged') return;
  appendLog(task, task.stage, `\n[factory] Merging PR #${task.prNumber}...\n`);
  try {
    await mergePullRequest(repo.path, task.prNumber);
    task.prStatus = 'merged';
    appendLog(task, task.stage, `[factory] Merged.\n`);
    await syncLocalBranch(repo.path, task.baseBranch);
    saveTasks();
    broadcastTask(task);
  } catch (e) {
    const message = String((e && e.message) || e);
    appendLog(task, task.stage, `[factory] Merge failed: ${message}\n`);
    task.prError = message;
    saveTasks();
    broadcastTask(task);
    throw e;
  }
}

// ---------- test detection ----------

// One detector for both: how to install this repo's dependencies, and how to
// run its tests. They are the same decision — the ecosystem that tells you
// `npm test` is the one that tells you `npm install` has to happen first.
//
// Installing used to be missing entirely, which meant a freshly cloned repo
// (no node_modules, no vendor/) failed Testing for a reason that had nothing
// to do with the code the factory had just written.
function detectToolchain(repoPath) {
  const has = (...names) => names.some((n) => fs.existsSync(path.join(repoPath, n)));
  const hasGlob = (re) => {
    try {
      return fs.readdirSync(repoPath).some((f) => re.test(f));
    } catch (e) {
      return false;
    }
  };

  if (has('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8'));
      const testScript = pkg.scripts && pkg.scripts.test;
      if (testScript && !/no test specified/i.test(testScript)) {
        // `npm ci` needs a lockfile and wipes node_modules; `npm install`
        // copes with either. Skip entirely when modules are already present,
        // which is the common case on a repo that has been run before.
        const installed = fs.existsSync(path.join(repoPath, 'node_modules'));
        const install = installed
          ? null
          : has('package-lock.json')
            ? 'npm ci --no-audit --no-fund'
            : 'npm install --no-audit --no-fund';
        return { ecosystem: 'node', install, test: 'npm test' };
      }
    } catch (e) {
      // Unparseable package.json — fall through to the other ecosystems.
    }
  }

  if (has('Package.swift')) return { ecosystem: 'swift', install: null, test: 'swift test' };
  if (has('go.mod')) return { ecosystem: 'go', install: 'go mod download', test: 'go test ./...' };
  if (has('Gemfile')) return { ecosystem: 'ruby', install: 'bundle install', test: 'bundle exec rspec' };
  if (has('Cargo.toml')) return { ecosystem: 'rust', install: 'cargo fetch', test: 'cargo test' };

  // Maven and Gradle both resolve their own dependencies as part of the test
  // task, so neither needs a separate install step.
  if (has('pom.xml')) return { ecosystem: 'maven', install: null, test: 'mvn -B -q test' };
  if (has('build.gradle', 'build.gradle.kts')) {
    return { ecosystem: 'gradle', install: null, test: has('gradlew') ? './gradlew test' : 'gradle test' };
  }

  if (hasGlob(/\.(csproj|sln)$/)) return { ecosystem: 'dotnet', install: 'dotnet restore', test: 'dotnet test' };

  if (has('pytest.ini', 'pyproject.toml', 'setup.cfg')) {
    const install = has('requirements.txt') ? 'python3 -m pip install -r requirements.txt' : null;
    try {
      execSync('python3 -m pytest --version', { cwd: repoPath, stdio: 'ignore' });
      return { ecosystem: 'python', install, test: 'python3 -m pytest' };
    } catch (e) {
      return { ecosystem: 'python', install, test: 'python3 -m unittest discover' };
    }
  }

  if (hasGlob(/^test_.*\.py$/) || hasGlob(/_test\.py$/)) {
    const install = has('requirements.txt') ? 'python3 -m pip install -r requirements.txt' : null;
    return { ecosystem: 'python', install, test: 'python3 -m unittest discover' };
  }

  return { ecosystem: null, install: null, test: null };
}

function detectTestCommand(repoPath) {
  return detectToolchain(repoPath).test;
}


function runShellCommand(cwd, command, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-lc', command], { cwd });
    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => (output += d.toString()));
    child.stderr.on('data', (d) => (output += d.toString()));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, output });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, output: String(e) });
    });
  });
}

// ---------- opencode runner (per-agent model + automatic free-model fallback) ----------

function buildEnv() {
  return {
    ...process.env,
    PATH: `${OPENCODE_BIN_DIR}:${process.env.PATH || ''}`,
    // git runs with no terminal here. Asked for a password it would wait
    // for input that can never arrive; this makes it fail and say so.
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: process.env.GIT_ASKPASS || 'echo',
  };
}

function truncate(text, max) {
  if (!text) return text;
  return text.length > max ? text.slice(0, max) + '\n...[truncated]' : text;
}

// phaseKey selects which agent's configured model to use (from
// agentModels). Fallback swap is tracked PER PHASE on the task
// (task.phaseModelUsed[phaseKey]) — if the Testing agent's model gets
// rate-limited, only Testing's calls swap to fallback; a different phase
// with a different configured model is unaffected.
// The opencode child currently running for a task, so "finish now" can end
// it at once. Without this a stop would sit waiting for the agent's own
// timeout — up to OPENCODE_TIMEOUT_MS — which is useless to someone
// standing at a deadline.
const runningAgents = new Map();

// Thrown when a human asked the run to stop. Carried as a flag on the error
// rather than a return value so a stop unwinds from wherever it happens —
// mid-agent, mid-phase, or at a gate — to the one place that handles it.
function finishNowError(stage) {
  const e = new Error(`Finish requested during ${stage}`);
  e.finishNow = true;
  return e;
}

function runOpenCode(repoPath, prompt, task, phaseKey) {
  return new Promise((resolve, reject) => {
    const configuredModel = agentModels[phaseKey] || DEFAULT_AGENT_MODEL;
    task.phaseModelUsed = task.phaseModelUsed || {};
    const model = task.phaseModelUsed[phaseKey] || configuredModel;
    const child = spawn(path.join(OPENCODE_BIN_DIR, 'opencode'), ['run', '-m', model, '--auto', '--dir', repoPath, prompt], {
      cwd: repoPath,
      env: buildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, OPENCODE_TIMEOUT_MS);
    runningAgents.set(task.id, child);

    child.stdout.on('data', (d) => {
      const text = d.toString();
      out += text;
      appendLog(task, task.stage, text);
    });
    child.stderr.on('data', (d) => {
      const text = d.toString();
      err += text;
      appendLog(task, task.stage, text);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      runningAgents.delete(task.id);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      runningAgents.delete(task.id);

      // A non-zero exit here is us having killed it, not the agent failing.
      // Reporting that as an error would turn a deliberate stop into a
      // red Error card, which is the opposite of what was asked for.
      if (task.finishRequested) {
        reject(finishNowError(task.stage));
        return;
      }

      // A SIGKILL arrives as an ordinary non-zero exit, so without this the log
      // just stops at a round number and a timeout is indistinguishable from
      // the agent failing on its own.
      if (timedOut) {
        const mins = OPENCODE_TIMEOUT_MS / 60000;
        appendLog(task, task.stage, `\n[factory] ${AGENT_LABELS[phaseKey] || phaseKey} hit the ${mins}-minute limit and was stopped.\n`);
        reject(new Error(`opencode timed out after ${mins} minutes (raise it with OPENCODE_TIMEOUT_MINUTES)`));
        return;
      }

      const combined = out + err;
      const rateLimited = RATE_LIMIT_PATTERNS.some((p) => p.test(combined));
      if (code !== 0 && rateLimited && model === configuredModel) {
        appendLog(task, task.stage, `\n[factory] ${AGENT_LABELS[phaseKey] || phaseKey}'s model rate-limited — retrying with fallback ${FALLBACK_MODEL}\n`);
        task.phaseModelUsed[phaseKey] = FALLBACK_MODEL;
        task.modelSwaps = (task.modelSwaps || 0) + 1;
        const phase = getPhase(task, phaseKey);
        if (phase) phase.model = FALLBACK_MODEL;
        saveTasks();
        resolve(runOpenCode(repoPath, prompt, task, phaseKey));
        return;
      }
      if (code !== 0) {
        reject(new Error(`opencode exited with code ${code}: ${combined.slice(-500)}`));
        return;
      }
      resolve({ text: out });
    });
  });
}

// ---------- prompt builders ----------

function buildBusinessAnalystPrompt(problemStatement, clarifications, mustFinishNow) {
  const transcript = clarifications.length
    ? clarifications.map((c, i) => `Q${i + 1}: ${c.question}\nA${i + 1}: ${c.answer}`).join('\n\n')
    : '(none yet)';
  const instruction = mustFinishNow
    ? 'You must NOT ask another question now. Write the final requirements document using your best judgement for anything still unclear, explicitly listing any assumptions you made. End with the line REQUIREMENTS_READY on its own.'
    : 'If one genuinely important piece of information is missing or ambiguous, ask EXACTLY ONE short, specific clarifying question and output NOTHING else, in exactly this format (one line, no other text):\nQUESTION: <your question>\n\nOtherwise, if you already have enough information, write the full requirements document in the sections listed below and end with the line REQUIREMENTS_READY on its own.';
  return [
    'You are the Business Analyst in a software factory pipeline.',
    'Your job: understand the requirement, identify real gaps, and produce clear requirement documentation.',
    'Ask only when truly necessary — do not interrupt for anything you could reasonably assume. Never ask more than one question at a time.',
    instruction,
    '',
    'The requirements document must contain these sections, in this order:',
    '1. Restated problem — what is being built, in your own words.',
    '2. Functional requirements — numbered, each one independently verifiable.',
    '3. Acceptance criteria — numbered, each written so a test can pass or fail it. Use concrete values, not adjectives.',
    '4. Edge cases and failure modes — a numbered list. Work through: empty and missing input; zero, negative and boundary values; maximum size and overflow; duplicates; wrong types and malformed input; unicode and whitespace; out-of-order or repeated operations; and what must happen when an operation fails. List every one that genuinely applies, even where the problem statement never mentions it — unstated cases are exactly what hidden tests probe. Be exhaustive rather than tidy.',
    '5. Assumptions — anything you decided for yourself, stated plainly.',
    '',
    'Original problem statement:',
    problemStatement,
    '',
    'Clarification history so far:',
    transcript,
  ].join('\n');
}

function buildArchitectPrompt(problemStatement, requirementsDoc, planFileName, feedback) {
  const revisionNote = feedback
    ? `\nThe human reviewer requested changes to your previous plan: "${feedback}". Revise the plan accordingly.\n`
    : '';
  return [
    'You are the Architect in a software factory pipeline. Do NOT write any implementation code yet.',
    'Based on the requirements below, write a technical design: component/file-level approach, technology choices if relevant, and an implementation plan. List constraints and the riskiest part of the problem.',
    'Include a section titled "Edge cases" that takes every edge case and failure mode the Business Analyst listed and says where in your design each one is handled — which component validates it, and what the code does when it hits it. If the Business Analyst missed one that matters, add it there yourself.',
    revisionNote,
    `Write all of this to a new file called ${planFileName} in the repository root (create it; do not touch any other file).`,
    'End your response with exactly two lines, in this exact format:',
    'APPROACH: <one-sentence summary of the chosen approach>',
    'RISK: <one-sentence summary of the riskiest part, or "None." if genuinely none>',
    '',
    'Original problem statement:',
    problemStatement,
    '',
    'Requirements (from the Business Analyst):',
    truncate(requirementsDoc || '(none)', 3000),
  ].join('\n');
}

function buildDevelopmentPrompt(problemStatement, planText) {
  return [
    'You are the Development agent in a software factory pipeline. Implement the following problem statement in this repository.',
    'A plan was already written by the Architect — read it first and follow its chosen approach.',
    'Keep the change scoped to the problem statement: do not add features, files or abstractions nobody asked for.',
    'Within that scope, implement it properly. Handle every edge case and failure mode listed in the requirements and in the plan: validate input, cover empty, zero, negative and boundary values, and fail with a clear, deliberate error rather than crashing or returning something wrong. A narrow scope is not a licence for a happy-path-only implementation — the hidden tests probe exactly these paths.',
    'Write the tests as you go, in the same pass: one test per acceptance criterion and one per edge case you just handled, asserting concrete expected values. Put them where this repository already keeps its tests and use the runner it already uses; if it has none, add the conventional one for this language and wire it up so a single standard command runs them. Getting this right here is what keeps the rest of the pipeline fast — a later agent only fills gaps.',
    '',
    'Problem statement:',
    problemStatement,
    '',
    'Architecture plan:',
    truncate(planText || '(no plan available)', 2000),
  ].join('\n');
}

function buildDevelopmentFixPrompt(problemStatement, failureOutput) {
  return [
    'The previous implementation attempt for this problem statement failed its tests. Fix it.',
    '',
    'Problem statement:',
    problemStatement,
    '',
    'Test failure output:',
    truncate(failureOutput, 3000),
    '',
    'Make the minimal change needed to make the tests pass. Do not rewrite unrelated code.',
  ].join('\n');
}

function buildTestingAgentPrompt(problemStatement) {
  return [
    'You are the Testing agent in a software factory pipeline. Do not change implementation code — if you find a bug, write the test that exposes it and leave it failing.',
    'The Development agent has already written tests. Your job is the gaps it missed, and nothing else: do not rewrite, reorganise or restyle tests that already exist, and stop as soon as the list below is covered. Be quick — a thorough pass that takes too long costs the run more than it is worth.',
    'Check the existing tests against the problem statement and add only what is missing from:',
    '  - the happy path for every acceptance criterion',
    '  - boundary values: zero, one, empty, maximum, and one either side of every limit',
    '  - invalid and malformed input: wrong type, missing field, null, unexpected format',
    '  - error paths: what the code is meant to do when an operation fails',
    '  - every edge case and failure mode named in the requirements or the architecture plan',
    'Assert on concrete expected values, not merely that a call did not throw. Give each test a name that states what it checks, and keep one case per test. Do not restate the same case in different words.',
    '',
    'Problem statement:',
    problemStatement,
  ].join('\n');
}

function buildTestHarnessPrompt(problemStatement) {
  return [
    'You are the Testing agent in a software factory pipeline.',
    'This repository has no command that runs its tests, so any test written here is never executed. Set one up.',
    'Work out the language and layout of this repository, then do the minimum that makes a single standard command run the tests:',
    '  - use the conventional runner for that ecosystem (a Node project with a package.json gets a "test" script; a Python project gets pytest; and so on)',
    '  - add whatever dev dependency and config file that runner expects',
    '  - make sure at least one real test of the problem statement below exists and is picked up by that command',
    'Do not change implementation code, and do not pick a runner this repository cannot install and run offline.',
    '',
    'Problem statement:',
    problemStatement,
  ].join('\n');
}

function buildCodeReviewPrompt(problemStatement, diff) {
  return [
    'You are the Code Review agent in a software factory pipeline. Review the following diff against the problem statement.',
    'Check for: stub/placeholder code, missing error handling at I/O boundaries, hardcoded secrets, coding-standard issues, and whether the diff actually satisfies the problem statement.',
    'Also check the edge cases: for each one named in the problem statement, name the line that handles it, or flag it as unhandled. Unvalidated input, an unchecked boundary, and a silent failure all count as issues even when the happy path works.',
    'End your response with exactly one line, either "VERDICT: CLEAN" or "VERDICT: ISSUES", summarizing your overall finding.',
    '',
    'Problem statement:',
    problemStatement,
    '',
    'Diff:',
    truncate(diff, 6000) || '(no diff produced)',
  ].join('\n');
}

function buildCodeReviewFixPrompt(problemStatement, reviewFindings) {
  return [
    'The Code Review agent flagged issues with the previous implementation. Address them.',
    '',
    'Problem statement:',
    problemStatement,
    '',
    'Reviewer findings:',
    truncate(reviewFindings, 3000),
    '',
    'Make the minimal change needed to resolve the flagged issues. Do not rewrite unrelated code.',
  ].join('\n');
}

function buildDocumentationPrompt(task) {
  return [
    'You are the Documentation agent in a software factory pipeline. Do not write or change any code.',
    'Using everything below, write a clear, human-readable summary covering what was built, the approach taken, how it was tested, and the code review outcome. Write for both technical and non-technical readers. Keep it to a few short paragraphs plus a short bullet list of key decisions — do not repeat raw logs verbatim.',
    '',
    'Original problem statement:',
    task.problemStatement,
    '',
    'Requirements (Business Analyst):',
    truncate(task.requirementsDoc || '(none)', 2000),
    '',
    'Architecture & plan:',
    truncate(task.planResult ? task.planResult.raw : '(none)', 2000),
    '',
    'Test result:',
    task.testResult ? (task.testResult.skipped ? 'Skipped (no test command detected)' : `${task.testResult.command} — exit ${task.testResult.code}`) : '(none)',
    '',
    'Code review verdict:',
    task.reviewResult ? task.reviewResult.verdict : '(none)',
  ].join('\n');
}

// ---------- pipeline: 6 phases ----------

async function runBusinessAnalystPhase(repo, task) {
  setPhase(task, 'businessAnalyst', 'active');
  task.clarifications = task.clarifications || [];

  // Resuming into a pause that was already active when the server
  // restarted — the in-memory Promise waiting for the human's answer died
  // with the old process, but the persisted question is still here. Skip
  // straight back to waiting instead of re-asking the LLM.
  if (task.stage === 'awaiting_clarification' && task.pendingQuestion) {
    appendLog(task, 'businessAnalysis', '\n[factory] Resumed after a server restart — still waiting on your answer.\n');
    const question = task.pendingQuestion;
    const answer = await waitForResume(task.id, () => '(no answer given — proceeding on the agent\'s own judgement)');
    task.clarifications.push({ question, answer, ts: Date.now() });
    task.pendingQuestion = null;
    saveTasks();
  }
  setStage(task, 'businessAnalysis');

  while (true) {
    // Hands-Off: the Business Analyst never asks, and proceeds on its own
    // best judgement instead of pausing for a human.
    //
    // Two independent ways to get there, and either is enough: the
    // per-project checkbox from main, or AUTONOMOUS, the server-wide
    // default added on this branch. Keeping both matters — an unticked box
    // must not quietly reinstate a human gate on a server that was started
    // to run unattended, and a server left interactive must still honour a
    // project explicitly marked hands-off.
    const mustFinishNow = isHandsOff(task) || task.clarifications.length >= MAX_CLARIFICATION_ROUNDS;
    // effectiveBrief, not problemStatement: it folds in any mid-run change
    // requests, which is the whole point of that feature.
    const result = await runOpenCode(repo.path, buildBusinessAnalystPrompt(effectiveBrief(task), task.clarifications, mustFinishNow), task, 'businessAnalyst');
    const text = result.text || '';
    const questionMatch = /QUESTION:\s*(.+)/i.exec(text);

    if (questionMatch && AUTONOMOUS) {
      // mustFinishNow told it to decide, and it asked regardless. Record the
      // open question as an assumption rather than stalling the run.
      recordAssumption(
        task,
        'businessAnalysis',
        `Proceeded without an answer to: ${questionMatch[1].trim()}`,
        'Autonomous run — no human available to answer; the Business Analyst used its own judgement.'
      );
    }

    if (questionMatch && !mustFinishNow) {
      const question = questionMatch[1].trim();
      task.pendingQuestion = question;
      setStage(task, 'awaiting_clarification');
      recordDecision(task, 'businessAnalysis', 'Asked clarifying question', question);
      const answer = await waitForResume(task.id, () => '(no answer given — proceeding on the agent\'s own judgement)');
      task.clarifications.push({ question, answer, ts: Date.now() });
      task.pendingQuestion = null;
      setStage(task, 'businessAnalysis');
      saveTasks();
      continue;
    }

    task.requirementsDoc = truncate(text, 4000);
    setPhaseOutput(task, 'businessAnalyst', task.requirementsDoc);
    setPhase(task, 'businessAnalyst', 'complete');
    recordDecision(task, 'businessAnalysis', 'Requirements documented', truncate(text, 300));
    return;
  }
}

async function runArchitectPhase(repo, task) {
  setPhase(task, 'architect', 'active');
  const planFileName = `SF_PLAN_${task.slug}.md`;

  // Resuming into a pause that was already active when the server
  // restarted — same reasoning as the Business Analyst phase above: the
  // plan is already drafted and persisted, skip straight back to waiting
  // for the approval decision instead of redrafting.
  if (task.stage === 'awaiting_approval' && task.planApproval && task.planApproval.status === 'pending') {
    appendLog(task, 'architecture', '\n[factory] Resumed after a server restart — still waiting on plan approval.\n');
    const decision = AUTONOMOUS
      ? { approved: true, timedOut: true }
      : await waitForResume(task.id, () => ({ approved: true, timedOut: true }));
    if (decision.approved) {
      task.planApproval.status = 'approved';
      recordDecision(task, 'architecture', 'Plan approved', 'Human reviewer approved the plan.');
      setPhase(task, 'architect', 'complete');
      setStage(task, 'architecture');
      return;
    }
    task.planApproval.round++;
    task.planApproval.feedback = decision.feedback || '(no feedback given)';
    recordDecision(task, 'architecture', 'Changes requested', task.planApproval.feedback);
    if (task.planApproval.round >= MAX_PLAN_REVISIONS) {
      task.planApproval.status = 'approved';
      recordDecision(task, 'architecture', 'Proceeding after max revisions', `${MAX_PLAN_REVISIONS} revision round(s) reached — proceeding with the latest plan.`);
      setPhase(task, 'architect', 'complete');
      setStage(task, 'architecture');
      return;
    }
  } else {
    task.planApproval = task.planApproval || { status: 'pending', round: 0, feedback: null, requirementsDoc: task.requirementsDoc };
  }
  setStage(task, 'architecture');

  while (true) {
    const feedback = task.planApproval.round > 0 ? task.planApproval.feedback : null;
    const result = await runOpenCode(repo.path, buildArchitectPrompt(effectiveBrief(task), task.requirementsDoc, planFileName, feedback), task, 'architect');
    commitIfChanges(repo.path, `SF: ${task.slug} - plan (round ${task.planApproval.round + 1})`);
    const approachMatch = /APPROACH:\s*(.*)/i.exec(result.text || '');
    const riskMatch = /RISK:\s*(.*)/i.exec(result.text || '');
    task.planResult = {
      raw: truncate(result.text || '', 4000),
      approach: approachMatch ? approachMatch[1].trim() : null,
      risk: riskMatch ? riskMatch[1].trim() : null,
    };
    task.planApproval.architectureDoc = task.planResult.raw;
    setPhaseOutput(task, 'architect', task.planResult.raw);
    saveTasks();
    recordDecision(task, 'architecture', `Plan drafted (round ${task.planApproval.round + 1})`, task.planResult.approach || '(no APPROACH line parsed)');

    // The other half of hands-off: the plan auto-approves rather than
    // pausing, and there is no revision loop, because there is no human to
    // ask for revisions.
    if (isHandsOff(task)) {
      task.planApproval.status = 'approved';
      // Recorded as an assumption rather than a decision: nobody chose
      // this plan, the factory proceeded because no one was there to say
      // otherwise. An unattended run is only trustworthy if every
      // unprompted call it made is visible afterwards.
      recordAssumption(
        task,
        'architecture',
        'Plan approved without human review',
        task.planResult.approach || 'Hands-off run — the Architect\'s plan was accepted as drafted.'
      );
      setPhase(task, 'architect', 'complete');
      setStage(task, 'architecture');
      return;
    }

    setStage(task, 'awaiting_approval');
    const decision = await waitForResume(task.id, () => ({ approved: true, timedOut: true }));

    if (decision.timedOut) {
      recordAssumption(
        task,
        'architecture',
        'Plan approved after review timed out',
        `No decision within ${Math.round(HUMAN_GATE_TIMEOUT_MS / 60000)} minutes — proceeding rather than stalling the run.`
      );
    }

    if (decision.approved) {
      task.planApproval.status = 'approved';
      recordDecision(task, 'architecture', 'Plan approved', 'Human reviewer approved the plan.');
      setPhase(task, 'architect', 'complete');
      setStage(task, 'architecture');
      return;
    }

    task.planApproval.round++;
    task.planApproval.feedback = decision.feedback || '(no feedback given)';
    recordDecision(task, 'architecture', 'Changes requested', task.planApproval.feedback);

    if (task.planApproval.round >= MAX_PLAN_REVISIONS) {
      task.planApproval.status = 'approved';
      recordDecision(task, 'architecture', 'Proceeding after max revisions', `${MAX_PLAN_REVISIONS} revision round(s) reached — proceeding with the latest plan.`);
      setPhase(task, 'architect', 'complete');
      setStage(task, 'architecture');
      return;
    }
    setStage(task, 'architecture');
  }
}

async function runDevelopmentPhase(repo, task) {
  setStage(task, 'development');
  setPhase(task, 'development', 'active');
  const result = await runOpenCode(repo.path, buildDevelopmentPrompt(effectiveBrief(task), task.planResult ? task.planResult.raw : null), task, 'development');
  commitIfChanges(repo.path, `SF: ${task.slug} - implement`);
  setPhaseOutput(task, 'development', truncate(result.text || '', 2000));
  setPhase(task, 'development', 'complete');
  recordDecision(task, 'development', 'Implementation complete', truncate(result.text || '', 300));
}

// Always completes. Failing tests are recorded on the task and flagged on
// the PR, the report and the `done` event, but never halt the pipeline: a
// halted run delivers nothing at all.
async function runTestingPhase(repo, task) {
  setStage(task, 'testing');
  setPhase(task, 'testing', 'active');

  // A change request re-enters at Development, so a run that failed its tests
  // last time round must not carry that verdict into this one.
  task.testsFailing = false;
  task.testFailureReason = null;

  // Development writes its own tests now. When it has, the coverage agent is
  // a whole LLM call that usually finds nothing — skip it and get to running
  // the tests, which is the part that actually tells us something.
  const devTests = testFilesChanged(repo.path, task.baseBranch);
  if (devTests.length) {
    appendLog(task, 'testing', `Development already wrote ${devTests.length} test file(s) — skipping the extra coverage pass:\n  ${devTests.join('\n  ')}\n`);
    recordDecision(
      task,
      'testing',
      'Coverage pass skipped',
      `Development already wrote ${devTests.length} test file(s); going straight to running them`
    );
    setPhaseOutput(task, 'testing', `${devTests.length} test file(s) written during development`);
  } else {
    const coverageResult = await runOpenCode(repo.path, buildTestingAgentPrompt(effectiveBrief(task)), task, 'testing');
    commitIfChanges(repo.path, `SF: ${task.slug} - testing (coverage)`);
    recordDecision(task, 'testing', 'Test coverage reviewed/extended', truncate(coverageResult.text || '', 300));
  }

  let toolchain = detectToolchain(repo.path);
  task.ecosystem = toolchain.ecosystem;
  if (!task.testCommand) task.testCommand = toolchain.test;

  // A repo with no runnable test command silently throws away every test
  // written above it, and reports no test numbers at all. Give the agent one
  // shot at standing a runner up, then look again.
  if (!task.testCommand) {
    appendLog(task, 'testing', 'No test command detected — asking the Testing agent to set a test runner up.\n');
    await runOpenCode(repo.path, buildTestHarnessPrompt(effectiveBrief(task)), task, 'testing');
    commitIfChanges(repo.path, `SF: ${task.slug} - testing (harness)`);

    const after = detectToolchain(repo.path);
    if (after.test) {
      toolchain = after;
      task.ecosystem = after.ecosystem;
      task.testCommand = after.test;
      // The agent may have added a dev dependency, so install again even when
      // node_modules is already there — otherwise the new runner is missing.
      if (!toolchain.install && toolchain.ecosystem === 'node') {
        toolchain.install = 'npm install --no-audit --no-fund';
      }
      task.installRan = false;
      recordDecision(task, 'testing', 'Test runner set up', `Tests now run with \`${task.testCommand}\``);
      appendLog(task, 'testing', `Test runner ready: ${task.testCommand}\n`);
    }
  }

  if (!task.testCommand) {
    appendLog(task, 'testing', 'Still no test command for this repo — skipping test execution.\n');
    task.testResult = { skipped: true };
    setPhaseOutput(task, 'testing', 'No test command could be set up.');
    recordDecision(task, 'testing', 'Tests not run', 'No test runner could be set up for this repository');
    setPhase(task, 'testing', 'complete');
    return;
  }

  // Install before testing, once per task. A failure here is logged but not
  // fatal: the tests may still run from what is already vendored, and a
  // blocked project with no test output at all is worse than one that at
  // least tried. The real failure, if there is one, shows up in the test run.
  if (toolchain.install && !task.installRan) {
    appendLog(task, 'testing', `$ ${toolchain.install}\n`);
    const installRun = await runShellCommand(repo.path, toolchain.install, INSTALL_TIMEOUT_MS);
    task.installRan = true;
    task.installResult = {
      command: toolchain.install,
      code: installRun.code,
      output: truncate(installRun.output, 2000),
    };
    appendLog(task, 'testing', truncate(installRun.output, 2000) + '\n');
    recordDecision(
      task,
      'testing',
      installRun.code === 0 ? 'Dependencies installed' : 'Dependency install failed (continuing)',
      `\`${toolchain.install}\` exited ${installRun.code}`
    );
    saveTasks();
  }

  let attempt = 0;
  while (attempt <= MAX_TEST_RETRIES) {
    appendLog(task, 'testing', `$ ${task.testCommand}\n`);
    const testRun = await runShellCommand(repo.path, task.testCommand, TEST_TIMEOUT_MS);
    task.testResult = { command: task.testCommand, code: testRun.code, output: truncate(testRun.output, 4000) };
    appendLog(task, 'testing', testRun.output + '\n');
    saveTasks();

    if (testRun.code === 0) {
      recordDecision(
        task,
        'testing',
        'Tests passed',
        attempt === 0 ? `\`${task.testCommand}\` passed on the first run` : `\`${task.testCommand}\` passed after ${attempt} fix attempt(s)`
      );
      setPhaseOutput(task, 'testing', `${task.testCommand} — passed`);
      setPhase(task, 'testing', 'complete');
      return;
    }

    recordDecision(task, 'testing', `Tests failed (attempt ${attempt})`, truncate(testRun.output, 300));
    attempt++;
    if (attempt > MAX_TEST_RETRIES) break;
    appendLog(task, 'testing', `Tests failed — Development agent attempting fix (${attempt}/${MAX_TEST_RETRIES}).\n`);
    await runOpenCode(repo.path, buildDevelopmentFixPrompt(effectiveBrief(task), task.testResult.output), task, 'development');
    commitIfChanges(repo.path, `SF: ${task.slug} - fix attempt ${attempt}`);
  }

  // A halted run produces nothing: no documentation, no PR, no `done` on the
  // organisers' screen. A finished run with honestly-reported failing tests is
  // worth more than that, so the failure is flagged and carried, never hidden.
  task.testsFailing = true;
  task.testFailureReason = `Tests still failing after ${MAX_TEST_RETRIES} fix attempt(s)`;
  recordDecision(task, 'testing', 'Tests still failing — carrying on', `${task.testFailureReason}. Flagged on the PR and the report rather than halting the run.`);
  appendLog(task, 'testing', `\n[factory] ${task.testFailureReason}. Carrying on to review and documentation — the failure is recorded, not hidden.\n`);
  setPhaseOutput(task, 'testing', `${task.testCommand} — still failing`);
  setPhase(task, 'testing', 'blocked');
}

// Always completes, for the same reason runTestingPhase does.
async function runCodeReviewPhase(repo, task) {
  setStage(task, 'codeReview');
  setPhase(task, 'codeReview', 'active');
  let reviewAttempt = 0;

  while (true) {
    const diff = diffAgainstBase(repo.path, task.baseBranch);
    const result = await runOpenCode(repo.path, buildCodeReviewPrompt(effectiveBrief(task), diff), task, 'codeReview');
    const verdictMatch = /VERDICT:\s*(CLEAN|ISSUES)/i.exec(result.text || '');
    const verdict = verdictMatch ? verdictMatch[1].toUpperCase() : 'UNKNOWN';
    task.reviewResult = { verdict, findings: truncate(result.text || '', 4000), attempt: reviewAttempt };
    setPhaseOutput(task, 'codeReview', task.reviewResult.findings);
    saveTasks();

    if (verdict !== 'ISSUES' || reviewAttempt >= MAX_REVIEW_RETRIES) {
      recordDecision(
        task,
        'codeReview',
        `Review: ${verdict}${verdict === 'ISSUES' ? ' (accepted after max retries)' : ''}`,
        truncate(result.text || '', 300)
      );
      setPhase(task, 'codeReview', 'complete');
      return;
    }

    recordDecision(task, 'codeReview', 'Review: ISSUES (retrying)', truncate(result.text || '', 300));
    reviewAttempt++;
    appendLog(task, 'codeReview', `Review flagged issues — Development agent fixing (attempt ${reviewAttempt}/${MAX_REVIEW_RETRIES}).\n`);
    await runOpenCode(repo.path, buildCodeReviewFixPrompt(effectiveBrief(task), task.reviewResult.findings), task, 'development');
    commitIfChanges(repo.path, `SF: ${task.slug} - review fix attempt ${reviewAttempt}`);

    if (task.testCommand) {
      appendLog(task, 'codeReview', `$ ${task.testCommand}\n`);
      const retestRun = await runShellCommand(repo.path, task.testCommand, TEST_TIMEOUT_MS);
      task.testResult = { command: task.testCommand, code: retestRun.code, output: truncate(retestRun.output, 4000) };
      appendLog(task, 'codeReview', retestRun.output + '\n');
      saveTasks();
      if (retestRun.code !== 0) {
        // Same reasoning as the testing phase: finish and report it.
        task.testsFailing = true;
        task.testFailureReason = 'A review-driven fix broke previously-passing tests';
        recordDecision(task, 'codeReview', 'Tests broke during review fix — carrying on', task.testFailureReason);
        setPhaseOutput(task, 'codeReview', task.reviewResult.findings);
        setPhase(task, 'codeReview', 'blocked');
        return;
      }
      recordDecision(task, 'codeReview', 'Tests still passing after review fix', `\`${task.testCommand}\` exit 0`);
    }
  }
}

async function runDocumentationPhase(repo, task) {
  setStage(task, 'documentation');
  setPhase(task, 'documentation', 'active');
  const result = await runOpenCode(repo.path, buildDocumentationPrompt(task), task, 'documentation');
  commitIfChanges(repo.path, `SF: ${task.slug} - documentation`);
  task.documentationResult = truncate(result.text || '', 8000);
  setPhaseOutput(task, 'documentation', task.documentationResult);
  setPhase(task, 'documentation', 'complete');
  recordDecision(task, 'documentation', 'Report drafted', 'Documentation agent compiled the final report narrative.');
}

// ---------- pipeline orchestration ----------

const repoQueues = new Map();

// A phase left mid-flight when a run dies has no end time, so anything
// measuring it goes on counting for ever. Close it at the moment the run
// stopped.
function closeOpenPhases(task) {
  for (const phase of task.phases || []) {
    if (phase.status === 'active') {
      if (!phase.completedAt) phase.completedAt = Date.now();
      // Leaving it 'active' makes a dead run render as a working one.
      phase.status = 'stopped';
    }
  }
}

function enqueueTask(task) {
  const prev = repoQueues.get(task.repoId) || Promise.resolve();
  const next = prev.then(() => runTask(task)).catch((e) => {
    task.stage = 'error';
    task.error = String((e && e.message) || e);
    closeOpenPhases(task);
    appendLog(task, 'error', task.error);
    // A failed run is exactly the one worth having a log for.
    const failedRepo = repos.find((r) => r.id === task.repoId);
    if (failedRepo && task.branch) writeAndCommitRunLog(failedRepo, task);
    saveTasks();
    broadcastTask(task);
    // Not setStage(), so the reporter has to be told here: a dead run must
    // stop telling the organisers' screen that it is still working.
    syncFloor(task, true);
  });
  repoQueues.set(task.repoId, next);
}

// Stops a run where it stands and lands it on Done with whatever exists.
// Deliberately NOT an error state: the work up to this point is real, and
// at a fixed deadline a partial deliverable that is pushed and merged beats
// a complete one that is still running.
async function finishEarly(repo, task) {
  const stoppedAt = task.stage;
  task.finishRequested = false;
  task.finishedEarly = { ts: Date.now(), stage: stoppedAt };

  appendLog(task, stoppedAt, `\n[factory] Finish requested — stopping during ${AGENT_LABELS[stoppedAt] || stoppedAt} and landing what exists.\n`);

  // Whatever the agent wrote before it was stopped is kept. A half-written
  // file is still worth more than nothing when the alternative is losing
  // the phase entirely.
  try {
    const committed = commitIfChanges(repo.path, `[factory] Partial work from ${stoppedAt} (finished early on request)`);
    appendLog(task, stoppedAt, committed
      ? '[factory] Uncommitted work from the stopped phase was committed.\n'
      : '[factory] Nothing uncommitted to save.\n');
  } catch (e) {
    appendLog(task, stoppedAt, `[factory] Could not commit partial work: ${String((e && e.message) || e)}\n`);
  }

  // Phases that never ran are marked so, rather than left looking pending
  // on a project that says Done.
  let reached = false;
  for (const phase of task.phases || []) {
    if (phase.status === 'active') {
      phase.status = 'skipped';
      phase.completedAt = Date.now();
      reached = true;
      continue;
    }
    if (reached && phase.status === 'pending') phase.status = 'skipped';
    if (phase.status === 'complete') continue;
    if (!reached && phase.status === 'pending') phase.status = 'skipped';
  }

  recordDecision(task, 'done', 'Finished early on request',
    `Stopped during ${AGENT_LABELS[stoppedAt] || stoppedAt}; later phases did not run.`);
  setStage(task, 'done');
  floor.done(`Finished early during ${AGENT_LABELS[stoppedAt] || stoppedAt} — ${task.slug || task.id}`);

  // Still pushes and merges — the whole point of stopping early is to have
  // something landed, so skipping this would defeat it.
  if (task.branch) {
    try {
      await pushAndCreatePR(repo, task);
      await mergeExistingPR(repo, task);
    } catch (e) {
      appendLog(task, 'done', `[factory] Automatic push/PR/merge did not complete: ${String((e && e.message) || e)}\n`);
    }
  }
}

async function runTask(task) {
  const repo = repos.find((r) => r.id === task.repoId);
  if (!repo) {
    task.stage = 'error';
    task.error = 'Connected repo no longer exists';
    saveTasks();
    broadcastTask(task);
    // Not setStage(), so the reporter has to be told here: a dead run must
    // stop telling the organisers' screen that it is still working.
    syncFloor(task, true);
    return;
  }

  // A task that already has a branch is being RESUMED — either because the
  // server restarted while it was paused (awaiting_clarification/
  // awaiting_approval) or while a phase was actively running. Either way,
  // re-running the whole pipeline from the top would re-create the branch,
  // re-run already-complete phases, and re-ask already-answered questions.
  // Detect it and pick up where the persisted state says we left off.
  const resuming = !!task.branch;

  if (!resuming) {
    // Always branch from the repo's recorded default branch, not whatever
    // is currently checked out — a previous task that errored/got killed
    // mid-run can leave the working tree on its own now-abandoned branch,
    // and the next task must not silently build on top of that.
    task.baseBranch = repo.defaultBranch || git(repo.path, 'rev-parse --abbrev-ref HEAD').trim();
    // Before the checkout, not after: a checkout carries untracked files
    // across with it, so clearing them afterwards would be too late to stop
    // them reaching this project's branch.
    setAsideLeftovers(repo.path, task);
    try {
      git(repo.path, `checkout ${task.baseBranch}`);
    } catch (e) {
      throw new Error(`Could not check out default branch ${task.baseBranch} before starting: ${e.message}`);
    }
    initPhases(task);
    task.branch = createTaskBranch(repo.path, task.slug);
    appendLog(task, 'businessAnalysis', `Created branch ${task.branch} off ${task.baseBranch}\n`);
    saveTasks();
  } else {
    try {
      git(repo.path, `checkout ${task.branch}`);
    } catch (e) {
      throw new Error(`Could not resume task: branch ${task.branch} is missing (${e.message})`);
    }
    appendLog(task, task.stage, `\n[factory] Resumed after a server restart (branch ${task.branch}).\n`);
  }

  // Resuming skips phases the persisted state already shows complete —
  // otherwise re-running runBusinessAnalystPhase from scratch would
  // re-invoke the LLM and potentially re-ask a question that was already
  // answered before the restart.
  const RESUME_INDEX = {
    queued: 0, businessAnalysis: 0, awaiting_clarification: 0,
    architecture: 1, awaiting_approval: 1,
    development: 2, testing: 3, codeReview: 4, documentation: 5,
  };
  const resumeKey = task.resumeFrom || task.stage;
  const startIndex = resuming ? (RESUME_INDEX[resumeKey] ?? 0) : 0;
  if (task.resumeFrom) {
    appendLog(task, task.resumeFrom, `\n[factory] Re-entering at ${task.resumeFrom} with ${(task.changeRequests || []).length} change request(s) applied.\n`);
    task.resumeFrom = null;
    saveTasks();
  }

  // Checked between phases as well as inside the agent runner, so a stop
  // asked for while nothing is spawned (queued, or paused at a gate) is
  // still honoured instead of starting the next agent.
  const haltIfAsked = () => {
    if (task.finishRequested) throw finishNowError(task.stage);
  };

  try {
    haltIfAsked();
    if (startIndex <= 0) await runBusinessAnalystPhase(repo, task);
    haltIfAsked();
    if (startIndex <= 1) await runArchitectPhase(repo, task);
    haltIfAsked();
    if (startIndex <= 2) await runDevelopmentPhase(repo, task);
    haltIfAsked();

    if (startIndex <= 3) await runTestingPhase(repo, task);
    haltIfAsked();

    if (startIndex <= 4) await runCodeReviewPhase(repo, task);
    haltIfAsked();

    if (startIndex <= 5) await runDocumentationPhase(repo, task);

    recordDecision(
      task,
      'done',
      task.testsFailing ? 'Pipeline complete — with failing tests' : 'Pipeline complete',
      `${task.planApproval.round} plan revision(s), ${task.modelSwaps || 0} model swap(s), review verdict: ${task.reviewResult.verdict}`
        + (task.testsFailing ? `. ${task.testFailureReason}.` : '')
    );
    setStage(task, 'done');
    // Say plainly when the tests are red. A `done` that implies a green run
    // when it was not is worse than no `done` at all.
    floor.done(
      `${task.slug || task.id} complete`
      + (task.testsFailing
        ? ` — TESTS FAILING: ${task.testFailureReason}`
        : task.testResult && !task.testResult.skipped
          ? ` — tests exit ${task.testResult.code}`
          : task.testResult && task.testResult.skipped
            ? ' — no tests could be run'
            : '')
    );

    // Push, open a PR, and merge it automatically — no human click. A
    // failure here (no remote, gh error, etc.) is logged and surfaced via
    // prError but does NOT turn an otherwise-successful Done task into an
    // Error — the manual Push/Merge endpoints remain as a fallback.
    try {
      await pushAndCreatePR(repo, task);
      await mergeExistingPR(repo, task);
    } catch (e) {
      appendLog(task, 'done', `[factory] Automatic push/PR/merge did not complete: ${String((e && e.message) || e)}\n`);
    }
  } catch (e) {
    // One landing place for a stop, wherever in the pipeline it came from.
    if (e && e.finishNow) {
      await finishEarly(repo, task);
      return;
    }
    throw e;
  } finally {
    // Always leave the repo back on its real default branch when a task
    // finishes — done, blocked, or crashed.
    try {
      git(repo.path, `checkout ${task.baseBranch}`);
    } catch (e) {
      appendLog(task, task.stage, `[factory] Warning: could not return repo to ${task.baseBranch} after finishing: ${e.message}\n`);
    }
  }
}

// ---------- report assembly ----------

function buildReportData(task, repo) {
  return {
    changeRequests: (task.changeRequests || []).map((cr, i) => ({
      number: i + 1,
      text: cr.text,
      receivedAt: cr.ts,
      receivedAtStage: cr.receivedAtStage,
      absorbedFrom: cr.absorbedFrom,
    })),
    assumptions: task.assumptions || [],
    projectOverview: {
      problemStatement: task.problemStatement,
      effectiveBrief: effectiveBrief(task),
      autonomous: task.autonomous !== false,
      repo: repo ? repo.name : null,
      createdAt: task.createdAt,
      completedAt: task.updatedAt,
      status: task.stage,
      handsOff: !!task.handsOff,
    },
    requirementsDoc: task.requirementsDoc || null,
    clarifications: task.clarifications || [],
    planApproval: task.planApproval || null,
    planResult: task.planResult || null,
    phases: task.phases || [],
    testResult: task.testResult || null,
    reviewResult: task.reviewResult || null,
    documentation: task.documentationResult || null,
    decisionLog: task.decisionLog || [],
    pr: { url: task.prUrl || null, status: task.prStatus || null },
    testsFailing: !!task.testsFailing,
    pendingIssuesOrLimitations:
      (task.testsFailing ? `TESTS FAILING \u2014 ${task.testFailureReason}. The run was completed and reported rather than halted.` : null) ||
      task.blockedReason ||
      (task.reviewResult && task.reviewResult.verdict === 'ISSUES' ? 'Code review flagged issues that were accepted after max retry attempts.' : null) ||
      null,
    finalStatus: task.stage,
  };
}

// The PDF and the in-app report used to build their own section lists from
// the same data, and drifted: four things buildReportData() collects were
// never shown in either. One list now feeds both.
function reportSections(report) {
  const out = [];
  const add = (title, body) => out.push({ title, body: body || '(none)' });

  const ov = report.projectOverview;
  const ms = ov.completedAt && ov.createdAt ? ov.completedAt - ov.createdAt : null;
  const duration = ms === null ? null : ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;

  add(
    'Project Overview',
    [
      `Repository: ${ov.repo || 'N/A'}`,
      `Status: ${ov.status}`,
      `Run mode: ${ov.handsOff ? 'Hands-Off (fully autonomous)' : 'Interactive (human clarifications/approval)'}`,
      `Started: ${ov.createdAt ? new Date(ov.createdAt).toString() : 'N/A'}`,
      duration ? `Duration: ${duration}` : null,
      `Human interventions: ${report.clarifications.length + report.changeRequests.length}`,
    ].filter(Boolean).join('\n')
  );

  add('Original Requirements', ov.problemStatement);

  // Change requests are the single most important thing a judge looks for,
  // and before this they appeared nowhere in the report at all.
  if (report.changeRequests.length) {
    add(
      'Change Requests Received',
      report.changeRequests
        .map((cr) => [
          `#${cr.number} — received ${cr.receivedAt ? new Date(cr.receivedAt).toString() : 'unknown time'}`,
          `Arrived during: ${cr.receivedAtStage || 'unknown stage'}`,
          `Re-entered the pipeline at: ${cr.absorbedFrom || 'n/a'}`,
          '',
          cr.text,
        ].join('\n'))
        .join('\n\n')
    );
    add('Brief After Change Requests', ov.effectiveBrief);
  } else {
    add('Change Requests Received', 'None — the brief never changed during the run.');
  }

  add(
    'Clarifications (Plan Mode)',
    report.clarifications.length
      ? report.clarifications.map((c, i) => `Q${i + 1}: ${c.question}\nA${i + 1}: ${c.answer}`).join('\n\n')
      : 'No clarifying questions were needed.'
  );

  add('Requirements Document', report.requirementsDoc);

  add(
    'Assumptions Made',
    report.assumptions.length
      ? report.assumptions
          .map((a, i) => (typeof a === 'string'
            ? `${i + 1}. ${a}`
            : `${i + 1}. [${a.stage || '-'}] ${a.assumption || ''}${a.rationale ? `\n    Why: ${a.rationale}` : ''}`))
          .join('\n')
      : 'None recorded.'
  );

  add(
    'Execution Plan',
    report.planApproval
      ? `Approval status: ${report.planApproval.status} (${report.planApproval.round} revision round(s))`
        + (report.planApproval.feedback ? `\nReviewer feedback: ${report.planApproval.feedback}` : '')
      : 'N/A'
  );

  add(
    'Phase Details',
    report.phases.map((ph) => `${ph.agent} — ${ph.status}${ph.model ? ` — model: ${ph.model}` : ''}`).join('\n')
  );

  add('Architecture & Technical Decisions', report.planApproval ? report.planApproval.architectureDoc : 'N/A');

  const devPhase = report.phases.find((ph) => ph.name === 'development');
  add('Development Summary', devPhase ? devPhase.output : 'N/A');

  add(
    'Testing Performed & Results',
    report.testResult
      ? report.testResult.skipped
        ? 'Skipped — no test command could be set up for this repository.'
        : [
            report.testsFailing ? 'RESULT: FAILING — reported as-is; the run was completed rather than halted.' : 'RESULT: PASSING',
            `Command: ${report.testResult.command}`,
            `Exit code: ${report.testResult.code}`,
            '',
            report.testResult.output,
          ].join('\n')
      : 'N/A'
  );

  add('Code Review Findings & Resolutions', report.reviewResult ? `Verdict: ${report.reviewResult.verdict}\n\n${report.reviewResult.findings}` : 'N/A');

  add('Documentation Summary', report.documentation);

  add(
    'Decision Log',
    report.decisionLog.length
      ? report.decisionLog
          .map((d) => `[${d.ts ? new Date(d.ts).toTimeString().slice(0, 8) : '--:--:--'}] ${d.stage || '-'} — ${d.decision || ''}${d.rationale ? `\n    ${d.rationale}` : ''}`)
          .join('\n')
      : 'No decisions recorded.'
  );

  add('Pending Issues / Limitations', report.pendingIssuesOrLimitations || 'None identified.');

  add(
    'Final Completion Status',
    `${report.finalStatus}${report.pr.url ? ` — PR: ${report.pr.url} (${report.pr.status})` : ''}`
  );

  return out.map((sec, i) => ({ title: `${i + 1}. ${sec.title}`, body: sec.body }));
}

// ---------- OpenRouter live model catalog ----------

let modelsCache = { at: 0, data: [] };

function fetchOpenRouterModels() {
  if (Date.now() - modelsCache.at < 5 * 60 * 1000 && modelsCache.data.length) {
    return Promise.resolve(modelsCache.data);
  }
  return new Promise((resolve) => {
    https
      .get('https://openrouter.ai/api/v1/models', (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            const models = (parsed.data || []).map((m) => ({
              id: `openrouter/${m.id}`,
              name: m.name,
              free: m.id.endsWith(':free'),
              pricing: m.pricing,
            }));
            modelsCache = { at: Date.now(), data: models };
            resolve(models);
          } catch (e) {
            resolve(modelsCache.data);
          }
        });
      })
      .on('error', () => resolve(modelsCache.data));
  });
}

// ---------- http api ----------

const app = express();
app.use(express.json());
// This is a local dev tool whose files change under a running browser
// several times an hour. A stale app.js against fresh index.html has
// twice looked exactly like a hung dashboard, so nothing here is cached:
// correctness beats a few saved kilobytes over localhost.
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  next();
});
app.use(express.static(path.join(ROOT, 'public'), { etag: false, lastModified: false }));

// Server-side folder browser for the "Browse..." picker in the Connect
// Repository form. A plain <input type="file" webkitdirectory> can open the
// OS folder picker, but browsers deliberately never expose the absolute
// path of a selected folder (security restriction) — and the backend needs
// a real filesystem path to run git against. Since this server already has
// full local filesystem access (same trust level as every other endpoint
// here), listing directories server-side is the correct way to do this for
// a local-only tool, not a workaround.
app.get('/api/browse', (req, res) => {
  const requested = req.query.dir ? path.resolve(String(req.query.dir)) : os.homedir();
  let stat;
  try {
    stat = fs.statSync(requested);
  } catch (e) {
    return res.status(400).json({ error: `Path does not exist: ${requested}` });
  }
  if (!stat.isDirectory()) {
    return res.status(400).json({ error: `Not a directory: ${requested}` });
  }

  let entries;
  try {
    entries = fs
      .readdirSync(requested, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => {
        const fullPath = path.join(requested, e.name);
        return { name: e.name, path: fullPath, isGitRepo: isGitRepo(fullPath) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) {
    return res.status(400).json({ error: `Could not read directory: ${String(e.message || e)}` });
  }

  const parent = path.dirname(requested);
  res.json({
    path: requested,
    parent: parent === requested ? null : parent,
    entries,
  });
});

// An absolute path shown on screen carries the account name of whoever is
// running this. Collapse the home directory to ~ on the way out: the path
// stays readable and stops identifying anyone.
function tildify(p) {
  const home = os.homedir();
  return typeof p === 'string' && p.startsWith(home) ? '~' + p.slice(home.length) : p;
}

function publicRepo(repo) {
  return { ...repo, path: tildify(repo.path), realPath: undefined };
}

app.get('/api/repos', (req, res) => res.json(repos.map(publicRepo)));

app.post('/api/repos', (req, res) => {
  const { repoPath, name } = req.body || {};
  if (!repoPath) return res.status(400).json({ error: 'repoPath is required' });
  const resolved = path.resolve(repoPath);
  if (!fs.existsSync(resolved)) return res.status(400).json({ error: `Path does not exist: ${resolved}` });
  if (!isGitRepo(resolved)) return res.status(400).json({ error: `Not a git repo (no .git found): ${resolved}` });
  const defaultBranch = detectDefaultBranch(resolved);
  const repo = { id: crypto.randomUUID(), path: resolved, name: name || path.basename(resolved), connectedAt: Date.now(), defaultBranch };
  repos.push(repo);
  saveRepos();
  res.json(publicRepo(repo));
});

// Where clones land. Deliberately outside the factory's own checkout:
// cloning into it would nest a git repo inside a git repo, and the first
// `git add -A` would try to swallow it.
const CLONE_DIR = process.env.SF_CLONE_DIR || path.join(os.homedir(), 'Documents', 'AIPractice');

// A URL arrives from a text box, and `git(...)` in this file runs through a
// shell, so it must never go near one. Everything below hands git an
// argument array instead, and `--` stops a URL beginning with "-" from
// being read as a flag (--upload-pack=... is a remote-code-execution hole).
function validateCloneUrl(raw) {
  const url = String(raw || '').trim();
  if (!url) return { error: 'A repository URL is required.' };
  if (/[\s\u0000-\u001f]/.test(url)) return { error: 'That URL contains whitespace or control characters.' };
  if (url.startsWith('-')) return { error: 'That URL is not valid.' };

  const scp = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._\/-]+$/;  // git@host:owner/repo.git
  if (scp.test(url)) return { url };

  let parsed;
  try {
    parsed = new URL(url);
  } catch (e) {
    return { error: 'That does not look like a repository URL.' };
  }
  if (!['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol)) {
    return { error: `Unsupported URL scheme: ${parsed.protocol.replace(':', '')}` };
  }
  return { url };
}

function folderNameForClone(url, nickname) {
  const base = nickname || url.replace(/\.git$/, '').split(/[\/:]/).filter(Boolean).pop() || 'repo';
  const safe = base.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '');
  return safe || 'repo';
}

// git --progress reports what it is doing on stderr, rewriting the line
// with \r. Pulling the real figures out of that is the difference between
// "a number going up" and knowing a 0.6 GB clone is 40% fetched.
function parseCloneProgress(chunk) {
  const matches = [...chunk.matchAll(/(Receiving objects|Resolving deltas|Compressing objects|Counting objects):\s+(\d+)%([^\r\n]*)/g)];
  if (!matches.length) return null;
  const last = matches[matches.length - 1];
  const detail = last[3].replace(/[()]/g, ' ').replace(/\s*,\s*/g, ', ').replace(/\s+/g, ' ').trim().replace(/^,|,$/g, '').trim();
  return { phase: last[1], percent: Number(last[2]), detail };
}

function cloneRepo(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const args = ['clone', '--progress', '--', url, dest];
    const child = spawn('git', args, { env: buildEnv() });
    let out = '';
    let settled = false;

    let idleTimer = null;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      fn(arg);
    };

    const bumpIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(reject, new Error(
          `The clone went silent for ${CLONE_IDLE_TIMEOUT_MS / 1000}s and was stopped. ${redactSecrets(out.slice(-300))}`));
      }, CLONE_IDLE_TIMEOUT_MS);
    };

    const hardTimer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new Error(`The clone ran past ${Math.round(CLONE_MAX_MS / 60000)} minutes and was stopped.`));
    }, CLONE_MAX_MS);

    const onData = (d) => {
      const chunk = d.toString();
      out += chunk;
      if (out.length > 20000) out = out.slice(-20000);
      bumpIdle();
      const p = parseCloneProgress(chunk);
      if (p && onProgress) onProgress(p);
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    bumpIdle();

    child.on('close', (code) => {
      if (code === 0) finish(resolve, out);
      // git prints the useful part last, and the URL may carry a token.
      else finish(reject, new Error(redactSecrets(out.slice(-600)) || `git clone exited ${code}`));
    });
    child.on('error', (e) => finish(reject, e));
  });
}

// Whether the factory will actually be able to finish a run against this
// repo. Cloning something you cannot push to succeeds and then fails at
// the end of a run, when the work is already done — better to say so now.
function describePushAccess(repoPath) {
  try {
    const out = execSync('gh repo view --json viewerPermission -q .viewerPermission', {
      cwd: repoPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: buildEnv(), timeout: GH_TIMEOUT_MS,
    }).trim();
    return { permission: out, canPush: ['ADMIN', 'MAINTAIN', 'WRITE'].includes(out) };
  } catch (e) {
    return { permission: null, canPush: null };
  }
}

app.post('/api/repos/clone', async (req, res) => {
  const { url: rawUrl, name } = req.body || {};
  const check = validateCloneUrl(rawUrl);
  if (check.error) return res.status(400).json({ error: check.error });

  const url = check.url;
  fs.mkdirSync(CLONE_DIR, { recursive: true });
  const dest = path.join(CLONE_DIR, folderNameForClone(url, name));

  // Never clone over something that is already there. Refusing is the only
  // safe answer: the directory could be another project, or work in
  // progress, and git would fail halfway through anyway.
  if (fs.existsSync(dest)) {
    const already = repos.find((r) => r.path === dest);
    if (already) return res.status(409).json({ error: `Already connected as "${already.name}" (${dest}).` });
    return res.status(409).json({ error: `${dest} already exists. Rename it, or give this clone a different nickname.` });
  }

  const startedAt = Date.now();
  try {
    const safeUrl = redactSecrets(url);
    console.log(`[clone] start ${safeUrl} -> ${dest}`);
    broadcast('clone-progress', { url: safeUrl, phase: 'Starting', percent: 0, detail: '' });
    await cloneRepo(url, dest, (p) => {
      broadcast('clone-progress', { url: safeUrl, phase: p.phase, percent: p.percent, detail: p.detail });
    });
  } catch (e) {
    // Only ever remove the directory this request created.
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    const raw = String((e && e.message) || e);
    const authish = /could not read Username|Authentication failed|terminal prompts disabled|Permission denied \(publickey\)|Repository not found/i.test(raw);
    const hint = authish
      ? ' — if this repo is private, the factory has no credential for it. Run `gh auth setup-git` so git can use your GitHub login, then try again.'
      : '';
    console.error(`[clone] FAILED ${redactSecrets(url)}: ${raw.slice(0, 300)}`);
    return res.status(400).json({ error: `Clone failed: ${raw}${hint}` });
  }

  if (!isGitRepo(dest)) {
    return res.status(400).json({ error: 'Clone finished but produced no git repository.' });
  }

  const repo = {
    id: crypto.randomUUID(),
    path: dest,
    name: name || path.basename(dest),
    connectedAt: Date.now(),
    defaultBranch: detectDefaultBranch(dest),
    clonedFrom: redactSecrets(url),
  };

  console.log(`[clone] done ${redactSecrets(url)} in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  const access = describePushAccess(dest);
  repo.canPush = access.canPush;
  repo.permission = access.permission;

  repos.push(repo);
  saveRepos();
  broadcast('clone-progress', { url: redactSecrets(url), phase: 'Done', percent: 100, detail: '' });
  res.json(publicRepo(repo));
});

app.delete('/api/repos/:id', (req, res) => {
  repos = repos.filter((r) => r.id !== req.params.id);
  saveRepos();
  res.json({ ok: true });
});

app.get('/api/tasks', (req, res) => {
  res.json(tasks.map((t) => serializeTask(t)));
});

app.get('/api/tasks/:id', (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'not found' });
  res.json(serializeTask(task, { includeLog: true }));
});

app.post('/api/tasks', (req, res) => {
  const { repoId, problemStatement, handsOff } = req.body || {};
  if (!repoId || !problemStatement) return res.status(400).json({ error: 'repoId and problemStatement are required' });
  const repo = repos.find((r) => r.id === repoId);
  if (!repo) return res.status(404).json({ error: 'repo not found' });

  const id = crypto.randomUUID();
  const slug = `${slugify(problemStatement)}-${id.slice(0, 6)}`;
  const task = {
    id,
    repoId,
    slug,
    problemStatement,
    // Exactly what was asked for. The form decides what the box starts as;
    // whatever it says when Start is pressed is what runs.
    handsOff: !!handsOff,
    stage: 'queued',
    log: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    modelSwaps: 0,
    clarifications: [],
    pendingQuestion: null,
    changeRequests: [],
    assumptions: [],
    autonomous: AUTONOMOUS,
  };
  tasks.push(task);
  saveTasks();
  broadcast('task-created', serializeTask(task));
  enqueueTask(task);
  res.json(serializeTask(task));
});

// A change request amends a project that is already under way (or already
// finished) WITHOUT discarding it: same branch, same commits, same PR. The
// alternative — starting a fresh project — would throw away everything built
// so far and branch again off main.
//
// If the pipeline is still running, this does not interrupt it. The repo's
// queue serialises work per repo, so the amended re-run starts the moment
// the current pass finishes, which also avoids two passes writing to one
// checkout at the same time.
// Remove a project from the dashboard. Needed between practice runs:
// without it the only way to clear the board was to stop the server and
// edit data/tasks.json by hand, because the running process holds tasks in
// memory and rewrites that file on every change.
//
// The branch is kept unless ?deleteBranch=true is passed. Removing a card
// from a board and deleting a git branch are different-sized actions, and
// only one of them is what someone tidying up usually means — so the git
// side never happens on its own.
//
// Even when asked for, the branch goes with `git branch -d`, never -D: git
// refuses to remove a branch holding unmerged commits, so a project whose
// work never merged keeps its branch and says so.
app.delete('/api/tasks/:id', (req, res) => {
  const index = tasks.findIndex((t) => t.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'task not found' });
  const task = tasks[index];

  // A running task would be written back to disk by its own pipeline the
  // moment it next saved, so deleting it here would silently reappear.
  if (!['done', 'blocked', 'error'].includes(task.stage)) {
    return res.status(409).json({
      error: `This project is still running (${task.stage}). Wait for it to finish, or restart the server to stop it.`,
    });
  }

  lastLogLine.delete(task.id);

  let branchDeleted = false;
  let branchKeptReason = null;
  const wantsBranchGone = String(req.query.deleteBranch || '').toLowerCase() === 'true';
  const repo = repos.find((r) => r.id === task.repoId);

  if (!wantsBranchGone) {
    branchKeptReason = task.branch ? 'not requested' : null;
  } else if (task.branch && repo && isGitRepo(repo.path)) {
    try {
      const current = git(repo.path, 'rev-parse --abbrev-ref HEAD').trim();
      if (current === task.branch) {
        git(repo.path, `checkout ${task.baseBranch || repo.defaultBranch}`);
      }
      git(repo.path, `branch -d ${task.branch}`);
      branchDeleted = true;
    } catch (e) {
      // The usual cause is unmerged commits, which is exactly the case we
      // want to protect. Keep the branch and report why — git's real
      // explanation is on stderr; e.message only repeats the command.
      const stderr = String((e && e.stderr) || '').trim();
      const firstUseful = stderr
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l && !/^hint:/i.test(l));
      branchKeptReason = firstUseful || String((e && e.message) || e).split('\n')[0];
    }
  }

  tasks.splice(index, 1);
  saveTasks();
  broadcast('task-deleted', { id: task.id });

  res.json({ ok: true, id: task.id, branch: task.branch || null, branchDeleted, branchKeptReason });
});

// Stop a run where it stands and land it on Done. Meant for a fixed
// deadline: whatever the agents have produced is committed, pushed, opened
// as a PR and merged, and the phases that never ran are marked skipped.
app.post('/api/tasks/:id/finish', (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const TERMINAL = ['done', 'blocked', 'error'];
  if (TERMINAL.includes(task.stage)) {
    return res.status(409).json({ error: `This project has already stopped (${task.stage}).` });
  }

  task.finishRequested = true;
  saveTasks();
  appendLog(task, task.stage, '\n[factory] Finish now requested by a human — stopping the current agent.\n');
  floor.humanIntervention('A person pressed Finish now');

  // Kill the agent so the stop is immediate rather than waiting out its
  // timeout. SIGTERM first; SIGKILL shortly after for anything that ignores
  // it, since a deadline does not wait either.
  const child = runningAgents.get(task.id);
  if (child) {
    try {
      child.kill('SIGTERM');
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* already gone */ } }, 2000);
    } catch (e) {
      appendLog(task, task.stage, `[factory] Could not signal the running agent: ${String((e && e.message) || e)}\n`);
    }
  }

  // A task paused at a human gate has no child to kill — release the gate
  // so the pipeline unwinds to the stop handler instead of sitting there.
  const resolver = pendingResolvers.get(task.id);
  if (resolver) {
    pendingResolvers.delete(task.id);
    resolver(null);
  }

  broadcastTask(task);
  res.json({ ok: true, stoppingAt: task.stage, hadRunningAgent: !!child });
});

app.post('/api/tasks/:id/change-request', (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });

  const { text } = req.body || {};
  if (!text || !String(text).trim()) return res.status(400).json({ error: 'text is required' });

  const repo = repos.find((r) => r.id === task.repoId);
  if (!repo) return res.status(400).json({ error: 'Connected repo no longer exists' });

  // A task that has not branched yet has not run a single agent, so there is
  // nothing to re-enter: recording the change request is enough, because
  // effectiveBrief() folds it into the very first prompt. Re-enqueuing here
  // would run the pipeline twice — and the window is real, since a task
  // starts the moment it is created.
  const notStarted = !task.branch;
  const inFlight = !['done', 'blocked', 'error'].includes(task.stage);

  task.changeRequests = task.changeRequests || [];
  task.changeRequests.push({
    ts: Date.now(),
    text: String(text).trim(),
    receivedAtStage: task.stage,
    absorbedFrom: 'development',
  });
  floor.humanIntervention(`A person filed a change request during ${task.stage}`);

  recordDecision(
    task,
    task.stage,
    `Change request received (#${task.changeRequests.length})`,
    notStarted
      ? 'Arrived before the first agent ran — folded into the original brief.'
      : `Arrived during ${task.stage}. Re-entering at Development on the existing branch ${task.branch} — no restart.`
  );
  appendLog(
    task,
    task.stage,
    notStarted
      ? `\n[factory] Change request #${task.changeRequests.length} received before the run started — folded into the brief.\n`
      : `\n[factory] Change request #${task.changeRequests.length} received. Re-entering at Development on ${task.branch}.\n`
  );

  if (notStarted) {
    saveTasks();
    broadcastTask(task);
    return res.json({
      ok: true,
      queuedBehindCurrentRun: true,
      foldedIntoBrief: true,
      changeRequests: task.changeRequests.length,
      task: serializeTask(task),
    });
  }

  // A merged PR cannot carry new commits, so the amended run opens a fresh
  // one. An open PR just picks up the new commits on the same branch.
  if (task.prStatus === 'merged') {
    task.prUrl = null;
    task.prNumber = null;
    task.prStatus = null;
  }
  task.prError = null;

  // Everything from Development onwards runs again; the Business Analyst and
  // Architect keep their completed state and their outputs.
  for (const key of ['development', 'testing', 'codeReview', 'documentation']) {
    const phase = getPhase(task, key);
    if (phase) {
      phase.status = 'pending';
      phase.startedAt = null;
      phase.completedAt = null;
    }
  }
  task.testResult = null;
  task.reviewResult = null;

  task.resumeFrom = 'development';
  setStage(task, 'development');
  saveTasks();
  broadcastTask(task);
  enqueueTask(task);

  res.json({
    ok: true,
    queuedBehindCurrentRun: inFlight,
    changeRequests: task.changeRequests.length,
    task: serializeTask(task),
  });
});

app.post('/api/tasks/:id/answer', (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  if (task.stage !== 'awaiting_clarification') {
    return res.status(400).json({ error: `Task is not awaiting a clarification (currently: ${task.stage})` });
  }
  const { answer } = req.body || {};
  if (!answer) return res.status(400).json({ error: 'answer is required' });
  const resumed = resumeTask(task.id, answer);
  if (!resumed) return res.status(409).json({ error: 'No pending clarification to resume' });
  floor.humanIntervention('A person answered a clarifying question');
  res.json(serializeTask(task));
});

app.post('/api/tasks/:id/approve', (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  if (task.stage !== 'awaiting_approval') {
    return res.status(400).json({ error: `Task is not awaiting plan approval (currently: ${task.stage})` });
  }
  const { approved, feedback } = req.body || {};
  if (typeof approved !== 'boolean') return res.status(400).json({ error: 'approved (boolean) is required' });
  const resumed = resumeTask(task.id, { approved, feedback });
  if (!resumed) return res.status(409).json({ error: 'No pending approval to resume' });
  floor.humanIntervention(approved ? 'A person approved the plan' : 'A person rejected the plan');
  res.json(serializeTask(task));
});

// Manual fallback — runTask already calls these automatically on Done.
app.post('/api/tasks/:id/pr', async (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  if (task.stage !== 'done') return res.status(400).json({ error: `Task must be Done first (currently: ${task.stage})` });
  if (task.prUrl) return res.status(400).json({ error: 'PR already created for this task' });
  const repo = repos.find((r) => r.id === task.repoId);
  if (!repo) return res.status(404).json({ error: 'connected repo no longer exists' });

  try {
    await pushAndCreatePR(repo, task);
    res.json(serializeTask(task, { includeLog: true }));
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e) });
  }
});

app.post('/api/tasks/:id/merge', async (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  if (task.prStatus === 'merged') return res.status(400).json({ error: 'Already merged' });
  const repo = repos.find((r) => r.id === task.repoId);
  if (!repo) return res.status(404).json({ error: 'connected repo no longer exists' });

  try {
    await mergeExistingPR(repo, task);
    res.json(serializeTask(task, { includeLog: true }));
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e) });
  }
});

// The buildathon's own model isn't in OpenRouter's catalog, so without this
// the Settings dropdown has no matching <option> for the configured
// default — it silently shows the first OpenRouter entry instead, and a
// stray Save there would overwrite the real value with that wrong one.
const THERIXAI_MODEL_ENTRY = {
  id: 'therixai/qwen3-coder-next',
  name: 'Qwen3 Coder Next (buildathon)',
  free: true,
  pricing: null,
};

app.get('/api/models', async (req, res) => {
  const models = await fetchOpenRouterModels();
  res.json([THERIXAI_MODEL_ENTRY, ...models]);
});

app.get('/api/agent-config', (req, res) => {
  res.json({
    autonomous: AUTONOMOUS,
    humanGateTimeoutMs: HUMAN_GATE_TIMEOUT_MS,
    agents: AGENT_KEYS.map((k) => ({ key: k, label: AGENT_LABELS[k], model: agentModels[k] })),
  });
});

app.post('/api/agent-config', (req, res) => {
  const { agent, model } = req.body || {};
  if (!AGENT_KEYS.includes(agent)) return res.status(400).json({ error: `Unknown agent: ${agent}` });
  if (!model) return res.status(400).json({ error: 'model is required' });
  agentModels[agent] = model;
  saveAgentModels();
  res.json({ agents: AGENT_KEYS.map((k) => ({ key: k, label: AGENT_LABELS[k], model: agentModels[k] })) });
});

app.get('/api/tasks/:id/report', (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  const repo = repos.find((r) => r.id === task.repoId);
  const report = buildReportData(task, repo);
  res.json({ ...report, sections: reportSections(report) });
});

app.get('/api/tasks/:id/report.pdf', (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  const repo = repos.find((r) => r.id === task.repoId);
  const report = buildReportData(task, repo);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${task.slug}-report.pdf"`);

  const doc = new PDFDocument({ margin: 50 });
  doc.pipe(res);

  const TT_VIOLET = '#9900E6';
  const TT_TEXT = '#171717';
  const TT_GREY = '#736A85';

  // PDFKit's standard Helvetica font uses WinAnsiEncoding, which covers
  // Windows-1252 (so em-dashes, curly quotes, middle dots all render fine —
  // confirmed via a real generated PDF) but NOT arrows or checkmark glyphs
  // that LLM output commonly includes. Those rendered as mojibake in a real
  // test ("→" became "!’") — this is the fix, not a precaution.
  const PDF_UNSUPPORTED_GLYPHS = {
    '→': '->',
    '←': '<-',
    '⇒': '=>',
    '⇐': '<=',
    '↔': '<->',
    '✓': '[done]',
    '✔': '[done]',
    '✗': '[x]',
    '✘': '[x]',
  };
  function sanitizeForPdf(text) {
    if (!text) return text;
    let out = text;
    for (const [from, to] of Object.entries(PDF_UNSUPPORTED_GLYPHS)) {
      out = out.split(from).join(to);
    }
    return out;
  }

  const h1 = (text) => {
    doc.moveDown(0.5).fontSize(20).fillColor(TT_VIOLET).font('Helvetica-Bold').text(sanitizeForPdf(text));
    doc.fillColor(TT_TEXT).font('Helvetica');
  };
  const h2 = (text) => {
    doc.moveDown(0.8).fontSize(13).fillColor(TT_TEXT).font('Helvetica-Bold').text(sanitizeForPdf(text));
    doc.font('Helvetica');
  };
  const meta = (text) => {
    doc.moveDown(0.2).fontSize(9).fillColor(TT_GREY).font('Helvetica').text(sanitizeForPdf(text));
    doc.fillColor(TT_TEXT);
  };
  const body = (text) => {
    doc.moveDown(0.3).fontSize(10).fillColor(TT_TEXT).font('Helvetica').text(sanitizeForPdf(text) || '(none)');
  };

  h1('Software Factory — Project Report');
  meta(`Generated ${new Date().toString()} · Teen Tigada`);

  for (const section of reportSections(report)) {
    h2(section.title);
    body(section.body);
  }

  doc.end();
});

app.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write('\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// Re-arm any task that was mid-pipeline when the server last stopped.
// Without this, a task paused at awaiting_clarification/awaiting_approval
// is permanently stuck: its persisted state still says "waiting for you,"
// but the in-memory Promise that was actually waiting died with the old
// process, so clicking Approve/Answer reaches the server correctly but has
// nothing left to resume. Confirmed as a real bug, not a hypothetical one.
for (const task of tasks) {
  if (!['done', 'blocked', 'error'].includes(task.stage) && task.repoId) {
    enqueueTask(task);
  }
}

const PORT = process.env.SF_DASHBOARD_PORT || 4747;
app.listen(PORT, () => {
  console.log(`SF dashboard running at http://localhost:${PORT}`);

  // "At the start: send your stages." Done once here; after this the reporter
  // only sends what changed, and a heartbeat a minute regardless.
  floor.setStages(REPORT_STAGES);
  floor.start();
});

// A clean shutdown is the last chance to say something true. Best-effort only:
// if the reporter cannot reach the server, we still exit.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    try { floor.stop(); } catch (e) { /* ignore */ }
    process.exit(0);
  });
}
