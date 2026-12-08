'use strict';
/* Clause & Schema Guard — dependency-free SPA.
   Auth: Cognito user pool via its public JSON API (USER_PASSWORD_AUTH).
   API:  same-origin /api/* (CloudFront → API Gateway HTTP API with JWT authorizer). */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = { cfg: null, me: null, rulesets: [], current: null, auditScope: 'mine', view: 'validate' };

// ------------------------------------------------------------------ Cognito
async function cognito(action, body) {
  const res = await fetch(`https://cognito-idp.${state.cfg.region}.amazonaws.com/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': `AWSCognitoIdentityProviderService.${action}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const type = (data.__type || '').split('#').pop();
    const friendly = {
      UsernameExistsException: 'That username is taken. Pick another one.',
      NotAuthorizedException: 'Incorrect username or password.',
      UserNotFoundException: 'Incorrect username or password.',
      InvalidPasswordException: 'Password must be at least 6 characters.',
      UserLambdaValidationException: (data.message || '').replace(/^PreSignUp failed with error /, ''),
      TooManyRequestsException: 'Too many attempts. Wait a moment and try again.',
    }[type];
    throw new Error(friendly || data.message || `Cognito error (${res.status})`);
  }
  return data;
}

const tokens = {
  get() { try { return JSON.parse(sessionStorage.getItem('csg.tokens')); } catch { return null; } },
  set(t) { sessionStorage.setItem('csg.tokens', JSON.stringify(t)); },
  clear() { sessionStorage.removeItem('csg.tokens'); },
};

function storeAuth(result, refreshToken) {
  const r = result.AuthenticationResult;
  tokens.set({
    access: r.AccessToken,
    refresh: r.RefreshToken || refreshToken,
    expiresAt: Date.now() + (r.ExpiresIn - 60) * 1000,
  });
}

async function signIn(username, password) {
  const r = await cognito('InitiateAuth', {
    AuthFlow: 'USER_PASSWORD_AUTH', ClientId: state.cfg.clientId,
    AuthParameters: { USERNAME: username, PASSWORD: password },
  });
  if (!r.AuthenticationResult) throw new Error(`Unexpected challenge: ${r.ChallengeName}`);
  storeAuth(r);
}

async function accessToken() {
  const t = tokens.get();
  if (!t) return null;
  if (Date.now() < t.expiresAt) return t.access;
  try {
    const r = await cognito('InitiateAuth', {
      AuthFlow: 'REFRESH_TOKEN_AUTH', ClientId: state.cfg.clientId, AuthParameters: { REFRESH_TOKEN: t.refresh },
    });
    storeAuth(r, t.refresh);
    return tokens.get().access;
  } catch { tokens.clear(); return null; }
}

async function signOut() {
  const t = tokens.get();
  tokens.clear();
  if (t?.refresh) cognito('RevokeToken', { ClientId: state.cfg.clientId, Token: t.refresh }).catch(() => {});
  state.me = null;
  render();
}

// ------------------------------------------------------------------ API
async function api(method, path, body) {
  const tok = await accessToken();
  if (!tok && path !== '/api/health') { await signOut(); throw new Error('Your session expired. Sign in again.'); }
  const res = await fetch(path, {
    method,
    headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { await signOut(); throw new Error('Your session expired. Sign in again.'); }
  if (!res.ok) {
    const err = new Error(data.message || (res.status === 403 ? 'Request blocked' : `Request failed (${res.status})`));
    err.details = data.details; err.status = res.status;
    throw err;
  }
  return data;
}

// ------------------------------------------------------------------ UI helpers
let toastTimer;
function toast(msg, kind = 'ok') {
  const el = $('#toast');
  el.textContent = msg; el.className = `toast ${kind}`; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}
const fmtTime = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const isAdmin = () => state.me?.role === 'compliance-admin';
const roleLabel = (r) => ({ 'compliance-admin': 'Compliance admin', developer: 'Developer' }[r] || 'No role');
const pretty = (o) => JSON.stringify(o, null, 2);

function busy(btn, on) {
  if (!btn) return;
  btn.disabled = on;
  if (on) { btn.dataset.label = btn.textContent; btn.textContent = 'Working…'; } else if (btn.dataset.label) btn.textContent = btn.dataset.label;
}

// ------------------------------------------------------------------ Rendering
function render() {
  const authed = !!state.me;
  $('#authView').hidden = authed;
  $('#nav').hidden = !authed;
  $('#who').hidden = !authed;
  for (const v of ['validate', 'rulesets', 'audit']) $(`#${v}View`).hidden = !authed || state.view !== v;
  $$('.navlink').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));
  if (!authed) return;
  $('#whoName').textContent = state.me.username;
  $('#whoRole').textContent = roleLabel(state.me.role);
  $('#whoRole').className = `badge ${state.me.role}`;
  document.body.classList.toggle('is-admin', isAdmin());
}

