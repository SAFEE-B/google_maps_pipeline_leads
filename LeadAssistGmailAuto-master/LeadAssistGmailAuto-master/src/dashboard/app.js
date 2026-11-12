'use strict';

// Status dashboard. All values coming from the sheet or the server are inserted
// as text (el() / textContent), never as HTML.

const POLL_MS = 10000;
let lastStatus = null;

const $ = (id) => document.getElementById(id);

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') node.className = v;
    else if (k === 'style') node.style.cssText = v;
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

function setChildren(parent, ...children) {
  parent.replaceChildren(...children.flat().filter(Boolean));
}

// ---------- formatting ----------

// SQLite CURRENT_TIMESTAMP is UTC without a zone marker
function parseTime(s) {
  if (!s) return null;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z';
  const d = new Date(iso);
  return isNaN(d) ? null : d;
}

function fmtDuration(sec) {
  if (sec === null || sec === undefined || !isFinite(sec) || sec < 0) return '–';
  sec = Math.round(sec);
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${sec}s`;
}

function since(s) {
  const d = parseTime(s);
  return d ? fmtDuration((Date.now() - d) / 1000) : '–';
}

function fmtTime(s) {
  const d = parseTime(s);
  return d ? d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–';
}

function fmtBytes(b) {
  if (b === null || b === undefined) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(b >= 10 || i === 0 ? 0 : 1)} ${u[i]}`;
}

const num = (n) => (n === null || n === undefined ? '–' : Number(n).toLocaleString());
const pct = (n) => `${Math.round(n * 100)}%`;

function bar(fraction, small) {
  const span = el('span');
  span.style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
  return el('div', { class: small ? 'bar small' : 'bar' }, span);
}

function stat(label, value, sub, cls) {
  return el('div', { class: 'stat' },
    el('div', { class: 'label' }, label),
    el('div', { class: `value ${cls || ''}` }, value),
    sub ? el('div', { class: 'sub' }, sub) : null);
}

function kv(pairs) {
  return pairs.flatMap(([k, v]) => [el('dt', null, k), el('dd', null, v)]);
}

// ---------- progress ----------

// Searches finish before the place pages they find, so a running batch is
// counted as at most 95% done until it actually finishes.
function batchFraction(b) {
  if (b.status === 'done' || b.status === 'failed') return 1;
  if (b.status === 'running' && b.queries) return Math.min(0.95, b.searchesDone / b.queries);
  return 0;
}

function runProgress(run) {
  const total = run.batches.reduce((s, b) => s + b.queries, 0) || 1;
  const done = run.batches.reduce((s, b) => s + b.queries * batchFraction(b), 0);
  const fraction = done / total;
  const elapsed = (Date.now() - new Date(run.startedAt)) / 1000;
  const eta = fraction > 0.03 && !run.finishedAt ? elapsed * (1 - fraction) / fraction : null;
  return { fraction, elapsed, eta };
}

// ---------- sections ----------

