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
// Free models only, tried in order when the current one is rate-limited. Each
// must be free and list "tools" in supported_parameters (checked 2026-12-12).
const FALLBACK_MODELS = [
  'openrouter/nvidia/nemotron-3.5-lightning:free',
  'openrouter/meta/muse-ember-1.1:free',
  'openrouter/recursive/flint-v1.1:free',
];
// OpenRouter's daily cap counts ALL :free models together, so when this is the
// error, trying another free model cannot help and only burns more requests.
const DAILY_FREE_CAP_PATTERN = /free-models-per-day/i;
// A model that just hit a limit is skipped for this long, then becomes eligible
// again — per-minute limits recover, so no model is banned for the whole run.
const MODEL_COOLDOWN_MS = 2 * 60 * 1000;
const MAX_MODEL_SWITCHES = 15; // per agent call, so a bad day cannot loop forever
const modelCooldowns = new Map(); // model id -> epoch ms when it may be used again
// Prefixed to the prompt after a switch so the new model continues the
// interrupted work instead of redoing it from scratch.
const RESUME_NOTE = '[RESUME NOTICE] A previous attempt at this exact task was interrupted part-way because the previous model hit a rate limit or the free quota ran out. The repository may already contain some of the work. Before doing anything else, run `git status` and `git diff` to see what already exists, keep any correct work, and continue from where it stopped. Do not start over and do not duplicate files.\n\n';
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
// Per agent call. Development builds a whole feature in one call, so 5 min was too short.
// Override with OPENCODE_TIMEOUT_MINUTES.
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

// ---------- env ----------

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

// Declared after loadEnvFile so OPENCODE_BIN_DIR can be set in .env.
// On Windows the default is the exe shipped inside the global `opencode-ai` npm
// package. Override with OPENCODE_BIN_DIR (or OPENCODE_BIN for the full exe path).
const OPENCODE_BIN_DIR = process.env.OPENCODE_BIN_DIR || (process.platform === 'win32'
  ? path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'opencode-ai', 'bin')
  : path.join(os.homedir(), '.opencode', 'bin'));
const OPENCODE_BIN = process.env.OPENCODE_BIN
  || path.join(OPENCODE_BIN_DIR, process.platform === 'win32' ? 'opencode.exe' : 'opencode');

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