async function go(view) {
  state.view = view;
  location.hash = view;
  render();
  try {
    if (view === 'validate') await loadValidate();
    if (view === 'rulesets') await loadRulesets();
    if (view === 'audit') await loadAudit();
  } catch (e) { toast(e.message, 'err'); }
}

// ---- Validate
async function refreshRulesets() {
  state.rulesets = (await api('GET', '/api/rulesets')).rulesets;
}

async function loadValidate() {
  await refreshRulesets();
  const sel = $('#vRuleset');
  const prev = sel.value;
  sel.innerHTML = state.rulesets.map((r) => `<option value="${esc(r.rulesetId)}">${esc(r.name)}${r.builtin ? '' : ' (custom)'}</option>`).join('');
  if (prev && state.rulesets.some((r) => r.rulesetId === prev)) sel.value = prev;
  onRulesetChange(!$('#vPayload').value.trim());
}

async function onRulesetChange(loadSample) {
  const r = state.rulesets.find((x) => x.rulesetId === $('#vRuleset').value);
  $('#vRulesetDesc').textContent = r ? `${r.description || ''} · ${r.ruleCount} rules` : '';
  if (loadSample) await loadSample_();
}

async function loadSample_() {
  const id = $('#vRuleset').value;
  if (!id) return;
  const rs = await api('GET', `/api/rulesets/${encodeURIComponent(id)}`);
  $('#vPayload').value = pretty(rs.sample || {});
}

async function runValidation() {
  const btn = $('#vRun');
  let payload;
  try { payload = JSON.parse($('#vPayload').value); } catch (e) {
    $('#vResult').innerHTML = `<div class="status FAIL"><strong>Invalid JSON</strong><span>${esc(e.message)}</span></div>`;
    return;
  }
  busy(btn, true);
  try {
    const r = await api('POST', '/api/validate', { rulesetId: $('#vRuleset').value, payload, label: $('#vLabel').value.trim() });
    renderResult(r);
  } catch (e) { toast(e.message, 'err'); } finally { busy(btn, false); }
}

function renderResult(r) {
  const word = { PASS: 'Passed', WARN: 'Passed with warnings', FAIL: 'Failed' }[r.status];
  const rows = r.findings.map((f) => `
    <tr>
      <td><span class="sev ${esc(f.severity)}">${esc(f.severity)}</span></td>
      <td><code>${esc(f.ruleId)}</code><div class="muted small">${esc(f.rule)}</div></td>
      <td>${esc(f.message)}${f.remediation ? `<div class="fix">${esc(f.remediation)}</div>` : ''}</td>
    </tr>`).join('');
  $('#vResult').innerHTML = `
    <div class="status ${r.status}"><strong>${word}</strong>
      <span>${r.rulesPassed} of ${r.rulesEvaluated} rules passed · ${esc(r.rulesetName)}</span></div>
    <div class="counts">
      <div><b>${r.counts.error}</b><span>errors</span></div>
      <div><b>${r.counts.warning}</b><span>warnings</span></div>
      <div><b>${r.counts.info}</b><span>info</span></div>
    </div>
    ${rows ? `<table class="table findings"><thead><tr><th>Severity</th><th>Rule</th><th>Finding</th></tr></thead><tbody>${rows}</tbody></table>`
           : '<div class="empty">No findings. This payload complies with every rule.</div>'}
    <p class="muted small">Validation ${esc(r.validationId)} · ${esc(r.durationMs)} ms · recorded in the audit log</p>`;
}

