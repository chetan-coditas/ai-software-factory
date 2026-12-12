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
// Overridden at boot by configureModelProvider() when MODEL_BASE_URL is set,
// so switching the whole factory to another OpenAI-compatible endpoint is
// three lines of .env and a restart.
let DEFAULT_AGENT_MODEL = 'therixai/qwen3-coder-next';
const FALLBACK_MODEL = 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free';
const RATE_LIMIT_PATTERNS = [
  /rate-?limited/i,
  /rate limit exceeded/i,
  /free-models-per-day/i,
  /no endpoints found that support tool use/i,
  /unavailable for free/i,
];
// A model that rejects our credentials is just as unusable as one that is
// busy, and on the day it is likelier: a shared team token that is wrong,
// expired or not yet issued kills every run with "invalid or missing team
// token" while a perfectly good fallback sits unused.
//
// These are deliberately narrow. They are only ever tested against the output
// of a FAILED agent call, but an agent building a login screen will happily
// print the word "unauthorized" in its own output, so every pattern here has
// to name a credential rather than just sound like an auth error.
const AUTH_FAILURE_PATTERNS = [
  /invalid or missing team token/i,
  /invalid[^.\n]{0,20}(api[- ]?key|token|credential)/i,
  /missing[^.\n]{0,20}(api[- ]?key|token|credential)/i,
  /no api[- ]?key/i,
  /authentication (failed|error)/i,
  /unauthenticated/i,
  // "401" and "unauthorized" on their own are words an agent writes while
  // building a login screen, so they only count on a line that is itself an
  // error report. "Added a 401 Unauthorized response to the route" must not
  // cost us the fallback model.
  /^[^\n]*\berror\b[^\n]{0,80}\b401\b/im,
  /^[^\n]*\berror\b[^\n]{0,80}unauthorized/im,
];

// Why a model could not serve this call, or null if it looks like an ordinary
// failure that swapping models would not fix.
function modelUnusableReason(text) {
  if (RATE_LIMIT_PATTERNS.some((p) => p.test(text))) return 'rate-limited';
  if (AUTH_FAILURE_PATTERNS.some((p) => p.test(text))) return 'rejected our credentials';
  return null;
}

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

const AGENT_KEYS = ['businessAnalyst', 'architect', 'development', 'testing', 'browserCheck', 'codeReview', 'documentation'];
const AGENT_LABELS = {
  businessAnalyst: 'Business Analyst',
  architect: 'Architect',
  development: 'Development',
  testing: 'Testing',
  browserCheck: 'Browser Check',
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
  'awaiting_approval', 'development', 'testing', 'browserCheck', 'codeReview', 'documentation'];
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
  browserCheck: 'browserCheck',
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

// A task saved before a phase existed has no entry for it. setPhase() would
// quietly do nothing and the board would show a hole, so fill it in on load.
function backfillPhases(task) {
  if (!Array.isArray(task.phases) || !task.phases.length) return;
  const known = new Set(task.phases.map((p) => p.name));
  const missing = AGENT_KEYS.filter((k) => !known.has(k));
  if (!missing.length) return;
  for (const key of missing) {
    const at = AGENT_KEYS.indexOf(key);
    task.phases.splice(at, 0, {
      name: key,
      agent: AGENT_LABELS[key],
      model: agentModels[key] || DEFAULT_AGENT_MODEL,
      status: ['done', 'blocked', 'error'].includes(task.stage) ? 'skipped' : 'pending',
      startedAt: null,
      completedAt: null,
      output: null,
    });
  }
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

// The factory commits under its OWN git identity, never the operator's.
// The rules require the history to show that no person wrote these commits,
// and a commit landing under a human's name is the one mistake that cannot
// be undone afterwards -- git keeps history.
const FACTORY_GIT_NAME = process.env.FACTORY_GIT_NAME || 'Teen Tigada Factory';
const FACTORY_GIT_EMAIL = process.env.FACTORY_GIT_EMAIL || 'factory@teentigada.local';

function factoryIdentityArgs() {
  return `-c user.name="${FACTORY_GIT_NAME}" -c user.email="${FACTORY_GIT_EMAIL}"`;
}

function commitIfChanges(repoPath, message) {
  const status = git(repoPath, 'status --porcelain').trim();
  if (!status) return false;
  git(repoPath, 'add -A');
  const safeMessage = message.replace(/"/g, '\\"');
  git(repoPath, `${factoryIdentityArgs()} commit -m "${safeMessage}"`);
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

// ---------- agent rules shipped by the repo's own dependencies ----------
// A component library may ship instructions for AI agents inside its package
// (conventionally agents/llms.txt). An agent that writes a screen without
// reading them produces something that looks right and breaks the library's
// rules. Found by convention rather than by package name, so this works for
// any library that follows it -- and names none.
function findAgentRuleFiles(repoPath) {
  const roots = [path.join(repoPath, 'node_modules')];
  // pnpm workspaces put each app's modules under its own folder.
  for (const sub of ['apps', 'packages']) {
    const dir = path.join(repoPath, sub);
    try {
      for (const entry of fs.readdirSync(dir)) roots.push(path.join(dir, entry, 'node_modules'));
    } catch (e) { /* no such workspace folder */ }
  }

  const found = [];
  const look = (pkgDir) => {
    for (const name of ['llms.txt', 'llms-full.txt']) {
      const file = path.join(pkgDir, 'agents', name);
      if (fs.existsSync(file)) found.push(path.relative(repoPath, file));
    }
  };

  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root); } catch (e) { continue; }
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      const full = path.join(root, entry);
      if (entry.startsWith('@')) {
        try {
          for (const scoped of fs.readdirSync(full)) look(path.join(full, scoped));
        } catch (e) { /* not a directory */ }
      } else {
        look(full);
      }
    }
    if (found.length) break;
  }
  return [...new Set(found)];
}

function agentRulesNote(repoPath) {
  const files = findAgentRuleFiles(repoPath);
  if (!files.length) return null;
  return 'This repository depends on a library that ships its own rules for AI agents, at '
    + files.map((f) => `\`${f}\``).join(' and ')
    + '. READ IT FIRST, before writing or changing any screen, and follow it exactly. '
    + 'Its components are not to be restyled or reimplemented \u2014 use them as the rules say.';
}

