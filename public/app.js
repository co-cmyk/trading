// Transit Route Evidence Assistant - browser app (no framework, no build step)
import { BROWSER_MODELS, SMALL_MODEL_ID, setDefaultBrowserModel, modelShortName, onWorkerMessage, probeGpu, gpuLabel, likelyLowMemoryGpu, explainBrowserError, resetBrowserModel, loadBrowserModel, generateInBrowser } from './browser-llm.js';
import { checkNarration, rejectionReason, extractJSON } from './shared/grounding.js';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const mins = (x) => (x === null || x === undefined ? 'n/a' : `${x > 0 ? '+' : ''}${Number(x).toFixed(1)} min`);
const m1 = (x) => (x === null || x === undefined ? 'n/a' : `${x > 0 ? '+' : ''}${Number(x).toFixed(1)}`);
const pct = (x) => (x === null || x === undefined ? 'n/a' : `${Math.round(x * 100)}%`);
const num = (x) => (x === null || x === undefined ? 'n/a' : Number(x).toLocaleString('en-US'));
const title = (s) => String(s || '').toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\bSbs\b/g, 'SBS').replace(/\bVia\b/g, 'via');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = (d) => { const [y, m, day] = d.split('-').map(Number); return `${day} ${MONTHS[m - 1]} ${y}`; };

const S = {
  meta: null,
  routeType: new Map(),
  selection: { from: '2017-10-02', to: '2017-10-06' },
  hours: { start: 7, end: 9 },
  dayType: 'all', borough: '', direction: '', metric: 'mean',
  ctx: { pending: null, lastPlan: null, lastRoutes: [] },
  ev: null, evTab: 'calc', lastBriefing: null, busy: false,
  // who writes the answer: 'template' (default) or 'browser' (Qwen3.5 in this browser)
  mode: 'template',
  browser: { supported: null, gpu: null, device: 'webgpu', status: 'idle', modelId: BROWSER_MODELS[0].id, statusText: '', progress: null, error: null },
  files: {},
};

async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function badge(route, small = false) {
  const t = S.routeType.get(route) || '';
  const cls = t === 'Select Bus Service' ? 'sbs' : t === 'Express' ? 'express' : t === 'Shuttle' ? 'shuttle' : '';
  return `<span class="badge ${cls} ${small ? 'small' : ''}" title="${esc(t)}">${esc(route)}</span>`;
}

// ---------------------------------------------------------------- init
async function init() {
  try {
    S.meta = await api('/api/meta');
  } catch (e) {
    $('#messages').innerHTML = `<div class="msg bot"><div class="bubble">The data could not be loaded (${esc(e.message)}). Check that the <code>data/</code> folder was deployed.</div></div>`;
    return;
  }
  const m = S.meta;
  m.routes.forEach((r) => S.routeType.set(r.name, r.type));
  S.selection = { from: m.defaults.selected_from, to: m.defaults.selected_to };
  S.hours = { start: m.defaults.hours[0], end: m.defaults.hours[1] };
  $('#scope').textContent = `NYC bus schedule deviation, ${m.months.map((x) => x.label.replace(' 2017', '')).join(', ')} 2017, ${num(m.status_total.valid)} valid observations`;

  // date controls
  for (const id of ['dateFrom', 'dateTo']) { $('#' + id).min = m.firstDate; $('#' + id).max = m.lastDate; }
  const presets = [
    { label: 'Selected week', from: m.defaults.selected_from, to: m.defaults.selected_to },
    ...m.months.map((x) => ({ label: x.label.replace(' 2017', ''), from: x.first, to: x.last })),
    { label: 'All dates', from: m.firstDate, to: m.lastDate },
  ];
  $('#datePresets').innerHTML = presets.map((p, i) => `<button class="chip" data-i="${i}">${esc(p.label)}</button>`).join('');
  $$('#datePresets .chip').forEach((b) => b.addEventListener('click', () => { const p = presets[+b.dataset.i]; setSelection(p.from, p.to); }));
  $('#dateFrom').addEventListener('change', () => setSelection($('#dateFrom').value, $('#dateTo').value));
  $('#dateTo').addEventListener('change', () => setSelection($('#dateFrom').value, $('#dateTo').value));

  // hours
  $('#hourStart').innerHTML = [...Array(24)].map((_, h) => `<option value="${h}">${pad(h)}:00</option>`).join('');
  $('#hourEnd').innerHTML = [...Array(24)].map((_, h) => `<option value="${h + 1}">${pad(h + 1)}:00</option>`).join('');
  const hp = [{ l: 'Morning peak', s: 6, e: 10 }, { l: '07-09', s: 7, e: 9 }, { l: 'Midday', s: 10, e: 16 }, { l: 'Evening peak', s: 16, e: 20 }, { l: 'All day', s: 0, e: 24 }];
  $('#hourPresets').innerHTML = hp.map((p, i) => `<button class="chip" data-i="${i}">${p.l}</button>`).join('');
  $$('#hourPresets .chip').forEach((b) => b.addEventListener('click', () => { const p = hp[+b.dataset.i]; setHours(p.s, p.e); }));
  $('#hourStart').addEventListener('change', () => setHours(+$('#hourStart').value, +$('#hourEnd').value));
  $('#hourEnd').addEventListener('change', () => setHours(+$('#hourStart').value, +$('#hourEnd').value));

  segmented('#dayType', (v) => { S.dayType = v; });
  segmented('#metric', (v) => { S.metric = v; });
  $('#borough').addEventListener('change', (e) => { S.borough = e.target.value; });
  $('#direction').addEventListener('change', (e) => { S.direction = e.target.value; });
  $('#routeList').innerHTML = m.routes.filter((r) => r.n_valid > 0).map((r) => `<option value="${esc(r.name)}">`).join('');
  $('#rankBtn').addEventListener('click', rankFromExplorer);
  $('#routeBtn').addEventListener('click', () => showRoute($('#routeInput').value.trim()));
  $('#routeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') showRoute($('#routeInput').value.trim()); });

  setSelection(S.selection.from, S.selection.to);
  setHours(S.hours.start, S.hours.end);

  // chat
  $('#composer').addEventListener('submit', (e) => { e.preventDefault(); const v = $('#input').value.trim(); if (v) send(v); });
  $('#input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#composer').requestSubmit(); } });
  renderIntro();

  // evidence tabs
  $$('.ev-tabs button').forEach((b) => b.addEventListener('click', () => { S.evTab = b.dataset.tab; $$('.ev-tabs button').forEach((x) => x.classList.toggle('on', x === b)); renderEvidence(); }));
  // overlays
  $$('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('.overlay').hidden = true));
  $$('.overlay').forEach((o) => o.addEventListener('click', (e) => { if (e.target === o) o.hidden = true; }));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $$('.overlay').forEach((o) => { o.hidden = true; }); });
  $('#openBriefing').addEventListener('click', () => openBriefing());
  $('#bPrint').addEventListener('click', () => window.print());
  $('#bMd').addEventListener('click', downloadMarkdown);
  $('#openEval').addEventListener('click', () => { $('#evalOverlay').hidden = false; });
  $('#runEval').addEventListener('click', runEval);
  $('#openMethod').addEventListener('click', openMethod);
  // mobile tabs
  $$('.tabs-mobile button').forEach((b) => b.addEventListener('click', () => showPane(b.dataset.pane)));
  showPane('chat');
  tooltips();
  $('#modelBtn').addEventListener('click', openModelPanel);
  initBrowserModel();
}