// ---- Rulesets
async function loadRulesets(selectId) {
  await refreshRulesets();
  const list = $('#rsList');
  list.innerHTML = state.rulesets.map((r) => `
    <button class="item ${r.rulesetId === (selectId || state.current?.rulesetId) ? 'active' : ''}" data-id="${esc(r.rulesetId)}">
      <span class="item-title">${esc(r.name)}</span>
      <span class="item-meta"><span class="tag">${esc(r.category)}</span>${r.builtin ? '<span class="tag lock">built-in</span>' : ''}
        <span>${r.ruleCount} rules</span></span>
    </button>`).join('');
  const id = selectId || state.current?.rulesetId || state.rulesets[0]?.rulesetId;
  if (id && state.rulesets.some((r) => r.rulesetId === id)) await showRuleset(id);
  else $('#rsDetail').innerHTML = '<div class="empty">Select a ruleset.</div>';
}

async function showRuleset(id) {
  $$('#rsList .item').forEach((b) => b.classList.toggle('active', b.dataset.id === id));
  const rs = await api('GET', `/api/rulesets/${encodeURIComponent(id)}`);
  state.current = rs;
  const rules = rs.rules.map((r) => `
    <tr><td><code>${esc(r.id)}</code></td><td>${esc(r.name || '')}</td><td><code>${esc(r.type)}</code></td>
      <td><code>${esc(r.path || '$')}</code>${r.when ? `<div class="muted small">when <code>${esc(r.when.path)}</code> = ${esc(JSON.stringify(r.when.equals))}</div>` : ''}</td>
      <td><span class="sev ${esc(r.severity || 'error')}">${esc(r.severity || 'error')}</span></td></tr>`).join('');
  const admin = isAdmin();
  $('#rsDetail').innerHTML = `
    <div class="row">
      <div class="grow"><h3>${esc(rs.name)}</h3><p class="muted">${esc(rs.description || '')}</p></div>
      ${admin ? `<button class="btn ghost" data-act="clone">Clone</button>` : ''}
      ${admin && !rs.builtin ? `<button class="btn ghost" data-act="edit">Edit</button><button class="btn danger" data-act="delete">Delete</button>` : ''}
    </div>
    ${rs.builtin ? '' : `<p class="muted small">Version ${esc(rs.version)} · updated ${esc(fmtTime(rs.updatedAt))} by ${esc(rs.updatedBy)}</p>`}
    <table class="table"><thead><tr><th>ID</th><th>Rule</th><th>Type</th><th>Path</th><th>Severity</th></tr></thead><tbody>${rules}</tbody></table>`;
}