function renderCurrent(s) {
  const body = $('current-body');
  const cur = s.current;
  const run = s.progress;

  if (!cur && (!run || run.finishedAt)) {
    setChildren(body, el('p', { class: 'empty' }, 'No list is being processed right now.'));
    return;
  }

  const name = (cur && cur.name_of_list) || 'Unnamed list';
  const types = cur && cur.business_types ? safeJson(cur.business_types) : null;
  const header = el('div', null,
    el('p', { class: 'big' }, name),
    el('dl', { class: 'kv' }, kv([
      ['Sheet row', cur && cur.row_number ? num(cur.row_number) : '–'],
      ['Requested by', (cur && cur.email) || '–'],
      ['Business types', types ? types.join(', ') : (run ? run.batches.map((b) => b.businessType).join(', ') : '–')],
      ['Queries', num(cur && cur.queries_generated)],
      ['Started', cur && cur.started_at ? `${fmtTime(cur.started_at)} (${since(cur.started_at)} ago)` : '–'],
    ])));

  if (!run) {
    setChildren(body, header, stopControls(cur, null), el('p', { class: 'hint' }, 'Live batch progress appears once scraping starts.'));
    return;
  }

  const p = runProgress(run);
  const doneBatches = run.batches.filter((b) => b.status === 'done' || b.status === 'failed').length;
  const running = run.batches.find((b) => b.status === 'running');
  const totals = run.batches.reduce((t, b) => ({
    scraped: t.scraped + b.placesScraped, skipped: t.skipped + b.placesSkipped, rows: t.rows + b.rowsWritten,
  }), { scraped: 0, skipped: 0, rows: 0 });

  const overall = el('div', { style: 'margin-top:16px' },
    el('div', { style: 'display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap' },
      el('strong', null, `Overall ${pct(p.fraction)}`),
      el('span', { class: 'muted' },
        run.cancelled ? 'Stopped from the dashboard'
          : run.finishedAt ? 'Scraping finished, preparing the file'
          : `${doneBatches} of ${run.batches.length} batches done · elapsed ${fmtDuration(p.elapsed)}${p.eta === null ? "" : ` · about ${fmtDuration(p.eta)} left`}`)),
    bar(p.fraction));

  const stats = el('div', { class: 'stats', style: 'margin-top:14px' },
    stat('Current batch', running ? running.businessType : (run.finishedAt ? 'done' : '–'),
      running ? `${num(running.searchesDone)} of ${num(running.queries)} searches` : null),
    stat('Places scraped', num(totals.scraped), `${num(totals.skipped)} skipped (too few reviews)`),
    stat('Rows written', num(totals.rows), 'from finished batches'));

  const rows = run.batches.map((b, i) => {
    const dur = b.startedAt ? ((b.finishedAt ? new Date(b.finishedAt) : Date.now()) - new Date(b.startedAt)) / 1000 : null;
    const cls = { done: 'ok', failed: 'bad', running: 'warn', pending: 'muted', stopped: 'muted' }[b.status];
    const label = b.status === 'failed' && b.exitCode !== null ? `failed (exit ${b.exitCode})` : b.status;
    return el('tr', null,
      el('td', null, i + 1),
      el('td', { class: 'name' }, b.businessType),
      el('td', null, el('span', { class: cls }, label)),
      el('td', null, `${num(b.searchesDone)} / ${num(b.queries)}`, bar(batchFraction(b), true)),
      el('td', null, num(b.placesScraped)),
      el('td', null, num(b.placesSkipped)),
      el('td', null, b.status === 'done' ? num(b.rowsWritten) : '–'),
      el('td', null, fmtDuration(dur)));
  });

  const table = el('div', { class: 'table-wrap', style: 'margin-top:14px' },
    el('table', null,
      el('thead', null, el('tr', null,
        ['#', 'Business type', 'Status', 'Searches', 'Places', 'Skipped', 'Rows', 'Time'].map((h) => el('th', null, h)))),
      el('tbody', null, rows)));

  setChildren(body, header, overall, stats, stopControls(cur, run), table);
}

// Skip / Stop buttons for the list being scraped. Hidden once scraping has
// finished: the file is then being built and sent and can't be stopped.
function stopControls(cur, run) {
  if (!cur || !cur.job_id || (run && run.finishedAt)) return null;
  const name = cur.name_of_list || 'this list';
  const skip = el('button', { type: 'button', class: 'danger' }, 'Skip to next list');
  const stop = el('button', { type: 'button', class: 'danger secondary' }, 'Stop and pause');
  const msg = el('div', { class: 'msg' });

  const act = async (then, question) => {
    if (!confirm(question)) return;
    skip.disabled = stop.disabled = true;
    try {
      await post('/dashboard/api/current/stop', { jobId: cur.job_id, then });
      msg.textContent = 'Stopping… the current batch is being shut down.';
      msg.className = 'msg ok';
      setTimeout(refresh, 3000);
    } catch (err) {
      msg.textContent = err.message;
      msg.className = 'msg bad';
      skip.disabled = stop.disabled = false;
    }
  };

  const rowText = cur.row_number ? ` (row ${cur.row_number})` : '';
  skip.addEventListener('click', () => act('skip',
    `Stop scraping "${name}"${rowText} and move on to the next list?

Nothing is delivered for this list, and what it has scraped so far is discarded. To run it again later, set the next row back to ${cur.row_number || 'its row'}.`));
  stop.addEventListener('click', () => act('stop',
    `Stop scraping "${name}"${rowText} and pause?

Nothing is delivered for this list. No new rows are picked up and no waiting lists start until you click Resume.`));

  return el('div', null, el('div', { class: 'actions' }, skip, stop), msg);
}

function safeJson(s) {
  try { const v = JSON.parse(s); return Array.isArray(v) ? v : null; } catch { return null; }
}

