const state = {
  repos: [],
  tasks: new Map(),
  models: [],
  agentConfig: [],
  currentView: 'dashboard',
  currentTaskId: null,
  // The board shows one repo at a time. Null means none chosen yet, which
  // only happens before any repo is connected.
  activeRepoId: null,
};

const PHASE_ORDER = ['businessAnalyst', 'architect', 'development', 'testing', 'codeReview', 'documentation'];

function $(sel) { return document.querySelector(sel); }

// api() waits as long as the browser will. For anything destructive that
// is the wrong behaviour: a request that never answers leaves the button
// reading "Removing..." for ever, with nothing said about why.
async function apiWithTimeout(path, opts, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await api(path, { ...opts, signal: controller.signal });
  } catch (e) {
    if (e.name === 'AbortError') {
      throw new Error(`No response from the server after ${Math.round(ms / 1000)}s — nothing was removed. Check the server is still running.`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function api(path, opts) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str == null ? '' : String(str);
  return div.innerHTML;
}

// ---------- view switching ----------

function showView(view) {
  state.currentView = view;
  for (const el of document.querySelectorAll('.view')) {
    el.classList.toggle('hidden', el.id !== `view-${view}`);
  }
  for (const link of document.querySelectorAll('.nav-link')) {
    link.classList.toggle('active', link.dataset.view === view);
  }
}

document.querySelectorAll('.nav-link').forEach((link) => {
  link.addEventListener('click', (e) => {
    e.preventDefault();
    showView(link.dataset.view);
    if (link.dataset.view === 'settings') loadSettings();
  });
});

$('#back-to-dashboard').onclick = () => showView('dashboard');
$('#back-from-report').onclick = () => showView('detail');

// ---------- repos ----------

function renderRepos() {
  renderBoardRepoName();
  const list = $('#repo-list');
  list.innerHTML = '';
  const select = $('#task-repo');
  select.innerHTML = '';

  if (state.repos.length === 0) {
    list.innerHTML = '<li class="empty">No repos connected yet.</li>';
  }

  const placeholderOpt = document.createElement('option');
  placeholderOpt.value = '';
  placeholderOpt.disabled = true;
  placeholderOpt.selected = true;
  placeholderOpt.textContent = state.repos.length === 0 ? 'Connect a repo above first...' : 'Select a connected repo...';
  select.appendChild(placeholderOpt);

  for (const repo of state.repos) {
    const li = document.createElement('li');
    li.className = repo.id === state.activeRepoId ? 'repo-active' : '';
    li.innerHTML = `<span><strong>${escapeHtml(repo.name)}</strong><span class="repo-path">${escapeHtml(repo.path)}</span></span>`;
    li.onclick = () => setActiveRepo(repo.id);
    const btn = document.createElement('button');
    btn.textContent = 'Disconnect';
    btn.onclick = async (e) => {
      // Without this the click also selects the repo being removed.
      e.stopPropagation();
      await api(`/api/repos/${repo.id}`, { method: 'DELETE' });
      await loadRepos();
    };
    li.appendChild(btn);
    list.appendChild(li);

    const opt = document.createElement('option');
    opt.value = repo.id;
    opt.textContent = repo.name;
    select.appendChild(opt);
  }

  if (state.activeRepoId && state.repos.some((r) => r.id === state.activeRepoId)) {
    select.value = state.activeRepoId;
  }

  // Changing it in the form switches the board too, so the two never
  // disagree about which repo is being worked on.
  select.onchange = () => {
    if (select.value) setActiveRepo(select.value);
  };
}

async function loadRepos() {
  state.repos = await api('/api/repos');
  renderRepos();
}

$('#repo-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#repo-error').textContent = '';
  const repoPath = $('#repo-path').value.trim();
  const name = $('#repo-name').value.trim();
  try {
    await api('/api/repos', { method: 'POST', body: JSON.stringify({ repoPath, name }) });
    $('#repo-path').value = '';
    $('#repo-name').value = '';
    await loadRepos();
  } catch (err) {
    $('#repo-error').textContent = err.message;
  }
});

// ---------- folder browser modal ----------
// A plain file input can't give us an absolute path (browsers deliberately
// hide it), so this browses server-side instead — the dashboard already has
// full local filesystem access for everything else it does.

let browserCurrentPath = null;

// The server collapses the home directory to ~ in what it serves, but the
// folder browser has to navigate with real paths, so it shortens its own
// display instead. HOME is learned from the first path the server tildifies.
let homePrefix = null;
function shortPath(p) {
  if (typeof p !== 'string') return p;
  const m = p.match(/^(\/Users\/[^/]+|\/home\/[^/]+)(\/|$)/);
  if (m) { homePrefix = m[1]; return '~' + p.slice(m[1].length); }
  return homePrefix && p.startsWith(homePrefix) ? '~' + p.slice(homePrefix.length) : p;
}

async function openFolderBrowser() {
  $('#folder-browser-overlay').classList.remove('hidden');
  await browseTo(null); // null -> server default (home directory)
}

function closeFolderBrowser() {
  $('#folder-browser-overlay').classList.add('hidden');
}

async function browseTo(dir) {
  const list = $('#folder-browser-list');
  list.innerHTML = '<div class="folder-browser-empty">Loading...</div>';
  try {
    const qs = dir ? `?dir=${encodeURIComponent(dir)}` : '';
    const data = await api(`/api/browse${qs}`);
    browserCurrentPath = data.path;
    renderFolderBrowser(data);
  } catch (err) {
    list.innerHTML = `<div class="folder-browser-empty">${escapeHtml(err.message)}</div>`;
  }
}

function renderFolderBrowser(data) {
  // Keep navigating with the real path; show one that names nobody.
  $('#folder-browser-path').textContent = shortPath(data.path);
  const list = $('#folder-browser-list');
  list.innerHTML = '';

  if (data.parent) {
    const up = document.createElement('div');
    up.className = 'folder-row folder-up';
    up.innerHTML = `<span class="folder-icon">&uarr;</span><span>.. (up one level)</span>`;
    up.onclick = () => browseTo(data.parent);
    list.appendChild(up);
  }

  if (data.entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'folder-browser-empty';
    empty.textContent = 'No subfolders here.';
    list.appendChild(empty);
    return;
  }

  for (const entry of data.entries) {
    const row = document.createElement('div');
    row.className = 'folder-row';
    row.innerHTML = `
      <span class="folder-icon">&#128193;</span>
      <span>${escapeHtml(entry.name)}</span>
      ${entry.isGitRepo ? '<span class="git-badge">git repo</span>' : ''}
    `;
    row.onclick = () => browseTo(entry.path);
    list.appendChild(row);
  }
}

$('#browse-folder-btn').onclick = openFolderBrowser;
$('#folder-browser-close').onclick = closeFolderBrowser;
$('#folder-browser-cancel').onclick = closeFolderBrowser;
$('#folder-browser-select').onclick = () => {
  if (browserCurrentPath) {
    $('#repo-path').value = browserCurrentPath;
  }
  closeFolderBrowser();
};