function appendLog(task, stage, text) {
  if (!text) return;
  const entry = { ts: Date.now(), stage, text: String(text) };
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
  if (!hasRemote(repo.path)) {
    throw new Error('This repo has no git remote configured — nothing to push to.');
  }
  appendLog(task, task.stage, `\n[factory] Pushing ${task.branch} to origin...\n`);
  await pushBranch(repo.path, task.branch);

  const title = `SF: ${task.problemStatement.slice(0, 72)}`;
  const body = [
    `Problem statement:\n${task.problemStatement}`,
    '',
    `Review verdict: ${task.reviewResult ? task.reviewResult.verdict : 'N/A'}`,
    task.testResult && !task.testResult.skipped ? `Tests: \`${task.testResult.command}\` exit ${task.testResult.code}` : 'Tests: skipped (no test command detected)',
    '',
    '_Opened by the local Software Factory dashboard._',
  ].join('\n');

  appendLog(task, task.stage, `[factory] Creating PR (base: ${task.baseBranch})...\n`);
  try {
    const pr = await createPullRequest(repo.path, task.branch, task.baseBranch, title, body);
    task.prUrl = pr.url;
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
    PATH: `${OPENCODE_BIN_DIR}${path.delimiter}${process.env.PATH || ''}`,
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

function modelAvailable(m) {
  return (modelCooldowns.get(m) || 0) <= Date.now();
}

// How often to re-check OpenRouter's free quota while a project waits on the
// daily cap. Override with SF_QUOTA_POLL_SECONDS.
const QUOTA_POLL_MS = (Number(process.env.SF_QUOTA_POLL_SECONDS) || 300) * 1000;

// Free requests left today on this OpenRouter key, or null if it cannot be read
// (network error, no key, or a key without a free-tier counter).
async function freeQuotaRemaining() {
  try {
    const key = process.env.OPENROUTER_API_KEY;
    if (!key) return null;
    const res = await fetch('https://openrouter.ai/api/v1/auth/key', {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const j = await res.json();
    const r = j && j.data && j.data.free_model_daily_requests;
    return r && typeof r.remaining === 'number' ? r.remaining : null;
  } catch (e) {
    return null;
  }
}

function runOpenCode(repoPath, prompt, task, phaseKey, attempt = 0, resumed = false) {
  return new Promise((resolve, reject) => {
    const configuredModel = agentModels[phaseKey] || DEFAULT_AGENT_MODEL;
    task.phaseModelUsed = task.phaseModelUsed || {};
    const chain = [...new Set([configuredModel, ...FALLBACK_MODELS])];
    let model = task.phaseModelUsed[phaseKey] || configuredModel;
    // If the model this agent was using is still cooling down, start on one that isn't.
    if (!modelAvailable(model)) model = chain.find(modelAvailable) || model;
    const effectivePrompt = (attempt > 0 || resumed) ? RESUME_NOTE + prompt : prompt;
    const child = spawn(OPENCODE_BIN, ['run', '-m', model, '--auto', '--dir', repoPath, effectivePrompt], {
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

      const combined = out + err;
      const rateLimited = RATE_LIMIT_PATTERNS.some((p) => p.test(combined));
      if (code !== 0 && rateLimited && DAILY_FREE_CAP_PATTERN.test(combined)) {
        // The cap is shared by every :free model, so switching cannot help.
        // Pause here, poll the quota, and resume the same phase when it frees up.
        const label = AGENT_LABELS[phaseKey] || phaseKey;
        // The OpenRouter daily cap does not apply to other providers (e.g. the
        // buildathon endpoint), so if one is in the chain, use it instead of waiting.
        const otherProvider = chain.find((m) => !m.startsWith('openrouter/') && m !== model && modelAvailable(m));
        if (otherProvider && attempt < MAX_MODEL_SWITCHES) {
          appendLog(task, task.stage, `\n[factory] ${label}: OpenRouter's free quota is used up — switching to ${otherProvider} and resuming where it left off.\n`);
          task.phaseModelUsed[phaseKey] = otherProvider;
          task.modelSwaps = (task.modelSwaps || 0) + 1;
          const ph = getPhase(task, phaseKey);
          if (ph) ph.model = otherProvider;
          saveTasks();
          resolve(runOpenCode(repoPath, prompt, task, phaseKey, attempt + 1));
          return;
        }
        const every = QUOTA_POLL_MS >= 60000 ? `${Math.round(QUOTA_POLL_MS / 60000)} min` : `${Math.round(QUOTA_POLL_MS / 1000)} s`;
        task.waitingForQuota = { since: Date.now(), checkedAt: null, nextCheckAt: Date.now() + QUOTA_POLL_MS };
        appendLog(task, task.stage, `\n[factory] ${label}: OpenRouter's daily free-model quota is used up (shared by all free models). Waiting — checking every ${every} and resuming automatically.\n`);
        saveTasks();
        broadcastTask(task);
        (async () => {
          for (;;) {
            await new Promise((r) => setTimeout(r, QUOTA_POLL_MS));
            if (task.finishRequested) {
              task.waitingForQuota = null;
              reject(finishNowError(task.stage));
              return;
            }
            const remaining = await freeQuotaRemaining();
            task.waitingForQuota.checkedAt = Date.now();
            task.waitingForQuota.nextCheckAt = Date.now() + QUOTA_POLL_MS;
            if (remaining === null || remaining > 0) break; // unknown: just try
            appendLog(task, task.stage, `[factory] ${label}: free quota still used up (0 left) — next check in ${every}.\n`);
            saveTasks();
            broadcastTask(task);
          }
          const waitedMin = Math.round((Date.now() - task.waitingForQuota.since) / 60000);
          task.waitingForQuota = null;
          modelCooldowns.clear();
          appendLog(task, task.stage, `[factory] ${label}: free quota available again after ~${waitedMin} min — resuming.\n`);
          saveTasks();
          broadcastTask(task);
          resolve(runOpenCode(repoPath, prompt, task, phaseKey, attempt, true));
        })();
        return;
      }
      if (code !== 0 && rateLimited) {
        const label = AGENT_LABELS[phaseKey] || phaseKey;
        modelCooldowns.set(model, Date.now() + MODEL_COOLDOWN_MS);
        if (attempt >= MAX_MODEL_SWITCHES) {
          reject(new Error(`${label} kept hitting free-model rate limits after ${attempt} model switches. Try again later.`));
          return;
        }
        // Next free model that isn't cooling down, preferring the one after this
        // in the chain so a sticky model doesn't get retried straight away.
        const after = chain.slice(chain.indexOf(model) + 1).concat(chain.slice(0, chain.indexOf(model)));
        let next = after.find(modelAvailable);
        let waitMs = 0;
        if (!next) {
          // Every free model is cooling down: wait for the soonest, then resume.
          next = chain.slice().sort((a, b) => (modelCooldowns.get(a) || 0) - (modelCooldowns.get(b) || 0))[0];
          waitMs = Math.max(0, (modelCooldowns.get(next) || 0) - Date.now());
        }
        const go = () => {
          if (task.finishRequested) { reject(finishNowError(task.stage)); return; }
          appendLog(task, task.stage, `\n[factory] ${label}: switched ${model} -> ${next} (free). Resuming where it left off.\n`);
          task.phaseModelUsed[phaseKey] = next;
          task.modelSwaps = (task.modelSwaps || 0) + 1;
          const phase = getPhase(task, phaseKey);
          if (phase) phase.model = next;
          saveTasks();
          resolve(runOpenCode(repoPath, prompt, task, phaseKey, attempt + 1));
        };
        if (waitMs > 0) {
          appendLog(task, task.stage, `\n[factory] ${label}: all free models are rate-limited — waiting ${Math.ceil(waitMs / 1000)}s, then resuming on ${next}.\n`);
          setTimeout(go, waitMs);
        } else {
          go();
        }
        return;
      }
      if (timedOut) {
        reject(new Error(`opencode timed out after ${OPENCODE_TIMEOUT_MS / 60000} minutes (set OPENCODE_TIMEOUT_MINUTES to raise it)`));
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
    : 'If one genuinely important piece of information is missing or ambiguous, ask EXACTLY ONE short, specific clarifying question and output NOTHING else, in exactly this format (one line, no other text):\nQUESTION: <your question>\n\nOtherwise, if you already have enough information, write the full requirements document (restated problem, features, acceptance criteria) and end with the line REQUIREMENTS_READY on its own.';
  return [
    'You are the Business Analyst in a software factory pipeline.',
    'Your job: understand the requirement, identify real gaps, and produce clear requirement documentation.',
    'Ask only when truly necessary — do not interrupt for anything you could reasonably assume. Never ask more than one question at a time.',
    instruction,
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
    'Make the smallest reasonable set of changes to satisfy it. Do not add features or files beyond what the problem statement requires.',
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

function buildTestingAgentPrompt(problemStatement, task) {
  const isBug = task && task.kind === 'bug';
  const lines = [
    'You are the Testing agent in a software factory pipeline, acting as a senior QA engineer with 15 years of experience testing web apps, mobile apps and backends. Do not change implementation code.',
    'Test this change by hand against the RUNNING application, the way a careful human tester would. Do not install any new packages, browsers or tools: use only what the project and this machine already have (the app itself, curl, or node/python built-ins).',
    '',
    'PROCEDURE',
    '1. Read the problem statement and the code. Write numbered test cases (TC-01, TC-02, ...). Cover the happy path, boundary values, invalid and empty input, error handling, permissions/roles if the app has them, state transitions, and anything risky you can see (time zones, concurrency, repeated actions, data persistence).',
    '2. Start the app (find the start command in package.json or the README). Use a free port via the PORT environment variable. Run it in the background and wait until it responds. Keep any scratch files in the OS temp folder, never in the repository.',
    '3. Execute EVERY test case against the live app. Send real requests and read the real responses; for pages, fetch the HTML/JS and check the actual content. Record what actually happened. Never mark a case PASS without evidence (status code, response body, or observed output).',
    '4. Stop the app process you started.',
    '5. Only add or extend automated test files if there is a real coverage gap. Do not pad with redundant tests.',
    '',
    'OUTPUT FORMAT',
    'A markdown table with columns: ID | Test case | Steps | Expected | Actual | Result (PASS or FAIL). Then one line: SUMMARY: <n> passed, <m> failed.',
    'BUG REPORTING: for each genuine, reproducible defect you confirmed while testing, end your response with one SINGLE line, exactly in the form',
    'BUG: <short title> | Steps to reproduce: <steps>. Expected: <expected>. Actual: <actual>. Severity: <Critical|High|Medium|Low>',
    'Report at most 3, most severe first. Do not report style nits or missing features that are out of scope. If you found no defects, write no BUG lines.',
  ];
  if (isBug) {
    lines.push(
      '',
      'RETEST: this ticket was filed for the bug described in the problem statement below, and Development has tried to fix it. FIRST re-run that bug\'s exact reproduction steps against the running app and decide whether it is fixed. Then run a few regression checks around the fixed area. End your response with exactly one line, either "RETEST: PASS" or "RETEST: FAIL". Do not file new BUG lines for this same defect.'
    );
  }
  lines.push('', 'Problem statement:', problemStatement);
  return lines.join('\n');
}

function buildCodeReviewPrompt(problemStatement, diff) {
  return [
    'You are the Code Review agent in a software factory pipeline. Review the following diff against the problem statement.',
    'Check for: stub/placeholder code, missing error handling at I/O boundaries, hardcoded secrets, coding-standard issues, and whether the diff actually satisfies the problem statement.',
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

// Returns true on success, false if blocked (tests still failing).
// When a bug ticket finishes, say so on the project that filed it, so the pair
// reads as one story: found by Testing -> fixed by Development -> retested -> Done.
function markBugTicketDone(task) {
  if (task.kind !== 'bug' || !task.parentId) return;
  const parent = tasks.find((t) => t.id === task.parentId);
  if (!parent) return;
  const entry = (parent.bugTickets || []).find((b) => b.id === task.id);
  if (entry) entry.status = 'done';
  appendLog(parent, parent.stage, `\n[factory] Bug ticket "${(entry && entry.title) || task.slug}" is fixed, retested and Done.\n`);
  saveTasks();
  broadcastTask(parent);
}

const MAX_BUG_TICKETS_PER_RUN = 3;

// Bugs the Testing agent reported as "BUG: <title> | <details>" lines.
function parseBugReports(text) {
  const clean = String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
  const found = [];
  const re = /^[ \t>*-]*BUG:[ \t]*(.+?)[ \t]*\|[ \t]*(.+)$/gim;
  let m;
  while ((m = re.exec(clean)) && found.length < MAX_BUG_TICKETS_PER_RUN) {
    const title = m[1].trim().replace(/\s+/g, ' ').slice(0, 100);
    const details = m[2].trim().slice(0, 1500);
    // The prompt's own format example must never become a ticket.
    if (!title || title.includes('<') || title.includes('>') || details.startsWith('<')) continue;
    found.push({ title, details });
  }
  return found;
}

// Files each reported bug as a new project with the title "BUG: <title>". It is
// queued like any other project, so it runs the whole lifecycle from the start
// and, sitting behind this run in the repo's queue, branches off main AFTER
// this project has merged.
//
// Bounded on purpose: a bug ticket's own Testing run does not file more
// tickets (otherwise one flaky finding could spawn bugs forever), at most
// MAX_BUG_TICKETS_PER_RUN per run, and a bug already open is not filed twice.
function fileBugTickets(repo, task, agentText) {
  const reports = parseBugReports(agentText);
  if (!reports.length) return;
  if (task.kind === 'bug') {
    appendLog(task, 'testing', `[factory] Testing found ${reports.length} more defect(s), but bug tickets do not file further bugs. Noted here instead: ${reports.map((r) => r.title).join('; ')}\n`);
    return;
  }
  task.bugTickets = task.bugTickets || [];
  const norm = (s) => String(s).toLowerCase().replace(/^bug:\s*/, '').replace(/[^a-z0-9]+/g, ' ').trim();
  for (const bug of reports) {
    const open = tasks.some((t) => t.repoId === task.repoId && !['done', 'blocked', 'error'].includes(t.stage) && norm(t.problemStatement.split('\n')[0]) === norm(bug.title));
    const alreadyFiled = task.bugTickets.some((b) => norm(b.title) === norm(bug.title));
    if (open || alreadyFiled) {
      appendLog(task, 'testing', `[factory] Bug "${bug.title}" is already an open ticket — not filing it again.\n`);
      continue;
    }
    const origin = String(task.problemStatement || '').split('\n')[0].slice(0, 80);
    const statement = [
      `BUG: ${bug.title}`,
      '',
      bug.details,
      '',
      `Found by the Testing agent while working on "${origin}" (${task.slug}). Reproduce it, fix the root cause, and add a regression test.`,
    ].join('\n');
    const ticket = createAndQueueTask(task.repoId, statement, task.handsOff, { kind: 'bug', parentId: task.id, parentSlug: task.slug });
    task.bugTickets.push({ id: ticket.id, slug: ticket.slug, title: bug.title, status: 'open' });
    recordDecision(task, 'testing', `Bug ticket filed: BUG: ${bug.title}`, bug.details.slice(0, 300));
    appendLog(task, 'testing', `[factory] Filed ticket "BUG: ${bug.title}" (${ticket.slug}) — it starts from the beginning of the pipeline after this project.\n`);
  }
  saveTasks();
  broadcastTask(task);
}

async function runTestingPhase(repo, task) {
  setStage(task, 'testing');
  setPhase(task, 'testing', 'active');

  let coverageResult = await runOpenCode(repo.path, buildTestingAgentPrompt(effectiveBrief(task), task), task, 'testing');
  commitIfChanges(repo.path, `SF: ${task.slug} - testing (coverage)`);

  // A bug ticket is only done when its bug is really gone. The Testing agent
  // re-runs the reproduction steps (RETEST: PASS/FAIL); on FAIL, Development
  // gets the evidence and tries again, then Testing retests — bounded.
  if (task.kind === 'bug') {
    const retestVerdict = (text) => {
      const m = /RETEST:\s*(PASS|FAIL)/i.exec(String(text || '').replace(/\x1b\[[0-9;]*m/g, ''));
      return m ? m[1].toUpperCase() : 'UNKNOWN';
    };
    let verdict = retestVerdict(coverageResult.text);
    let round = 0;
    while (verdict === 'FAIL' && round < MAX_TEST_RETRIES) {
      round++;
      appendLog(task, 'testing', `[factory] Retest FAILED — the bug is still reproducible. Development fixing it (${round}/${MAX_TEST_RETRIES}), then Testing retests.\n`);
      recordDecision(task, 'testing', `Retest failed (round ${round})`, truncate(coverageResult.text || '', 300));
      await runOpenCode(repo.path, buildDevelopmentFixPrompt(effectiveBrief(task), `The Testing agent retested this bug after the previous fix and it is STILL reproducible. Testing report:\n${truncate(coverageResult.text || '', 2500)}`), task, 'development');
      commitIfChanges(repo.path, `SF: ${task.slug} - bug fix attempt ${round}`);
      coverageResult = await runOpenCode(repo.path, buildTestingAgentPrompt(effectiveBrief(task), task), task, 'testing');
      commitIfChanges(repo.path, `SF: ${task.slug} - testing (retest ${round})`);
      verdict = retestVerdict(coverageResult.text);
    }
    if (verdict === 'FAIL') {
      task.blockedReason = 'Bug still reproducible after max fix attempts';
      recordDecision(task, 'testing', 'Blocked', task.blockedReason);
      setPhase(task, 'testing', 'blocked');
      setStage(task, 'blocked');
      return false;
    }
    if (verdict === 'UNKNOWN') appendLog(task, 'testing', '[factory] Testing did not state a RETEST verdict; continuing on the automated test result.\n');
    recordDecision(task, 'testing', `Bug retest: ${verdict}`, truncate(coverageResult.text || '', 300));
  }

  task.manualTestReport = truncate(String(coverageResult.text || '').replace(/\x1b\[[0-9;]*m/g, ''), 6000);
  recordDecision(task, 'testing', 'Manual testing executed', truncate(coverageResult.text || '', 300));
  fileBugTickets(repo, task, coverageResult.text);

  const toolchain = detectToolchain(repo.path);
  task.ecosystem = toolchain.ecosystem;
  if (!task.testCommand) task.testCommand = toolchain.test;
  if (!task.testCommand) {
    appendLog(task, 'testing', 'No test command detected for this repo — skipping test execution.\n');
    task.testResult = { skipped: true };
    setPhaseOutput(task, 'testing', `No test command detected.${task.manualTestReport ? `\n\nManual test report:\n${task.manualTestReport}` : ''}`);
    setPhase(task, 'testing', 'complete');
    return true;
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
      setPhaseOutput(task, 'testing', `${task.testCommand} — passed${task.manualTestReport ? `\n\nManual test report:\n${task.manualTestReport}` : ''}`);
      setPhase(task, 'testing', 'complete');
      return true;
    }

    recordDecision(task, 'testing', `Tests failed (attempt ${attempt})`, truncate(testRun.output, 300));
    attempt++;
    if (attempt > MAX_TEST_RETRIES) break;
    appendLog(task, 'testing', `Tests failed — Development agent attempting fix (${attempt}/${MAX_TEST_RETRIES}).\n`);
    await runOpenCode(repo.path, buildDevelopmentFixPrompt(effectiveBrief(task), task.testResult.output), task, 'development');
    commitIfChanges(repo.path, `SF: ${task.slug} - fix attempt ${attempt}`);
  }

  task.blockedReason = 'Tests still failing after max fix attempts';
  recordDecision(task, 'testing', 'Blocked', task.blockedReason);
  setPhase(task, 'testing', 'blocked');
  setStage(task, 'blocked');
  return false;
}

// Returns 'blocked' if a review-driven fix broke tests, otherwise undefined.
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
        task.blockedReason = 'Review-driven fix broke previously-passing tests';
        recordDecision(task, 'codeReview', 'Blocked', task.blockedReason);
        setPhase(task, 'codeReview', 'blocked');
        setStage(task, 'blocked');
        return 'blocked';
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
    if (task.stage !== 'error') task.failedStage = task.stage; // where Retry re-enters
    task.stage = 'error';
    task.error = String((e && e.message) || e);
    closeOpenPhases(task);
    appendLog(task, 'error', task.error);
    saveTasks();
    broadcastTask(task);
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
    return;
  }

  // A task that already has a branch is being RESUMED — either because the
  // server restarted while it was paused (awaiting_clarification/
  // awaiting_approval) or while a phase was actively running. Either way,
  // re-running the whole pipeline from the top would re-create the branch,
  // re-run already-complete phases, and re-ask already-answered questions.
  // Detect it and pick up where the persisted state says we left off.
  const resuming = !!task.branch;
  task.waitingForQuota = null; // a wait never survives a (re)start of the run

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
    const crCount = (task.changeRequests || []).length;
    appendLog(task, task.resumeFrom, `\n[factory] Re-entering at ${task.resumeFrom}${crCount ? ` with ${crCount} change request(s) applied` : ''}.\n`);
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

    let testsOk = true;
    if (startIndex <= 3) testsOk = await runTestingPhase(repo, task);
    if (!testsOk) return;
    haltIfAsked();

    let reviewOutcome;
    if (startIndex <= 4) reviewOutcome = await runCodeReviewPhase(repo, task);
    if (reviewOutcome === 'blocked') return;
    haltIfAsked();

    if (startIndex <= 5) await runDocumentationPhase(repo, task);

    recordDecision(
      task,
      'done',
      'Pipeline complete',
      `${task.planApproval.round} plan revision(s), ${task.modelSwaps || 0} model swap(s), review verdict: ${task.reviewResult.verdict}`
    );
    setStage(task, 'done');
    markBugTicketDone(task);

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
    pendingIssuesOrLimitations:
      task.blockedReason ||
      (task.reviewResult && task.reviewResult.verdict === 'ISSUES' ? 'Code review flagged issues that were accepted after max retry attempts.' : null) ||
      null,
    finalStatus: task.stage,
  };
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

// One way to create a project, shared by the form and by the Testing agent
// filing a bug ticket, so a bug ticket starts exactly like any other (queued,
// then the full pipeline from the top).
function createAndQueueTask(repoId, problemStatement, handsOff, extra = {}) {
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
    ...extra,
  };
  tasks.push(task);
  saveTasks();
  broadcast('task-created', serializeTask(task));
  enqueueTask(task);
  return task;
}

app.post('/api/tasks', (req, res) => {
  const { repoId, problemStatement, handsOff } = req.body || {};
  if (!repoId || !problemStatement) return res.status(400).json({ error: 'repoId and problemStatement are required' });
  const repo = repos.find((r) => r.id === repoId);
  if (!repo) return res.status(404).json({ error: 'repo not found' });
  // A ticket logged by hand with a "BUG:" title is a bug ticket too: same badge,
  // and its Testing phase retests the reproduction instead of just reviewing.
  const extra = /^\s*BUG:/i.test(problemStatement) ? { kind: 'bug' } : {};
  res.json(serializeTask(createAndQueueTask(repoId, problemStatement, handsOff, extra)));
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

// Retry a project that stopped in Error. It continues on the same branch from
// the phase that failed: phases that completed keep their output, so nothing
// already paid for (in free-model requests) is redone.
const RETRY_STAGE_FOR_PHASE = {
  businessAnalyst: 'businessAnalysis',
  architect: 'architecture',
  development: 'development',
  testing: 'testing',
  codeReview: 'codeReview',
  documentation: 'documentation',
};
app.post('/api/tasks/:id/retry', (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  if (task.stage !== 'error') {
    return res.status(400).json({ error: `Only a project in Error can be retried (currently: ${task.stage})` });
  }
  const repo = repos.find((r) => r.id === task.repoId);
  if (!repo) return res.status(400).json({ error: 'Connected repo no longer exists' });

  const previousError = task.error;
  task.retryCount = (task.retryCount || 0) + 1;
  task.error = null;
  task.finishRequested = false;
  task.phaseModelUsed = {}; // start each agent on its configured model again
  task.prError = null;

  if (!task.branch) {
    // Failed before it branched: nothing to continue, so it simply starts over.
    appendLog(task, 'businessAnalysis', `\n[factory] Retry #${task.retryCount}: the run failed before it started work, so it starts from the beginning.\n`);
    task.resumeFrom = null;
    setStage(task, 'queued');
    enqueueTask(task);
    return res.json({ ok: true, restartedFrom: 'businessAnalyst', task: serializeTask(task) });
  }

  // First phase that did not finish is the one to re-run.
  const failedKey = AGENT_KEYS.find((k) => {
    const p = getPhase(task, k);
    return p && p.status !== 'complete' && p.status !== 'skipped';
  }) || 'documentation';
  const fromIndex = AGENT_KEYS.indexOf(failedKey);
  AGENT_KEYS.slice(fromIndex).forEach((k) => {
    const phase = getPhase(task, k);
    if (phase) {
      phase.status = 'pending';
      phase.startedAt = null;
      phase.completedAt = null;
    }
  });
  if (fromIndex <= AGENT_KEYS.indexOf('testing')) task.testResult = null;
  if (fromIndex <= AGENT_KEYS.indexOf('codeReview')) task.reviewResult = null;

  const stageKey = RETRY_STAGE_FOR_PHASE[failedKey];
  recordDecision(task, stageKey, `Retry #${task.retryCount}`,
    `Re-entering at ${AGENT_LABELS[failedKey]} on ${task.branch}. Previous error: ${String(previousError || '').replace(/\x1b\[[0-9;]*m/g, '').slice(0, 200)}`);
  appendLog(task, stageKey, `\n[factory] Retry #${task.retryCount}: continuing at ${AGENT_LABELS[failedKey]} on ${task.branch}.\n`);
  task.resumeFrom = stageKey;
  setStage(task, stageKey);
  enqueueTask(task);
  res.json({ ok: true, restartedFrom: failedKey, task: serializeTask(task) });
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
  res.json(buildReportData(task, repo));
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
  meta(`Generated ${new Date(Date.now()).toUTCString()} · Teen Tigada`);

  h2('1. Project Overview');
  body(`Repository: ${report.projectOverview.repo || 'N/A'}`);
  body(`Status: ${report.projectOverview.status}`);
  body(`Run mode: ${report.projectOverview.handsOff ? 'Hands-Off (fully autonomous)' : 'Interactive (human clarifications/approval)'}`);

  h2('2. Original Requirements');
  body(report.projectOverview.problemStatement);

  h2('3. Clarifications & Decisions (Plan Mode)');
  if (report.clarifications.length === 0) {
    body('No clarifying questions were needed.');
  } else {
    report.clarifications.forEach((c, i) => {
      body(`Q${i + 1}: ${c.question}`);
      body(`A${i + 1}: ${c.answer}`);
    });
  }

  h2('4. Execution Plan');
  body(
    report.planApproval
      ? `Approval status: ${report.planApproval.status} (${report.planApproval.round} revision round(s))`
      : 'N/A'
  );

  h2('5. Phase Details');
  report.phases.forEach((p) => {
    body(`${p.agent} — ${p.status}${p.model ? ` — model: ${p.model}` : ''}`);
  });

  h2('6. Architecture & Technical Decisions');
  body(report.planApproval ? report.planApproval.architectureDoc : 'N/A');

  h2('7. Development Summary');
  const devPhase = report.phases.find((p) => p.name === 'development');
  body(devPhase ? devPhase.output : 'N/A');

  h2('8. Testing Performed & Results');
  body(
    report.testResult
      ? report.testResult.skipped
        ? 'Skipped — no test command detected.'
        : `Command: ${report.testResult.command}\nExit code: ${report.testResult.code}\n\n${report.testResult.output}`
      : 'N/A'
  );

  h2('9. Code Review Findings & Resolutions');
  body(report.reviewResult ? `Verdict: ${report.reviewResult.verdict}\n\n${report.reviewResult.findings}` : 'N/A');

  h2('10. Documentation Summary');
  body(report.documentation || 'N/A');

  h2('11. Pending Issues / Limitations');
  body(report.pendingIssuesOrLimitations || 'None identified.');

  h2('12. Final Completion Status');
  body(`${report.finalStatus}${report.pr.url ? ` — PR: ${report.pr.url} (${report.pr.status})` : ''}`);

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
});