function renderMonitor(s) {
  const m = s.monitor;
  const active = m.configs.filter((c) => c.is_active);
  const cfg = active[0];

  $('next-row').textContent = cfg ? num(cfg.last_check_row + 1) : 'No active sheet';
  const input = $('row-input');
  if (cfg && document.activeElement !== input && !input.dataset.touched) input.value = cfg.last_check_row + 1;

  const lastCheck = m.lastCheckAt ? `${fmtTime(m.lastCheckAt)} (${since(m.lastCheckAt)} ago)` : 'not yet since restart';
  const next = m.lastCheckAt && m.intervalMinutes
    ? fmtDuration((new Date(m.lastCheckAt).getTime() + m.intervalMinutes * 60000 - Date.now()) / 1000) : '–';

  setChildren($('monitor-kv'), kv([
    ['Monitoring', !m.enabled ? 'off' : m.paused ? el('span', { class: 'warn' }, 'paused') : (m.checking ? 'checking now…' : `on, every ${m.intervalMinutes} min`)],
    ['Last check', lastCheck],
    ['Next check in', m.enabled && !m.paused ? next : '–'],
    ['Sheet', cfg ? `${cfg.config_name} · ${cfg.sheet_range}` : '–'],
    ...(m.lastCheckError ? [['Last error', el('span', { class: 'bad' }, m.lastCheckError)]] : []),
    ...(active.length > 1 ? [['Note', `${active.length} active sheets; "Set row" changes all of them`]] : []),
  ]));
  $('check-now').disabled = !m.enabled || m.checking || m.paused;

  const paused = isPaused(s);
  const toggle = $('pause-toggle');
  toggle.textContent = paused ? 'Resume' : 'Pause';
  toggle.dataset.paused = paused ? '1' : '';
  $('paused-note').hidden = !paused;
}

// Paused when the monitor or the scraper queue is paused (dashboard sets both)
function isPaused(s) {
  return Boolean(s.monitor.paused || (s.queues.ok && s.queues.paused));
}

function renderHealth(s) {
  const sys = s.system;
  const mem = sys.memory;
  const memUsed = mem.total ? 1 - mem.available / mem.total : 0;
  const swapUsed = mem.swapTotal ? 1 - mem.swapFree / mem.swapTotal : null;
  const diskUsed = sys.disk ? 1 - sys.disk.free / sys.disk.total : null;
  const cpu = sys.cpu;
  const steal = cpu ? cpu.stealPct : null;

  const level = (v, warn, bad) => (v === null ? '' : v >= bad ? 'bad' : v >= warn ? 'warn' : 'ok');

  setChildren($('health'),
    stat('CPU', cpu ? `${cpu.busyPct}%` : '–', `load ${sys.load.map((l) => l.toFixed(2)).join(' / ')} · ${sys.cpus} vCPU`),
    stat('CPU steal', steal === null ? '–' : `${steal}%`,
      steal === null ? 'Linux only' : steal >= 10 ? 'throttled: CPU credits likely used up' : 'not throttled',
      level(steal, 5, 10)),
    stat('Memory', `${pct(memUsed)} used`, `${fmtBytes(mem.available)} free of ${fmtBytes(mem.total)}`, level(memUsed, 0.85, 0.95)),
    stat('Disk', diskUsed === null ? '–' : `${pct(diskUsed)} used`, sys.disk ? `${fmtBytes(sys.disk.free)} free` : null,
      level(diskUsed, 0.85, 0.95)));

  const q = s.queues;
  const queueText = q.ok
    ? `scraper: ${q.scraper.active} active, ${q.scraper.waiting} waiting, ${q.scraper.failed} failed`
    : el('span', { class: 'bad' }, `unavailable: ${q.error}`);
  const docker = s.docker.ok
    ? (s.docker.containers.length ? s.docker.containers.map((c) => `${c.name} (${c.runningFor})`).join(', ') : 'none running')
    : el('span', { class: 'bad' }, 'Docker not reachable');

  setChildren($('health-kv'), kv([
    ['Swap', swapUsed === null ? '–' : `${pct(swapUsed)} used of ${fmtBytes(mem.swapTotal)}`],
    ['Scraper containers', docker],
    ['Queues (Redis)', queueText],
    ['App memory', fmtBytes(sys.nodeRssBytes)],
    ['App uptime', fmtDuration(sys.appUptimeSec)],
    ['Server uptime', fmtDuration(sys.uptimeSec)],
  ]));
}

function renderQueue(s) {
  if (!s.waiting.length) {
    setChildren($('queue-body'), el('p', { class: 'empty' }, 'No lists waiting.'));
    return;
  }
  setChildren($('queue-body'), el('div', { class: 'table-wrap' }, el('table', null,
    el('thead', null, el('tr', null, ['Row', 'List', 'Queries', 'Queued'].map((h) => el('th', null, h)))),
    el('tbody', null, s.waiting.map((w) => el('tr', null,
      el('td', null, num(w.row_number)),
      el('td', { class: 'name' }, w.name_of_list || '–'),
      el('td', null, num(w.queries_generated)),
      el('td', null, `${fmtTime(w.created_at)} (${since(w.created_at)} ago)`)))))));
}