// ---------- projects (tasks) ----------

function repoName(repoId) {
  const r = state.repos.find((x) => x.id === repoId);
  return r ? r.name : '(unknown repo)';
}

function statusBadgeClass(stage) {
  if (stage === 'done') return 'status-done';
  if (stage === 'blocked' || stage === 'error') return 'status-blocked';
  if (stage === 'awaiting_clarification' || stage === 'awaiting_approval') return 'status-awaiting';
  return 'status-active';
}

function statusLabel(stage) {
  const labels = {
    queued: 'Queued',
    businessAnalysis: 'Business Analysis',
    awaiting_clarification: 'Awaiting Answer',
    architecture: 'Architecture',
    awaiting_approval: 'Awaiting Approval',
    development: 'Development',
    testing: 'Testing',
    codeReview: 'Code Review',
    documentation: 'Documentation',
    done: 'Done',
    blocked: 'Blocked',
    error: 'Error',
  };
  return labels[stage] || stage;
}

function phasesCompleteCount(task) {
  return (task.phases || []).filter((p) => p.status === 'complete').length;
}

function currentActivePhase(task) {
  return (task.phases || []).find((p) => p.status === 'active');
}

// Phases are the dashboard's columns. awaiting_clarification/awaiting_approval
// fold into their owning phase's column (Business Analyst / Architect) rather
// than getting separate columns — the card itself is highlighted instead, so
// "needs your input" stays visible without fragmenting the board further.
const BOARD_COLUMNS = [
  { key: 'todo', label: 'To Do', stages: ['queued'] },
  { key: 'businessAnalyst', label: 'Business Analyst', stages: ['businessAnalysis', 'awaiting_clarification'] },
  { key: 'architect', label: 'Architect', stages: ['architecture', 'awaiting_approval'] },
  { key: 'development', label: 'Development', stages: ['development'] },
  { key: 'testing', label: 'Testing', stages: ['testing'] },
  { key: 'codeReview', label: 'Code Review', stages: ['codeReview'] },
  { key: 'documentation', label: 'Documentation', stages: ['documentation'] },
];

// Finished work leaves the board. Done and Error used to sit as two more
// columns, so a board holding one live project was mostly a monument to
// old ones; they belong in History, below.
const HISTORY_STAGES = ['done', 'blocked', 'error'];

// How far through the whole run a task is.
//
// Phases carry most of the weight, and the phase in flight contributes its
// own todo fraction when opencode has published a plan — so the bar moves
// inside a long Development phase instead of sitting still for ten minutes.
// Where there is no plan to count, the phase contributes nothing rather
// than a made-up half, because a bar that invents movement is worse than
// one that admits it cannot see.
function taskProgress(task) {
  const phases = task.phases || [];
  if (!phases.length) return { percent: 0, label: statusLabel(task.stage), known: false };
  if (task.stage === 'done') return { percent: 100, label: 'Done', known: true };

  const complete = phases.filter((p) => p.status === 'complete').length;
  const active = phases.find((p) => p.status === 'active');

  let fraction = 0;
  let known = false;
  if (active && active.todoTotal) {
    fraction = active.todoDone / active.todoTotal;
    known = true;
  }

  const percent = Math.min(100, Math.round(((complete + fraction) / phases.length) * 100));
  const label = task.waitingForQuota ? 'Paused: waiting for free quota' : (active ? (active.agent || active.name) : statusLabel(task.stage));
  return { percent, label, known };
}


// Continue a project that stopped in Error from the phase that failed, on its
// existing branch. The server broadcasts the new stage, so the board updates itself.
async function retryTask(task, btn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Retrying...';
  try {
    await api(`/api/tasks/${task.id}/retry`, { method: 'POST' });
  } catch (err) {
    alert(`Retry failed: ${err.message}`);
    btn.disabled = false;
    btn.textContent = label;
  }
}

function cardHtml(task, { history = false } = {}) {
  const needsInput = task.stage === 'awaiting_clarification' || task.stage === 'awaiting_approval';
  const excerpt = task.problemStatement.length > 70 ? task.problemStatement.slice(0, 70) + '...' : task.problemStatement;
  const stopped = HISTORY_STAGES.includes(task.stage);
  const waiting = task.stage === 'queued';
  const progress = taskProgress(task);

  const div = document.createElement('div');
  div.className = `project-card${needsInput ? ' needs-input' : ''}${history ? ' card-history' : ''}${task.stage === 'queued' ? ' card-queued' : ''}`;

  div.innerHTML = `
    <div class="project-card-header">
      <span class="project-slug">${escapeHtml(task.slug)}</span>
      ${task.kind === 'bug' ? '<span class="status-badge status-bug" title="Filed by the Testing agent">Bug</span>' : ''}
      ${task.handsOff ? '<span class="status-badge status-hands-off">Hands-Off</span>' : ''}
      ${needsInput ? `<span class="status-badge status-awaiting">${task.stage === 'awaiting_clarification' ? 'Needs Answer' : 'Needs Approval'}</span>` : ''}
      ${stopped ? `<span class="status-badge status-${task.stage}">${escapeHtml(statusLabel(task.stage))}</span>` : ''}
      ${stopped ? `<button class="card-remove" type="button" aria-label="Remove ${escapeHtml(task.slug)}" title="Remove from history">&times;</button>` : ''}
    </div>
    <p class="project-problem">${escapeHtml(excerpt)}</p>
    ${task.stage === 'error' ? '<button class="card-retry-btn btn-primary btn-sm" type="button">Retry</button>' : ''}
    ${stopped ? '' : `
      <div class="card-progress-line">
        <span class="card-progress-label">${escapeHtml(progress.label)}</span>
        <span class="card-progress-pct">${progress.percent}%</span>
      </div>
      <div class="progress-bar"><div class="progress-fill" style="width:${progress.percent}%"></div></div>
      ${waiting ? '' : '<button class="card-finish-btn btn-warning btn-sm" type="button">Finish now</button>'}
    `}
  `;

  div.onclick = () => openDetail(task.id);

  const cardRetry = div.querySelector('.card-retry-btn');
  if (cardRetry) {
    cardRetry.onclick = (e) => {
      e.stopPropagation();
      retryTask(task, cardRetry);
    };
  }

  if (stopped) {
    // A column is ~150px wide, far too narrow for a confirmation laid out
    // inside the card. One centred dialog instead.
    div.querySelector('.card-remove').onclick = (e) => {
      e.stopPropagation();
      openRemoveDialog(task);
    };
  } else if (!waiting) {
    div.querySelector('.card-finish-btn').onclick = (e) => {
      e.stopPropagation();
      openFinishDialog(task);
    };
  }

  return div;
}

// ---------- finish dialog ----------

let finishTarget = null;

