const state = {
  repos: [],
  tasks: new Map(),
};

const STAGES = ['queued', 'plan', 'coding', 'testing', 'review', 'done', 'blocked', 'error'];

function $(sel) { return document.querySelector(sel); }

async function api(path, opts) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

// ---------- repos ----------

function renderRepos() {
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
    li.innerHTML = `<span><strong>${escapeHtml(repo.name)}</strong><span class="repo-path">${escapeHtml(repo.path)}</span></span>`;
    const btn = document.createElement('button');
    btn.textContent = 'Disconnect';
    btn.onclick = async () => {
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

// ---------- tasks ----------

function repoName(repoId) {
  const r = state.repos.find((x) => x.id === repoId);
  return r ? r.name : '(unknown repo)';
}

function cardHtml(task) {
  const excerpt = task.problemStatement.length > 70 ? task.problemStatement.slice(0, 70) + '...' : task.problemStatement;
  const badges = [];
  badges.push(`<span class="badge">${escapeHtml(repoName(task.repoId))}</span>`);
  if (task.modelSwaps) badges.push(`<span class="badge model-swap">fallback model</span>`);
  if (task.reviewResult && task.reviewResult.verdict === 'CLEAN') badges.push(`<span class="badge verdict-clean">review clean</span>`);
  if (task.reviewResult && task.reviewResult.verdict === 'ISSUES') badges.push(`<span class="badge verdict-issues">review flagged</span>`);
  if (task.stage === 'blocked') badges.push(`<span class="badge blocked">${escapeHtml(task.blockedReason || 'blocked')}</span>`);
  if (task.stage === 'error') badges.push(`<span class="badge error-badge">error</span>`);
  if (task.prStatus === 'merged') badges.push(`<span class="badge pr-merged">merged</span>`);
  else if (task.prStatus === 'open') badges.push(`<span class="badge pr-open">PR open</span>`);

  const div = document.createElement('div');
  div.className = 'card';
  div.dataset.taskId = task.id;
  div.innerHTML = `
    <span class="slug">${escapeHtml(task.slug)}</span>
    <span class="excerpt">${escapeHtml(excerpt)}</span>
    <span class="badges">${badges.join('')}</span>
  `;
  div.onclick = () => openDetail(task.id);
  return div;
}

function renderBoard() {
  for (const stage of STAGES) {
    const col = document.querySelector(`.column[data-stage="${stage}"] .cards`);
    col.innerHTML = '';
  }
  const sorted = [...state.tasks.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  for (const task of sorted) {
    const stage = STAGES.includes(task.stage) ? task.stage : 'queued';
    const col = document.querySelector(`.column[data-stage="${stage}"] .cards`);
    if (col) col.appendChild(cardHtml(task));
  }
}

async function loadTasks() {
  const tasks = await api('/api/tasks');
  state.tasks = new Map(tasks.map((t) => [t.id, t]));
  renderBoard();
}

$('#task-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#task-error').textContent = '';
  const repoId = $('#task-repo').value;
  const problemStatement = $('#task-problem').value.trim();
  if (!repoId) {
    $('#task-error').textContent = 'Connect a repo first.';
    return;
  }
  try {
    const task = await api('/api/tasks', { method: 'POST', body: JSON.stringify({ repoId, problemStatement }) });
    state.tasks.set(task.id, task);
    renderBoard();
    $('#task-problem').value = '';
  } catch (err) {
    $('#task-error').textContent = err.message;
  }
});

// ---------- detail panel ----------

let detailTaskId = null;
const detailLogBuffer = [];

async function openDetail(taskId) {
  detailTaskId = taskId;
  const task = await api(`/api/tasks/${taskId}`);
  renderDetail(task);
  $('#detail-overlay').classList.remove('hidden');
}

function renderDetail(task) {
  $('#detail-title').textContent = task.slug;
  $('#detail-meta').textContent =
    `Repo: ${repoName(task.repoId)}\nStage: ${task.stage}\nModel: ${task.modelUsed}${task.modelSwaps ? ` (swapped ${task.modelSwaps}x)` : ''}\nBranch: ${task.branch || '-'}\n\nProblem statement:\n${task.problemStatement}`;
  $('#detail-log').textContent = (task.log || []).map((l) => l.text).join('');
  $('#detail-log').scrollTop = $('#detail-log').scrollHeight;

  const testEl = $('#detail-test');
  if (task.testResult) {
    if (task.testResult.skipped) {
      testEl.textContent = 'Testing: skipped (no test command detected)';
    } else {
      testEl.textContent = `Testing ($ ${task.testResult.command}) — exit ${task.testResult.code}\n${task.testResult.output || ''}`;
    }
  } else {
    testEl.textContent = '';
  }

  const reviewEl = $('#detail-review');
  if (task.reviewResult) {
    reviewEl.textContent = `Review verdict: ${task.reviewResult.verdict}\n\n${task.reviewResult.findings || ''}`;
  } else {
    reviewEl.textContent = '';
  }

  const planEl = $('#detail-plan');
  if (task.planResult) {
    planEl.textContent = `Approach: ${task.planResult.approach || '(unparsed)'}\nRisk: ${task.planResult.risk || '(unparsed)'}`;
  } else {
    planEl.textContent = '';
  }

  renderDecisionLog(task);
  renderPrActions(task);
}

function renderDecisionLog(task) {
  const el = $('#detail-decisions');
  el.innerHTML = '';
  const entries = task.decisionLog || [];
  if (entries.length === 0) {
    el.innerHTML = '<span class="excerpt">No decisions recorded yet.</span>';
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

  if (task.stage !== 'done') {
    return; // PR/merge actions only make sense once the pipeline reached Done
  }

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
        renderBoard();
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
      if (!confirm(`This will merge PR #${task.prNumber} into "${task.baseBranch}" on the remote. This is hard to undo. Continue?`)) return;
      mergeBtn.disabled = true;
      mergeBtn.textContent = 'Merging...';
      try {
        const updated = await api(`/api/tasks/${task.id}/merge`, { method: 'POST' });
        state.tasks.set(updated.id, updated);
        renderBoard();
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

$('#detail-close').onclick = () => {
  $('#detail-overlay').classList.add('hidden');
  detailTaskId = null;
};

// ---------- live updates (SSE) ----------

function connectEvents() {
  const es = new EventSource('/events');
  es.onmessage = (e) => {
    const { event, data } = JSON.parse(e.data);
    if (event === 'task-created' || event === 'task-updated') {
      state.tasks.set(data.id, data);
      renderBoard();
      if (detailTaskId === data.id) {
        api(`/api/tasks/${data.id}`).then(renderDetail);
      }
    } else if (event === 'log') {
      if (detailTaskId === data.taskId) {
        const logEl = $('#detail-log');
        logEl.textContent += data.text;
        logEl.scrollTop = logEl.scrollHeight;
      }
    }
  };
  es.onerror = () => {
    // browser auto-reconnects EventSource; nothing to do here.
  };
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str == null ? '' : String(str);
  return div.innerHTML;
}

(async function init() {
  await loadRepos();
  await loadTasks();
  connectEvents();
})();