function showPane(name) {
  $$('.tabs-mobile button').forEach((x) => x.classList.toggle('on', x.dataset.pane === name));
  $$('.pane').forEach((p) => p.classList.toggle('show', p.id === `pane-${name}`));
}

function segmented(sel, fn) {
  $$(`${sel} button`).forEach((b) => b.addEventListener('click', () => {
    $$(`${sel} button`).forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b); });
    fn(b.dataset.v);
  }));
}

function setSelection(from, to) {
  if (!from || !to) return;
  if (from > to) [from, to] = [to, from];
  S.selection = { from, to };
  $('#dateFrom').value = from; $('#dateTo').value = to;
  $('#selHint').textContent = `"The selected week" or "the selected dates" means ${fmtDate(from)} to ${fmtDate(to)} (set in the explorer).`;
}
function setHours(s, e) {
  if (e <= s) e = Math.min(24, s + 1);
  S.hours = { start: s, end: e };
  $('#hourStart').value = s; $('#hourEnd').value = e;
}

function explorerFilter() {
  const f = { ranges: [{ ...S.selection }], hours: { ...S.hours } };
  if (S.dayType !== 'all') f.dayType = S.dayType;
  if (S.borough) f.borough = S.borough;
  if (S.direction !== '') f.direction = Number(S.direction);
  if (S.metric === 'late5') f.metric = 'late5';
  return f;
}

// ---------------------------------------------------------------- language model (in-browser Qwen3.5)
function initBrowserModel() {
  setDefaultBrowserModel(S.meta.model && S.meta.model.browserModelId);
  S.browser.modelId = BROWSER_MODELS[0].id;
  onWorkerMessage((m) => {
    const b = S.browser;
    if (m.type === 'status') b.statusText = m.text;
    if (m.type === 'progress' && m.file) {
      const prev = S.files[m.file] || {};
      S.files[m.file] = m.done ? { loaded: prev.total || 1, total: prev.total || 1 } : { loaded: m.loaded, total: m.total };
      const all = Object.values(S.files);
      b.progress = { loaded: all.reduce((a, f) => a + f.loaded, 0), total: all.reduce((a, f) => a + f.total, 0) };
    }
    if (m.type === 'gpu') { b.gpu = m.info; b.supported = !!m.info.ok; }
    if (m.type === 'ready') { b.status = 'ready'; b.error = null; }
    if (m.type === 'error' && m.stage !== 'generate') {
      if (m.code === 'no-adapter' || m.code === 'no-webgpu') resetBrowserModel();
      b.status = 'error'; b.error = explainBrowserError(m);
    }
    renderModelUI();
  });
  probeGpu().then((info) => {
    const b = S.browser;
    b.supported = !!info.ok; b.gpu = info; b.device = info.ok ? 'webgpu' : 'wasm';
    // laptops / integrated GPUs and CPU mode start with the smaller model
    if (!info.ok || likelyLowMemoryGpu(info)) b.modelId = SMALL_MODEL_ID;
    renderModelUI();
  });
  renderModelUI();
}

function browserReady() { return S.mode === 'browser' && S.browser.status === 'ready'; }
function browserModelName() { return `${modelShortName(S.browser.modelId)}${S.browser.device === 'wasm' ? ' (CPU)' : ''}`; }

function renderModelUI() {
  const el = $('#modelBtn');
  const b = S.browser;
  const pct = b.progress && b.progress.total ? Math.round((100 * b.progress.loaded) / b.progress.total) : null;
  if (S.mode === 'template') { el.className = 'model'; el.textContent = 'Approved template answers'; }
  else if (b.status === 'ready') { el.className = 'model ok'; el.textContent = `${browserModelName()} ready in this browser`; }
  else if (b.status === 'loading') { el.className = 'model off'; el.textContent = `Loading ${modelShortName(b.modelId)}${pct !== null ? ` ${pct}%` : '…'}`; }
  else if (b.status === 'error') { el.className = 'model err'; el.textContent = 'In-browser model failed: template answers'; }
  else { el.className = 'model off'; el.textContent = `${modelShortName(b.modelId)} not loaded: template answers`; }
  if (!$('#modelOverlay').hidden) renderModelPanel();
}

function openModelPanel() { renderModelPanel(); $('#modelOverlay').hidden = false; }