function openFinishDialog(task) {
  finishTarget = task;
  $('#finish-slug').textContent = task.slug;
  $('#finish-error').textContent = '';
  const btn = $('#finish-confirm');
  btn.disabled = false;
  btn.textContent = 'Finish now';
  $('#finish-overlay').classList.remove('hidden');
}

function closeFinishDialog() {
  finishTarget = null;
  $('#finish-overlay').classList.add('hidden');
}

$('#finish-cancel').onclick = closeFinishDialog;
$('#finish-cancel-x').onclick = closeFinishDialog;
$('#finish-overlay').onclick = (e) => {
  if (e.target === $('#finish-overlay')) closeFinishDialog();
};

$('#finish-confirm').onclick = async () => {
  if (!finishTarget) return;
  const task = finishTarget;
  const btn = $('#finish-confirm');
  const err = $('#finish-error');
  btn.disabled = true;
  btn.textContent = 'Stopping agent...';
  err.textContent = '';
  try {
    await apiWithTimeout(`/api/tasks/${task.id}/finish`, { method: 'POST' }, 20000);
    // The card reaches Done over SSE once the agent dies and the pipeline
    // unwinds, which takes a moment — closing now would look like nothing
    // happened, so the dialog says what it is waiting for.
    closeFinishDialog();
  } catch (e) {
    err.textContent = e.message;
    btn.disabled = false;
    btn.textContent = 'Finish now';
  }
};

// ---------- remove dialog ----------

let removeTarget = null;

function openRemoveDialog(task) {
  removeTarget = task;
  $('#remove-slug').textContent = task.slug;
  $('#remove-branch-name').textContent = task.branch || '(none)';
  $('#remove-error').textContent = '';
  const btn = $('#remove-confirm');
  btn.disabled = false;
  btn.textContent = 'Remove card';
  $('#remove-overlay').classList.remove('hidden');
}

function closeRemoveDialog() {
  removeTarget = null;
  $('#remove-overlay').classList.add('hidden');
}

$('#remove-cancel').onclick = closeRemoveDialog;
$('#remove-cancel-x').onclick = closeRemoveDialog;
$('#remove-overlay').onclick = (e) => {
  if (e.target === $('#remove-overlay')) closeRemoveDialog();
};

$('#remove-confirm').onclick = async () => {
  if (!removeTarget) return;
  const task = removeTarget;
  const btn = $('#remove-confirm');
  const err = $('#remove-error');
  btn.disabled = true;
  btn.textContent = 'Removing...';
  err.textContent = '';
  try {
    // deleteBranch=false always: this control clears the card and nothing
    // else. Deleting a branch is a different act with a different blast
    // radius, and it should not hide behind a tidy-up.
    await apiWithTimeout(`/api/tasks/${task.id}?deleteBranch=false`, { method: 'DELETE' }, 20000);
    state.tasks.delete(task.id);
    closeRemoveDialog();
    renderBoard();
  } catch (e) {
    // Never leave the button sitting on "Removing..." with no explanation.
    err.textContent = e.message;
    btn.disabled = false;
    btn.textContent = 'Remove card';
  }
};

// One repo's work at a time. Several repos' projects share nine columns
// otherwise, and nothing on a card says which repo it belongs to until you
// read the footer.
function setActiveRepo(repoId) {
  state.activeRepoId = repoId;
  // The task form follows the board, so "which repo" is answered
  // once rather than in two places that can disagree.
  const select = $('#task-repo');
  if (select && repoId) select.value = repoId;
  renderBoardRepoName();
  renderBoard();
}

// The heading is the whole indication of which repo the board is showing.
// A separate row of repo pills beside it said the same thing twice.
// Switching happens where the repos already are: the Connected Repositories
// list, and the task form's dropdown.
function renderBoardRepoName() {
  const pill = $('#nav-repo');
  const nameEl = $('#nav-repo-name');
  if (!nameEl || !pill) return;

  if (state.repos.length === 0) {
    nameEl.textContent = '';
    pill.classList.add('hidden');
    return;
  }
  pill.classList.remove('hidden');

  if (!state.repos.some((r) => r.id === state.activeRepoId)) {
    state.activeRepoId = state.repos[0].id;
  }

  const active = state.repos.find((r) => r.id === state.activeRepoId);
  nameEl.textContent = active ? active.name : '';
}

// ---------- run view ----------
//
// The board gave nine equal columns to a pipeline that usually holds one
// project: eight empty, the live card 150px wide, and nothing anywhere
// saying how long it had been going. At a demo there is one run that
// matters, so it takes the screen and everything else becomes a strip.

const RUNNING_STAGES = ['queued', 'businessAnalysis', 'awaiting_clarification',
  'architecture', 'awaiting_approval', 'development', 'testing', 'codeReview', 'documentation'];

let runTicker = null;

function focusTask() {
  const scoped = [...state.tasks.values()]
    .filter((t) => !state.activeRepoId || t.repoId === state.activeRepoId);
  const live = scoped.filter((t) => RUNNING_STAGES.includes(t.stage) && t.stage !== 'queued');
  if (!live.length) return null;
  return live.sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

function hhmmss(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(total / 3600)).padStart(2, '0');
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const sec = String(total % 60).padStart(2, '0');
  return `${h}:${m}:${sec}`;
}

// Short form for a phase: minutes and seconds until it runs past an hour.
function mmss(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total >= 3600) return hhmmss(ms);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

// A phase that has started but not finished is measured against now —
// unless the run itself has stopped, in which case it ended when the run
// did. Without that cap a task that died mid-phase showed a phase timer
// still climbing past the run's own total, which is nonsense on its face.
function phaseElapsed(phase, task) {
  if (!phase || !phase.startedAt) return null;
  const runEnded = task && !RUNNING_STAGES.includes(task.stage);
  const end = phase.completedAt || (runEnded ? task.updatedAt : Date.now());
  return Math.max(0, end - phase.startedAt);
}