// ---------- any OpenAI-compatible model endpoint ----------
// The rules require the factory to run on free or open-weight models, and we
// are told which endpoint on the day. Rather than hand-editing opencode's
// config under time pressure, set three variables and restart:
//
//   MODEL_BASE_URL=https://whatever/v1
//   MODEL_API_KEY=...
//   MODEL_NAME=qwen3-coder
//
// opencode is told about the provider here, and every agent defaults to it.
const MODEL_PROVIDER_ID = (process.env.MODEL_PROVIDER_ID || 'factory').trim();

function opencodeConfigPath() {
  return path.join(os.homedir(), '.config', 'opencode', 'opencode.jsonc');
}

function configureModelProvider() {
  const baseURL = (process.env.MODEL_BASE_URL || '').trim();
  const apiKey = (process.env.MODEL_API_KEY || '').trim();
  const modelName = (process.env.MODEL_NAME || '').trim();
  if (!baseURL || !modelName) return null;

  const file = opencodeConfigPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let config = { $schema: 'https://opencode.ai/config.json' };
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8');
      // Keep a copy of whatever was there before we touch it, once.
      const backup = `${file}.before-factory`;
      if (!fs.existsSync(backup)) fs.writeFileSync(backup, raw);
      try {
        // Strip // and /* */ comments; opencode allows them, JSON.parse does not.
        config = JSON.parse(raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')) || config;
      } catch (e) {
        console.warn(`WARNING: ${file} could not be parsed; writing a fresh one (old copy kept alongside it).`);
      }
    }

    // The singular "provider" key with npm/options is the form opencode
    // actually resolves. A "providers"/"package"/"settings" block validates
    // against the schema and is then silently ignored -- confirmed the hard way.
    config.provider = config.provider || {};
    config.provider[MODEL_PROVIDER_ID] = {
      name: `Factory model (${MODEL_PROVIDER_ID})`,
      npm: '@ai-sdk/openai-compatible',
      options: { baseURL, ...(apiKey ? { apiKey } : {}) },
      models: { [modelName]: { name: modelName } },
    };
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');

    const id = `${MODEL_PROVIDER_ID}/${modelName}`;
    DEFAULT_AGENT_MODEL = id;
    console.log(`Model provider: ${id} via ${baseURL}${apiKey ? '' : ' (no key set)'}`);
    return id;
  } catch (e) {
    console.warn(`WARNING: could not configure the model provider: ${String((e && e.message) || e)}`);
    return null;
  }
}

// ---------- new stories arriving as GitHub issues ----------
// "More stories might arrive during the run, as GitHub issues in your repo."
// Nobody is watching the repo during a hands-off run, so the factory watches
// it itself: every open issue that appears AFTER a run starts is folded in as
// a change request, exactly as if a person had typed it.
//
// Issues that already existed when the run started are the baseline and are
// deliberately ignored -- they are not new stories, and picking up an old
// backlog item mid-run would be worse than missing a new one.
const ISSUE_POLL_MS = Number(process.env.ISSUE_POLL_MS || 60 * 1000);
const issueWatchers = new Map();

async function listOpenIssues(repoPath) {
  const result = await runGhCommand(
    repoPath,
    ['issue', 'list', '--state', 'open', '--limit', '50', '--json', 'number,title,body,createdAt'],
    GH_TIMEOUT_MS
  );
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || '').slice(-300));
  return JSON.parse(result.stdout || '[]');
}

function issueToBrief(issue) {
  const body = String(issue.body || '').trim();
  return `GitHub issue #${issue.number}: ${issue.title}` + (body ? `\n\n${body}` : '');
}

async function startIssueWatcher(repo, task) {
  if (!ISSUE_POLL_MS || issueWatchers.has(task.id)) return;
  if (!hasRemote(repo.path)) return;

  let baseline;
  try {
    baseline = new Set((await listOpenIssues(repo.path)).map((i) => i.number));
  } catch (e) {
    appendLog(task, task.stage, `[factory] Not watching for new issues: ${redactSecrets(String(e.message || e))}\n`);
    return;
  }
  task.issueBaseline = [...baseline];
  appendLog(task, task.stage, `[factory] Watching for new GitHub issues (${baseline.size} already open, ignored) every ${ISSUE_POLL_MS / 1000}s.\n`);
  saveTasks();

  const timer = setInterval(async () => {
    // The run has ended, or a poll is already in flight.
    if (['done', 'blocked', 'error'].includes(task.stage)) return stopIssueWatcher(task);
    try {
      for (const issue of await listOpenIssues(repo.path)) {
        if (baseline.has(issue.number)) continue;
        baseline.add(issue.number);
        task.issueBaseline = [...baseline];
        appendLog(task, task.stage, `\n[factory] New issue #${issue.number} "${issue.title}" — folding it into this run.\n`);
        applyChangeRequest(task, issueToBrief(issue), {
          source: 'github-issue',
          label: `Issue #${issue.number}`,
          issueNumber: issue.number,
        });
      }
    } catch (e) {
      // A failed poll costs nothing; the next one tries again. It must never
      // take the run down with it.
      logIssueWatchError(task, e);
    }
  }, ISSUE_POLL_MS);
  timer.unref();
  issueWatchers.set(task.id, timer);
}

let issueWatchWarned = new Set();
function logIssueWatchError(task, e) {
  const message = redactSecrets(String((e && e.message) || e));
  if (issueWatchWarned.has(task.id)) return;
  issueWatchWarned.add(task.id);
  appendLog(task, task.stage, `[factory] Issue check failed (will keep trying): ${message}\n`);
}

function stopIssueWatcher(task) {
  const timer = issueWatchers.get(task.id);
  if (timer) clearInterval(timer);
  issueWatchers.delete(task.id);
  issueWatchWarned.delete(task.id);
}

// Where every agent call, the run log and the browser screenshots are kept
// inside the target repository. Declared here because it is read at module
// load by the browser-check constants below.
const FACTORY_LOG_DIR = 'factory-logs';

// ---------- driving the app in a real browser ----------
//
// "Our hidden tests click through the app like a person. Yours should too."
// A green unit suite on a feature nobody ever loaded is the classic way to
// hand in something broken, so the factory starts the real stack, drives
// Chromium through the feature it just built, and keeps the screenshots.
//
// Every part of this is best-effort. A repo with no web app, no Playwright
// or no working browser gets a recorded skip — never a failed run, and never
// a block. Unlike the test gates, a browser failure does not mark the run
// red on its own: a flaky first-run browser is far more likely than a broken
// feature, and we say what happened rather than guess which it was.
const BROWSER_SCREENSHOT_DIR = `${FACTORY_LOG_DIR}/screenshots`;
const BROWSER_SPEC_FILE = 'e2e/factory.spec.ts';
const APP_BOOT_TIMEOUT_MS = Number(process.env.APP_BOOT_TIMEOUT_MS || 3 * 60 * 1000);
const BROWSER_TEST_TIMEOUT_MS = Number(process.env.BROWSER_TEST_TIMEOUT_MS || 5 * 60 * 1000);

