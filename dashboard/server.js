const express = require('express');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const WORKSPACE_ROOT = path.join(ROOT, '..');
const DATA_DIR = path.join(ROOT, 'data');
const REPOS_FILE = path.join(DATA_DIR, 'repos.json');
const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');
const ENV_FILE = path.join(WORKSPACE_ROOT, '.env');

const PRIMARY_MODEL = 'openrouter/particle-ai/particle-1:free';
const FALLBACK_MODEL = 'openrouter/meta/muse-ember-1.1:free';
const RATE_LIMIT_PATTERNS = [
  /rate-?limited/i,
  /rate limit exceeded/i,
  /free-models-per-day/i,
  /no endpoints found that support tool use/i,
];
const MAX_TEST_RETRIES = 2;
const MAX_REVIEW_RETRIES = 1;
const OPENCODE_TIMEOUT_MS = 5 * 60 * 1000;
const TEST_TIMEOUT_MS = 2 * 60 * 1000;
const GH_TIMEOUT_MS = 60 * 1000;
const OPENCODE_BIN_DIR = '/Users/coditas/.opencode/bin';
const MAX_LOG_LINES = 500;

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

if (!process.env.OPENROUTER_API_KEY) {
  console.warn('WARNING: OPENROUTER_API_KEY not set (checked env and ' + ENV_FILE + '). opencode calls will fail.');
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

function saveRepos() { saveJson(REPOS_FILE, repos); }
function saveTasks() { saveJson(TASKS_FILE, tasks); }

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

function appendLog(task, stage, text) {
  if (!text) return;
  const entry = { ts: Date.now(), stage, text: String(text) };
  task.log.push(entry);
  if (task.log.length > MAX_LOG_LINES) task.log = task.log.slice(-MAX_LOG_LINES);
  saveTasks();
  broadcast('log', { taskId: task.id, stage, text: entry.text, ts: entry.ts });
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

// ---------- git helpers ----------

function git(repoPath, args) {
  return execSync(`git ${args}`, { cwd: repoPath, encoding: 'utf8' });
}

function isGitRepo(repoPath) {
  return fs.existsSync(path.join(repoPath, '.git'));
}

function slugify(text) {
  return (text || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 40) || 'task';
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
// Deliberately NOT part of the auto-advancing pipeline. Each of these only
// runs when a human clicks the corresponding button in the dashboard UI —
// pushing and merging are visible/hard-to-reverse actions on a shared
// branch, so each instance gets its own explicit human trigger rather than
// a standing automated policy.

function hasRemote(repoPath) {
  try {
    return git(repoPath, 'remote').trim().length > 0;
  } catch (e) {
    return false;
  }
}

// Optional per-process credential override — lets `gh`/`git push` operate as
// a DIFFERENT GitHub account than whatever `gh auth status` shows as active
// on this machine, without ever touching that global/keyring state. Only
// applied for the single repo this was introduced for
// (chetan-coditas/ai-software-factory_cg); if you connect a repo under a
// different account later, this same single override would need to become
// per-repo rather than global — known limitation, not yet needed with one
// repo in play.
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
      // Passed as a one-off `-c` config override on this single invocation —
      // never written to .git/config or any other file on disk.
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

// ---------- test detection ----------

function detectTestCommand(repoPath) {
  try {
    if (fs.existsSync(path.join(repoPath, 'package.json'))) {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8'));
      const testScript = pkg.scripts && pkg.scripts.test;
      if (testScript && !/no test specified/i.test(testScript)) return 'npm test';
    }
    if (fs.existsSync(path.join(repoPath, 'Package.swift'))) return 'swift test';
    if (fs.existsSync(path.join(repoPath, 'go.mod'))) return 'go test ./...';
    if (fs.existsSync(path.join(repoPath, 'Gemfile'))) return 'bundle exec rspec';
    if (
      fs.existsSync(path.join(repoPath, 'pytest.ini')) ||
      fs.existsSync(path.join(repoPath, 'pyproject.toml')) ||
      fs.existsSync(path.join(repoPath, 'setup.cfg'))
    ) {
      try {
        execSync('python3 -m pytest --version', { cwd: repoPath, stdio: 'ignore' });
        return 'python3 -m pytest';
      } catch (e) {
        return 'python3 -m unittest discover';
      }
    }
    // fallback: any test_*.py / *_test.py in repo root
    const entries = fs.readdirSync(repoPath);
    if (entries.some((f) => /^test_.*\.py$/.test(f) || /_test\.py$/.test(f))) {
      return 'python3 -m unittest discover';
    }
  } catch (e) {
    // fall through to null
  }
  return null;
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

// ---------- opencode runner (with automatic free-model fallback) ----------

function buildEnv() {
  return {
    ...process.env,
    PATH: `${OPENCODE_BIN_DIR}:${process.env.PATH || ''}`,
  };
}

function runOpenCode(repoPath, prompt, task) {
  return new Promise((resolve, reject) => {
    const model = task.modelUsed || PRIMARY_MODEL;
    const child = spawn(path.join(OPENCODE_BIN_DIR, 'opencode'), ['run', '-m', model, '--auto', '--dir', repoPath, prompt], {
      cwd: repoPath,
      env: buildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), OPENCODE_TIMEOUT_MS);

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
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const combined = out + err;
      const rateLimited = RATE_LIMIT_PATTERNS.some((p) => p.test(combined));
      if (code !== 0 && rateLimited && model === PRIMARY_MODEL) {
        appendLog(task, task.stage, `\n[factory] Primary model rate-limited — retrying with fallback ${FALLBACK_MODEL}\n`);
        task.modelUsed = FALLBACK_MODEL;
        task.modelSwaps = (task.modelSwaps || 0) + 1;
        saveTasks();
        resolve(runOpenCode(repoPath, prompt, task));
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

function truncate(text, max) {
  if (!text) return text;
  return text.length > max ? text.slice(0, max) + '\n...[truncated]' : text;
}

// ---------- prompt builders ----------

function buildPlanPrompt(problemStatement) {
  return [
    'You are the Architect in a software factory pipeline. Do NOT write any implementation code yet.',
    'Restate the problem statement in your own words, list explicit requirements, list constraints, and list any open questions or ambiguities (write "None." if genuinely none — do not invent questions that do not exist).',
    'Propose one implementation approach and name the riskiest part of the problem.',
    'Write all of this to a new file called SF_PLAN.md in the repository root (create it; do not touch any other file).',
    'End your response with exactly two lines, in this exact format:',
    'APPROACH: <one-sentence summary of the chosen approach>',
    'RISK: <one-sentence summary of the riskiest part, or "None." if genuinely none>',
    '',
    'Problem statement:',
    problemStatement,
  ].join('\n');
}

function buildCodingPrompt(problemStatement, planText) {
  return [
    'You are the Developer in a software factory pipeline. Implement the following problem statement in this repository.',
    'A plan was already written to SF_PLAN.md in this repo by the Architect — read it first and follow its chosen approach.',
    'Make the smallest reasonable set of changes to satisfy it, including tests if the repo has a test setup.',
    'Do not add features or files beyond what the problem statement requires.',
    '',
    'Problem statement:',
    problemStatement,
    '',
    'Plan (SF_PLAN.md):',
    truncate(planText || '(no plan available)', 2000),
  ].join('\n');
}

function buildFixPrompt(problemStatement, failureOutput) {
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

function buildReviewPrompt(problemStatement, diff) {
  return [
    'You are the QA reviewer in a software factory pipeline. Review the following diff against the problem statement.',
    'Check for: stub/placeholder code, missing error handling at I/O boundaries, hardcoded secrets, and whether the diff actually satisfies the problem statement.',
    'End your response with exactly one line, either "VERDICT: CLEAN" or "VERDICT: ISSUES", summarizing your overall finding.',
    '',
    'Problem statement:',
    problemStatement,
    '',
    'Diff:',
    truncate(diff, 6000) || '(no diff produced)',
  ].join('\n');
}

function buildReviewFixPrompt(problemStatement, reviewFindings) {
  return [
    'The QA reviewer flagged issues with the previous implementation. Address them.',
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

// ---------- pipeline ----------

const repoQueues = new Map();

function enqueueTask(task) {
  const prev = repoQueues.get(task.repoId) || Promise.resolve();
  const next = prev.then(() => runTask(task)).catch((e) => {
    task.stage = 'error';
    task.error = String((e && e.message) || e);
    appendLog(task, 'error', task.error);
    saveTasks();
    broadcastTask(task);
  });
  repoQueues.set(task.repoId, next);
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

  // Always branch from the repo's recorded default branch, not whatever is
  // currently checked out — a previous task that errored/got killed mid-run
  // can leave the working tree on its own now-abandoned branch, and the next
  // task must not silently build on top of that.
  task.baseBranch = repo.defaultBranch || git(repo.path, 'rev-parse --abbrev-ref HEAD').trim();
  try {
    git(repo.path, `checkout ${task.baseBranch}`);
  } catch (e) {
    throw new Error(`Could not check out default branch ${task.baseBranch} before starting: ${e.message}`);
  }
  setStage(task, 'plan');
  task.branch = createTaskBranch(repo.path, task.slug);
  appendLog(task, 'plan', `Created branch ${task.branch} off ${task.baseBranch}\n`);

  const planResult = await runOpenCode(repo.path, buildPlanPrompt(task.problemStatement), task);
  commitIfChanges(repo.path, `SF: ${task.slug} - plan`);
  const approachMatch = /APPROACH:\s*(.*)/i.exec(planResult.text || '');
  const riskMatch = /RISK:\s*(.*)/i.exec(planResult.text || '');
  task.planResult = {
    raw: truncate(planResult.text || '', 3000),
    approach: approachMatch ? approachMatch[1].trim() : null,
    risk: riskMatch ? riskMatch[1].trim() : null,
  };
  saveTasks();
  recordDecision(task, 'plan', 'Approach chosen', task.planResult.approach || '(no APPROACH line parsed from plan output)');
  if (task.planResult.risk && !/^none\.?$/i.test(task.planResult.risk)) {
    recordDecision(task, 'plan', 'Risk identified', task.planResult.risk);
  }

  let testPass = false;
  let lastTestOutput = '';
  let attempt = 0;

  while (attempt <= MAX_TEST_RETRIES) {
    setStage(task, 'coding');
    const prompt = attempt === 0 ? buildCodingPrompt(task.problemStatement, task.planResult.raw) : buildFixPrompt(task.problemStatement, lastTestOutput);
    await runOpenCode(repo.path, prompt, task);
    commitIfChanges(repo.path, attempt === 0 ? `SF: ${task.slug} - implement` : `SF: ${task.slug} - fix attempt ${attempt}`);

    setStage(task, 'testing');
    if (!task.testCommand) task.testCommand = detectTestCommand(repo.path);
    if (!task.testCommand) {
      appendLog(task, 'testing', 'No test command detected for this repo — skipping testing stage.\n');
      task.testResult = { skipped: true };
      testPass = true;
      break;
    }
    appendLog(task, 'testing', `$ ${task.testCommand}\n`);
    const testRun = await runShellCommand(repo.path, task.testCommand, TEST_TIMEOUT_MS);
    lastTestOutput = testRun.output;
    task.testResult = { command: task.testCommand, code: testRun.code, output: truncate(testRun.output, 4000) };
    appendLog(task, 'testing', testRun.output + '\n');
    saveTasks();

    if (testRun.code === 0) {
      testPass = true;
      recordDecision(
        task,
        'testing',
        'Tests passed',
        attempt === 0 ? `\`${task.testCommand}\` passed on the first attempt` : `\`${task.testCommand}\` passed after ${attempt} fix attempt(s)`
      );
      break;
    }
    recordDecision(task, 'testing', `Tests failed (attempt ${attempt})`, truncate(testRun.output, 300));
    attempt++;
    if (attempt <= MAX_TEST_RETRIES) {
      appendLog(task, 'testing', `Tests failed — attempting fix (${attempt}/${MAX_TEST_RETRIES}).\n`);
    }
  }

  if (!testPass) {
    task.blockedReason = 'Tests still failing after max fix attempts';
    recordDecision(task, 'testing', 'Blocked', task.blockedReason);
    setStage(task, 'blocked');
    return;
  }

  let reviewAttempt = 0;
  while (true) {
    setStage(task, 'review');
    const diff = diffAgainstBase(repo.path, task.baseBranch);
    const reviewResult = await runOpenCode(repo.path, buildReviewPrompt(task.problemStatement, diff), task);
    const verdictMatch = /VERDICT:\s*(CLEAN|ISSUES)/i.exec(reviewResult.text || '');
    const verdict = verdictMatch ? verdictMatch[1].toUpperCase() : 'UNKNOWN';
    task.reviewResult = {
      verdict,
      findings: truncate(reviewResult.text || '', 4000),
      attempt: reviewAttempt,
    };
    saveTasks();

    if (verdict !== 'ISSUES' || reviewAttempt >= MAX_REVIEW_RETRIES) {
      // CLEAN, UNKNOWN (couldn't parse a verdict — don't loop forever on a
      // parsing miss), or ISSUES but out of retries: proceed to Done either
      // way. An ISSUES verdict after retries is surfaced on the card, not
      // hidden, but does not block the pipeline — this is agent review, not
      // agent review + required human sign-off (see README design choices).
      recordDecision(
        task,
        'review',
        `Review: ${verdict}${verdict === 'ISSUES' ? ' (accepted after max retries)' : ''}`,
        truncate(reviewResult.text || '', 300)
      );
      break;
    }

    recordDecision(task, 'review', 'Review: ISSUES (retrying)', truncate(reviewResult.text || '', 300));
    reviewAttempt++;
    appendLog(task, 'review', `Review flagged issues — feeding findings back for a fix (attempt ${reviewAttempt}/${MAX_REVIEW_RETRIES}).\n`);
    setStage(task, 'coding');
    await runOpenCode(repo.path, buildReviewFixPrompt(task.problemStatement, task.reviewResult.findings), task);
    commitIfChanges(repo.path, `SF: ${task.slug} - review fix attempt ${reviewAttempt}`);

    // Re-run tests after a review-driven fix — a fix for one of the
    // reviewer's concerns could just as easily break something tests were
    // already covering.
    if (task.testCommand) {
      setStage(task, 'testing');
      appendLog(task, 'testing', `$ ${task.testCommand}\n`);
      const retestRun = await runShellCommand(repo.path, task.testCommand, TEST_TIMEOUT_MS);
      task.testResult = { command: task.testCommand, code: retestRun.code, output: truncate(retestRun.output, 4000) };
      appendLog(task, 'testing', retestRun.output + '\n');
      saveTasks();
      if (retestRun.code !== 0) {
        task.blockedReason = 'Review-driven fix broke previously-passing tests';
        recordDecision(task, 'testing', 'Blocked', task.blockedReason);
        setStage(task, 'blocked');
        return;
      }
      recordDecision(task, 'testing', 'Tests still passing after review fix', `\`${task.testCommand}\` exit 0`);
    }
  }

  recordDecision(
    task,
    'done',
    'Pipeline complete',
    `${reviewAttempt} review retry(s), ${task.modelSwaps || 0} model swap(s), review verdict: ${task.reviewResult.verdict}`
  );
  setStage(task, 'done');
}

// ---------- http api ----------

const app = express();
app.use(express.json());
app.use(express.static(path.join(ROOT, 'public')));

app.get('/api/repos', (req, res) => res.json(repos));

app.post('/api/repos', (req, res) => {
  const { repoPath, name } = req.body || {};
  if (!repoPath) return res.status(400).json({ error: 'repoPath is required' });
  const resolved = path.resolve(repoPath);
  if (!fs.existsSync(resolved)) return res.status(400).json({ error: `Path does not exist: ${resolved}` });
  if (!isGitRepo(resolved)) return res.status(400).json({ error: `Not a git repo (no .git found): ${resolved}` });
  const defaultBranch = git(resolved, 'rev-parse --abbrev-ref HEAD').trim();
  const repo = { id: crypto.randomUUID(), path: resolved, name: name || path.basename(resolved), connectedAt: Date.now(), defaultBranch };
  repos.push(repo);
  saveRepos();
  res.json(repo);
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
  const { repoId, problemStatement } = req.body || {};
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
    stage: 'queued',
    log: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    modelUsed: PRIMARY_MODEL,
    modelSwaps: 0,
  };
  tasks.push(task);
  saveTasks();
  broadcast('task-created', serializeTask(task));
  enqueueTask(task);
  res.json(serializeTask(task));
});

// Explicit, user-triggered only — never fired by the pipeline itself. See
// the "push / PR / merge" comment above pushBranch() for why.
app.post('/api/tasks/:id/pr', async (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  if (task.stage !== 'done') return res.status(400).json({ error: `Task must be Done first (currently: ${task.stage})` });
  if (task.prUrl) return res.status(400).json({ error: 'PR already created for this task' });

  const repo = repos.find((r) => r.id === task.repoId);
  if (!repo) return res.status(404).json({ error: 'connected repo no longer exists' });
  if (!hasRemote(repo.path)) return res.status(400).json({ error: 'This repo has no git remote configured — nothing to push to.' });

  try {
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
    const pr = await createPullRequest(repo.path, task.branch, task.baseBranch, title, body);
    task.prUrl = pr.url;
    task.prNumber = pr.number;
    task.prStatus = 'open';
    appendLog(task, task.stage, `[factory] PR opened: ${pr.url}\n`);
    saveTasks();
    broadcastTask(task);
    res.json(serializeTask(task, { includeLog: true }));
  } catch (e) {
    const message = String((e && e.message) || e);
    appendLog(task, task.stage, `[factory] PR creation failed: ${message}\n`);
    task.prError = message;
    saveTasks();
    res.status(500).json({ error: message });
  }
});

app.post('/api/tasks/:id/merge', async (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  if (!task.prNumber) return res.status(400).json({ error: 'No PR exists for this task yet' });
  if (task.prStatus === 'merged') return res.status(400).json({ error: 'Already merged' });

  const repo = repos.find((r) => r.id === task.repoId);
  if (!repo) return res.status(404).json({ error: 'connected repo no longer exists' });

  try {
    appendLog(task, task.stage, `\n[factory] Merging PR #${task.prNumber}...\n`);
    await mergePullRequest(repo.path, task.prNumber);
    task.prStatus = 'merged';
    appendLog(task, task.stage, `[factory] Merged.\n`);
    saveTasks();
    broadcastTask(task);
    res.json(serializeTask(task, { includeLog: true }));
  } catch (e) {
    const message = String((e && e.message) || e);
    appendLog(task, task.stage, `[factory] Merge failed: ${message}\n`);
    task.prError = message;
    saveTasks();
    res.status(500).json({ error: message });
  }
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

const PORT = process.env.SF_DASHBOARD_PORT || 4747;
app.listen(PORT, () => {
  console.log(`SF dashboard running at http://localhost:${PORT}`);
});
