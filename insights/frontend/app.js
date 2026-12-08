'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const VIEWS = ['chat', 'models', 'reasoning', 'logs', 'resources', 'knowledge'];
const state = { weights: null, dirty: false, routing: null, cfg: null, view: 'chat', previousJobId: null, kb: null, busy: false, generation: 0 };

// ------------------------------------------------------------------ Markdown (escape first, then format)
function inline(s) {
  const codes = [];
  let out = esc(s).replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
}

function markdown(src) {
  const lines = String(src).split('\n');
  const out = [];
  const cells = (l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(`{3,})/);
    if (fence) {
      const body = [];
      while (++i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i]);
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
    } else if (/^#{1,5} /.test(line)) {
      const n = line.indexOf(' ');
      out.push(`<h${n + 1}>${inline(line.slice(n + 1))}</h${n + 1}>`);
    } else if (line.trim().startsWith('|') && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) {
      const head = cells(line);
      const rows = [];
      i++;
      while ((lines[i + 1] || '').trim().startsWith('|')) rows.push(cells(lines[++i]));
      out.push(`<div class="scroll"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${
        rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
    } else if (/^\s*([-*]|\d+\.) /.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [line];
      while (/^\s*([-*]|\d+\.) /.test(lines[i + 1] || '')) items.push(lines[++i]);
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((l) => `<li>${inline(l.replace(/^\s*([-*]|\d+\.) /, ''))}</li>`).join('')}</${tag}>`);
    } else if (line.trim() && !/^---+$/.test(line.trim())) {
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  return out.join('');
}

// ------------------------------------------------------------------ Auth
const tokens = {
  get() { try { return JSON.parse(sessionStorage.getItem('csg.tokens')); } catch { return null; } },
  set(t) { sessionStorage.setItem('csg.tokens', JSON.stringify(t)); },
  clear() { sessionStorage.removeItem('csg.tokens'); },
};

async function cognito(action, body) {
  const res = await fetch(`https://cognito-idp.${state.cfg.region}.amazonaws.com/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': `AWSCognitoIdentityProviderService.${action}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(/NotAuthorized|UserNotFound/.test(data.__type || '') ? 'Incorrect username or password.' : data.message || 'Sign-in failed');
  return data;
}

function store(result, refresh) {
  const r = result.AuthenticationResult;
  tokens.set({ access: r.AccessToken, refresh: r.RefreshToken || refresh, expiresAt: Date.now() + (r.ExpiresIn - 60) * 1000 });
}

async function accessToken() {
  const t = tokens.get();
  if (!t) return null;
  if (Date.now() < t.expiresAt) return t.access;
  try {
    store(await cognito('InitiateAuth', { AuthFlow: 'REFRESH_TOKEN_AUTH', ClientId: state.cfg.clientId, AuthParameters: { REFRESH_TOKEN: t.refresh } }), t.refresh);
    return tokens.get().access;
  } catch { tokens.clear(); return null; }
}

/* When opened from the main app, ask that window for its session. */
function sessionFromOpener() {
  if (!window.opener) return Promise.resolve();
  const origin = new URL(state.cfg.mainUrl).origin;
  return new Promise((resolve) => {
    const done = () => { window.removeEventListener('message', onMessage); resolve(); };
    function onMessage(e) {
      if (e.origin !== origin || e.source !== window.opener || e.data?.type !== 'csg-session') return;
      tokens.set(e.data.tokens);
      done();
    }
    window.addEventListener('message', onMessage);
    window.opener.postMessage({ type: 'csg-insights-ready' }, origin);
    setTimeout(done, 1500);
  });
}

function usernameFrom(token) {
  try { return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).username; } catch { return ''; }
}

// ------------------------------------------------------------------ API
async function api(path, body) {
  const tok = await accessToken();
  if (!tok) { showAuth(); throw new Error('Your session expired. Sign in again.'); }
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { tokens.clear(); showAuth(); }
  if (!res.ok) throw new Error(data.message || (res.status === 403 ? 'The web firewall blocked that request. Try rewording it.' : `Request failed (${res.status})`));
  return data;
}

// ------------------------------------------------------------------ Views
function showAuth() {
  $('#authView').hidden = false;
  $('#nav').hidden = true; $('#whoName').hidden = true; $('#signOut').hidden = true;
  VIEWS.forEach((v) => { $(`#${v}View`).hidden = true; });
}

async function go(view) {
  state.view = view;
  history.replaceState(null, '', `#${view}`);
  $('#authView').hidden = true;
  $('#nav').hidden = false; $('#signOut').hidden = false; $('#whoName').hidden = false;
  $('#whoName').textContent = usernameFrom(tokens.get().access);
  VIEWS.forEach((v) => { $(`#${v}View`).hidden = v !== view; });
  $$('#nav .navlink').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  const loaders = { chat: loadActiveModel, models: loadModels, reasoning: loadReasoning, logs: loadLogs, resources: loadResources, knowledge: loadKnowledge };
  if (loaders[view]) await loaders[view]();
}

const failed = (el, e) => { el.innerHTML = `<div class="card err">${esc(e.message)}</div>`; };
const loading = (el) => { el.innerHTML = '<div class="card muted">Loading...</div>'; };

async function loadReasoning() {
  const el = $('#reasoningList');
  loading(el);
  try {
    const { calls } = await api(`/api/reasoning?limit=40&purpose=${$('#purpose').value}`);
    el.innerHTML = calls.length ? calls.map((c) => `
      <details class="card record">
        <summary><span class="muted">${esc(new Date(c.time).toLocaleString())}</span>
          <strong>${esc(c.question)}</strong>
          <span class="tag">${esc(c.user || c.graded || c.purpose)}</span><span class="tag">${esc(c.model)}</span>
          <span class="tag">${c.purpose === 'judge' ? 'grading' : `call ${esc(c.modelCall)}`}</span></summary>
        <h4>Reasoning (${esc(c.reasoningSource || 'none')})</h4><div class="reasoning">${esc(c.reasoning || 'The model returned no reasoning for this call.')}</div>
        ${c.toolCalls?.length ? `<h4>Tool calls</h4><pre>${esc(c.toolCalls.map((t) => `${t.name} ${JSON.stringify(t.input)}`).join('\n'))}</pre>` : ''}
        <h4>Input sent in this call</h4><pre>${esc(c.newInput)}</pre>
        ${c.answer ? `<h4>Model output</h4><div class="md">${markdown(c.answer)}</div>` : ''}
        <p class="muted small">${esc(c.model)} · stop: ${esc(c.stopReason)} · ${esc(c.latencyMs)} ms ·
          tokens in ${esc(c.inputTokens)}, cache read ${esc(c.cacheReadTokens)}, cache write ${esc(c.cacheWriteTokens)}, out ${esc(c.outputTokens)}</p>
      </details>`).join('') : '<div class="card muted">No model calls logged yet. Ask a question on the Chat tab.</div>';
  } catch (e) { failed(el, e); }
}

async function loadLogs() {
  const sel = $('#logSource');
  const el = $('#logList');
  try {
    if (!sel.options.length) {
      const { sources } = await api('/api/sources');
      const extra = [{ id: '_audit', description: 'Original app: audit trail (DynamoDB)' },
        { id: '_deployments', description: 'CloudFormation deployment events' }];
      sel.innerHTML = [...sources, ...extra].map((s) => `<option value="${esc(s.id)}">${esc(s.description)}</option>`).join('');
    }
    loading(el);
    const source = sel.value;
    let rows;
    if (source === '_audit') rows = (await api('/api/audit?limit=100')).events.map((e) => ({ time: e.timestamp, message: e }));
    else if (source === '_deployments') rows = (await api('/api/deployments?limit=100')).events.map((e) => ({ time: e.time, message: e }));
    else {
      const q = new URLSearchParams({ source, hours: $('#logHours').value, q: $('#logFilter').value.trim(), limit: '100' });
      rows = (await api(`/api/logs?${q}`)).events;
    }
    el.innerHTML = rows.length ? `<div class="card logbox">${rows.map((r) => `
      <div class="logrow"><time>${esc(new Date(r.time).toLocaleString())}</time><pre>${
        esc(typeof r.message === 'string' ? r.message : JSON.stringify(r.message))}</pre></div>`).join('')}</div>`
      : '<div class="card muted">No events in this window. New log entries can take a minute to appear.</div>';
  } catch (e) { failed(el, e); }
}

async function loadResources() {
  const el = $('#resourceBody');
  loading(el);
  try {
    const inv = await api('/api/inventory');
    el.innerHTML = `
      <div class="stats">
        <div class="card"><b>${inv.totalResources}</b><span>resources</span></div>
        <div class="card"><b>${inv.distinctResourceTypes}</b><span>resource types</span></div>
        <div class="card"><b>${inv.awsServices.length}</b><span>AWS services</span></div>
      </div>
      <p class="muted">${esc(inv.awsServices.join(', '))}</p>
      ${Object.entries(inv.stacks).map(([name, s]) => `
        <div class="card block"><h3>${esc(name)}</h3><p class="muted">${s.resourceCount} resources, ${s.distinctTypes} types</p>
          <div class="scroll"><table><thead><tr><th>Type</th><th>Logical ID</th><th>Physical ID</th></tr></thead><tbody>
          ${[...s.resources].sort((a, b) => a.type.localeCompare(b.type)).map((r) =>
            `<tr><td><code>${esc(r.type)}</code></td><td>${esc(r.logicalId)}</td><td class="wrap">${esc(r.physicalId)}</td></tr>`).join('')}
          </tbody></table></div></div>`).join('')}`;
  } catch (e) { failed(el, e); }
}

async function loadKnowledge() {
  const el = $('#kbBody');
  el.textContent = 'Loading...';
  try {
    state.kb = await api('/api/knowledge');
    $('#kbMeta').textContent = `The file the chatbot reads, stored in S3. Last updated ${new Date(state.kb.updated).toLocaleString()}.`;
    el.innerHTML = markdown(state.kb.markdown);
  } catch (e) { el.textContent = e.message; }
}

// ------------------------------------------------------------------ Model routing
const KEYS = ['quality', 'cost', 'latency'];

/* Move one slider; the other two share the remainder in their current proportion. Always totals 100. */
function rebalance(weights, key, value) {
  const [a, b] = KEYS.filter((k) => k !== key);
  const rest = 100 - value;
  const both = weights[a] + weights[b];
  const first = both ? Math.round((rest * weights[a]) / both) : Math.round(rest / 2);
  return { [key]: value, [a]: first, [b]: rest - first };
}

function showWeights() {
  KEYS.forEach((k) => { $(`#w-${k}`).value = state.weights[k]; $(`#o-${k}`).textContent = `${state.weights[k]}%`; });
  const live = state.routing?.config.weights;
  const changed = live && KEYS.some((k) => live[k] !== state.weights[k]);
  $('#weightNote').textContent = `Total ${KEYS.reduce((n, k) => n + state.weights[k], 0)}%${changed ? ' · not applied yet' : ''}`;
}

function renderRouting(r) {
  state.routing = r;
  const w = r.config.weights;
  if (!state.dirty) state.weights = { quality: w.quality, cost: w.cost, latency: w.latency };
  showWeights();
  $('#liveModel').textContent = `${r.activeModel.label} (${r.activeModel.vendor})`;
  $('#activeModel').textContent = r.activeModel.label;
  $('#liveMeta').textContent = r.config.updatedAt ? `last set ${new Date(r.config.updatedAt).toLocaleString()} by ${r.config.updatedBy}` : '';
  $('#rankFor').textContent = `quality ${w.quality}% · cost ${w.cost}% · latency ${w.latency}%`;
  $('#rankRows').innerHTML = r.ranking.map((m) => `
    <tr class="${m.active ? 'live' : ''}"><td>${m.rank}</td>
      <td><strong>${esc(m.label)}</strong> ${m.active ? '<span class="tag">LIVE</span>' : ''}${m.eligible ? '' : ' <span class="tag">not eligible</span>'}
        <div class="muted small">${esc(m.vendor)} · ${esc(m.strengths)}</div></td>
      <td>${m.score === null ? '-' : `<progress max="100" value="${m.score}"></progress> ${m.score}`}</td>
      <td>${m.quality ?? '-'}</td>
      <td>${m.costPerQuestion === null ? '-' : `$${m.costPerQuestion.toFixed(4)}`}</td>
      <td>${m.latencySeconds ?? '-'}</td>
      <td class="nowrap">$${m.inputPrice} / $${m.outputPrice}</td></tr>`).join('');
  $('#rankNote').textContent = `Score = each weight × how close the model is to the best measured value (cost and latency on a log scale). `
    + `Models averaging under ${r.config.minimumQuality}/10 are not eligible. Measured ${r.measuredAt ? new Date(r.measuredAt).toLocaleString() : 'never'}; `
    + `prices from the AWS price list, ${r.pricesAsOf}, without caching discounts.`;
  $('#remeasure').disabled = !!r.measuring;
  $('#remeasure').textContent = r.measuring ? 'Measuring... (a few minutes)' : 'Re-measure all models';
  if (r.history) {
    $('#changes').innerHTML = r.history.length ? `<div class="scroll"><table><tbody>${r.history.map((c) => `
      <tr><td class="nowrap">${esc(new Date(c.at).toLocaleString())}</td><td>${esc(c.by)}</td>
        <td class="nowrap">Q${c.weights.quality} C${c.weights.cost} L${c.weights.latency}</td>
        <td>${c.switched ? `<strong>${esc(c.from)} → ${esc(c.to)}</strong>` : `stayed on ${esc(c.to)}`}</td></tr>`).join('')}</tbody></table></div>` : 'None yet.';
  }
}

async function refreshRouting() {
  try { renderRouting(await api('/api/routing')); } catch (e) { showResult(e.message, true); }
}

function showResult(text, bad) {
  const el = $('#routingResult');
  el.textContent = text; el.className = `result ${bad ? 'err' : ''}`; el.hidden = false;
}

async function loadModels() {
  await refreshRouting();
  if ($('#benchDetails').open) await loadBenchmark();
}

async function loadActiveModel() {
  try { $('#activeModel').textContent = (await api('/api/routing')).activeModel.label; } catch { /* shown on next load */ }
}

async function loadBenchmark() {
  const el = $('#benchBody');
  try {
    const b = await api('/api/benchmark');
    if (!b.questions) { el.textContent = 'No measurements yet.'; return; }
    const names = Object.fromEntries((state.routing?.ranking || []).map((m) => [m.id, m.label]));
    el.innerHTML = `<p>Every model answered the same ${b.questions.length} questions with the same knowledge file and tools. `
      + `${esc(b.judge)} graded each answer 0-10 against the reference without being told which model wrote it. `
      + `The judge is itself an Anthropic model, so treat small quality gaps with caution.</p>`
      + b.questions.map((q) => `<details class="record"><summary>${esc(q.question)}</summary>
        <p><strong>Reference:</strong> ${esc(q.reference)}</p>
        ${Object.entries(b.models).map(([id, m]) => {
          const r = m.results.find((x) => x.id === q.id) || {};
          return `<details><summary>${esc(names[id] || id)}: ${r.score ?? '-'}/10${r.seconds ? ` · ${r.seconds}s` : ''}</summary>
            <div class="reasoning">${esc(r.answer || r.error || '')}</div><p class="muted small">Judge: ${esc(r.judge || '')}</p></details>`;
        }).join('')}</details>`).join('');
  } catch (e) { el.textContent = e.message; }
}

function wireModels() {
  $$('[data-weight]').forEach((s) => s.addEventListener('input', () => {
    if (!state.weights) return;
    state.dirty = true;
    state.weights = rebalance(state.weights, s.dataset.weight, Number(s.value));
    $('#routingResult').hidden = true;
    showWeights();
  }));
  $('#resetWeights').addEventListener('click', () => { state.dirty = false; $('#routingResult').hidden = true; refreshRouting(); });
  $('#applyWeights').addEventListener('click', async () => {
    const btn = $('#applyWeights');
    btn.disabled = true; showResult('Evaluating...');
    try {
      const r = await api('/api/routing', { weights: state.weights });
      state.dirty = false;
      renderRouting(r);
      showResult(`${r.change.switched ? `Switched from ${r.change.from} to ${r.change.to}. ` : 'No switch. '}${r.change.reason}.`);
    } catch (e) { showResult(e.message, true); } finally { btn.disabled = false; }
  });
  $('#remeasure').addEventListener('click', async () => {
    if (!confirm('This calls all eight models and costs a few dollars. It is limited to once an hour. Continue?')) return;
    try { await api('/api/benchmark', {}); showResult('Measuring all eight models. The ranking updates when it finishes.'); await refreshRouting(); }
    catch (e) { showResult(e.message, true); }
  });
  $('#benchDetails').addEventListener('toggle', () => { if ($('#benchDetails').open) loadBenchmark(); });
  $('#changeModel').addEventListener('click', (e) => { e.preventDefault(); go('models'); });
  $('#purpose').addEventListener('change', loadReasoning);
  // Other students change the settings too: keep the ranking current.
  setInterval(() => { if (state.view === 'models' && !document.hidden && !$('#nav').hidden) refreshRouting(); }, 10000);
}

// ------------------------------------------------------------------ Chat
function addMessage(kind, html) {
  const div = document.createElement('div');
  div.className = `msg ${kind}`;
  div.innerHTML = html;
  $('#messages').appendChild(div);
  div.scrollIntoView({ block: 'nearest' });
  return div;
}

async function ask(question) {
  if (state.busy || !question) return;
  state.busy = true; $('#send').disabled = true; $('#suggestions').hidden = true;
  const generation = state.generation;
  addMessage('user', esc(question));
  const bubble = addMessage('bot', '<span class="pending">Thinking...</span>');
  try {
    const { jobId } = await api('/api/chat', { question, previousJobId: state.previousJobId });
    for (let i = 0; i < 160; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      if (generation !== state.generation) return;
      const job = await api(`/api/chat/${jobId}`);
      if (job.status === 'done') {
        state.previousJobId = jobId;
        const u = job.usage || {};
        bubble.innerHTML = `<div class="md">${markdown(job.answer)}</div>
          <p class="muted small">Answered by ${esc(job.model)}</p>
          <details><summary>Show reasoning${job.toolsUsed?.length ? ` and ${job.toolsUsed.length} tool call(s)` : ''}</summary>
            ${job.toolsUsed?.length ? `<pre>${esc(job.toolsUsed.map((t) => `${t.name} ${t.input}`).join('\n'))}</pre>` : ''}
            <div class="reasoning">${esc(job.reasoning || 'The model returned no reasoning for this answer.')}</div>
            <p class="muted small">reasoning: ${esc(job.reasoningSource || 'none')}</p>
            <p class="muted small">${esc(job.model)} · tokens in ${u.inputTokens}, cache read ${u.cacheReadTokens}, cache write ${u.cacheWriteTokens}, out ${u.outputTokens}</p>
          </details>`;
        bubble.scrollIntoView({ block: 'start', behavior: 'smooth' });
        return;
      }
      if (job.status === 'error') throw new Error(job.error);
      bubble.innerHTML = `<span class="pending">${esc(job.progress || 'Thinking...')}</span>`;
    }
    throw new Error('Timed out waiting for the answer.');
  } catch (e) {
    bubble.innerHTML = `<span class="err">${esc(e.message)}</span>`;
  } finally {
    if (generation === state.generation) { state.busy = false; $('#send').disabled = false; }
  }
}

// ------------------------------------------------------------------ Wiring
function wire() {
  wireModels();
  $('#mainLink').href = state.cfg.mainUrl;
  $('#registerLink').href = state.cfg.mainUrl;
  $$('#nav .navlink').forEach((b) => b.addEventListener('click', () => go(b.dataset.view)));
  $$('[data-refresh]').forEach((b) => b.addEventListener('click', () => go(b.dataset.refresh)));
  $('#logForm').addEventListener('submit', (e) => { e.preventDefault(); loadLogs(); });
  $('#logSource').addEventListener('change', loadLogs);
  $('#chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('#question').value.trim();
    if (!state.busy) { $('#question').value = ''; ask(q); }
  });
  $('#question').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#chatForm').requestSubmit(); }
  });
  $('#suggestions').addEventListener('click', (e) => { if (e.target.tagName === 'BUTTON') ask(e.target.textContent); });
  $('#newChat').addEventListener('click', () => {
    state.generation++; state.previousJobId = null; state.busy = false; $('#send').disabled = false;
    $('#messages').innerHTML = ''; $('#suggestions').hidden = false;
  });
  $('#kbDownload').addEventListener('click', () => {
    if (!state.kb) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([state.kb.markdown], { type: 'text/markdown' }));
    a.download = 'projectknowledge.md';
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $('#signOut').addEventListener('click', () => { tokens.clear(); showAuth(); });
  $('#signinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    $('#authMsg').textContent = '';
    try {
      store(await cognito('InitiateAuth', {
        AuthFlow: 'USER_PASSWORD_AUTH', ClientId: state.cfg.clientId,
        AuthParameters: { USERNAME: f.get('username').trim(), PASSWORD: f.get('password') },
      }));
      e.target.reset();
      await go(state.view);
    } catch (err) { $('#authMsg').textContent = err.message; }
  });
}

(async function init() {
  state.cfg = await (await fetch('config.json', { cache: 'no-store' })).json();
  const want = location.hash.slice(1);
  if (VIEWS.includes(want)) state.view = want;
  wire();
  await sessionFromOpener();
  if (await accessToken()) await go(state.view); else showAuth();
})();