function editor(rs, mode) {
  const title = { new: 'New ruleset', clone: `Clone of ${rs.name}`, edit: `Edit ${rs.name}` }[mode];
  const draft = mode === 'new'
    ? { name: '', category: 'custom', description: '', rules: [{ id: 'R-001', name: 'Example: id is required', type: 'required', path: 'id', severity: 'error' }], sample: { id: '123' } }
    : { name: mode === 'clone' ? `${rs.name} (copy)` : rs.name, category: rs.category, description: rs.description, rules: rs.rules, sample: rs.sample };
  $('#rsDetail').innerHTML = `
    <h3>${esc(title)}</h3>
    <form id="rsForm" class="form">
      <div class="row">
        <label class="grow">Name <input name="name" required minlength="3" maxlength="80" value="${esc(draft.name)}"></label>
        <label>Category <select name="category">
          ${['matter-metadata', 'retention', 'api-schema', 'custom'].map((c) => `<option ${c === draft.category ? 'selected' : ''}>${c}</option>`).join('')}
        </select></label>
      </div>
      <label>Description <input name="description" maxlength="500" value="${esc(draft.description)}"></label>
      <label>Rules (JSON array)
        <textarea name="rules" class="code" rows="16" spellcheck="false">${esc(pretty(draft.rules))}</textarea></label>
      <details><summary>Rule reference</summary><div class="ref">
        <p><b>Fields:</b> <code>id</code>, <code>name</code>, <code>type</code>, <code>path</code> (dotted, <code>*</code> wildcard),
           <code>severity</code> (error | warning | info), optional <code>remediation</code> and
           <code>when: {"path": "...", "equals": value}</code>.</p>
        <p><b>Types:</b> <code>required</code>, <code>forbidden</code>, <code>type</code> {expected}, <code>pattern</code> {pattern},
           <code>enum</code> {values}, <code>range</code> {min,max}, <code>length</code> {min,max}, <code>equals</code> {value},
           <code>notEquals</code> {value}, <code>keyPattern</code> {pattern}.</p></div></details>
      <label>Sample payload (JSON)
        <textarea name="sample" class="code" rows="8" spellcheck="false">${esc(pretty(draft.sample))}</textarea></label>
      <ul id="rsErrors" class="errors"></ul>
      <div class="row end">
        <button type="button" class="btn ghost" id="rsCancel">Cancel</button>
        <button type="submit" class="btn primary">${mode === 'edit' ? 'Save changes' : 'Create ruleset'}</button>
      </div>
    </form>`;
  $('#rsCancel').onclick = () => (state.current ? showRuleset(state.current.rulesetId) : loadRulesets());
  $('#rsForm').onsubmit = async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const errs = $('#rsErrors');
    errs.innerHTML = '';
    let rules, sample;
    try { rules = JSON.parse(f.get('rules')); } catch (e) { errs.innerHTML = `<li>Rules: ${esc(e.message)}</li>`; return; }
    try { sample = JSON.parse(f.get('sample') || '{}'); } catch (e) { errs.innerHTML = `<li>Sample: ${esc(e.message)}</li>`; return; }
    const body = { name: f.get('name'), category: f.get('category'), description: f.get('description'), rules, sample };
    if (mode === 'edit') body.version = rs.version;
    const btn = ev.submitter; busy(btn, true);
    try {
      const saved = mode === 'edit'
        ? await api('PUT', `/api/rulesets/${encodeURIComponent(rs.rulesetId)}`, body)
        : await api('POST', '/api/rulesets', body);
      toast(mode === 'edit' ? 'Ruleset saved' : 'Ruleset created');
      await loadRulesets(saved.rulesetId);
    } catch (e) {
      errs.innerHTML = (e.details || [e.message]).map((d) => `<li>${esc(d)}</li>`).join('');
    } finally { busy(btn, false); }
  };
}

async function deleteRuleset(rs) {
  if (!confirm(`Delete "${rs.name}"? This cannot be undone.`)) return;
  try {
    await api('DELETE', `/api/rulesets/${encodeURIComponent(rs.rulesetId)}`);
    toast('Ruleset deleted');
    state.current = null;
    await loadRulesets();
  } catch (e) { toast(e.message, 'err'); }
}

// ---- Audit
async function loadAudit() {
  const scope = isAdmin() ? state.auditScope : 'mine';
  $$('.segbtn').forEach((b) => b.classList.toggle('active', b.dataset.scope === scope));
  $('#auditDesc').textContent = scope === 'all'
    ? 'Every user\'s activity across the organization, retained for 90 days.'
    : 'Your validation and change history, retained for 90 days.';
  const { events } = await api('GET', `/api/audit?scope=${scope}&limit=100`);
  $('#auditRows').innerHTML = events.length ? events.map((e) => {
    const detail = [
      e.rulesetName && `ruleset: ${e.rulesetName}`,
      e.label && `label: ${e.label}`,
      e.counts && `${e.counts.error} err / ${e.counts.warning} warn`,
      e.failedRules?.length && `failed: ${e.failedRules.join(', ')}`,
      e.reason,
    ].filter(Boolean).join(' · ');
    return `<tr><td class="nowrap">${esc(fmtTime(e.timestamp))}</td><td>${esc(e.actor)}</td><td>${esc(roleLabel(e.role))}</td>
      <td><code>${esc(e.action)}</code></td><td><span class="outcome ${esc(e.outcome)}">${esc(e.outcome)}</span></td>
      <td class="small">${esc(detail)}<div class="muted">${esc(e.sourceIp)} · ${esc(e.requestId)}</div></td></tr>`;
  }).join('') : '<tr><td colspan="6" class="empty">No activity yet. Run a validation to create your first record.</td></tr>';
}

