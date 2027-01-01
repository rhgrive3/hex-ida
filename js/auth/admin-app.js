/* Protected admin application. Every resource and API also has a Worker gate. */
const $ = (id) => document.getElementById(id);
// The ordinary admin HTML defines these element kinds. Keep the static DOM
// type information at the accessor rather than casting each receipt handler.
const adminButton = id => /** @type {HTMLButtonElement} */ ($(id));
const adminInput = id => /** @type {HTMLInputElement} */ ($(id));
const adminSelect = id => /** @type {HTMLSelectElement} */ ($(id));
let usersView = { offset: 0, q: '', role: '' }, requestedUsers = usersView;
let auditOffset = 0, requestedAuditOffset = 0, generation = 0, auditGeneration = 0, statusGeneration = 0;
let usersReady = false, usersLoading = false, usersHasMore = false;
let auditReady = false, auditLoading = false, auditHasMore = false;
const limit = 25;
async function request(path, method = 'GET', body) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12000);
  try {
    const headers = { 'content-type': 'application/json' };
    if (method !== 'GET') {
      const csrf = await fetch('/api/auth/csrf', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal });
      // REG-ORDINARY-ADMIN-CSRF-STATUS: a temporary 503 is not session expiry.
      if (!csrf.ok) throw new Error(csrf.status === 401 || csrf.status === 403
        ? 'Session expired. Reload and log in.' : `Request failed (${csrf.status}). Retry.`);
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
function showAdminStatus(text) { $('status').textContent = text; }
async function action(task) {
  const current = ++statusGeneration;
  showAdminStatus('Loading…');
  try { await task(); if (current === statusGeneration) showAdminStatus(''); }
  catch (error) { statusGeneration++; showAdminStatus(error.name === 'AbortError' ? 'Request timed out. Retry.' : error.message); }
}
function syncUsersPagination() {
  // REG-ORDINARY-ADMIN-PAGE: until a real page receipt arrives, neither an
  // initial click nor a repeated in-flight click can invent another page.
  adminButton('previous').disabled = usersLoading || !usersReady || usersView.offset === 0;
  adminButton('next').disabled = usersLoading || !usersReady || !usersHasMore;
}
function syncAuditPagination() {
  adminButton('audit-previous').disabled = auditLoading || !auditReady || auditOffset === 0;
  adminButton('audit-next').disabled = auditLoading || !auditReady || !auditHasMore;
}
function renderUsers(data) {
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
}
async function loadUsers(target = requestedUsers) {
  // REG-ORDINARY-ADMIN-PAGE-INTENT / REG-ORDINARY-ADMIN-APPLIED-FILTER:
  // Refresh the most recent requested view, not an older committed page;
  // pagination keeps the applied filters rather than submitting draft input.
  const current = ++generation;
  requestedUsers = target;
  usersLoading = true; syncUsersPagination();
  try {
    const query = new URLSearchParams({ q: target.q, role: target.role, limit: String(limit), offset: String(target.offset) });
    const data = await api(`/api/admin/users?${query}`);
    if (current === generation) {
      renderUsers(data); usersView = target; usersReady = true; usersHasMore = !!data.hasMore;
    }
  } catch (error) {
    if (current !== generation) return;
    requestedUsers = usersView;
    throw error;
  } finally { if (current === generation) { usersLoading = false; syncUsersPagination(); } }
}
async function loadAudit(requestOffset = requestedAuditOffset) {
  const current = ++auditGeneration;
  requestedAuditOffset = requestOffset;
  auditLoading = true; syncAuditPagination();
  try {
    const data = await api(`/api/admin/audit?limit=${limit}&offset=${requestOffset}`);
    if (current !== auditGeneration) return;
    $('audit').textContent = data.entries.map((entry) => `${new Date(entry.created_at).toISOString()} ${entry.actor_discord_id} → ${entry.target_discord_id} ${entry.action}\n${entry.old_value_json || 'new'} → ${entry.new_value_json}`).join('\n\n') || 'No entries';
    auditOffset = requestOffset; auditReady = true; auditHasMore = !!data.hasMore;
  } catch (error) {
    if (current !== auditGeneration) return;
    requestedAuditOffset = auditOffset;
    throw error;
  } finally { if (current === auditGeneration) { auditLoading = false; syncAuditPagination(); } }
}
let identityLoaded = false, identityRequest = null;
function loadIdentity() {
  if (identityLoaded) return Promise.resolve();
  if (identityRequest) return identityRequest;
  $('identity').textContent = 'Loading…';
  identityRequest = api('/api/auth/me').then(me => {
    $('identity').textContent = `${me.username || me.discordId} · ${me.role}`; identityLoaded = true;
  }).catch(error => {
    // REG-ORDINARY-ADMIN-IDENTITY-RETRY: avoid a permanent Loading label;
    // the ordinary Search and Refresh actions retry this independent read.
    $('identity').textContent = 'Could not load account information. Search or Refresh to retry.';
    throw error;
  }).finally(() => { identityRequest = null; });
  return identityRequest;
}
function retryIdentity() { return loadIdentity().catch(() => {}); }
$('search').onsubmit = (event) => {
  event.preventDefault(); const target = { offset: 0, q: adminInput('query').value, role: adminSelect('filter').value };
  void action(async () => { await Promise.all([loadUsers(target), retryIdentity()]); });
};
let draftRevision = 0;
$('discord-id').oninput = () => { draftRevision++; };
$('register').onsubmit = (event) => {
  event.preventDefault(); const submitted = adminInput('discord-id').value, revision = draftRevision;
  void action(async () => {
    await api('/api/admin/users', 'POST', { discordId: submitted.trim() });
    // REG-ORDINARY-ADMIN-DRAFT: only clear the draft actually submitted.
    if (draftRevision === revision && adminInput('discord-id').value === submitted) adminInput('discord-id').value = '';
    // REG-ORDINARY-ADMIN-REGISTER-RECEIPT: the registration has been committed;
    // a later list/audit read failure is a refresh problem, not a failed write.
    const results = await Promise.allSettled([loadUsers(), loadAudit()]);
    const failed = results.flatMap((result, i) => result.status === 'rejected'
      ? [`${i === 0 ? 'users' : 'audit log'} (${result.reason.message})`] : []);
    if (failed.length) throw new Error(`Registration saved. Could not refresh ${failed.join(' and ')}. Use Search or Refresh to update the view.`);
  });
};
$('previous').onclick = () => { if (!adminButton('previous').disabled) void action(() => loadUsers({ ...usersView, offset: Math.max(0, usersView.offset - limit) })); };
$('next').onclick = () => { if (!adminButton('next').disabled) void action(() => loadUsers({ ...usersView, offset: usersView.offset + limit })); };
$('audit-previous').onclick = () => { if (!adminButton('audit-previous').disabled) void action(() => loadAudit(Math.max(0, auditOffset - limit))); };
$('audit-next').onclick = () => { if (!adminButton('audit-next').disabled) void action(() => loadAudit(auditOffset + limit)); };
$('audit-refresh').onclick = () => { void action(async () => { await Promise.all([loadAudit(0), retryIdentity()]); }); };
$('logout').onclick = () => action(async () => { await api('/auth/logout', 'POST', {}); location.assign('/'); });
syncUsersPagination(); syncAuditPagination();
// REG-ORDINARY-ADMIN-INITIAL-READS: each initial display uses its existing
// server-authorized read. A temporary identity or table failure must not
// suppress the other independent tables, and still surfaces its error.
void action(async () => {
  // Preserve the initial identity-attempt boundary for pagination controls;
  // an unsuccessful attempt must not skip either table read.
  const identity = await Promise.allSettled([loadIdentity()]);
  const results = [...identity, ...await Promise.allSettled([loadUsers(), loadAudit()])];
  const failed = results.find(result => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
});