function renderRecent(s) {
  if (!s.recent.length) {
    setChildren($('recent-body'), el('p', { class: 'empty' }, 'No orders yet.'));
    return;
  }
  const cls = (st) => ({ completed: 'ok', failed: 'bad', processing: 'warn', cancelled: 'muted' }[st] || 'muted');
  setChildren($('recent-body'), el('table', null,
    el('thead', null, el('tr', null, ['Row', 'List', 'Status', 'Leads', 'Received', 'Took'].map((h) => el('th', null, h)))),
    el('tbody', null, s.recent.map((r) => {
      const status = r.sheet_status || r.job_status || '–';
      const start = parseTime(r.started_at);
      const end = parseTime(r.job_completed_at || r.completed_at);
      return el('tr', null,
        el('td', null, num(r.row_number)),
        el('td', { class: 'name' }, r.name_of_list || '–',
          r.error_message ? el('div', { class: 'bad', style: 'font-size:12px' }, r.error_message) : null),
        el('td', null, el('span', { class: cls(status) }, status)),
        el('td', null, num(r.leads_found)),
        el('td', null, fmtTime(r.created_at)),
        el('td', null, start && end ? fmtDuration((end - start) / 1000) : '–'));
    }))));
}

function renderState(s) {
  const state = $('state');
  if (isPaused(s) && !s.current) {
    state.textContent = 'Paused';
    state.className = 'pill warn';
  } else if (s.current || (s.progress && !s.progress.finishedAt)) {
    state.textContent = 'Scraping';
    state.className = 'pill warn';
  } else {
    state.textContent = 'Idle';
    state.className = 'pill ok';
  }
  $('updated').textContent = `Updated ${new Date().toLocaleTimeString()}`;
}

// ---------- data ----------

async function refresh() {
  try {
    const res = await fetch('/dashboard/api/status', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const s = await res.json();
    lastStatus = s;
    renderState(s);
    renderCurrent(s);
    renderMonitor(s);
    renderHealth(s);
    renderQueue(s);
    renderRecent(s);
  } catch (err) {
    const state = $('state');
    state.textContent = 'Server unreachable';
    state.className = 'pill bad';
    $('updated').textContent = `Last attempt ${new Date().toLocaleTimeString()}: ${err.message}`;
  }
}

function showMsg(text, cls) {
  const msg = $('row-msg');
  msg.textContent = text;
  msg.className = `msg ${cls || ''}`;
}

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

$('row-input').addEventListener('input', (e) => { e.target.dataset.touched = '1'; });

$('row-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('row-input');
  const nextRow = Number(input.value);
  const cfg = lastStatus && lastStatus.monitor.configs.find((c) => c.is_active);
  const current = cfg ? cfg.last_check_row + 1 : null;

  const warning = current !== null && nextRow < current
    ? `\n\nRows ${nextRow}–${current - 1} were already picked up. They will be processed again as new orders, with new emails and new scrapes.`
    : '';
  if (!confirm(`Set the next row to ${nextRow}?${warning}`)) return;

  try {
    await post('/dashboard/api/next-row', { nextRow });
    delete input.dataset.touched;
    showMsg(`Next row set to ${nextRow}. It will be picked up on the next check.`, 'ok');
    refresh();
  } catch (err) {
    showMsg(err.message, 'bad');
  }
});

$('pause-toggle').addEventListener('click', async (e) => {
  const resume = Boolean(e.target.dataset.paused);
  const question = resume
    ? 'Resume? The sheet will be checked for new rows again, and waiting lists will start.'
    : 'Pause? No new rows are picked up and no waiting lists start. A list that is already scraping carries on.';
  if (!confirm(question)) return;
  try {
    await post('/dashboard/api/pause', { paused: !resume });
    showMsg(resume ? 'Resumed.' : 'Paused.', 'ok');
    refresh();
  } catch (err) {
    showMsg(err.message, 'bad');
  }
});

$('check-now').addEventListener('click', async () => {
  try {
    await post('/dashboard/api/check-now');
    showMsg('Checking the sheet now…', 'ok');
    setTimeout(refresh, 1500);
  } catch (err) {
    showMsg(err.message, 'bad');
  }
});

refresh();
setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
