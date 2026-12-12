'use strict';

// Factory Floor reporting.
//
// Posts small JSON events to the organisers' server so the big screen can show
// where this factory is. The single rule that shapes this whole file: reporting
// must never be able to break the run. Every public function swallows its own
// errors, every network call has a short deadline, and nothing here is ever
// awaited by the pipeline.
//
// Protocol, as given:
//   POST <server>/v1/events   Authorization: Bearer <token>   JSON, max 32 KB
//   - send the stage names once at the start
//   - a heartbeat every 60s, and an extra event the moment something changes
//   - "done" at the end, which is what records the finish time
//   - 30 messages a minute per team

const os = require('os');
const fs = require('fs');
const path = require('path');

const MAX_BODY_BYTES = 32 * 1024;
const REQUEST_TIMEOUT_MS = 5000;
const HEARTBEAT_MS = 60 * 1000;
// Their limit is 30/min. Staying under it is our job, not theirs: a 429 costs
// a message and tells the judges' screen nothing.
const RATE_LIMIT_PER_MIN = 24;
const MAX_NOW_CHARS = 200;
const MAX_STAGES = 20;
const MAX_STAGE_CHARS = 30;
const MAX_QUEUE = 50;

const STATUSES = ['working', 'blocked', 'waiting_on_human', 'done'];