function detectAppStack(repoPath) {
  const has = (...names) => names.some((n) => fs.existsSync(path.join(repoPath, n)));
  const stack = {
    compose: has('docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'),
    dev: null,
    playwright: false,
    e2e: null,
    urls: [],
  };
  if (!has('package.json')) return stack;

  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8')); } catch (e) { return stack; }
  const scripts = pkg.scripts || {};
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };

  const pm = has('pnpm-lock.yaml') || has('pnpm-workspace.yaml')
    ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm';
  const runner = pm === 'npm' ? 'npm run' : pm;

  const devScript = ['dev', 'start', 'serve'].find((n) => scripts[n]);
  if (devScript) stack.dev = `${runner} ${devScript}`;

  stack.playwright = Boolean(deps['@playwright/test'] || deps.playwright)
    || fs.readdirSync(repoPath).some((f) => /^playwright\.config\./.test(f));
  const e2eScript = ['test:e2e', 'e2e', 'test:browser'].find((n) => scripts[n]);
  if (e2eScript) stack.e2e = `${runner} ${e2eScript}`;

  // Where the app is likely to answer. Vite first -- it is this stack's
  // dev server -- then the usual node ports. Probed in order, and whichever
  // answers first is the one we drive.
  const fromEnv = (process.env.APP_URL || '').trim();
  stack.urls = fromEnv ? [fromEnv]
    : ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:4173',
       'http://localhost:8080', 'http://localhost:4000'];
  stack.packageManager = pm;
  return stack;
}

async function waitForAnyUrl(urls, deadlineMs, isCancelled) {
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    if (isCancelled && isCancelled()) return null;
    for (const url of urls) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
        // Any answer at all means something is listening and routing; a 404
        // on / is still a running app.
        if (res.status < 500) return url;
      } catch (e) { /* not up yet */ }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return null;
}

// Starts whatever the app needs and hands back a stop() that always works,
// even if only half of it came up.
async function startAppStack(repo, task, stack) {
  const started = { children: [], composeUp: false };
  const stop = async () => {
    for (const child of started.children) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { try { child.kill('SIGKILL'); } catch (e2) { /* already gone */ } }
    }
    if (started.composeUp) {
      await runShellCommand(repo.path, 'docker compose down -v', 60 * 1000);
      appendLog(task, task.stage, '[factory] Stopped the database.\n');
    }
  };

  try {
    if (stack.compose) {
      appendLog(task, task.stage, '[factory] Starting the database with docker compose...\n');
      const up = await runShellCommand(repo.path, 'docker compose up -d', 2 * 60 * 1000);
      if (up.code !== 0) {
        appendLog(task, task.stage, `[factory] docker compose failed (${up.code}); carrying on without it.\n${truncate(up.output, 1500)}\n`);
      } else {
        started.composeUp = true;
      }
    }

    if (!stack.dev) return { url: null, stop, reason: 'no dev/start script to run the app with' };

    appendLog(task, task.stage, `[factory] Starting the app: ${stack.dev}\n`);
    // Its own process group, so stop() takes the whole tree down -- a dev
    // script is usually a shell wrapping the server, and killing the wrapper
    // alone leaves the port held.
    const child = spawn('bash', ['-lc', stack.dev], { cwd: repo.path, env: buildEnv(), detached: true });
    started.children.push(child);
    let appOutput = '';
    const keep = (d) => {
      appOutput = (appOutput + d.toString()).slice(-4000);
      rememberLogLine(task, d.toString());
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (e) => { appOutput += String(e); });

    const url = await waitForAnyUrl(stack.urls, APP_BOOT_TIMEOUT_MS, () => task.finishRequested);
    if (!url) {
      await stop();
      return { url: null, stop: async () => {}, reason: `the app did not answer on ${stack.urls.join(', ')} within ${APP_BOOT_TIMEOUT_MS / 1000}s`, output: appOutput };
    }
    appendLog(task, task.stage, `[factory] App is up at ${url}\n`);
    return { url, stop, output: appOutput };
  } catch (e) {
    await stop();
    return { url: null, stop: async () => {}, reason: String((e && e.message) || e) };
  }
}

function buildBrowserTestPrompt(problemStatement, url, specFile, shotDir) {
  return [
    'You are the Browser Check agent in a software factory pipeline.',
    'The application is ALREADY RUNNING and reachable at ' + url + '. Do not start it.',
    '',
    'Write ONE Playwright test file at ' + specFile + ' that drives this feature in a real browser,',
    'the way a person would use it. It must:',
    '  1. Navigate to the running app and reach the feature described below, clicking as a user would.',
    '  2. Assert the feature actually WORKS -- the user-visible result, not that an element exists.',
    '     A test that only checks a button is on the page proves nothing.',
    '  3. Cover the empty state and at least one error or edge case, not just the happy path.',
    '  4. Save a screenshot of each important screen into ' + shotDir + '/,',
    '     with page.screenshot({ path: "' + shotDir + '/<step-name>.png", fullPage: true }).',
    '',
    'Rules:',
    '- Use baseURL ' + url + ' or absolute URLs. Do not add a webServer config that would start a second copy.',
    '- Prefer getByRole / getByLabel / getByText over CSS selectors.',
    '- Wait for what you expect, never a fixed sleep.',
    '- If the repository already has Playwright tests, match their conventions and put yours alongside.',
    '- Install nothing globally and change no unrelated file.',
    '',
    'Write the file. Do not run it -- the factory runs it.',
    '',
    'The feature under test:',
    problemStatement,
  ].join('\n');
}