function renderRunView() {
  const view = $('#run-view');
  const task = focusTask();

  if (!task) {
    view.classList.add('hidden');
    if (runTicker) { clearInterval(runTicker); runTicker = null; }
    return;
  }
  view.classList.remove('hidden');

  const running = RUNNING_STAGES.includes(task.stage);
  view.classList.toggle('run-view-finished', !running);

  $('#run-stage').textContent = running
    ? `RUNNING · ${statusLabel(task.stage).toUpperCase()}`
    : statusLabel(task.stage).toUpperCase();
  $('#run-mode').classList.toggle('hidden', !task.handsOff);
  $('#run-title').textContent = task.problemStatement || task.slug;

  const meta = [task.branch || '(no branch yet)'];
  if (task.baseBranch) meta.push(`base ${task.baseBranch}`);
  if (task.modelSwaps) meta.push(`${task.modelSwaps} model swap(s)`);
  if (task.kind === 'bug' && task.parentSlug) meta.push(`bug ticket from ${task.parentSlug}`);
  if (task.bugTickets && task.bugTickets.length) {
    const done = task.bugTickets.filter((b) => b.status === 'done').length;
    meta.push(`filed ${task.bugTickets.length} bug ticket(s), ${done} done`);
  }
  if (task.waitingForQuota) {
    const next = new Date(task.waitingForQuota.nextCheckAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    meta.push(`PAUSED: free quota used up, next check ${next}, resumes automatically`);
  }
  $('#run-meta').textContent = meta.join('  ·  ');

  // A run that has stopped shows its final duration, not a clock still
  // counting: the difference between "working" and "stalled" is the whole
  // point of putting a timer here.
  const endAt = running ? Date.now() : task.updatedAt;
  $('#run-elapsed').textContent = hhmmss(endAt - task.createdAt);
  $('#run-phase-elapsed').textContent = runClockLabel(task);

  const finishBtn = $('#run-finish');
  finishBtn.classList.toggle('hidden', !running);
  finishBtn.disabled = false;
  finishBtn.textContent = 'Finish now';
  finishBtn.onclick = () => openFinishDialog(task);

  const retryBtn = $('#run-retry');
  retryBtn.classList.toggle('hidden', task.stage !== 'error');
  retryBtn.disabled = false;
  retryBtn.textContent = 'Retry from failed phase';
  retryBtn.onclick = () => retryTask(task, retryBtn);

  $('#run-stream-state').textContent = task.waitingForQuota ? 'waiting for quota' : (running ? 'streaming' : 'ended');
  const activePhase = currentActivePhase(task);
  $('#run-model').textContent = (activePhase && activePhase.model) || '';

  renderPipelineStrip(task);
  renderEvidence(task);
  renderRailAssumptions(task);
  renderRunChangeRequest(task);

  const log = $('#run-log');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.textContent = (task.log || []).map((l) => l.text).join('');
  if (atBottom) log.scrollTop = log.scrollHeight;

  // The PDF is the judge-facing artefact, so it is offered straight from
  // the run view — but only once the run is Done. A report taken from a
  // half-finished run would show empty test and review sections and read
  // as a failure rather than as work still in progress.
  const reportBtn = $('#run-report');
  const finished = task.stage === 'done';
  reportBtn.disabled = !finished;
  reportBtn.textContent = finished ? 'Download run report (PDF)' : 'Report ready when the run is done';
  reportBtn.onclick = finished ? () => openReport(task.id) : null;

  if (runTicker) clearInterval(runTicker);
  if (running) {
    runTicker = setInterval(() => {
      const t = state.tasks.get(task.id);
      if (!t || !RUNNING_STAGES.includes(t.stage)) { clearInterval(runTicker); runTicker = null; return; }
      $('#run-elapsed').textContent = hhmmss(Date.now() - t.createdAt);
      $('#run-phase-elapsed').textContent = runClockLabel(t);
      // The live node carries its own clock, so a phase that has been
      // going too long is visible on the strip, not just in the hero.
      const node = $('#pipeline-strip .pipe-active .pipe-time');
      const active = currentActivePhase(t);
      if (node && active) node.textContent = mmss(phaseElapsed(active, t) || 0);
    }, 1000);
  }
}

// The second line under the clock. While a phase is running it names the
// phase and how long it has been in it — the number that makes a stuck
// agent obvious while it is happening rather than afterwards.
function runClockLabel(task) {
  if (!RUNNING_STAGES.includes(task.stage)) return 'total';
  const active = currentActivePhase(task);
  const ms = phaseElapsed(active, task);
  if (!active || ms === null) return 'elapsed';
  return `elapsed · ${active.agent || active.name} ${mmss(ms)}`;
}

function renderPipelineStrip(task) {
  const strip = $('#pipeline-strip');
  strip.innerHTML = '';
  for (const phase of task.phases || []) {
    const div = document.createElement('div');
    // A phase is only drawn as live if the run itself is. Tasks already on
    // disk kept status 'active' on the phase they died in, so without this
    // an errored run showed a pulsing bar and "working..." for ever — the
    // most misleading thing the strip could say.
    const runLive = RUNNING_STAGES.includes(task.stage);
    const status = (!runLive && phase.status === 'active') ? 'stopped' : phase.status;
    div.className = `pipe-node pipe-${status}`;
    const detail = status === 'complete' ? 'done'
      : status === 'active' ? (phase.output || 'working...')
      : status === 'stopped' ? 'stopped here'
      : status;
    const ms = phaseElapsed(phase, task);
    const time = ms === null ? '' : mmss(ms);
    const pct = phase.todoTotal ? Math.round((phase.todoDone / phase.todoTotal) * 100) : null;
    const text = status === 'active' && pct !== null
      ? `${phase.todoDone}/${phase.todoTotal} steps · ${pct}%`
      : String(detail).slice(0, 60);

    div.innerHTML = `
      <div class="pipe-agent">${escapeHtml(phase.agent || phase.name)}</div>
      <div class="pipe-line">
        <span class="pipe-detail">${escapeHtml(text)}</span>
        <span class="pipe-time">${escapeHtml(time)}</span>
      </div>
      ${status === 'active' ? `<div class="progress-bar pipe-progress"><div class="progress-fill" style="width:${pct === null ? 0 : pct}%"></div></div>` : ''}
    `;
    strip.appendChild(div);
  }
}

function renderEvidence(task) {
  const rows = [];
  rows.push(['Branch', task.branch || '—', '']);
  rows.push(['Mode', task.handsOff ? 'Hands-Off' : 'Interactive', '']);

  if (task.testResult) {
    if (task.testResult.skipped) rows.push(['Tests', 'no test command found', 'muted']);
    else rows.push(['Tests', task.testResult.code === 0 ? 'passed' : `failed (exit ${task.testResult.code})`,
      task.testResult.code === 0 ? 'good' : 'bad']);
  } else {
    rows.push(['Tests', 'not run yet', 'muted']);
  }

  rows.push(['Review', task.reviewResult ? task.reviewResult.verdict : 'pending',
    task.reviewResult && task.reviewResult.verdict === 'APPROVED' ? 'good' : '']);

  if (task.prUrl) rows.push(['Pull request', `#${task.prNumber}${task.prStatus === 'merged' ? ' · merged' : ''}`, 'link', task.prUrl]);
  else rows.push(['Pull request', 'opens on Done', 'muted']);

  $('#run-evidence').innerHTML = rows.map(([k, v, cls, href]) => `
    <div class="evidence-row">
      <dt>${escapeHtml(k)}</dt>
      <dd class="${cls || ''}">${href ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(v)}</a>` : escapeHtml(v)}</dd>
    </div>`).join('');
}

function renderRailAssumptions(task) {
  const list = task.assumptions || [];
  $('#run-assumptions-card').classList.toggle('hidden', list.length === 0);
  $('#run-assumptions').innerHTML = list.map((a) => `
    <div class="assumption-entry">
      <div class="assumption-text">${escapeHtml(a.assumption || '')}</div>
      <div class="assumption-why">${escapeHtml(a.rationale || '')}</div>
    </div>`).join('');
}

// Only while the run is still with the Business Analyst or the Architect.
// Past that the brief has been turned into a plan and the plan into code,
// so a change is no longer an amendment to what is being decided.
const CR_STAGES = ['queued', 'businessAnalysis', 'awaiting_clarification', 'architecture', 'awaiting_approval'];

function renderRunChangeRequest(task) {
  const show = CR_STAGES.includes(task.stage);
  $('#run-cr-card').classList.toggle('hidden', !show);
  if (!show) return;

  const btn = $('#run-cr-send');
  const text = $('#run-cr-text');
  const err = $('#run-cr-error');
  err.textContent = '';
  btn.disabled = false;
  btn.textContent = 'Send to the running build';
  btn.onclick = async () => {
    const value = text.value.trim();
    if (!value) { err.textContent = 'Describe the change first.'; return; }
    btn.disabled = true;
    btn.textContent = 'Sending...';
    try {
      await api(`/api/tasks/${task.id}/change-request`, { method: 'POST', body: JSON.stringify({ text: value }) });
      text.value = '';
      err.textContent = '';
    } catch (e) {
      err.textContent = e.message;
    }
    btn.disabled = false;
    btn.textContent = 'Send to the running build';
  };
}

function renderBoard() {
  renderBoardRepoName();
  renderRunView();

  const container = $('#project-board');
  container.innerHTML = '';

  const all = [...state.tasks.values()];
  const scoped = state.activeRepoId ? all.filter((t) => t.repoId === state.activeRepoId) : all;
  const live = scoped.filter((t) => !HISTORY_STAGES.includes(t.stage));

  const running = live.filter((t) => t.stage !== 'queued').length;
  const queued = live.filter((t) => t.stage === 'queued').length;
  $('#board-counts').textContent = live.length
    ? `${running} in flight · ${queued} waiting`
    : '';

  if (state.repos.length === 0) {
    container.innerHTML = '<p class="section-subtitle">No repos connected yet — connect one above to start.</p>';
    renderHistory(scoped);
    return;
  }

  // Columns stay even when empty: the shape of the pipeline is the point,
  // and a lane appearing and vanishing as work moves is harder to read
  // than one that is simply empty.
  for (const col of BOARD_COLUMNS) {
    const tasks = live.filter((t) => col.stages.includes(t.stage));
    const colDiv = document.createElement('div');
    colDiv.className = `board-column${tasks.length ? '' : ' column-empty'}`;
    colDiv.innerHTML = `
      <div class="board-column-header">
        <span class="board-column-title">${escapeHtml(col.label)}</span>
        <span class="board-column-count">${tasks.length || ''}</span>
      </div>
    `;
    const body = document.createElement('div');
    body.className = 'board-column-cards';
    for (const task of tasks.sort((x, y) => x.createdAt - y.createdAt)) {
      body.appendChild(cardHtml(task));
    }
    colDiv.appendChild(body);
    container.appendChild(colDiv);
  }

  renderHistory(scoped);
}

function renderHistory(scoped) {
  const list = $('#history-list');
  const done = scoped.filter((t) => HISTORY_STAGES.includes(t.stage))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const ok = done.filter((t) => t.stage === 'done').length;
  const bad = done.length - ok;
  $('#history-counts').textContent = done.length ? `${ok} done · ${bad} stopped` : '';

  list.innerHTML = '';
  if (!done.length) {
    list.innerHTML = '<p class="section-subtitle">Nothing finished yet.</p>';
    return;
  }
  for (const task of done) list.appendChild(cardHtml(task, { history: true }));
}

async function loadTasks() {
  const list = await api('/api/tasks');
  state.tasks = new Map(list.map((t) => [t.id, t]));
  renderBoard();
}

$('#task-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  $('#task-error').textContent = '';
  $('#task-file-name').textContent = '';
  if (!file) return;
  if (!/\.(md|markdown)$/i.test(file.name)) {
    $('#task-error').textContent = 'Please choose a .md file.';
    e.target.value = '';
    return;
  }
  if (file.size > 90 * 1024) {
    $('#task-error').textContent = 'File is too large (max ~90 KB).';
    e.target.value = '';
    return;
  }
  const text = (await file.text()).trim();
  if (!text) {
    $('#task-error').textContent = 'The file is empty.';
    e.target.value = '';
    return;
  }
  $('#task-problem').value = text;
  $('#task-file-name').textContent = `Loaded ${file.name} — review or edit above before starting.`;
});

$('#task-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#task-error').textContent = '';
  const repoId = $('#task-repo').value;
  const problemStatement = $('#task-problem').value.trim();
  const handsOff = $('#task-hands-off').checked;
  if (!repoId) {
    $('#task-error').textContent = 'Connect a repo first.';
    return;
  }
  try {
    const task = await api('/api/tasks', { method: 'POST', body: JSON.stringify({ repoId, problemStatement, handsOff }) });
    state.tasks.set(task.id, task);
    renderBoard();
    $('#task-problem').value = '';
    $('#task-hands-off').checked = false;
    $('#task-file').value = '';
    $('#task-file-name').textContent = '';
  } catch (err) {
    $('#task-error').textContent = err.message;
  }
});

// ---------- clone from a URL ----------

let cloneInFlight = false;

$('#clone-form').onsubmit = async (e) => {
  e.preventDefault();
  const url = $('#clone-url').value.trim();
  const name = $('#clone-name').value.trim();
  const btn = $('#clone-submit');
  const status = $('#clone-status');
  const err = $('#clone-error');

  err.textContent = '';
  if (!url) { err.textContent = 'Paste a repository URL first.'; return; }

  btn.disabled = true;
  btn.textContent = 'Cloning...';
  cloneInFlight = true;
  status.textContent = 'Starting clone...';

  try {
    // No client-side deadline. A big repo on a slow line is not a fault,
    // and the first version's six-minute cap would have raced the server's
    // own limit to see which could throw away the download first. The
    // server stops a clone that goes silent and reports why.
    const repo = await api('/api/repos/clone', {
      method: 'POST',
      body: JSON.stringify({ url, name: name || undefined }),
    });

    $('#clone-url').value = '';
    $('#clone-name').value = '';
    // Say plainly whether a run against this clone will be able to finish.
    const warn = repo.canPush === false
      ? ` — read-only (${repo.permission || 'no push access'}), so pushing and PRs will fail`
      : '';
    status.textContent = `Cloned to ${repo.path}${warn}`;
    status.className = repo.canPush === false ? 'hint hint-warn' : 'hint';
    await loadRepos();
    setActiveRepo(repo.id);
    renderBoard();
  } catch (e2) {
    status.textContent = '';
    err.textContent = e2.message;
  } finally {
    cloneInFlight = false;
    btn.disabled = false;
    btn.textContent = 'Clone & Connect';
  }
};

// ---------- project detail ----------

async function openDetail(taskId) {
  state.currentTaskId = taskId;
  let task;
  try {
    task = await api(`/api/tasks/${taskId}`);
  } catch (e) {
    // A card whose project is no longer on the server used to throw into
    // the console and leave the click doing nothing at all. Drop the stale
    // card and say so, rather than looking broken.
    state.tasks.delete(taskId);
    state.currentTaskId = null;
    renderBoard();
    const counts = $('#board-counts');
    if (counts) counts.textContent = 'That project is no longer on the server — card removed.';
    return;
  }
  state.tasks.set(task.id, task);
  renderDetail(task);
  showView('detail');
}

function renderDetail(task) {
  $('#detail-title').textContent = task.slug;
  $('#detail-meta').textContent =
    `Repo: ${repoName(task.repoId)}\nStatus: ${statusLabel(task.stage)}\nMode: ${task.handsOff ? 'Hands-Off (fully autonomous)' : 'Interactive'}\nBranch: ${task.branch || '-'}${task.modelSwaps ? `\nModel swaps: ${task.modelSwaps}` : ''}\n\nProblem statement:\n${task.problemStatement}`;

  renderClarificationBox(task);
  renderApprovalBox(task);
  renderChangeRequestBox(task);
  renderChangeRequestList(task);
  renderPhaseTimeline(task);
  renderAssumptions(task);
  renderDoneBox(task);
  renderDecisionLog(task);

  $('#detail-log').textContent = (task.log || []).map((l) => l.text).join('');
  $('#detail-log').scrollTop = $('#detail-log').scrollHeight;

  renderPrActions(task);
  renderFinishRow(task);
  renderDeleteRow(task);
}

function renderFinishRow(task) {
  const row = $('#finish-now-row');
  // Only while there is still something to stop.
  const running = !['done', 'blocked', 'error'].includes(task.stage);
  row.classList.toggle('hidden', !running);
  if (!running) return;

  const btn = $('#finish-now');
  const err = $('#finish-now-error');
  err.textContent = '';
  btn.disabled = false;
  btn.textContent = 'Finish now & mark Done';
  btn.onclick = async () => {
    if (!confirm(`Finish "${task.slug}" now?\n\nThe current agent is stopped, whatever has been built is committed and merged, and the remaining phases are skipped.`)) return;
    btn.disabled = true;
    btn.textContent = 'Finishing...';
    try {
      await apiWithTimeout(`/api/tasks/${task.id}/finish`, { method: 'POST' }, 20000);
      // The card moves to Done over SSE once the pipeline unwinds, which
      // takes a moment — the agent has to die first.
      btn.textContent = 'Stopping agent...';
    } catch (e) {
      err.textContent = e.message;
      btn.disabled = false;
      btn.textContent = 'Finish now & mark Done';
    }
  };
}

function renderDeleteRow(task) {
  const row = $('#delete-project-row');
  // Only once it has stopped — the server refuses to delete a running
  // project, because its own pipeline would write it straight back.
  const finished = ['done', 'blocked', 'error'].includes(task.stage);
  row.classList.toggle('hidden', !finished);
  if (!finished) return;

  const btn = $('#delete-project');
  const err = $('#delete-project-error');
  err.textContent = '';
  $('#delete-project-branch-name').textContent = task.branch || '(none)';
  btn.onclick = async () => {
    if (!confirm(`Remove the card for "${task.slug}"?\n\nIt disappears from the dashboard. Branch ${task.branch || '(none)'}, its commits and any pull request are left alone.`)) return;
    btn.disabled = true;
    btn.textContent = 'Removing...';
    try {
      await apiWithTimeout(`/api/tasks/${task.id}?deleteBranch=false`, { method: 'DELETE' }, 20000);
      state.tasks.delete(task.id);
      showView('dashboard');
      renderBoard();
    } catch (e) {
      err.textContent = e.message;
      btn.disabled = false;
      btn.textContent = 'Remove this card';
    }
  };
}

function renderClarificationBox(task) {
  const box = $('#clarification-box');
  if (task.stage === 'awaiting_clarification' && task.pendingQuestion) {
    box.classList.remove('hidden');
    $('#clarification-question').textContent = task.pendingQuestion;
    $('#clarification-answer').value = '';
  } else {
    box.classList.add('hidden');
  }
}

$('#submit-answer').onclick = async () => {
  const answer = $('#clarification-answer').value.trim();
  if (!answer) return;
  const btn = $('#submit-answer');
  btn.disabled = true;
  try {
    await api(`/api/tasks/${state.currentTaskId}/answer`, { method: 'POST', body: JSON.stringify({ answer }) });
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
  }
};

function renderApprovalBox(task) {
  const box = $('#approval-box');
  if (task.stage === 'awaiting_approval' && task.planResult) {
    box.classList.remove('hidden');
    $('#approval-plan').textContent = task.planResult.raw || '(no plan content)';
    $('#approval-feedback').value = '';
  } else {
    box.classList.add('hidden');
  }
}

$('#approve-plan').onclick = async () => {
  const btn = $('#approve-plan');
  btn.disabled = true;
  try {
    await api(`/api/tasks/${state.currentTaskId}/approve`, { method: 'POST', body: JSON.stringify({ approved: true }) });
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
  }
};

$('#reject-plan').onclick = async () => {
  const feedback = $('#approval-feedback').value.trim();
  if (!feedback) {
    alert('Please describe what should change.');
    return;
  }
  const btn = $('#reject-plan');
  btn.disabled = true;
  try {
    await api(`/api/tasks/${state.currentTaskId}/approve`, { method: 'POST', body: JSON.stringify({ approved: false, feedback }) });
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
  }
};

function renderPhaseTimeline(task) {
  const container = $('#phase-timeline');
  container.innerHTML = '';
  const phases = task.phases && task.phases.length ? task.phases : PHASE_ORDER.map((name) => ({ name, agent: name, status: 'pending', model: null }));
  for (const phase of phases) {
    const runLive = RUNNING_STAGES.includes(task.stage);
    const status = (!runLive && phase.status === 'active') ? 'stopped' : phase.status;
    const ms = phaseElapsed(phase, task);
    const steps = phase.todoTotal ? `${phase.todoDone}/${phase.todoTotal} steps` : '';
    const pct = phase.todoTotal ? Math.round((phase.todoDone / phase.todoTotal) * 100) : null;

    const div = document.createElement('div');
    div.className = `phase-item phase-${status}`;
    div.innerHTML = `
      <span class="phase-dot phase-${status}"></span>
      <div class="phase-info">
        <div class="phase-agent">${escapeHtml(phase.agent)}</div>
        ${phase.model ? `<div class="phase-model">${escapeHtml(phase.model)}</div>` : ''}
        ${status === 'active' && pct !== null ? `<div class="progress-bar phase-progress"><div class="progress-fill" style="width:${pct}%"></div></div>` : ''}
      </div>
      <span class="phase-meta">
        ${steps ? `<span class="phase-steps">${escapeHtml(steps)}</span>` : ''}
        ${ms === null ? '' : `<span class="phase-time">${mmss(ms)}</span>`}
      </span>
      <span class="phase-status-label">${escapeHtml(status)}</span>
    `;
    container.appendChild(div);
  }
}

function renderDoneBox(task) {
  const box = $('#done-box');
  if (task.stage === 'done') {
    box.classList.remove('hidden');
    $('#view-report-link').onclick = (e) => {
      e.preventDefault();
      openReport(task.id);
    };
  } else {
    box.classList.add('hidden');
  }
}

function renderChangeRequestBox(task) {
  const box = $('#change-request-box');
  // Available once the project has actually started — there is a branch to
  // amend — and right through to Done, which is when a late change request
  // is most likely to arrive.
  // Mirrors the server's rule: once a branch exists there is something to
  // amend — including a run that errored, which is exactly when you most
  // want to correct the brief and go again.
  const canAmend = !!task.branch;
  box.classList.toggle('hidden', !canAmend);
  if (!canAmend) return;

  const btn = $('#submit-change-request');
  const input = $('#change-request-text');
  const err = $('#change-request-error');
  err.textContent = '';
  btn.onclick = async () => {
    const text = input.value.trim();
    if (!text) {
      err.textContent = 'Describe the change first.';
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Sending...';
    try {
      const result = await api(`/api/tasks/${task.id}/change-request`, {
        method: 'POST',
        body: JSON.stringify({ text }),
      });
      input.value = '';
      err.textContent = result.queuedBehindCurrentRun
        ? 'Accepted — it will be applied as soon as the current phase finishes.'
        : 'Accepted — re-running from Development now.';
      const updated = await api(`/api/tasks/${task.id}`);
      renderDetail(updated);
    } catch (e) {
      err.textContent = e.message;
    }
    btn.disabled = false;
    btn.textContent = 'Send Change Request';
  };
}

function renderChangeRequestList(task) {
  const el = $('#change-request-list');
  el.innerHTML = '';
  const crs = task.changeRequests || [];
  for (const [i, cr] of crs.entries()) {
    const div = document.createElement('div');
    div.className = 'cr-entry';
    const time = new Date(cr.ts).toLocaleTimeString();
    div.innerHTML = `
      <div class="cr-head">Change request ${i + 1} &middot; received ${time} during ${escapeHtml(cr.receivedAtStage)}</div>
      <div class="cr-text">${escapeHtml(cr.text)}</div>
      <div class="cr-note">Applied on the existing branch from ${escapeHtml(cr.absorbedFrom)} &mdash; not restarted.</div>
    `;
    el.appendChild(div);
  }
}

function renderAssumptions(task) {
  const section = $('#assumptions-section');
  const el = $('#detail-assumptions');
  const entries = task.assumptions || [];
  section.classList.toggle('hidden', entries.length === 0);
  if (!entries.length) return;
  el.innerHTML = '';
  for (const entry of entries) {
    const div = document.createElement('div');
    div.className = 'assumption-entry';
    div.innerHTML = `
      <div class="assumption-text">${escapeHtml(entry.assumption)}</div>
      <div class="assumption-why">${escapeHtml(entry.rationale)}</div>
    `;
    el.appendChild(div);
  }
}

function renderDecisionLog(task) {
  const el = $('#detail-decisions');
  el.innerHTML = '';
  const entries = task.decisionLog || [];
  if (entries.length === 0) {
    el.innerHTML = '<span class="section-subtitle">No decisions recorded yet.</span>';
    return;
  }
  for (const entry of entries) {
    const div = document.createElement('div');
    div.className = 'decision-entry';
    const time = new Date(entry.ts).toLocaleTimeString();
    div.innerHTML = `
      <div class="decision-head"><span>${escapeHtml(entry.decision)}</span><span class="decision-stage">${escapeHtml(entry.stage)} · ${time}</span></div>
      <div class="decision-rationale">${escapeHtml(entry.rationale)}</div>
    `;
    el.appendChild(div);
  }
}

function renderPrActions(task) {
  const el = $('#detail-pr');
  el.innerHTML = '';

  if (task.prError) {
    const errEl = document.createElement('div');
    errEl.className = 'pr-error';
    errEl.textContent = task.prError;
    el.appendChild(errEl);
  }

  if (task.stage !== 'done') return;

  if (!task.prUrl) {
    const btn = document.createElement('button');
    btn.textContent = 'Push & Create PR';
    btn.onclick = async () => {
      if (!confirm(`This will push branch "${task.branch}" to origin and open a real pull request. Continue?`)) return;
      btn.disabled = true;
      btn.textContent = 'Pushing...';
      try {
        const updated = await api(`/api/tasks/${task.id}/pr`, { method: 'POST' });
        state.tasks.set(updated.id, updated);
        renderDetail(updated);
      } catch (err) {
        alert(err.message);
        btn.disabled = false;
        btn.textContent = 'Push & Create PR';
      }
    };
    el.appendChild(btn);
    return;
  }

  const link = document.createElement('a');
  link.href = task.prUrl;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = `PR #${task.prNumber}`;
  el.appendChild(link);

  if (task.prStatus === 'merged') {
    const merged = document.createElement('span');
    merged.className = 'pr-merged';
    merged.textContent = '✓ Merged';
    el.appendChild(merged);
  } else {
    const mergeBtn = document.createElement('button');
    mergeBtn.className = 'merge-btn';
    mergeBtn.textContent = 'Merge PR';
    mergeBtn.onclick = async () => {
      if (!confirm(`This will merge PR #${task.prNumber} into "${task.baseBranch}" on the remote. Continue?`)) return;
      mergeBtn.disabled = true;
      mergeBtn.textContent = 'Merging...';
      try {
        const updated = await api(`/api/tasks/${task.id}/merge`, { method: 'POST' });
        state.tasks.set(updated.id, updated);
        renderDetail(updated);
      } catch (err) {
        alert(err.message);
        mergeBtn.disabled = false;
        mergeBtn.textContent = 'Merge PR';
      }
    };
    el.appendChild(mergeBtn);
  }
}

// ---------- settings ----------

async function loadSettings() {
  const [models, config] = await Promise.all([api('/api/models'), api('/api/agent-config')]);
  state.models = models;
  state.agentConfig = config.agents;
  applyHandsOffMode(config.autonomous);
  renderSettings();
}

function renderSettings() {
  const container = $('#agent-config-list');
  container.innerHTML = '';
  const freeModels = state.models.filter((m) => m.free);
  const paidModels = state.models.filter((m) => !m.free);

  for (const agent of state.agentConfig) {
    const row = document.createElement('div');
    row.className = 'agent-config-row';

    const select = document.createElement('select');
    const freeGroup = document.createElement('optgroup');
    freeGroup.label = 'Free models';
    for (const m of freeModels) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.name || m.id;
      if (m.id === agent.model) opt.selected = true;
      freeGroup.appendChild(opt);
    }
    select.appendChild(freeGroup);

    const paidGroup = document.createElement('optgroup');
    paidGroup.label = 'Paid models (requires API credits)';
    for (const m of paidModels.slice(0, 40)) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.name || m.id;
      if (m.id === agent.model) opt.selected = true;
      paidGroup.appendChild(opt);
    }
    select.appendChild(paidGroup);

    const warning = document.createElement('div');
    warning.className = 'paid-warning hidden';
    warning.textContent = 'This model requires a paid API and may incur charges. Only save if you intend to use your own OpenRouter credits.';

    const saveBtn = document.createElement('button');
    saveBtn.className = 'btn-primary';
    saveBtn.textContent = 'Save';

    select.onchange = () => {
      const selectedModel = state.models.find((m) => m.id === select.value);
      warning.classList.toggle('hidden', !selectedModel || selectedModel.free);
    };

    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      try {
        await api('/api/agent-config', { method: 'POST', body: JSON.stringify({ agent: agent.key, model: select.value }) });
        $('#agent-config-error').textContent = '';
      } catch (err) {
        $('#agent-config-error').textContent = err.message;
      } finally {
        saveBtn.disabled = false;
      }
    };

    const label = document.createElement('span');
    label.className = 'agent-label';
    label.textContent = agent.label;

    row.appendChild(label);
    row.appendChild(select);
    row.appendChild(saveBtn);
    row.appendChild(warning);
    container.appendChild(row);
  }
}