function renderModelPanel() {
  const b = S.browser;
  const pct = b.progress && b.progress.total ? Math.round((100 * b.progress.loaded) / b.progress.total) : null;
  const busy = b.status === 'loading';
  const gpuName = gpuLabel(b.gpu);
  $('#modelBody').innerHTML = `
    <label class="opt ${S.mode === 'template' ? 'on' : ''}"><input type="radio" name="mode" value="template" ${S.mode === 'template' ? 'checked' : ''}>
      <span><strong>Approved template</strong><span class="muted small">Deterministic wording from the analysis tools. No language model.</span></span></label>
    <label class="opt ${S.mode === 'browser' ? 'on' : ''}"><input type="radio" name="mode" value="browser" ${S.mode === 'browser' ? 'checked' : ''}>
      <span><strong>Qwen3.5 in this browser</strong><span class="muted small">Runs on your device; nothing leaves it. It reads questions the rules can't parse and writes the answers from the computed figures. GPU (WebGPU) is fast; CPU works without a GPU but is slow.</span></span></label>
    ${S.mode === 'browser' ? `<div class="browser-model">
      <div class="small muted">${b.supported === null ? 'Checking for a GPU…' : b.supported ? `GPU available: ${esc(gpuName)}` : (b.gpu && b.gpu.reason === 'no-webgpu' ? 'No WebGPU in this browser: CPU only.' : 'Chrome is not offering this site a GPU right now: CPU only until Chrome restarts.')}</div>
      <label class="small">Run on <select id="mDevice" ${busy ? 'disabled' : ''} aria-label="Run on">
        <option value="webgpu" ${b.device === 'webgpu' ? 'selected' : ''} ${b.supported === false ? 'disabled' : ''}>GPU (WebGPU)</option>
        <option value="wasm" ${b.device === 'wasm' ? 'selected' : ''}>CPU (slow, no GPU needed)</option></select></label>
      <select id="mModel" ${busy ? 'disabled' : ''} aria-label="Browser model">${BROWSER_MODELS.map((m) => `<option value="${esc(m.id)}" ${m.id === b.modelId ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select>
      ${b.device === 'wasm' ? '<div class="small muted">On CPU expect roughly a minute per answer with 0.8B; 2B is much slower.</div>' : ''}
      ${b.status !== 'ready' ? `<button class="btn primary" id="mLoad" ${busy ? 'disabled' : ''}>${busy ? 'Loading…' : b.status === 'error' ? 'Try again' : 'Load model'}</button>` : ''}
      ${busy ? `<div class="progress" aria-live="polite"><div class="bar"><span style="width:${pct ?? 5}%"></span></div><span class="small muted">${esc(b.statusText)}${pct !== null ? ` ${pct}%` : ''}</span></div>` : ''}
      ${b.status === 'ready' ? `<div class="small ok-text">Model ready on ${b.device === 'wasm' ? 'CPU' : 'GPU'}</div>` : ''}
      ${b.status === 'error' ? `<div class="small error" role="alert">${esc(b.error)}</div>` : ''}
      ${b.status !== 'ready' ? '<div class="small muted">Until a model is loaded, answers use the approved template. The first load downloads about 1.5-2 GB (2B) or less (0.8B), which the browser then caches.</div>' : ''}
      <div class="small muted">Every model answer is checked before it is shown: each number must match the computed figures and the key route must be named, otherwise the approved template answer is used.</div>
    </div>` : ''}`;
  $$('#modelBody input[name=mode]').forEach((r) => r.addEventListener('change', () => { S.mode = r.value; renderModelUI(); renderModelPanel(); }));
  const dev = $('#mDevice');
  if (dev) dev.addEventListener('change', (e) => { b.device = e.target.value; b.status = 'idle'; b.error = null; if (b.device === 'wasm') b.modelId = SMALL_MODEL_ID; renderModelUI(); renderModelPanel(); });
  const mod = $('#mModel');
  if (mod) mod.addEventListener('change', (e) => { b.modelId = e.target.value; if (b.status === 'ready') b.status = 'idle'; renderModelUI(); renderModelPanel(); });
  const ld = $('#mLoad');
  if (ld) ld.addEventListener('click', () => {
    if (b.status === 'error') resetBrowserModel();
    S.files = {};
    Object.assign(b, { status: 'loading', error: null, progress: null, statusText: 'Starting…' });
    renderModelUI(); renderModelPanel();
    loadBrowserModel(b.modelId, b.device);
  });
}

/** Runs prompts from the server on the in-browser model. Throws on worker/GPU errors. */
async function runBrowser(messages, onToken, maxNewTokens) {
  try {
    return await generateInBrowser(messages, onToken, maxNewTokens);
  } catch (e) {
    if (e.deviceLost) {
      resetBrowserModel();
      Object.assign(S.browser, { status: 'error', error: explainBrowserError(e), modelId: SMALL_MODEL_ID });
      renderModelUI();
    }
    throw e;
  }
}

/** Asks the in-browser model to write a briefing summary; keeps the template summary if the check fails. */
async function browserBriefingSummary(b) {
  if (!b || !b.narration || !browserReady()) return b;
  const n = b.narration;
  try {
    const t0 = Date.now();
    const out = await runBrowser(n.messages, null, n.maxNewTokens);
    const c = checkNarration(out, n.facts, n.question, n.mustMention);
    b.model = { used: true, where: 'browser', model: browserModelName(), ms: Date.now() - t0, ...c };
    if (c.grounded) {
      b.markdown = b.markdown.replace(b.summary, c.text).replace(`_Summary source: ${b.summary_source}_`, `_Summary source: ${browserModelName()} in the browser, grounding check passed_`);
      b.summary = c.text;
      b.summary_source = `${browserModelName()} in the browser, grounding check passed`;
    } else {
      b.summary_source = `template (model summary rejected: ${rejectionReason(c)})`;
    }
  } catch (e) {
    b.model = { used: false, where: 'browser', error: explainBrowserError(e) };
  }
  return b;
}

// ---------------------------------------------------------------- explorer
async function rankFromExplorer() {
  const btn = $('#rankBtn'); btn.disabled = true; btn.textContent = 'Ranking…';
  try {
    const r = await api('/api/explore', { action: 'rank', filter: { ...explorerFilter(), topN: 12 } });
    renderRankList(r);
    S.ev = { result: r, evidence: { filters: { label: r.filter_label, sources: { all: 'explorer controls' } }, calculation: calcNotes(), quality: r.coverage_notes, records: [] }, source: 'explorer' };
    S.evTab = 'calc'; syncTabs(); renderEvidence();
    S.ctx.lastRoutes = [...new Set(r.rows.map((x) => x.route))];
    S.ctx.lastPlan = { intent: 'rank', ranges: [{ ...S.selection }], hours: { ...S.hours }, ...(S.dayType !== 'all' ? { dayType: S.dayType } : {}), ...(S.borough ? { borough: S.borough } : {}) };
  } catch (e) { $('#rankOut').innerHTML = `<p class="empty">Ranking failed: ${esc(e.message)}</p>`; }
  btn.disabled = false; btn.textContent = 'Rank routes';
}

function renderRankList(r) {
  const el = $('#rankOut');
  if (!r.rows.length) { el.innerHTML = `<p class="empty">${esc(r.coverage_notes.join(' ') || `No route-direction has ${r.min_obs}+ observations for these filters.`)}</p>`; return; }
  const key = r.metric;
  const max = Math.max(...r.rows.map((x) => Math.max(0, x[key])), 0.0001);
  el.innerHTML = `<p class="rank-meta">${r.n_ranked} route-directions with ${r.min_obs}+ observations. Select one for its profile.</p>` +
    r.rows.map((x, i) => `<button class="rank-row" data-i="${i}" data-tip="${esc(`${x.route} dir ${x.direction}: ${mins(x.mean_dev_min)} mean, ${pct(x.late5_share)} over 5 min late, ${num(x.n_valid)} observations on ${x.n_days} days`)}">
      ${badge(x.route)}
      <span><span class="towards">dir ${x.direction} towards ${esc(title(x.towards))}</span>
      <span class="bar-line"><span class="bar-track"><span class="bar-fill" style="width:${Math.max(2, (Math.max(0, x[key]) / max) * 100)}%"></span></span>
      <span class="bar-val">${key === 'late5_share' ? pct(x[key]) : mins(x[key])}</span></span></span></button>`).join('');
  $$('.rank-row', el).forEach((b) => b.addEventListener('click', () => { const x = r.rows[+b.dataset.i]; showRoute(x.route, x.direction); }));
}

async function showRoute(name, direction) {
  if (!name) return;
  const f = { ...explorerFilter(), routes: [name] };
  delete f.borough;
  if (direction === 0 || direction === 1) f.direction = direction;
  try {
    const p = await api('/api/explore', { action: 'route', filter: f });
    if (p.error) { S.ev = { result: null, evidence: { quality: [p.error] } }; S.evTab = 'quality'; }
    else {
      S.ev = { result: p, evidence: { filters: { label: p.filter_label, sources: { all: 'explorer controls' } }, calculation: [...calcNotes(), p.distribution.note], quality: p.coverage_notes, records: p.records, records_note: `${p.records.length} sampled records (from ${p.record_pool.random} random and ${p.record_pool.largest} largest-deviation samples matching the filters).` } };
      S.evTab = 'calc';
      S.ctx.lastRoutes = [p.route];
    }
    syncTabs(); renderEvidence();
    if (window.innerWidth <= 760) showPane('evidence');
  } catch (e) { alert(e.message); }
}

function calcNotes() {
  const m = S.meta.measure;
  return [`Expected schedule deviation = ${m.formula}.`, `Valid record rule: ${m.valid_rule}.`, 'Mean = sum of deviations / valid observations. Share late = observations > 5 min / valid observations.', '95% interval = ±1.96 × SD / √n (approximate).', m.time_basis];
}

// ---------------------------------------------------------------- chat
const EXAMPLES = [
  'Which routes had the largest expected delays during the morning peak?',
  'Compare M15-SBS in the morning and evening peaks in October 2017',
  'What evidence supports reviewing B44-SBS during the selected week?',
  'Why were these buses delayed?',
  'Prepare a briefing for a transport planner',
];
function renderIntro() {
  const m = S.meta;
  $('#messages').innerHTML = `<div class="msg bot intro">
    <h2>Which bus routes need a closer look?</h2>
    <p>Ask in plain language. I work out which records answer your question, calculate the figures from ${num(m.status_total.valid)} MTA Bus Time observations (${m.months.map((x) => x.label.replace(' 2017', '')).join(', ')} 2017), and show the evidence behind every number.</p>
    <p>The measure is <strong>expected schedule deviation</strong>: MTA's predicted arrival minus the scheduled time. It is a prediction, not a confirmed delay.</p>
    <p>Answers use approved templates. To have Qwen3.5 write them on your own device, <button class="linkish" id="introModel">load the model in this browser</button>.</p>
    <div class="chips">${EXAMPLES.map((q) => `<button class="chip" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>
  </div>`;
  $$('#messages .chip').forEach((b) => b.addEventListener('click', () => send(b.dataset.q)));
  $('#introModel').addEventListener('click', () => { S.mode = 'browser'; renderModelUI(); openModelPanel(); });
}

function md(text) {
  const lines = esc(text).split('\n');
  let html = '', inList = false;
  for (const raw of lines) {
    const line = raw.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
    if (/^\s*[-•]\s+/.test(line)) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${line.replace(/^\s*[-•]\s+/, '')}</li>`; }
    else { if (inList) { html += '</ul>'; inList = false; } if (line.trim()) html += `<p>${line}</p>`; }
  }
  if (inList) html += '</ul>';
  return html;
}

function addUser(text) {
  const d = document.createElement('div');
  d.className = 'msg user'; d.textContent = text;
  $('#messages').appendChild(d); scrollChat();
}
function scrollChat() { const m = $('#messages'); m.scrollTop = m.scrollHeight; }

async function send(text) {
  if (S.busy) return;
  S.busy = true; $('#sendBtn').disabled = true;
  $('#input').value = '';
  addUser(text);
  const typing = document.createElement('div');
  typing.className = 'msg bot'; typing.innerHTML = '<div class="bubble typing" aria-label="Working"><span></span><span></span><span></span></div>';
  $('#messages').appendChild(typing); scrollChat();
  const ready = browserReady();
  const note = S.mode === 'browser' && !ready ? 'The in-browser model is not loaded yet, so this is the approved template answer.' : null;
  const body = { message: text, context: { selection: S.selection, ...S.ctx }, mode: ready ? 'browser' : 'template', modelName: ready ? browserModelName() : undefined };
  try {
    let reply = await api('/api/chat', body);
    if (reply.kind === 'needs_parse') {
      // the rules could not read the question: let the in-browser model turn it into JSON
      let parsed = null, ms = 0;
      try { const t0 = Date.now(); parsed = extractJSON(await runBrowser(reply.parseMessages, null, 200)); ms = Date.now() - t0; } catch (e) { /* fall back to rules */ }
      reply = await api('/api/chat', { ...body, modelParse: parsed || undefined, parseFailed: !parsed, modelParseMs: ms });
    }
    typing.remove();
    S.ctx.pending = reply.state.pending ?? null;
    if (reply.state.lastPlan) S.ctx.lastPlan = reply.state.lastPlan;
    if (reply.state.lastRoutes) S.ctx.lastRoutes = reply.state.lastRoutes;
    reply.note = note;
    let node = renderBot(reply);
    if (reply.kind !== 'clarify') { S.ev = { result: reply.result, evidence: reply.evidence, reply }; S.evTab = 'calc'; syncTabs(); renderEvidence(); }
    if (reply.pendingBrowser && reply.narration) node = await narrateInBrowser(reply, node);
    if (reply.result && reply.result.tool === 'briefing') {
      const b = reply.result.briefing;
      if (b.narration && ready) {
        $('.meta span', node).textContent = `${browserModelName()} is writing the briefing summary…`;
        const before = b.summary;
        await browserBriefingSummary(b);
        reply.evidence.model.answer = b.model;
        if (b.summary !== before) reply.text = reply.text.replace(before, b.summary);
        node = renderBot(reply, node);
        if (S.ev && S.ev.reply === reply) renderEvidence();
      }
      S.lastBriefing = b;
    }
  } catch (e) {
    typing.remove();
    const d = document.createElement('div'); d.className = 'msg bot';
    d.innerHTML = `<div class="bubble">That request failed: ${esc(e.message)}. Try again, or rephrase the question.</div>`;
    $('#messages').appendChild(d);
  }
  S.busy = false; $('#sendBtn').disabled = false; scrollChat();
}

/** Streams the in-browser model's answer into the message, then checks it against the computed facts. */
async function narrateInBrowser(reply, node) {
  const n = reply.narration;
  const template = reply.text;
  const bubble = $('.bubble', node);
  bubble.classList.add('streaming');
  bubble.textContent = '';
  $('.meta span', node).textContent = `${browserModelName()} is writing in your browser…`;
  $$('.chips', node).forEach((c) => { c.hidden = true; });
  let streamed = '';
  const t0 = Date.now();
  try {
    const out = await runBrowser(n.messages, (t) => { streamed += t; bubble.textContent = streamed; scrollChat(); }, n.maxNewTokens);
    const c = checkNarration(out, n.facts, n.question, n.mustMention);
    reply.evidence.model.answer = { used: true, where: 'browser', model: browserModelName(), ms: Date.now() - t0, ...c };
    if (c.grounded) { reply.text = c.text; reply.template_text = template; }
    else { reply.text = template; reply.rejected_text = c.text; reply.evidence.quality.unshift(`Model answer rejected by the grounding check (${rejectionReason(c)}); showing the approved template answer.`); }
  } catch (e) {
    reply.text = template;
    reply.evidence.model.answer = { used: false, where: 'browser', error: explainBrowserError(e) };
    reply.note = `${explainBrowserError(e)} Showing the approved template answer.`;
  }
  reply.pendingBrowser = false;
  const fresh = renderBot(reply, node);
  if (S.ev && S.ev.reply === reply) renderEvidence();
  return fresh;
}

function answerSource(reply) {
  const m = (reply.evidence && reply.evidence.model) || {};
  const a = m.answer;
  let who = 'Approved template';
  if (reply.kind === 'clarify') who = 'Follow-up question';
  else if (a && a.used && a.grounded) who = `Written by ${a.model || 'the model'} ${a.where === 'browser' ? 'in your browser' : 'on the server'}, grounding check passed`;
  else if (a && a.used) who = 'Approved template (the model text failed the grounding check)';
  if (m.parse && m.parse.where) who += `; question read by ${m.parse.where === 'browser' ? 'the in-browser model' : 'the server model'}`;
  return who;
}

function renderBot(reply, replace) {
  const d = document.createElement('div');
  d.className = `msg bot ${reply.kind === 'clarify' ? 'clarify' : ''}`;
  const chips = [...(reply.options || []), ...(reply.kind !== 'clarify' ? reply.followups || [] : [])];
  d.innerHTML = `<div class="bubble">${md(reply.text)}</div>
    ${reply.note ? `<div class="note">${esc(reply.note)}</div>` : ''}
    ${chips.length ? `<div class="chips">${chips.map((q) => `<button class="chip" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>` : ''}
    <div class="meta"><span>${esc(answerSource(reply))}</span><span>${reply.ms} ms</span>
    ${reply.kind !== 'clarify' ? '<button data-act="ev">Show evidence</button>' : ''}
    ${reply.result && reply.result.tool === 'briefing' ? '<button data-act="brief">Open briefing</button>' : ''}</div>`;
  $$('.chip', d).forEach((b) => b.addEventListener('click', () => send(b.dataset.q)));
  const evBtn = $('[data-act="ev"]', d);
  if (evBtn) evBtn.addEventListener('click', () => { S.ev = { result: reply.result, evidence: reply.evidence, reply }; renderEvidence(); if (window.innerWidth <= 760) showPane('evidence'); });
  const bBtn = $('[data-act="brief"]', d);
  if (bBtn) bBtn.addEventListener('click', () => showBriefing(reply.result.briefing));
  if (replace && replace.parentNode) replace.replaceWith(d); else $('#messages').appendChild(d);
  return d;
}

// ---------------------------------------------------------------- evidence panel
function syncTabs() { $$('.ev-tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === S.evTab)); }

function renderEvidence() {
  const el = $('#evBody');
  if (!S.ev) return;
  const { result, evidence } = S.ev;
  if (S.evTab === 'calc') el.innerHTML = calcView(result, evidence);
  if (S.evTab === 'records') el.innerHTML = recordsView(evidence);
  if (S.evTab === 'quality') el.innerHTML = qualityView(evidence);
  if (S.evTab === 'model') el.innerHTML = modelView(evidence);
  const dl = $('#dlCsv', el); if (dl) dl.addEventListener('click', () => downloadCSV(evidence.records));
  const ob = $('#evOpenBrief', el); if (ob) ob.addEventListener('click', () => showBriefing(result.briefing));
  $$('[data-route]', el).forEach((b) => b.addEventListener('click', () => showRoute(b.dataset.route, b.dataset.dir === '' ? undefined : Number(b.dataset.dir))));
}

function filtersBlock(ev) {
  const f = ev.filters || {};
  const plan = f.plan || {};
  const src = f.sources || {};
  const row = (k, label, val) => (val ? `<dt>${label}</dt><dd>${esc(val)}${src[k] ? `<span class="src">(${esc(src[k])})</span>` : ''}</dd>` : '');
  const ranges = plan.ranges ? plan.ranges.map((r) => (r.from === r.to ? fmtDate(r.from) : `${fmtDate(r.from)} to ${fmtDate(r.to)}`)).join(' and ') : plan.dateSource === 'all' ? 'all available dates' : '';
  return `<div class="ev-section"><h3>Filters used</h3><p>${esc(f.label || '')}</p>
    ${plan.intent ? `<dl class="kv">${row('intent', 'Task', { rank: 'Rank routes', compare: 'Compare windows', evidence: 'Evidence for a route', route_summary: 'Route summary', briefing: 'Planner briefing', cause: 'Explain causes', coverage: 'Data coverage', help: 'Help' }[plan.intent])}
    ${row('routes', 'Routes', (plan.routes || []).join(', '))}${row('ranges', 'Dates', ranges)}
    ${row('hours', 'Hours', plan.hours ? `${pad(plan.hours.start)}:00-${pad(plan.hours.end)}:00` : '')}${row('dayType', 'Days', plan.dayType)}
    ${row('borough', 'Borough', plan.borough)}${row('metric', 'Ranked by', plan.metric === 'late5' ? 'share over 5 min late' : '')}</dl>` : ''}</div>`;
}

function calcView(r, ev) {
  let html = filtersBlock(ev);
  if (!r) return html + formulas(ev);
  if (r.tool === 'rank_routes') html += rankTable(r);
  if (r.tool === 'compare_windows') html += compareView(r);
  if (r.tool === 'route_profile') html += profileView(r);
  if (r.tool === 'coverage') html += coverageView(r);
  if (r.tool === 'cause_explainer') html += causeView(r, ev);
  if (r.tool === 'briefing') html += `<div class="ev-section"><h3>Briefing</h3><p>${r.briefing.findings.length} shortlisted route-directions, ${r.briefing.sections.length} detailed.</p><button class="btn" id="evOpenBrief">Open briefing</button></div>` + rankTable({ rows: r.briefing.findings, metric: r.briefing.ranked_by, n_ranked: r.briefing.findings.length, min_obs: r.briefing.min_obs, overall: r.briefing.overall });
  return html + formulas(ev);
}

function formulas(ev) {
  return ev.calculation ? `<div class="ev-section"><h3>How the figures are calculated</h3><ul class="formula">${ev.calculation.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '';
}

function rankTable(r) {
  if (!r.rows || !r.rows.length) return `<p class="empty">No ranked routes.</p>`;
  return `<div class="ev-section"><h3>Ranked route-directions</h3>
    <p class="sub">Overall for this window: ${mins(r.overall.mean_dev_min)} mean, ${pct(r.overall.late5_share)} over 5 min late, ${num(r.overall.n_valid)} observations.</p>
    <div class="records-wrap"><table class="data"><thead><tr><th>#</th><th>Route</th><th>Dir</th><th class="num">Mean (min)</th><th class="num">±95%</th><th class="num">&gt;5 min</th><th class="num">Obs.</th><th class="num">Days</th></tr></thead><tbody>
    ${r.rows.map((x) => `<tr><td>${x.rank}</td><td><button class="btn ghost" style="padding:0" data-route="${esc(x.route)}" data-dir="${x.direction === 'both' ? '' : x.direction}" title="Show profile">${badge(x.route, true)}</button></td><td title="${esc(title(x.towards))}">${x.direction}</td><td class="num">${m1(x.mean_dev_min)}</td><td class="num">${x.ci95_min ?? ''}</td><td class="num">${pct(x.late5_share)}</td><td class="num">${num(x.n_valid)}</td><td class="num">${x.n_days}</td></tr>`).join('')}
    </tbody></table></div></div>`;
}

function compareView(r) {
  const w = r.windows;
  const d = r.difference_b_minus_a;
  const max = Math.max(...w.map((x) => Math.abs(x.stats.mean_dev_min || 0)), 1);
  const W = 340, rowH = 30;
  const bars = w.map((x, i) => {
    const v = x.stats.mean_dev_min || 0, len = (Math.abs(v) / max) * (W - 140);
    return `<g transform="translate(0 ${i * rowH + 6})"><text x="0" y="13">${esc(x.label.slice(0, 22))}</text>
      <rect x="120" y="2" width="${Math.max(2, len)}" height="14" rx="4" fill="${i ? 'var(--series-2)' : 'var(--series-1)'}" data-tip="${esc(`${x.label}: ${mins(v)} mean, ${pct(x.stats.late5_share)} over 5 min late, ${num(x.stats.n_valid)} obs.`)}"></rect>
      <text x="${126 + len}" y="13" style="fill:var(--ink)">${mins(v)}</text></g>`;
  }).join('');
  return `<div class="ev-section"><h3>Comparison</h3>
    <div class="legend">${w.map((x, i) => `<span><i style="background:${i ? 'var(--series-2)' : 'var(--series-1)'}"></i>${esc(x.label)}</span>`).join('')}</div>
    <svg class="chart" viewBox="0 0 ${W} ${w.length * rowH + 10}" role="img" aria-label="Mean expected deviation by window">${bars}</svg>
    <table class="data"><thead><tr><th>Window</th><th class="num">Mean</th><th class="num">95% ±</th><th class="num">&gt;5 min</th><th class="num">Obs.</th><th class="num">Days</th></tr></thead><tbody>
    ${w.map((x) => `<tr><td>${esc(x.label)}</td><td class="num">${mins(x.stats.mean_dev_min)}</td><td class="num">${x.stats.ci95_min ?? ''}</td><td class="num">${pct(x.stats.late5_share)}</td><td class="num">${num(x.stats.n_valid)}</td><td class="num">${x.stats.n_days}</td></tr>`).join('')}
    </tbody></table>
    ${d ? `<p class="sub">Difference (second minus first): ${mins(d.mean_dev_min)} ±${d.ci95_min} min; ${d.late5_share_pts > 0 ? '+' : ''}${d.late5_share_pts} percentage points over 5 min late.</p>` : ''}
    ${w.some((x) => x.by_direction.length > 1) ? `<h3 style="margin-top:12px">By direction</h3><table class="data"><thead><tr><th>Window</th><th>Dir</th><th class="num">Mean</th><th class="num">&gt;5 min</th><th class="num">Obs.</th></tr></thead><tbody>${w.flatMap((x) => x.by_direction.map((b) => `<tr><td>${esc(x.label)}</td><td>${b.direction}</td><td class="num">${mins(b.mean_dev_min)}</td><td class="num">${pct(b.late5_share)}</td><td class="num">${num(b.n_valid)}</td></tr>`)).join('')}</tbody></table>` : ''}
  </div>`;
}

function profileView(p) {
  const o = p.overall;
  return `<div class="ev-section"><h3>${badge(p.route, true)} ${esc(p.borough)}, ${esc(p.type)}</h3>
    <div class="stat-row">
      <div class="stat"><div class="v">${mins(o.mean_dev_min).replace(' min', '')}</div><div class="l">mean deviation (min) ±${o.ci95_min ?? 'n/a'}</div></div>
      <div class="stat"><div class="v">${pct(o.late5_share)}</div><div class="l">over 5 min late</div></div>
      <div class="stat"><div class="v">${num(o.n_valid)}</div><div class="l">valid observations, ${o.n_days} day(s)</div></div>
    </div>
    <h3>Mean deviation by hour</h3><p class="sub">Same dates, all 24 hours; selected hours in darker blue.</p>${hourChart(p.hourly_profile)}
    <h3 style="margin-top:12px">Distribution</h3><p class="sub">Approx. median ${p.distribution.approx_median_min ?? 'n/a'} min, 90th percentile ${p.distribution.approx_p90_min ?? 'n/a'} min. Uses whole months (${esc(p.distribution.months.join(', '))}) and periods (${esc(p.distribution.periods.join(', '))}).</p>${histChart(p.distribution)}
    ${p.by_direction.length ? `<h3 style="margin-top:12px">By direction</h3><table class="data"><thead><tr><th>Dir</th><th>Towards</th><th class="num">Mean</th><th class="num">&gt;5 min</th><th class="num">Obs.</th></tr></thead><tbody>${p.by_direction.map((b) => `<tr><td>${b.direction}</td><td>${esc(title(b.towards))}</td><td class="num">${mins(b.mean_dev_min)}</td><td class="num">${pct(b.late5_share)}</td><td class="num">${num(b.n_valid)}</td></tr>`).join('')}</tbody></table>` : ''}
    ${p.worst_stops.length ? `<h3 style="margin-top:12px">Stops with the highest mean</h3><p class="sub">Stops with 20+ observations. Terminal stops can be inflated by layovers.</p><table class="data"><thead><tr><th>Stop</th><th>Dir</th><th class="num">km from origin</th><th class="num">Mean</th><th class="num">Obs.</th></tr></thead><tbody>${p.worst_stops.map((s) => `<tr><td>${esc(title(s.stop))}</td><td>${s.direction}</td><td class="num">${s.km_from_origin ?? ''}</td><td class="num">${mins(s.mean_dev_min)}</td><td class="num">${num(s.n_valid)}</td></tr>`).join('')}</tbody></table>` : ''}
  </div>`;
}

function hourChart(profile) {
  const W = 360, H = 120, padL = 26, padB = 18, padT = 8;
  const vals = profile.map((h) => h.mean_dev_min).filter((v) => v !== null);
  if (!vals.length) return '<p class="empty">No hourly data.</p>';
  const maxV = Math.max(1, ...vals), minV = Math.min(0, ...vals);
  const y = (v) => padT + ((maxV - v) / (maxV - minV)) * (H - padT - padB);
  const bw = (W - padL) / 24;
  const ticks = niceTicks(minV, maxV);
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Mean expected deviation by hour">`;
  s += ticks.map((t) => `<line class="grid" x1="${padL}" x2="${W}" y1="${y(t)}" y2="${y(t)}"/><text x="${padL - 4}" y="${y(t) + 3}" text-anchor="end">${t}</text>`).join('');
  profile.forEach((h, i) => {
    if (h.mean_dev_min === null) return;
    const x = padL + i * bw + 1, y0 = y(0), y1 = y(h.mean_dev_min);
    const top = Math.min(y0, y1), hgt = Math.max(1, Math.abs(y1 - y0));
    s += `<rect x="${x}" y="${top}" width="${Math.max(2, bw - 2)}" height="${hgt}" rx="2" fill="${h.selected ? 'var(--series-1)' : 'var(--series-1-soft)'}" data-tip="${esc(`${pad(h.hour)}:00-${pad(h.hour + 1)}:00: ${mins(h.mean_dev_min)} mean, ${pct(h.late5_share)} over 5 min late, ${num(h.n_valid)} obs.`)}"/>`;
  });
  s += `<line class="axis" x1="${padL}" x2="${W}" y1="${y(0)}" y2="${y(0)}"/>`;
  [0, 6, 12, 18, 23].forEach((hh) => { s += `<text x="${padL + hh * bw + bw / 2}" y="${H - 4}" text-anchor="middle">${pad(hh)}</text>`; });
  return s + '</svg>';
}

function histChart(dist) {
  const counts = dist.counts, total = counts.reduce((a, b) => a + b, 0);
  if (!total) return '<p class="empty">No distribution data.</p>';
  const W = 360, H = 110, padL = 8, padB = 18, padT = 6;
  const maxC = Math.max(...counts);
  const bw = (W - padL) / counts.length;
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Distribution of expected deviation">`;
  counts.forEach((c, b) => {
    const h = (c / maxC) * (H - padT - padB);
    const lo = dist.edges[b], hi = dist.edges[b + 1];
    const label = lo === null ? `below ${hi} min` : hi === null ? `${lo} min or more` : `${lo} to ${hi} min`;
    s += `<rect x="${padL + b * bw + 1}" y="${H - padB - h}" width="${Math.max(1, bw - 2)}" height="${Math.max(0.5, h)}" rx="2" fill="${lo !== null && lo >= 5 ? 'var(--series-1)' : 'var(--series-1-soft)'}" data-tip="${esc(`${label}: ${num(c)} obs. (${pct(c / total)})`)}"/>`;
  });
  const xAt = (v) => padL + (v + 11) * bw;
  [-10, 0, 5, 10, 20, 30].forEach((v) => { s += `<text x="${xAt(v)}" y="${H - 4}" text-anchor="middle">${v}</text>`; });
  s += `<line class="axis" x1="${xAt(0)}" x2="${xAt(0)}" y1="${padT}" y2="${H - padB}"/>`;
  return s + '</svg><p class="sub">Minutes; bars at 5 min or more in darker blue.</p>';
}

function niceTicks(min, max) {
  const span = max - min, step = span > 20 ? 10 : span > 8 ? 4 : span > 4 ? 2 : 1;
  const out = [];
  for (let t = Math.ceil(min / step) * step; t <= max; t += step) out.push(t);
  return out;
}

function coverageView(r) {
  return `<div class="ev-section"><h3>Coverage</h3><table class="data"><thead><tr><th>Month</th><th>Dates</th><th class="num">Days</th><th class="num">Raw rows</th></tr></thead><tbody>
    ${r.months.map((m) => `<tr><td>${esc(m.label)}</td><td>${fmtDate(m.first)} to ${fmtDate(m.last)}</td><td class="num">${m.n_days}</td><td class="num">${num(m.rows)}</td></tr>`).join('')}</tbody></table>
    <h3 style="margin-top:12px">Record status</h3><table class="data"><tbody>${Object.entries(r.status_counts).map(([k, v]) => `<tr><td>${esc({ valid: 'Valid', missing_time: 'Missing predicted or scheduled time', long_horizon: 'Long-horizon prediction (miles away)', outlier: 'Deviation beyond 60 min', duplicate: 'Repeat snapshot' }[k] || k)}</td><td class="num">${num(v)}</td><td class="num">${pct(r.status_shares[k])}</td></tr>`).join('')}</tbody></table></div>`;
}

function causeView(r, ev) {
  const p = r.profiles.find((x) => !x.error && x.overall && x.overall.n_valid);
  return `<div class="ev-section"><h3>What the data can and cannot show</h3>
    <p>Timing and location of expected deviation only. No causal variables are recorded.</p>
    ${p ? `<h3>${badge(p.route, true)} mean deviation by hour</h3>${hourChart(p.hourly_profile)}` : ''}
    ${ev.evidence_needed ? `<h3 style="margin-top:12px">Evidence needed to investigate causes</h3><ul class="notes">${ev.evidence_needed.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</div>`;
}

function recordsView(ev) {
  const recs = ev.records || [];
  if (!recs.length) return '<p class="empty">No source records for this result. Records appear for route-level questions, rankings and briefings.</p>';
  return `<div class="ev-section"><p class="sub">${esc(ev.records_note || '')}</p>
    <p><button class="btn" id="dlCsv">Download records (CSV)</button></p>
    <div class="records-wrap"><table class="data"><thead><tr><th>Recorded</th><th>Next stop</th><th>Proximity</th><th>Expected</th><th>Sched.</th><th class="num">Dev.</th><th>Sample</th><th>Source row</th></tr></thead><tbody>
    ${recs.map((e) => `<tr><td>${esc(e.recorded)}<br><span class="rec-id">${esc(e.vehicle || '')} dir ${e.dir ?? ''}</span></td><td>${esc(title(e.next_stop))}</td><td>${esc(e.proximity || '')}${e.distance_m !== undefined && e.distance_m !== null ? ` (${e.distance_m} m)` : ''}</td><td>${esc((e.expected || '').slice(11))}</td><td>${esc(e.scheduled || '')}</td><td class="num">${mins(e.dev_min)}</td><td><span class="tag ${esc(e.kind)}">${esc(e.kind)}</span></td><td class="rec-id">${esc(e.id)}</td></tr>`).join('')}
    </tbody></table></div></div>`;
}

function qualityView(ev) {
  const q = ev.quality || [];
  return `<div class="ev-section"><h3>Data quality and limitations</h3>${q.length ? `<ul class="notes">${q.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p class="empty">No notes.</p>'}</div>`;
}

function modelView(ev) {
  const m = ev.model;
  if (!m) return '<p class="empty">This result came from the explorer, so no language model was involved.</p>';
  const a = m.answer;
  const reply = S.ev && S.ev.reply;
  const modeText = m.mode === 'browser' ? `Qwen3.5 in this browser (${esc(m.model || browserModelName())})` : m.mode === 'server' ? `server endpoint (${esc(m.model)})` : 'approved template (no language model)';
  const parseText = m.parse ? (m.parse.error ? `model error: ${esc(m.parse.error)}` : `the ${m.parse.where === 'browser' ? 'in-browser' : 'server'} model read it${m.parse.ms ? ` (${m.parse.ms} ms)` : ''}`) : 'rules were sufficient';
  let ansText = 'approved template';
  if (a && a.used && a.grounded) ansText = `model, grounding check passed (${a.numbers_checked} numbers checked${a.ms ? `, ${a.ms} ms` : ''})`;
  else if (a && a.used) ansText = `model text rejected (${esc(rejectionReason(a))}); approved template shown`;
  else if (a && a.error) ansText = `approved template (model error: ${esc(a.error)})`;
  return `<div class="ev-section"><h3>Language model</h3>
    <dl class="kv"><dt>Mode</dt><dd>${modeText}</dd>
    <dt>Question</dt><dd>${parseText}</dd>
    <dt>Answer text</dt><dd>${ansText}</dd></dl>
    <p class="sub">The model never calculates. Rules (with the model as a fallback) turn your question into filters, deterministic tools compute every figure, and the model only phrases the answer from those figures. Any number in its answer that is not in the computed facts, or a missing route name, makes the app show the approved template instead.</p>
    ${ev.filters && ev.filters.rule_parse ? `<h3>Rule-based parse</h3><pre class="json">${esc(JSON.stringify(ev.filters.rule_parse, null, 1))}</pre>` : ''}
    ${m.parse && m.parse.raw ? `<h3>Model parse (raw JSON)</h3><pre class="json">${esc(JSON.stringify(m.parse.raw, null, 1))}</pre>` : ''}
    ${reply && reply.rejected_text ? `<h3>Rejected model text</h3><pre class="json">${esc(reply.rejected_text)}</pre>` : ''}
    ${reply && reply.template_text ? `<h3>Approved template (for comparison)</h3><pre class="json">${esc(reply.template_text)}</pre>` : ''}</div>`;
}

function downloadCSV(recs) {
  const cols = ['id', 'kind', 'recorded', 'vehicle', 'dir', 'hour', 'next_stop', 'proximity', 'distance_m', 'expected', 'scheduled', 'dev_min', 'destination'];
  const csv = [cols.join(','), ...recs.map((r) => cols.map((c) => `"${String(r[c] ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');
  download('evidence_records.csv', csv, 'text/csv');
}
function download(name, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------------------------------------------------------------- briefing
async function openBriefing() {
  const btn = $('#openBriefing');
  btn.disabled = true; btn.textContent = 'Preparing…';
  try {
    const f = S.ctx.lastPlan && S.ctx.lastPlan.ranges ? { ranges: S.ctx.lastPlan.ranges, hours: S.ctx.lastPlan.hours, dayType: S.ctx.lastPlan.dayType, borough: S.ctx.lastPlan.borough, metric: S.ctx.lastPlan.metric } : explorerFilter();
    const ready = browserReady();
    let b = await api('/api/briefing', { filter: f, mode: ready ? 'browser' : 'template' });
    if (ready && b.narration) { btn.textContent = 'Writing summary…'; b = await browserBriefingSummary(b); }
    showBriefing(b);
  } catch (e) { alert(`Briefing failed: ${e.message}`); }
  btn.disabled = false; btn.textContent = 'Prepare briefing';
}

function showBriefing(b) {
  S.lastBriefing = b;
  const el = $('#briefingBody');
  el.innerHTML = `<h1 id="bTitle">${esc(b.title)}</h1>
    <p class="sub"><strong>Scope:</strong> ${esc(b.scope)}</p>
    <p class="sub"><strong>Prepared for:</strong> ${esc(b.prepared_for)}. <strong>Generated:</strong> ${esc(b.generated.replace('T', ' ').slice(0, 16))} UTC</p>
    <p class="sub"><strong>Source:</strong> ${esc(b.source)}</p>
    <h2>Summary</h2><p class="lede">${esc(b.summary)}</p><p class="sub">Summary source: ${esc(b.summary_source)}</p>
    <h2>Findings</h2>
    <table class="data"><thead><tr><th>#</th><th>Route</th><th>Direction</th><th class="num">Mean (min)</th><th class="num">&gt;5 min late</th><th class="num">Obs.</th><th class="num">Days</th><th class="num">±95%</th></tr></thead><tbody>
    ${b.findings.map((r) => `<tr><td>${r.rank}</td><td>${badge(r.route, true)}</td><td>${r.direction} towards ${esc(title(r.towards))}</td><td class="num">${m1(r.mean_dev_min)}</td><td class="num">${pct(r.late5_share)}</td><td class="num">${num(r.n_valid)}</td><td class="num">${r.n_days}</td><td class="num">${r.ci95_min}</td></tr>`).join('')}</tbody></table>
    ${b.sections.map((s) => `<h3>${badge(s.route, true)} direction ${s.direction} towards ${esc(s.towards)}</h3>
      <ul><li>Mean ${mins(s.stats.mean_dev_min)}, ${pct(s.stats.late5_share)} more than 5 min late, ${num(s.stats.n_valid)} observations on ${s.stats.n_days} days</li>
      ${s.peak_hour ? `<li>Highest hourly mean: ${pad(s.peak_hour.hour)}:00 (${mins(s.peak_hour.mean_dev_min)})</li>` : ''}
      ${s.worst_stops.length ? `<li>Stops with the highest mean: ${s.worst_stops.map((x) => `${esc(title(x.stop))} (${mins(x.mean_dev_min)}, n=${num(x.n_valid)})`).join('; ')}</li>` : ''}
      <li>Approximate median ${s.distribution.median ?? 'n/a'} min, 90th percentile ${s.distribution.p90 ?? 'n/a'} min</li></ul>
      <table class="data"><thead><tr><th>Evidence reference</th><th>Recorded</th><th>Next stop</th><th class="num">Deviation</th><th>Sample</th></tr></thead><tbody>
      ${s.evidence_refs.map((e) => `<tr><td class="rec-id">${esc(e.id)}</td><td>${esc(e.recorded)}</td><td>${esc(title(e.next_stop))}</td><td class="num">${mins(e.dev_min)}</td><td>${esc(e.kind)}</td></tr>`).join('')}</tbody></table>`).join('')}
    <h2>Data quality</h2><ul>${b.data_quality.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    <h2>Limitations</h2><ul>${b.limitations.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    <h2>Questions for further investigation</h2><ul>${b.questions.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    <h2>Additional evidence needed</h2><ul>${b.evidence_needed.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    <h2>Methodology</h2><ul>${b.methodology.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
  $('#briefingOverlay').hidden = false;
}

function downloadMarkdown() {
  if (!S.lastBriefing) return;
  download(`route-briefing-${S.lastBriefing.generated.slice(0, 10)}.md`, S.lastBriefing.markdown, 'text/markdown');
}

// ---------------------------------------------------------------- evaluation
async function runEval() {
  const btn = $('#runEval'); btn.disabled = true; btn.textContent = 'Running…';
  $('#evalBody').innerHTML = '<p>Running scripted conversations…</p>';
  try {
    const r = await api('/api/eval');
    $('#evalBody').innerHTML = `<h2 style="border:0;margin-top:0;padding-top:0">${r.passed_checks} of ${r.total_checks} checks passed (${r.passed_cases} of ${r.cases.length} cases)</h2>
      <p class="sub">Mode: ${esc(r.mode)}. Expected figures come from an independent Python recomputation over record-level data. Answers written by the in-browser model are checked live by the same grounding check on every answer; to score a model across the whole suite, run <code>node scripts/run-eval.mjs</code> with LLM_BASE_URL set.</p>
      ${r.cases.map((c) => `<h3>${c.passed ? '<span class="pass">Pass</span>' : '<span class="fail">Fail</span>'} ${esc(c.id)}: ${esc(c.description)}</h3>
        <table class="data"><tbody>${c.checks.map((k) => `<tr><td style="width:70px">${k.pass ? '<span class="pass">pass</span>' : '<span class="fail">fail</span>'}</td><td>${esc(k.name)}</td><td>${esc(k.detail || '')}</td></tr>`).join('')}</tbody></table>`).join('')}`;
  } catch (e) { $('#evalBody').innerHTML = `<p class="fail">Evaluation failed: ${esc(e.message)}</p>`; }
  btn.disabled = false; btn.textContent = 'Run evaluation';
}

// ---------------------------------------------------------------- method
function openMethod() {
  const m = S.meta;
  $('#methodBody').innerHTML = `<h1>How the assistant works</h1>
    <p class="lede">A small open language model (Qwen3.5, running in your browser when you load it) helps read questions and writes answers. All figures come from deterministic calculations over pre-aggregated MTA Bus Time data, and every answer carries its evidence.</p>
    <h2>Pipeline</h2>
    <ol><li>Your question is parsed into filters (routes, dates, hours, days, borough) by rules, with the model filling gaps for paraphrased questions.</li>
    <li>If something essential is missing, such as the dates for a ranking, the assistant asks a follow-up question before calculating.</li>
    <li>Analytical tools compute means, shares, intervals and profiles from ${num(S.meta.status_total.valid)} valid observations.</li>
    <li>With Qwen3.5 loaded, the model writes a short answer from those facts only, on your device. A grounding check rejects any number not in the facts, and the approved template answer is used instead. Without the model, the approved template answers directly.</li>
    <li>The evidence panel shows filters, formulas, sampled source records and data-quality notes. Briefings can be printed to PDF or downloaded as Markdown.</li></ol>
    <h2>Measure</h2><p>${esc(m.measure.formula)}. ${esc(m.measure.caveat)}</p><p>Valid records: ${esc(m.measure.valid_rule)}.</p><p>${esc(m.measure.time_basis)}</p>
    <h2>Coverage</h2><table class="data"><thead><tr><th>Month</th><th>Dates</th><th class="num">Days</th><th class="num">Raw rows</th><th class="num">Valid</th></tr></thead><tbody>
    ${m.months.map((x) => `<tr><td>${esc(x.label)}</td><td>${fmtDate(x.first)} to ${fmtDate(x.last)}</td><td class="num">${x.n_days}</td><td class="num">${num(x.rows_parsed)}</td><td class="num">${num(x.status.valid)}</td></tr>`).join('')}</tbody></table>
    <p class="sub">${m.routes_without_valid_records.length} routes have no valid records because their records carry no scheduled time. All of them are MTA Bus Company routes, mostly in Queens: ${esc(m.routes_without_valid_records.join(', '))}.</p>
    <h2>Time periods</h2><ul>${m.periods.map((p) => `<li>${esc(p.label)}</li>`).join('')}</ul>
    <h2>Source</h2><p>${esc(m.source)}. Data generated ${esc(m.generated)}.</p>`;
  $('#methodOverlay').hidden = false;
}

// ---------------------------------------------------------------- tooltips
function tooltips() {
  const tip = $('#tooltip');
  document.addEventListener('mousemove', (e) => {
    const t = e.target.closest && e.target.closest('[data-tip]');
    if (!t) { tip.hidden = true; return; }
    tip.textContent = t.getAttribute('data-tip');
    tip.hidden = false;
    const x = Math.min(window.innerWidth - 250, e.clientX + 14);
    tip.style.left = `${x}px`; tip.style.top = `${e.clientY + 14}px`;
  });
}

init();