async function runBrowserPhase(repo, task) {
  setStage(task, 'browserCheck');
  setPhase(task, 'browserCheck', 'active');
  syncFloor(task);

  const stack = detectAppStack(repo.path);
  const skip = (reason) => {
    task.browserResult = { skipped: true, reason };
    appendLog(task, 'browserCheck', `[factory] No browser check: ${reason}.\n`);
    recordDecision(task, 'browserCheck', 'Skipped the browser check', reason);
    setPhase(task, 'browserCheck', 'skipped');
    saveTasks();
    broadcastTask(task);
  };

  if (!stack.dev) return skip('this repository has no dev or start script, so there is no app to drive');
  // Playwright has to already be a dependency. Installing it mid-run means a
  // multi-minute download on a clock, and `npx playwright` on a repo without
  // it sits waiting on a confirmation prompt that no one will ever answer.
  if (!stack.playwright && !stack.e2e) {
    return skip('this repository does not have Playwright installed, and installing a browser stack mid-run would cost more than it is worth');
  }

  let app = { stop: async () => {} };
  try {
    app = await startAppStack(repo, task, stack);
    if (!app.url) return skip(app.reason);

    // An existing e2e suite is the repo's own contract -- run that too, not
    // just our new spec, so a feature that breaks someone else's journey
    // shows up here.
    const specPath = path.join(repo.path, BROWSER_SPEC_FILE);
    fs.mkdirSync(path.dirname(specPath), { recursive: true });
    fs.mkdirSync(path.join(repo.path, BROWSER_SCREENSHOT_DIR), { recursive: true });

    appendLog(task, 'browserCheck', '[factory] Writing a browser test for this feature...\n');
    await runOpenCode(
      repo.path,
      buildBrowserTestPrompt(effectiveBrief(task), app.url, BROWSER_SPEC_FILE, BROWSER_SCREENSHOT_DIR),
      task,
      'browserCheck'
    );

    if (!fs.existsSync(specPath)) {
      skip('the agent did not produce a browser test file');
      return;
    }

    // Chromium only: it is what the hidden tests use, and installing three
    // browsers on a timer is a poor trade. Playwright is already a dependency
    // here, so this resolves locally and cannot sit on a prompt.
    const pm = stack.packageManager === 'npm' ? 'npx' : `${stack.packageManager} exec`;
    appendLog(task, 'browserCheck', '[factory] Making sure Chromium is installed...\n');
    await runShellCommand(repo.path, `CI=1 ${pm} playwright install chromium`, 5 * 60 * 1000);

    const command = stack.e2e || `${pm} playwright test`;
    appendLog(task, 'browserCheck', `[factory] Driving the browser: ${command}\n`);
    const run = await runShellCommand(repo.path, `${command} --reporter=line`, BROWSER_TEST_TIMEOUT_MS);
    appendLog(task, 'browserCheck', truncate(run.output, 6000) + '\n');

    let shots = [];
    try {
      shots = fs.readdirSync(path.join(repo.path, BROWSER_SCREENSHOT_DIR)).filter((f) => f.endsWith('.png'));
    } catch (e) { /* none taken */ }

    task.browserResult = {
      skipped: false,
      url: app.url,
      command,
      code: run.code,
      output: truncate(run.output, 8000),
      screenshots: shots,
      spec: BROWSER_SPEC_FILE,
    };

    if (run.code === 0) {
      appendLog(task, 'browserCheck', `[factory] The feature works in a real browser. ${shots.length} screenshot(s) kept.\n`);
      recordDecision(task, 'browserCheck', 'Drove the feature in a real browser and it worked',
        `${command} passed against ${app.url}; ${shots.length} screenshot(s) in ${BROWSER_SCREENSHOT_DIR}/.`);
    } else {
      // Said plainly, and carried into the PR -- but it does not stop the
      // run, and it does not by itself mark the tests red.
      task.browserFailing = true;
      task.browserFailureReason = `The browser check failed (${command} exited ${run.code}).`;
      appendLog(task, 'browserCheck', '[factory] The browser check did NOT pass. Carrying on and reporting it.\n');
      recordDecision(task, 'browserCheck', 'The browser check failed',
        `${command} exited ${run.code} against ${app.url}. Reported rather than halted — a human should look at the screenshots.`);
    }

    commitIfChanges(repo.path, `SF: ${task.slug} - browser check`);
  } catch (e) {
    if (e && e.finishNow) throw e;
    skip(`the browser check could not run: ${redactSecrets(String((e && e.message) || e))}`);
    return;
  } finally {
    // Whatever happened above -- passed, failed, skipped or threw -- the dev
    // server and the database must come down. A leaked one holds the port and
    // the next run cannot start its app at all.
    await app.stop();
  }

  setPhase(task, 'browserCheck', 'complete');
  saveTasks();
  broadcastTask(task);
}