// ---------- report ----------

async function openReport(taskId) {
  const report = await api(`/api/tasks/${taskId}/report`);
  renderReport(report, taskId);
  showView('report');
}

function renderReport(report, taskId) {
  $('#download-pdf-link').href = `/api/tasks/${taskId}/report.pdf`;
  const container = $('#report-content');
  container.innerHTML = '';

  function section(title, bodyText) {
    const div = document.createElement('div');
    div.className = 'report-section';
    div.innerHTML = `<h3>${escapeHtml(title)}</h3><div class="report-body"></div>`;
    div.querySelector('.report-body').textContent = bodyText || '(none)';
    container.appendChild(div);
  }

  section(
    '1. Project Overview',
    `Repository: ${report.projectOverview.repo || 'N/A'}\nStatus: ${report.projectOverview.status}\nRun mode: ${report.projectOverview.handsOff ? 'Hands-Off (fully autonomous)' : 'Interactive (human clarifications/approval)'}`
  );
  section('2. Original Requirements', report.projectOverview.problemStatement);

  const clarText = report.clarifications.length
    ? report.clarifications.map((c, i) => `Q${i + 1}: ${c.question}\nA${i + 1}: ${c.answer}`).join('\n\n')
    : 'No clarifying questions were needed.';
  section('3. Clarifications & Decisions (Plan Mode)', clarText);

  section('4. Execution Plan', report.planApproval ? `Approval status: ${report.planApproval.status} (${report.planApproval.round} revision round(s))` : 'N/A');

  const phasesText = report.phases.map((p) => `${p.agent} — ${p.status}${p.model ? ` — model: ${p.model}` : ''}`).join('\n');
  section('5. Phase Details', phasesText);

  section('6. Architecture & Technical Decisions', report.planApproval ? report.planApproval.architectureDoc : 'N/A');

  const devPhase = report.phases.find((p) => p.name === 'development');
  section('7. Development Summary', devPhase ? devPhase.output : 'N/A');

  section(
    '8. Testing Performed & Results',
    report.testResult
      ? report.testResult.skipped
        ? 'Skipped — no test command detected.'
        : `Command: ${report.testResult.command}\nExit code: ${report.testResult.code}\n\n${report.testResult.output}`
      : 'N/A'
  );

  section('9. Code Review Findings & Resolutions', report.reviewResult ? `Verdict: ${report.reviewResult.verdict}\n\n${report.reviewResult.findings}` : 'N/A');
  section('10. Documentation Summary', report.documentation || 'N/A');
  section('11. Pending Issues / Limitations', report.pendingIssuesOrLimitations || 'None identified.');
  section('12. Final Completion Status', `${report.finalStatus}${report.pr.url ? ` — PR: ${report.pr.url} (${report.pr.status})` : ''}`);
}