function envUrl() {
  const direct = (process.env.FACTORY_FLOOR_URL || '').trim();
  if (direct) return direct;
  const server = (process.env.FACTORY_FLOOR_SERVER || '').trim();
  if (!server) return '';
  // They hand out a bare host or IP on the day; accept either form.
  if (/^https?:\/\//i.test(server)) return server.replace(/\/+$/, '') + '/v1/events';
  return `http://${server}:8787/v1/events`;
}

class FactoryFloor {
  constructor(opts = {}) {
    this.url = opts.url !== undefined ? opts.url : envUrl();
    this.token = opts.token !== undefined ? opts.token : (process.env.FACTORY_TOKEN || '').trim();
    this.statePath = opts.statePath || null;
    this.log = opts.log || ((msg) => console.log(`[factory-floor] ${msg}`));
    this.fetchImpl = opts.fetch || ((...a) => fetch(...a));

    this.enabled = Boolean(this.url && this.token);
    this.queue = [];
    this.sending = false;
    this.sentTimes = [];
    this.timer = null;
    this.stopped = false;

    // What the next heartbeat should say. The pipeline pushes facts in here;
    // the timer reads them. Nothing in the pipeline waits for the network.
    this.snapshot = {
      stages: [],
      stage: null,
      status: 'working',
      now: '',
      progress: null,
      tests: null,
      agents_active: 0,
      human_interventions: 0,
      links: {},
    };

    this.usageFn = null;
    this.snapshotFn = null;
    this.doneSent = false;
    this.counters = { fatal: null, dropped: 0, sent: 0, failed: 0 };
    this.loadState();
  }

  // ---------------------------------------------------------------- state

  loadState() {
    if (!this.statePath) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (Number.isFinite(raw.human_interventions)) {
          this.snapshot.human_interventions = raw.human_interventions;
        }
        if (raw.doneSent) this.doneSent = true;
      }
    } catch (e) { /* first run, or unreadable — neither is worth a crash */ }
  }

  saveState() {
    if (!this.statePath) return;
    try {
      fs.writeFileSync(this.statePath, JSON.stringify({
        human_interventions: this.snapshot.human_interventions,
        doneSent: this.doneSent,
      }, null, 2));
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------- setup

  start() {
    try {
      if (!this.enabled) {
        const why = !this.url ? 'no FACTORY_FLOOR_URL/FACTORY_FLOOR_SERVER' : 'no FACTORY_TOKEN';
        this.log(`reporting off (${why}) — the factory runs exactly the same`);
        return;
      }
      this.log(`reporting to ${this.redactUrl()} every ${HEARTBEAT_MS / 1000}s`);
      if (this.timer) clearInterval(this.timer);
      this.timer = setInterval(() => this.heartbeat(), HEARTBEAT_MS);
      // The heartbeat must never be the reason node stays alive.
      if (this.timer.unref) this.timer.unref();
    } catch (e) { this.swallow(e); }
  }

  stop() {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  redactUrl() {
    try { const u = new URL(this.url); return `${u.protocol}//${u.host}${u.pathname}`; }
    catch (e) { return '<url>'; }
  }

  swallow(err) {
    try {
      const msg = err && err.message ? err.message : String(err);
      if (this.counters.fatal !== msg) {
        this.counters.fatal = msg;
        this.log(`suppressed: ${msg}`);
      }
    } catch (e) { /* nothing left to do */ }
  }

  // ------------------------------------------------------------ the facts

  // Stage names are ours to choose, but the server rejects a stage that is not
  // in the list it was given, so the two are always set together.
  setStages(stages) {
    try {
      const clean = [];
      for (const raw of Array.isArray(stages) ? stages : []) {
        const name = String(raw == null ? '' : raw).trim().slice(0, MAX_STAGE_CHARS);
        if (name && !clean.includes(name)) clean.push(name);
        if (clean.length >= MAX_STAGES) break;
      }
      if (!clean.length) return;
      const changed = clean.join('\u0000') !== this.snapshot.stages.join('\u0000');
      this.snapshot.stages = clean;
      if (changed) this.send({ type: 'pipeline', stages: clean, stage: this.snapshot.stage || clean[0] });
    } catch (e) { this.swallow(e); }
  }

  update(fields = {}) {
    try {
      const s = this.snapshot;
      if (typeof fields.stage === 'string' && fields.stage.trim()) {
        s.stage = fields.stage.trim().slice(0, MAX_STAGE_CHARS);
      }
      if (STATUSES.includes(fields.status)) s.status = fields.status;
      if (typeof fields.now === 'string') s.now = fields.now.replace(/\s+/g, ' ').trim().slice(0, MAX_NOW_CHARS);
      if (fields.progress && Number.isFinite(fields.progress.done) && Number.isFinite(fields.progress.total)) {
        s.progress = { done: Math.max(0, fields.progress.done), total: Math.max(0, fields.progress.total) };
      }
      if (fields.tests && (Number.isFinite(fields.tests.passed) || Number.isFinite(fields.tests.failed))) {
        s.tests = { passed: fields.tests.passed || 0, failed: fields.tests.failed || 0 };
      }
      if (Number.isFinite(fields.agents_active)) s.agents_active = Math.max(0, fields.agents_active);
      if (fields.links && typeof fields.links === 'object') {
        for (const [k, v] of Object.entries(fields.links)) {
          if (typeof v === 'string' && /^https?:\/\//i.test(v) && Object.keys(s.links).length < 5) s.links[k] = v;
        }
      }
    } catch (e) { this.swallow(e); }
  }

  // Where the token numbers come from. Injected rather than read here, so this
  // file has no opinion about opencode.
  setUsageSource(fn) { this.usageFn = typeof fn === 'function' ? fn : null; }

  // Called just before each heartbeat is built, so counts that drift between
  // stage changes — how many agents are running, how far along they are — are
  // read at send time rather than remembered from the last transition.
  setSnapshotSource(fn) { this.snapshotFn = typeof fn === 'function' ? fn : null; }

  refresh() {
    if (!this.snapshotFn) return;
    try { this.snapshotFn(); } catch (e) { this.swallow(e); }
  }

  usage() {
    if (!this.usageFn) return null;
    try {
      const u = this.usageFn();
      if (!u || !Array.isArray(u.by_model) || !u.by_model.length) return null;
      return u;
    } catch (e) { this.swallow(e); return null; }
  }

  // ---------------------------------------------------------------- events

  heartbeat(extra = {}) {
    try {
      this.refresh();
      const s = this.snapshot;
      // Sending "working" after "done" clears our finish time. Once we have
      // finished, we keep saying so until there is genuinely new work.
      const status = this.doneSent && s.status !== 'working' ? 'done'
        : this.doneSent && s.status === 'working' ? 'working'
        : s.status;
      const event = {
        type: 'heartbeat',
        status,
        ...(s.stage ? { stage: s.stage } : {}),
        ...(s.now ? { now: s.now } : {}),
        ...(s.progress ? { progress: s.progress } : {}),
        ...(s.tests ? { tests: s.tests } : {}),
        agents_active: s.agents_active,
        human_interventions: s.human_interventions,
        ...(Object.keys(s.links).length ? { links: s.links } : {}),
        ...extra,
      };
      const usage = this.usage();
      if (usage) event.usage = usage;
      this.send(event);
    } catch (e) { this.swallow(e); }
  }

  stageChange(stage, status, now) {
    try {
      this.update({ stage, status, now });
      // "Send an extra message straight away when your stage or status changes."
      this.heartbeat({ type: 'stage_change' });
    } catch (e) { this.swallow(e); }
  }

  // "Be honest: we check." Every one of these is a real person acting.
  humanIntervention(message) {
    try {
      this.snapshot.human_interventions += 1;
      this.saveState();
      this.send({
        type: 'human_intervention',
        ...(this.snapshot.stage ? { stage: this.snapshot.stage } : {}),
        human_interventions: this.snapshot.human_interventions,
        message: String(message || 'a person acted').slice(0, MAX_NOW_CHARS),
      });
    } catch (e) { this.swallow(e); }
  }

  artifact(message, links) {
    try {
      if (links) this.update({ links });
      this.send({
        type: 'artifact',
        ...(this.snapshot.stage ? { stage: this.snapshot.stage } : {}),
        message: String(message || 'artifact').slice(0, MAX_NOW_CHARS),
        ...(Object.keys(this.snapshot.links).length ? { links: this.snapshot.links } : {}),
      });
    } catch (e) { this.swallow(e); }
  }

  // Compulsory. Without this the organisers have no finish time for us, so it
  // jumps the queue rather than waiting its turn behind heartbeats.
  done(message, links) {
    try {
      if (links) this.update({ links });
      this.snapshot.status = 'done';
      this.doneSent = true;
      this.saveState();
      const event = {
        type: 'done',
        message: String(message || 'Run complete').slice(0, MAX_NOW_CHARS),
        ...(Object.keys(this.snapshot.links).length ? { links: this.snapshot.links } : {}),
      };
      const usage = this.usage();
      if (usage) event.usage = usage;
      this.send(event, { urgent: true });
    } catch (e) { this.swallow(e); }
  }

  // ----------------------------------------------------------- the pipe

  send(event, { urgent = false } = {}) {
    try {
      if (!this.enabled || this.stopped) return;
      if (!event || typeof event !== 'object' || !event.type) return;

      // A heartbeat that has not gone out yet is worthless next to a newer
      // one: replace it rather than queue both against the rate limit.
      if (event.type === 'heartbeat') {
        const i = this.queue.findIndex((q) => q.type === 'heartbeat');
        if (i !== -1) this.queue.splice(i, 1);
      }
      if (urgent) this.queue.unshift(event);
      else this.queue.push(event);

      while (this.queue.length > MAX_QUEUE) {
        // Drop the oldest non-done event; "done" is never dropped.
        const i = this.queue.findIndex((q) => q.type !== 'done');
        if (i === -1) break;
        this.queue.splice(i, 1);
        this.counters.dropped += 1;
      }
      this.pump();
    } catch (e) { this.swallow(e); }
  }

  slotsLeft() {
    const cutoff = Date.now() - 60 * 1000;
    this.sentTimes = this.sentTimes.filter((t) => t > cutoff);
    return RATE_LIMIT_PER_MIN - this.sentTimes.length;
  }

  async pump() {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.queue.length && !this.stopped) {
        if (this.slotsLeft() <= 0) break;   // try again on the next event or beat
        const event = this.queue.shift();
        await this.post(event);
      }
    } catch (e) {
      this.swallow(e);
    } finally {
      this.sending = false;
    }
  }

  serialise(event) {
    let body = JSON.stringify(event);
    if (Buffer.byteLength(body, 'utf8') <= MAX_BODY_BYTES) return body;
    // Over 32 KB can only really be usage or a long line of text. Shed the
    // big optional parts rather than let the server reject the whole thing.
    const trimmed = { ...event };
    if (trimmed.now) trimmed.now = String(trimmed.now).slice(0, MAX_NOW_CHARS);
    if (trimmed.message) trimmed.message = String(trimmed.message).slice(0, MAX_NOW_CHARS);
    body = JSON.stringify(trimmed);
    if (Buffer.byteLength(body, 'utf8') <= MAX_BODY_BYTES) return body;
    delete trimmed.usage;
    body = JSON.stringify(trimmed);
    if (Buffer.byteLength(body, 'utf8') <= MAX_BODY_BYTES) return body;
    return JSON.stringify({ type: event.type, ...(event.stage ? { stage: event.stage } : {}) });
  }

  async post(event) {
    const body = this.serialise(event);
    this.sentTimes.push(Date.now());
    try {
      const res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (res && res.status === 202) { this.counters.sent += 1; return; }
      this.counters.failed += 1;

      if (res && res.status === 429) {
        // We are over their limit; stop sending for the rest of this window.
        this.sentTimes = new Array(RATE_LIMIT_PER_MIN).fill(Date.now());
        if (event.type === 'done') this.queue.unshift(event);
        return;
      }
      if (res && (res.status === 401 || res.status === 400)) {
        let detail = '';
        try { detail = (await res.text()).slice(0, 300); } catch (e) { /* ignore */ }
        this.logOnce(`${res.status} from the server for a "${event.type}": ${detail}`);
        return;   // retrying a rejected message just burns the rate limit
      }
      // 5xx or anything else: a "done" is worth another go.
      if (event.type === 'done') this.queue.unshift(event);
    } catch (e) {
      this.counters.failed += 1;
      // Timeouts and a server that is not there are expected on the day.
      this.logOnce(`send failed (${e && e.name === 'TimeoutError' ? 'timeout' : (e && e.message) || e})`);
      if (event.type === 'done') this.queue.unshift(event);
    }
  }

  logOnce(msg) {
    if (this._lastLog === msg) return;
    this._lastLog = msg;
    this.log(msg);
  }

  stats() {
    return { enabled: this.enabled, url: this.enabled ? this.redactUrl() : null, ...this.counters, queued: this.queue.length, doneSent: this.doneSent };
  }
}

module.exports = { FactoryFloor, envUrl, STATUSES, MAX_BODY_BYTES, RATE_LIMIT_PER_MIN };