// ---------- run log, committed into the repo ----------
// The dashboard keeps the log in data/tasks.json, which nobody reviewing the
// work will ever open. Writing it into the repository and committing it means
// the whole run travels with the branch and is readable straight from the PR.
const RUN_LOG_FILE = 'factory-logs/run-log.md';
const FACTORY_MD_FILE = 'FACTORY.md';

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

  h('Browser check');
  if (!task.browserResult) out.push('Did not reach the browser check.');
  else if (task.browserResult.skipped) out.push(`Not run: ${task.browserResult.reason}.`);
  else {
    out.push(`Drove: ${task.browserResult.url}`, `Command: \`${task.browserResult.command}\``,
      `Exit code: ${task.browserResult.code}`,
      `Screenshots: ${(task.browserResult.screenshots || []).length} in ${BROWSER_SCREENSHOT_DIR}/`,
      '', '```', task.browserResult.output || '', '```');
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

// FACTORY.md is a hand-in in its own right: how the factory works, how it
// checked its own work, what it decided and why, and where it got stuck.
// Generated from what this run actually did rather than written in advance,
// because a description that does not match the log is worth nothing.
function renderFactoryMd(task, repo) {
  const when = (ts) => (ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 19) : '--');
  const phase = (name) => (task.phases || []).find((ph) => ph.name === name) || {};
  const out = [];

  out.push('# FACTORY.md', '');
  out.push('How this feature was built, by whom, and what was checked.', '');

  out.push('## How the factory works', '');
  out.push('Six agents run in order on a branch of their own. Each one commits its own work, so the');
  out.push('git history is the record of what happened.', '');
  for (const ph of task.phases || []) {
    out.push(`${(task.phases || []).indexOf(ph) + 1}. **${ph.agent}** — ${ph.status}${ph.model ? ` (model: ${ph.model})` : ''}`);
  }
  out.push('');
  out.push('No person writes code, edits a file or commits during a run. The operator can answer a');
  out.push('question the factory asks, file a change request, or stop it early \u2014 nothing else.', '');

  out.push('## What it was asked for', '');
  out.push(task.problemStatement || '(none)', '');
  if ((task.changeRequests || []).length) {
    out.push('### Changes that arrived mid-run', '');
    task.changeRequests.forEach((cr, i) => {
      out.push(`${i + 1}. During **${cr.receivedAtStage || 'unknown stage'}** at ${when(cr.ts)}: ${cr.text}`);
    });
    out.push('', 'Each was folded into the brief and the pipeline re-entered at Development on the same');
    out.push('branch. The existing work was kept, not restarted.', '');
  }

  out.push('## How it tested its own work', '');
  if (!task.testResult) {
    out.push('The run did not reach the testing phase.', '');
  } else if (task.testResult.skipped) {
    out.push('No test command could be set up for this repository, so nothing was executed. This is');
    out.push('recorded rather than reported as a pass.', '');
  } else {
    out.push('Checks run, in order, each one having to pass before the next:', '');
    for (const line of task.gateCommands || [`tests: ${task.testResult.command}`]) out.push(`- \`${line}\``);
    out.push('');
    const results = task.gateResults || {};
    for (const [name, r] of Object.entries(results)) {
      out.push(`- **${name}**: \`${r.command}\` exited ${r.code}${r.code === 0 ? '' : ' — FAILED'}`);
    }
    out.push('');
    if (task.testsFailing) {
      out.push(`**Not green.** ${task.testFailureReason}. The run was finished and reported as-is rather`);
      out.push('than halted \u2014 a halted run delivers nothing to review.', '');
    } else {
      out.push('All of them passed.', '');
    }
  }
  if (task.browserResult && !task.browserResult.skipped) {
    out.push(`It then drove the running app at ${task.browserResult.url} in a real browser `
      + `(\`${task.browserResult.command}\`, exit ${task.browserResult.code}), clicking through the feature the `
      + `way a person would, and kept ${(task.browserResult.screenshots || []).length} screenshot(s) in `
      + `\`${BROWSER_SCREENSHOT_DIR}/\`.`, '');
  } else if (task.browserResult) {
    out.push(`It did not drive the app in a browser: ${task.browserResult.reason}.`, '');
  }
  out.push('A second agent reviewed the diff before anything was pushed.');
  if (task.reviewResult) {
    out.push(`Review verdict: **${task.reviewResult.verdict}**`
      + (task.reviewResult.fixApplied ? ' — issues were found and fixed, then the checks re-run.' : '.'));
  }
  out.push('');

  out.push('## Decisions it made, and why', '');
  if (!(task.decisionLog || []).length) out.push('None recorded.', '');
  else {
    for (const d of task.decisionLog) {
      out.push(`- **${d.decision}** (${d.stage || '-'}, ${when(d.ts)})${d.rationale ? `  \n  ${String(d.rationale).replace(/\n/g, ' ').slice(0, 300)}` : ''}`);
    }
    out.push('');
  }

  out.push('## Where it decided on its own', '');
  if (!(task.assumptions || []).length) {
    out.push('Nothing was assumed \u2014 every open question was either clear or answered.', '');
  } else {
    out.push('Nobody was available to ask, so it decided and wrote it down:', '');
    for (const a of task.assumptions) {
      out.push(`- **${a.assumption}** (${a.stage || '-'})${a.rationale ? ` \u2014 ${String(a.rationale).replace(/\n/g, ' ').slice(0, 300)}` : ''}`);
    }
    out.push('');
  }

  out.push('## Where it got stuck', '');
  const stuck = [];
  if (task.testsFailing) stuck.push(task.testFailureReason);
  if (task.browserFailing) stuck.push(task.browserFailureReason + ' The screenshots show what the browser saw.');
  if (task.finishedEarly) stuck.push(`Stopped early on request during ${task.finishedEarly.stage}.`);
  if (task.error) stuck.push(task.error);
  if (task.modelSwaps) stuck.push(`The model was rate-limited ${task.modelSwaps} time(s); the phase resumed on the fallback model.`);
  if (task.prError) stuck.push(`Push/PR/merge did not complete: ${task.prError}`);
  if (!stuck.length) out.push('Nowhere \u2014 the run completed without intervention.', '');
  else { for (const line of stuck) out.push(`- ${line}`); out.push(''); }

  out.push('## The trail', '');
  out.push(`- \`${FACTORY_LOG_DIR}/\` \u2014 every agent call, with the exact prompt it was given and what it replied`);
  out.push(`- \`${RUN_LOG_FILE}\` \u2014 the whole run in one file`);
  out.push('- the git history on this branch \u2014 one commit per phase, authored by the factory');
  out.push('');
  out.push(`_Generated by the factory at ${when(Date.now())}. Repository: ${repo ? repo.name : 'n/a'}._`, '');
  return out.join('\n');
}