// ---------- live updates (SSE) ----------

function connectEvents() {
  const es = new EventSource('/events');
  es.onmessage = (e) => {
    const { event, data } = JSON.parse(e.data);
    if (event === 'task-created' || event === 'task-updated') {
      state.tasks.set(data.id, data);
      if (state.currentView === 'dashboard') renderBoard();
      if (state.currentView === 'detail' && state.currentTaskId === data.id) {
        api(`/api/tasks/${data.id}`).then(renderDetail);
      }
    } else if (event === 'task-deleted') {
      state.tasks.delete(data.id);
      if (state.currentView === 'detail' && state.currentTaskId === data.id) showView('dashboard');
      renderBoard();
    } else if (event === 'clone-progress') {
      const status = $('#clone-status');
      if (status && cloneInFlight) {
        const pct = typeof data.percent === 'number' ? `${data.percent}%` : '';
        status.textContent = data.phase === 'Done'
          ? 'Clone finished — connecting...'
          : `${data.phase} ${pct}${data.detail ? ` · ${data.detail}` : ''}`;
      }
    } else if (event === 'log') {
      if (state.currentView === 'detail' && state.currentTaskId === data.taskId) {
        const logEl = $('#detail-log');
        logEl.textContent += data.text;
        logEl.scrollTop = logEl.scrollHeight;
      }
      // The run view shows the same stream. Appending here, rather than
      // waiting for the next whole-task broadcast, is what makes the output
      // visibly move — a demo's only sign that anything is happening.
      const focus = focusTask();
      if (state.currentView === 'dashboard' && focus && focus.id === data.taskId) {
        const runLog = $('#run-log');
        if (runLog) {
          const nearBottom = runLog.scrollHeight - runLog.scrollTop - runLog.clientHeight < 40;
          runLog.textContent += data.text;
          if (nearBottom) runLog.scrollTop = runLog.scrollHeight;
        }
      }
    }
  };
  es.onerror = () => {
    // browser auto-reconnects EventSource; nothing to do here.
  };
}

// AUTONOMOUS sets only how the box STARTS for a new project. It stays
// editable: a ticked box you cannot untick is not an option, and the server
// now honours whatever it says at the moment Start is pressed.
function applyHandsOffMode(autonomous) {
  const box = $('#task-hands-off');
  if (!box) return;
  box.checked = !!autonomous;
  box.disabled = false;
}

(async function init() {
  await loadRepos();
  await loadTasks();
  // Read on the dashboard, not only when Settings is opened: the New
  // Project form is here, and it was telling people they had a choice the
  // server had already made for them.
  try {
    const config = await api('/api/agent-config');
    applyHandsOffMode(config.autonomous);
  } catch (e) {
    // Non-fatal: the form still works, it just won't show the forced state.
  }
  connectEvents();
})();
