/* Protected admin application. Every resource and API also has a Worker gate. */
const $ = (id) => document.getElementById(id);
let offset = 0, pendingOffset = 0, auditOffset = 0, pendingAuditOffset = 0, generation = 0, auditGeneration = 0, statusGeneration = 0;
const limit = 25;
async function request(path, method = 'GET', body) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12000);
  try {
    const headers = { 'content-type': 'application/json' };
    if (method !== 'GET') {
      const csrf = await fetch('/api/auth/csrf', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal });
      if (!csrf.ok) throw new Error('Session expired. Reload and log in.');
      headers['x-hex-csrf'] = (await csrf.json()).csrfToken;
    }
    const response = await fetch(path, { method, headers, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok) throw new Error(data?.error || `Request failed (${response.status})`);
    if (data === null) throw new Error('Invalid JSON response');
    return data;
  } finally { clearTimeout(timer); }
}
// Keep CSRF-token rotation and its mutation together. Concurrent changes in
// different rows must not invalidate one another's session-bound token.
let mutationTail = Promise.resolve(), queuedMutations = 0;
function api(path, method = 'GET', body) {
  if (method === 'GET') return request(path, method, body);
  if (queuedMutations >= 16) return Promise.reject(new Error('Too many pending changes. Retry shortly.'));
  queuedMutations++;
  const result = mutationTail.then(() => request(path, method, body));
  mutationTail = result.then(() => {}, () => {});
  return result.finally(() => { queuedMutations--; });
}
function status(text) { $('status').textContent = text; }
async function action(task) {
  const current = ++statusGeneration;
  status('Loading…');
  try { await task(); if (current === statusGeneration) status(''); }
  catch (error) { statusGeneration++; status(error.name === 'AbortError' ? 'Request timed out. Retry.' : error.message); }
}
function renderUsers(data, requestOffset = offset) {
  $('users').replaceChildren();
  for (const user of data.users) {
    const tr = document.createElement('tr'), label = document.createElement('td'), roleCell = document.createElement('td'), enabledCell = document.createElement('td');
    const name = document.createElement('span'), id = document.createElement('small');
    name.textContent = (user.username || 'Not verified') + (user.owner ? ' · Owner (locked)' : ''); id.textContent = user.discordId; label.append(name, id);
    const role = document.createElement('select'); role.setAttribute('aria-label', `Role: ${user.discordId}`);
    for (const value of ['free', 'vip', 'admin']) { const option = document.createElement('option'); option.value = value; option.textContent = value; role.append(option); }
    role.value = user.role; role.disabled = user.owner;
    const enabled = document.createElement('input'); enabled.type = 'checkbox'; enabled.checked = user.enabled; enabled.disabled = user.owner; enabled.setAttribute('aria-label', `Enabled: ${user.discordId}`);
    const change = (patch) => action(async () => {
      role.disabled = true; enabled.disabled = true;
      let patchSucceeded = false;
      try { await api(`/api/admin/users/${encodeURIComponent(user.discordId)}`, 'PATCH', patch); patchSucceeded = true; }
      finally {
        try { await loadUsers(); }
        finally {
          if (role.isConnected !== false) {
            if (!patchSucceeded) { role.value = user.role; enabled.checked = user.enabled; }
            role.disabled = user.owner; enabled.disabled = user.owner;
          }
        }
      }
      await loadAudit();
    });
    role.onchange = () => change({ role: role.value }); enabled.onchange = () => change({ enabled: enabled.checked });
    roleCell.append(role); enabledCell.append(enabled); tr.append(label, roleCell, enabledCell); $('users').append(tr);
  }
  $('previous').disabled = requestOffset === 0; $('next').disabled = !data.hasMore;
}
async function loadUsers(requestOffset = offset) {
  const current = ++generation;
  try {
    const query = new URLSearchParams({ q: $('query').value, role: $('filter').value, limit, offset: requestOffset });
    const data = await api(`/api/admin/users?${query}`);
    if (current === generation) { offset = requestOffset; pendingOffset = requestOffset; renderUsers(data, requestOffset); }
  } catch (error) {
    if (current !== generation) return;
    pendingOffset = offset;
    throw error;
  }
}
async function loadAudit(requestOffset = auditOffset) {
  const current = ++auditGeneration;
  try {
    const data = await api(`/api/admin/audit?limit=${limit}&offset=${requestOffset}`);
    if (current !== auditGeneration) return;
    auditOffset = requestOffset; pendingAuditOffset = requestOffset;
    $('audit').textContent = data.entries.map((entry) => `${new Date(entry.created_at).toISOString()} ${entry.actor_discord_id} → ${entry.target_discord_id} ${entry.action}\n${entry.old_value_json || 'new'} → ${entry.new_value_json}`).join('\n\n') || 'No entries';
    $('audit-previous').disabled = requestOffset === 0; $('audit-next').disabled = !data.hasMore;
  } catch (error) {
    if (current !== auditGeneration) return;
    pendingAuditOffset = auditOffset;
    throw error;
  }
}
$('search').onsubmit = (event) => { event.preventDefault(); pendingOffset = 0; void action(() => loadUsers(0)); };
$('register').onsubmit = (event) => { event.preventDefault(); void action(async () => { await api('/api/admin/users', 'POST', { discordId: $('discord-id').value.trim() }); $('discord-id').value = ''; await loadUsers(); await loadAudit(); }); };
$('previous').onclick = () => { pendingOffset = Math.max(0, pendingOffset - limit); const target = pendingOffset; void action(() => loadUsers(target)); };
$('next').onclick = () => { pendingOffset += limit; const target = pendingOffset; void action(() => loadUsers(target)); };
$('audit-previous').onclick = () => { pendingAuditOffset = Math.max(0, pendingAuditOffset - limit); const target = pendingAuditOffset; void action(() => loadAudit(target)); };
$('audit-next').onclick = () => { pendingAuditOffset += limit; const target = pendingAuditOffset; void action(() => loadAudit(target)); };
$('audit-refresh').onclick = () => { pendingAuditOffset = 0; void action(() => loadAudit(0)); };
$('logout').onclick = () => action(async () => { await api('/auth/logout', 'POST', {}); location.assign('/'); });
void action(async () => { const me = await api('/api/auth/me'); $('identity').textContent = `${me.username || me.discordId} · ${me.role}`; await loadUsers(); await loadAudit(); });