// Never allowed to break a run: a missing log is an annoyance, a thrown
// exception here would cost the push and the PR.
function writeAndCommitRunLog(repo, task) {
  try {
    fs.mkdirSync(path.join(repo.path, FACTORY_LOG_DIR), { recursive: true });
    fs.writeFileSync(path.join(repo.path, RUN_LOG_FILE), renderRunLog(task, repo));
    fs.writeFileSync(path.join(repo.path, FACTORY_MD_FILE), renderFactoryMd(task, repo));
    const committed = commitIfChanges(repo.path, `SF: ${task.slug} - factory report and logs`);
    appendLog(task, task.stage, `[factory] ${FACTORY_MD_FILE}, ${RUN_LOG_FILE} and ${FACTORY_LOG_DIR}/ written${committed ? ' and committed.' : ' (nothing new to commit).'}\n`);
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
    task.browserFailing ? `> **The browser check did not pass.** ${task.browserFailureReason}\n> The feature may not work for a real user \u2014 look at the screenshots in \`${BROWSER_SCREENSHOT_DIR}/\` before merging.\n` : null,
    `Problem statement:\n${task.problemStatement}`,
    (task.changeRequests || []).length
      ? `\nChange requests applied mid-run:\n${task.changeRequests.map((cr, i) => `${i + 1}. (during ${cr.receivedAtStage}) ${cr.text}`).join('\n')}`
      : null,
    '',
    `Review verdict: ${task.reviewResult ? task.reviewResult.verdict : 'N/A'}`,
    task.testResult && !task.testResult.skipped
      ? `Tests: \`${task.testResult.command}\` exit ${task.testResult.code}`
      : 'Tests: skipped (no test command could be set up)',
    task.browserResult && !task.browserResult.skipped
      ? `Browser: \`${task.browserResult.command}\` exit ${task.browserResult.code} against ${task.browserResult.url}, ${(task.browserResult.screenshots || []).length} screenshot(s) in \`${BROWSER_SCREENSHOT_DIR}/\``
      : `Browser: not run (${task.browserResult ? task.browserResult.reason : 'did not reach the browser check'})`,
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
      const scripts = pkg.scripts || {};
      const testScript = scripts.test;
      if (testScript && !/no test specified/i.test(testScript)) {
        // The package manager is whatever the repo's lockfile says. A pnpm
        // workspace run with npm installs the wrong tree and fails for a
        // reason that has nothing to do with the code.
        const pm = has('pnpm-lock.yaml') || has('pnpm-workspace.yaml')
          ? 'pnpm'
          : has('yarn.lock') ? 'yarn' : 'npm';
        // `npm ci` needs a lockfile and wipes node_modules; `npm install`
        // copes with either. Skip entirely when modules are already present,
        // which is the common case on a repo that has been run before.
        const installed = fs.existsSync(path.join(repoPath, 'node_modules'));
        const install = installed
          ? null
          : pm === 'pnpm'
            ? 'pnpm install --frozen-lockfile'
            : pm === 'yarn'
              ? 'yarn install --frozen-lockfile'
              : has('package-lock.json')
                ? 'npm ci --no-audit --no-fund'
                : 'npm install --no-audit --no-fund';

        // "Run tests, types and build" — a green test run on code that does
        // not type-check or build is not a working feature, and the build is
        // what CI will do to it anyway.
        const runner = pm === 'npm' ? 'npm run' : pm;
        const pick = (...names) => names.find((n) => scripts[n]);
        const typecheckScript = pick('typecheck', 'type-check', 'types', 'tsc', 'check-types');
        const buildScript = pick('build');

        return {
          ecosystem: 'node',
          packageManager: pm,
          install,
          test: `${runner} test`,
          typecheck: typecheckScript ? `${runner} ${typecheckScript}` : null,
          build: buildScript ? `${runner} ${buildScript}` : null,
        };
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

// "Agent logs and prompts go into a factory-logs/ folder in the repo." Every
// agent call leaves one numbered file holding the exact prompt it was given
// and everything it said back. We are judged from this trail, so it is
// written as the call happens, not reconstructed at the end.

function factoryLogPath(repoPath, name) {
  const dir = path.join(repoPath, FACTORY_LOG_DIR);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

function writeAgentCallLog(repoPath, task, phaseKey, model, prompt) {
  try {
    task.agentCalls = (task.agentCalls || 0) + 1;
    const name = `${String(task.agentCalls).padStart(2, '0')}-${phaseKey}.md`;
    const file = factoryLogPath(repoPath, name);
    fs.writeFileSync(file, [
      `# ${AGENT_LABELS[phaseKey] || phaseKey} — call ${task.agentCalls}`,
      '',
      `- Project: ${task.slug || task.id}`,
      `- Model: ${model}`,
      `- Started: ${new Date().toISOString()}`,
      '',
      '## Prompt',
      '',
      '```',
      prompt,
      '```',
      '',
      '## Response',
      '',
      '_(running)_',
      '',
    ].join('\n'));
    return file;
  } catch (e) {
    return null;
  }
}

function finishAgentCallLog(file, text, ms) {
  if (!file) return;
  try {
    const body = fs.readFileSync(file, 'utf8').replace('_(running)_', '```\n' + (text || '(no output)') + '\n```');
    fs.writeFileSync(file, body + `\n_Finished in ${(ms / 1000).toFixed(1)}s._\n`);
  } catch (e) {
    // The trail is worth having, never worth failing a run for.
  }
}

function runOpenCode(repoPath, prompt, task, phaseKey) {
  return new Promise((resolve, reject) => {
    const configuredModel = agentModels[phaseKey] || DEFAULT_AGENT_MODEL;
    task.phaseModelUsed = task.phaseModelUsed || {};
    const model = task.phaseModelUsed[phaseKey] || configuredModel;
    const callLog = writeAgentCallLog(repoPath, task, phaseKey, model, prompt);
    const startedAt = Date.now();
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
        finishAgentCallLog(callLog, out + err + '\n[stopped: hit the time limit]', Date.now() - startedAt);
        reject(new Error(`opencode timed out after ${mins} minutes (raise it with OPENCODE_TIMEOUT_MINUTES)`));
        return;
      }

      const combined = out + err;
      const unusable = code !== 0 ? modelUnusableReason(combined) : null;
      if (unusable && model === configuredModel && FALLBACK_MODEL !== configuredModel) {
        appendLog(task, task.stage, `\n[factory] ${AGENT_LABELS[phaseKey] || phaseKey}'s model ${unusable} — retrying with fallback ${FALLBACK_MODEL}\n`);
        task.phaseModelUsed[phaseKey] = FALLBACK_MODEL;
        task.modelSwaps = (task.modelSwaps || 0) + 1;
        task.lastModelSwapReason = `${model} ${unusable}`;
        const phase = getPhase(task, phaseKey);
        if (phase) phase.model = FALLBACK_MODEL;
        saveTasks();
        finishAgentCallLog(callLog, combined + `\n[${unusable}; retried on ${FALLBACK_MODEL}]`, Date.now() - startedAt);
        resolve(runOpenCode(repoPath, prompt, task, phaseKey));
        return;
      }
      // Both models are out. This is the one failure an operator can actually
      // fix in thirty seconds, so say which models were tried and what to set
      // instead of burying it in the tail of a stack trace.
      if (unusable) {
        const triedFallback = model !== configuredModel;
        const detail = triedFallback
          ? `Both models failed: ${configuredModel} (${task.lastModelSwapReason ? task.lastModelSwapReason.replace(`${configuredModel} `, '') : 'unusable'}) and the fallback ${FALLBACK_MODEL} (${unusable}).`
          : `${model} ${unusable}, and no different fallback is configured.`;
        const fix = 'Set a working model: either the key for the configured provider, or MODEL_BASE_URL / MODEL_API_KEY / MODEL_NAME for any OpenAI-compatible endpoint, then restart the dashboard.';
        appendLog(task, task.stage, `\n[factory] NO MODEL AVAILABLE. ${detail}\n[factory] ${fix}\n`);
        finishAgentCallLog(callLog, combined + `\n[no model available: ${detail}]`, Date.now() - startedAt);
        reject(new Error(`No model available — ${detail} ${fix}`));
        return;
      }
      if (code !== 0) {
        finishAgentCallLog(callLog, combined + `\n[exited ${code}]`, Date.now() - startedAt);
        reject(new Error(`opencode exited with code ${code}: ${combined.slice(-500)}`));
        return;
      }
      finishAgentCallLog(callLog, out, Date.now() - startedAt);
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

function buildDevelopmentPrompt(problemStatement, planText, agentRules) {
  return [
    'You are the Development agent in a software factory pipeline. Implement the following problem statement in this repository.',
    ...(agentRules ? [agentRules] : []),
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
    'You are the Code Review agent in a software factory pipeline.',
    'The diff below is the complete change. Review it against the problem statement WITHOUT opening other files, searching the repository or running anything — do that only for a hunk you genuinely cannot judge otherwise. Exploring the repo is what makes this step slow, and this step is on the critical path.',
    'Judge only these: does the change do what the problem statement asks; stub or placeholder code; missing validation or error handling on input and at I/O boundaries; an edge case named in the problem statement that no line in the diff handles; hardcoded secrets.',
    'Be brief. List only real problems, worst first, one line each, naming the file and what is wrong. Write nothing about what is already correct — no summary, no preamble, no restating the diff.',
    'End with exactly one line: "VERDICT: CLEAN" or "VERDICT: ISSUES".',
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
  const result = await runOpenCode(repo.path, buildDevelopmentPrompt(effectiveBrief(task), task.planResult ? task.planResult.raw : null, agentRulesNote(repo.path)), task, 'development');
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

  // Tests, then types, then build. A green test run on code that does not
  // type-check or build is not a working feature, and the build is what CI
  // does to it anyway. All three share the one fix loop.
  const gates = [
    { name: 'tests', command: task.testCommand },
    { name: 'types', command: toolchain.typecheck },
    { name: 'build', command: toolchain.build },
  ].filter((g) => g.command);
  task.gateCommands = gates.map((g) => `${g.name}: ${g.command}`);

  async function runGates() {
    for (const gate of gates) {
      appendLog(task, 'testing', `$ ${gate.command}\n`);
      const run = await runShellCommand(repo.path, gate.command, TEST_TIMEOUT_MS);
      appendLog(task, 'testing', run.output + '\n');
      if (gate.name === 'tests') {
        task.testResult = { command: gate.command, code: run.code, output: truncate(run.output, 4000) };
      }
      task.gateResults = { ...(task.gateResults || {}), [gate.name]: { command: gate.command, code: run.code } };
      saveTasks();
      if (run.code !== 0) return { ok: false, gate, run };
    }
    return { ok: true };
  }

  let attempt = 0;
  let lastFailure = null;
  while (attempt <= MAX_TEST_RETRIES) {
    const outcome = await runGates();

    if (outcome.ok) {
      const passed = gates.map((g) => g.name).join(', ');
      recordDecision(
        task,
        'testing',
        `Passed: ${passed}`,
        attempt === 0 ? 'All checks passed on the first run' : `All checks passed after ${attempt} fix attempt(s)`
      );
      setPhaseOutput(task, 'testing', `${passed} — passed`);
      setPhase(task, 'testing', 'complete');
      return;
    }

    lastFailure = outcome;
    recordDecision(task, 'testing', `${outcome.gate.name} failed (attempt ${attempt})`, truncate(outcome.run.output, 300));
    attempt++;
    if (attempt > MAX_TEST_RETRIES) break;
    appendLog(task, 'testing', `${outcome.gate.name} failed — Development agent attempting fix (${attempt}/${MAX_TEST_RETRIES}).\n`);
    await runOpenCode(
      repo.path,
      buildDevelopmentFixPrompt(effectiveBrief(task), `Command: ${outcome.gate.command}\n\n${outcome.run.output}`),
      task,
      'development'
    );
    commitIfChanges(repo.path, `SF: ${task.slug} - fix attempt ${attempt}`);
  }

  // A halted run produces nothing: no documentation, no PR, no `done` on the
  // organisers' screen. A finished run with honestly-reported failing tests is
  // worth more than that, so the failure is flagged and carried, never hidden.
  task.testsFailing = true;
  const failedGate = lastFailure ? lastFailure.gate.name : 'tests';
  task.testFailureReason = `${failedGate} still failing after ${MAX_TEST_RETRIES} fix attempt(s) (\`${lastFailure ? lastFailure.gate.command : task.testCommand}\`)`;
  recordDecision(task, 'testing', 'Tests still failing — carrying on', `${task.testFailureReason}. Flagged on the PR and the report rather than halting the run.`);
  appendLog(task, 'testing', `\n[factory] ${task.testFailureReason}. Carrying on to review and documentation — the failure is recorded, not hidden.\n`);
  setPhaseOutput(task, 'testing', `${lastFailure ? lastFailure.gate.command : task.testCommand} — still failing`);
  setPhase(task, 'testing', 'blocked');
}

// Always completes, for the same reason runTestingPhase does.
async function runCodeReviewPhase(repo, task) {
  setStage(task, 'codeReview');
  setPhase(task, 'codeReview', 'active');

  const diff = diffAgainstBase(repo.path, task.baseBranch);
  const result = await runOpenCode(repo.path, buildCodeReviewPrompt(effectiveBrief(task), diff), task, 'codeReview');
  const verdictMatch = /VERDICT:\s*(CLEAN|ISSUES)/i.exec(result.text || '');
  const verdict = verdictMatch ? verdictMatch[1].toUpperCase() : 'UNKNOWN';
  task.reviewResult = { verdict, findings: truncate(result.text || '', 4000), attempt: 0 };
  setPhaseOutput(task, 'codeReview', task.reviewResult.findings);
  saveTasks();

  if (verdict !== 'ISSUES' || MAX_REVIEW_RETRIES < 1) {
    recordDecision(task, 'codeReview', `Review: ${verdict}`, truncate(result.text || '', 300));
    setPhase(task, 'codeReview', 'complete');
    return;
  }

  // One fix pass, then out. This used to loop back into a SECOND full review
  // to confirm the fix -- the most expensive call in the pipeline, spent
  // re-reading a diff to check something the test run below already checks.
  // The findings and the fix are both on the record either way.
  recordDecision(task, 'codeReview', 'Review: ISSUES \u2014 fixing', truncate(result.text || '', 300));
  appendLog(task, 'codeReview', 'Review flagged issues \u2014 Development agent fixing (one pass, no second review).\n');
  await runOpenCode(repo.path, buildCodeReviewFixPrompt(effectiveBrief(task), task.reviewResult.findings), task, 'development');
  const fixApplied = commitIfChanges(repo.path, `SF: ${task.slug} - review fix`);
  task.reviewResult.fixApplied = fixApplied;
  saveTasks();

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
      recordDecision(task, 'codeReview', 'Tests broke during review fix \u2014 carrying on', task.testFailureReason);
      setPhase(task, 'codeReview', 'blocked');
      return;
    }
    recordDecision(task, 'codeReview', 'Tests still passing after review fix', `\`${task.testCommand}\` exit 0`);
  }

  recordDecision(
    task,
    'codeReview',
    fixApplied ? 'Review issues fixed' : 'Review issues left as they were',
    fixApplied
      ? 'The fix was applied and the tests re-run. It was not re-reviewed \u2014 a second full review costs more than it finds.'
      : 'The Development agent made no change in response to the findings.'
  );
  setPhase(task, 'codeReview', 'complete');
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
    stopIssueWatcher(task);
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
  stopIssueWatcher(task);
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

  // Watch for new stories from the moment the branch exists. Fire-and-forget:
  // the run must not wait on GitHub, and must not die if GitHub is unreachable.
  startIssueWatcher(repo, task).catch(() => {});

  // Resuming skips phases the persisted state already shows complete —
  // otherwise re-running runBusinessAnalystPhase from scratch would
  // re-invoke the LLM and potentially re-ask a question that was already
  // answered before the restart.
  const RESUME_INDEX = {
    queued: 0, businessAnalysis: 0, awaiting_clarification: 0,
    architecture: 1, awaiting_approval: 1,
    development: 2, testing: 3, browserCheck: 4, codeReview: 5, documentation: 6,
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

    // The app is driven in a real browser before anyone reviews the diff,
    // so the reviewer sees a feature that has actually been used.
    if (startIndex <= 4) await runBrowserPhase(repo, task);
    haltIfAsked();

    if (startIndex <= 5) await runCodeReviewPhase(repo, task);
    haltIfAsked();

    if (startIndex <= 6) await runDocumentationPhase(repo, task);

    recordDecision(
      task,
      'done',
      task.testsFailing ? 'Pipeline complete — with failing tests' : 'Pipeline complete',
      `${task.planApproval.round} plan revision(s), ${task.modelSwaps || 0} model swap(s), review verdict: ${task.reviewResult.verdict}`
        + (task.testsFailing ? `. ${task.testFailureReason}.` : '')
    );
    setStage(task, 'done');
    stopIssueWatcher(task);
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
    browserResult: task.browserResult || null,
    browserFailing: !!task.browserFailing,
    reviewResult: task.reviewResult || null,
    documentation: task.documentationResult || null,
    decisionLog: task.decisionLog || [],
    pr: { url: task.prUrl || null, status: task.prStatus || null },
    testsFailing: !!task.testsFailing,
    pendingIssuesOrLimitations:
      (task.testsFailing ? `TESTS FAILING \u2014 ${task.testFailureReason}. The run was completed and reported rather than halted.` : null) ||
      (task.browserFailing ? `BROWSER CHECK FAILED \u2014 ${task.browserFailureReason} The feature may not work for a real user.` : null) ||
      task.blockedReason ||
      (task.reviewResult && task.reviewResult.verdict === 'ISSUES'
        ? (task.reviewResult.fixApplied
          ? 'Code review flagged issues; a fix was applied and the tests re-run, but the fix was not itself re-reviewed.'
          : 'Code review flagged issues and no fix was made.')
        : null) ||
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

  add(
    'Browser Check (the app driven like a person)',
    report.browserResult
      ? report.browserResult.skipped
        ? `Not run — ${report.browserResult.reason}.`
        : [
            report.browserResult.code === 0 ? 'RESULT: PASSING' : 'RESULT: FAILING — reported as-is; the run was completed rather than halted.',
            `App driven at: ${report.browserResult.url}`,
            `Command: ${report.browserResult.command}`,
            `Exit code: ${report.browserResult.code}`,
            `Test file: ${report.browserResult.spec}`,
            `Screenshots kept (${(report.browserResult.screenshots || []).length}): ${(report.browserResult.screenshots || []).join(', ') || 'none'}`,
            '',
            report.browserResult.output,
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

// A new story can arrive two ways: a person types it into the dashboard, or
// it appears as a GitHub issue in the repo while the run is going. Both are
// the same event to the factory, so both go through here.
function applyChangeRequest(task, text, origin) {
  const repo = repos.find((r) => r.id === task.repoId);
  if (!repo) return { error: 'Connected repo no longer exists', status: 400 };

  // A task that has not branched yet has not run a single agent, so there is
  // nothing to re-enter: recording the change request is enough, because
  // effectiveBrief() folds it into the very first prompt. Re-enqueuing here
  // would run the pipeline twice — and the window is real, since a task
  // starts the moment it is created.
  const notStarted = !task.branch;
  const inFlight = !['done', 'blocked', 'error'].includes(task.stage);
  const from = origin && origin.label ? origin.label : 'A person';

  task.changeRequests = task.changeRequests || [];
  task.changeRequests.push({
    ts: Date.now(),
    text: String(text).trim(),
    receivedAtStage: task.stage,
    absorbedFrom: 'development',
    source: (origin && origin.source) || 'dashboard',
    ...(origin && origin.issueNumber ? { issueNumber: origin.issueNumber } : {}),
  });
  floor.humanIntervention(`${from} filed a change request during ${task.stage}`);

  recordDecision(
    task,
    task.stage,
    `Change request received (#${task.changeRequests.length})${origin && origin.issueNumber ? ` from issue #${origin.issueNumber}` : ''}`,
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
    return { ok: true, queuedBehindCurrentRun: true, foldedIntoBrief: true, changeRequests: task.changeRequests.length, task };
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
  for (const key of ['development', 'testing', 'browserCheck', 'codeReview', 'documentation']) {
    const phase = getPhase(task, key);
    if (phase) {
      phase.status = 'pending';
      phase.startedAt = null;
      phase.completedAt = null;
    }
  }
  task.testResult = null;
  task.reviewResult = null;
  task.browserResult = null;
  task.browserFailing = false;
  task.browserFailureReason = null;

  task.resumeFrom = 'development';
  setStage(task, 'development');
  saveTasks();
  broadcastTask(task);
  enqueueTask(task);

  return { ok: true, queuedBehindCurrentRun: inFlight, changeRequests: task.changeRequests.length, task };
}

app.post('/api/tasks/:id/change-request', (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });

  const { text } = req.body || {};
  if (!text || !String(text).trim()) return res.status(400).json({ error: 'text is required' });

  const result = applyChangeRequest(task, text, { source: 'dashboard', label: 'A person' });
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.json({ ...result, task: serializeTask(result.task) });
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

configureModelProvider();

// Tasks on disk may predate a phase. Give them the entry before anything
// reads their phase list.
for (const t of tasks) backfillPhases(t);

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