// ------------------------------------------------------------------ Build Insights link
/* The chatbot is a separate app on its own origin. It opens in a new tab and asks this page
   for the current session, so signed-in users don't sign in a second time. */
function wireInsights() {
  if (!state.cfg.insightsUrl) return;
  const origin = new URL(state.cfg.insightsUrl).origin;
  $$('.insights-link').forEach((a) => { a.href = state.cfg.insightsUrl + (a.dataset.hash ? `/#${a.dataset.hash}` : ''); });
  window.addEventListener('message', (e) => {
    if (e.origin !== origin || e.data?.type !== 'csg-insights-ready') return;
    const t = tokens.get();
    if (t) e.source.postMessage({ type: 'csg-session', tokens: t }, origin);
  });
}

// ------------------------------------------------------------------ Wiring
function wire() {
  $$('.tab').forEach((t) => t.addEventListener('click', () => {
    $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
    $('#signinForm').hidden = t.dataset.tab !== 'signin';
    $('#signupForm').hidden = t.dataset.tab !== 'signup';
    $('#authMsg').textContent = '';
  }));

  $('#signinForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target); const btn = ev.submitter; busy(btn, true);
    $('#authMsg').textContent = '';
    try { await signIn(f.get('username').trim(), f.get('password')); await afterSignIn(); ev.target.reset(); }
    catch (e) { $('#authMsg').textContent = e.message; } finally { busy(btn, false); }
  });

  $('#signupForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target); const btn = ev.submitter; busy(btn, true);
    $('#authMsg').textContent = '';
    const username = f.get('username').trim();
    try {
      await cognito('SignUp', {
        ClientId: state.cfg.clientId, Username: username, Password: f.get('password'),
        UserAttributes: [{ Name: 'custom:role', Value: f.get('role') }],
      });
      await signIn(username, f.get('password'));
      await afterSignIn();
      ev.target.reset();
      toast(`Welcome, ${username}. You're signed in as ${roleLabel(state.me.role)}.`);
    } catch (e) { $('#authMsg').textContent = e.message; } finally { busy(btn, false); }
  });

  $('#signOut').addEventListener('click', signOut);
  $$('button.navlink').forEach((b) => b.addEventListener('click', () => go(b.dataset.view)));
  $('#vRuleset').addEventListener('change', () => onRulesetChange(true).catch((e) => toast(e.message, 'err')));
  $('#vSample').addEventListener('click', () => loadSample_().catch((e) => toast(e.message, 'err')));
  $('#vRun').addEventListener('click', runValidation);
  $('#vPayload').addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') runValidation(); });
  $('#rsList').addEventListener('click', (e) => {
    const b = e.target.closest('.item'); if (b) showRuleset(b.dataset.id).catch((x) => toast(x.message, 'err'));
  });
  $('#rsDetail').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act; if (!act || !state.current) return;
    if (act === 'delete') deleteRuleset(state.current); else editor(state.current, act);
  });
  $('#rsNew').addEventListener('click', () => editor(null, 'new'));
  $$('.segbtn').forEach((b) => b.addEventListener('click', () => { state.auditScope = b.dataset.scope; loadAudit().catch((e) => toast(e.message, 'err')); }));
  $('#auditRefresh').addEventListener('click', () => loadAudit().catch((e) => toast(e.message, 'err')));
}

async function afterSignIn() {
  state.me = await api('GET', '/api/me');
  const want = location.hash.slice(1);
  await go(['validate', 'rulesets', 'audit'].includes(want) ? want : 'validate');
}

async function checkHealth() {
  const el = $('#health');
  try {
    const h = await (await fetch('/api/health')).json();
    el.textContent = `API ${h.status} · v${h.version} · ${h.latencyMs} ms`; el.className = 'health ok';
  } catch { el.textContent = 'API unreachable'; el.className = 'health bad'; }
}

(async function init() {
  state.cfg = await (await fetch('config.json', { cache: 'no-store' })).json();
  wire();
  wireInsights();
  checkHealth();
  if (tokens.get()) {
    try { await afterSignIn(); } catch { tokens.clear(); }
  }
  render();
})();
