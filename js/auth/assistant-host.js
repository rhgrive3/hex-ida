import { recordFallback } from '../core/wasm-telemetry.js';
import { getAuthContext } from './runtime-context.js';
import { pick } from '../i18n.js';
/** The Standard graph knows only this small extension interface, not Dev code. */
export function createAssistantExtensionHost(standardEngine, context = getAuthContext()) {
  let mounted = null, destroyed = false;
  const unsubscribe = context.auth.subscribe((identity) => { if (!identity.capabilities.canUseDevAgent) { try { mounted?.destroy?.(); } catch { recordFallback('assistant-host:catch_L5'); } mounted = null; } });
  // A fresh facade preserves frozen-property Proxy invariants of the delegate.
  const engine = {};
  for (const key of Reflect.ownKeys(standardEngine)) {
    if (key === 'run') continue;
    Object.defineProperty(engine, key, { enumerable: true, get() {
      const value = standardEngine[key]; return typeof value === 'function' ? value.bind(standardEngine) : value;
    } });
  }
  engine.run = (input) => mounted ? mounted.engine.run(input) : standardEngine.run(input);
  return Object.freeze({
    engine,
    get dev() { return mounted ? Object.freeze({ settings: mounted.settings, supervisor: mounted.supervisor }) : null; },
    mount(panel, session) {
      if (mounted) { try { mounted.destroy?.(); } catch { recordFallback('assistant-host:catch_L19'); } mounted = null; }
      if (destroyed || !context.childExtension || !context.auth.getIdentity().capabilities.canUseDevAgent) return;
      try { mounted = context.childExtension.mountAssistant({ standardEngine, panel, session }); }
      catch { try { mounted?.destroy?.(); } catch { recordFallback('assistant-host:catch_L22'); } mounted = null; }
    },
    destroy() { destroyed = true; unsubscribe(); try { mounted?.destroy?.(); } catch { recordFallback('assistant-host:catch_L24'); } mounted = null; },
  });
}
// REG-ORDINARY-LOGOUT-REMOUNT: ordinary cookie logout can outlive one panel
// mount. Preserve only the pending/failed UI state for that exact context;
// do not retain a bearer, change auth lifetime, or share with a new context.
const cookieLogoutUi = new WeakMap();
function accountLogoutUi(context) {
  if (context.canRetryLogoutAfterFailure !== true) return { pending: false, failed: false, listeners: new Set() };
  let state = cookieLogoutUi.get(context);
  if (!state) { state = { pending: false, failed: false, listeners: new Set() }; cookieLogoutUi.set(context, state); }
  return state;
}
export function installAccountControl(panel, context = getAuthContext()) {
  const documentRef = document;
  const root = document.createElement('div'); root.className = 'ai-account';
  const label = document.createElement('span'), button = document.createElement('button'); button.type = 'button'; button.className = 'ai-chip ai-account-action';
  const status = document.createElement('span'); status.setAttribute('role', 'status');
  root.append(label, button, status);
  const target = panel.root.querySelector('.ai-composer-bar') || panel.root.querySelector('.ai-context-bar') || panel.root;
  target.append(root);
  const logoutUi = accountLogoutUi(context);
  let destroyed = false;
  const retryLogout = () => logoutUi.failed && context.canRetryLogoutAfterFailure === true;
  const notifyLogoutUi = () => {
    for (const listener of logoutUi.listeners) {
      try { listener(); } catch { recordFallback('assistant-host:logout-ui-notify'); }
    }
  };
  const render = () => {
    const identity = context.auth.getIdentity();
    label.textContent = identity.authenticated ? `${identity.username || identity.discordId} · ${identity.role} ` : '';
    // REG-ORDINARY-LOGOUT-RETRY: a failed logout already clears the local
    // identity. Its next action is still logout, not a new login.
    button.textContent = logoutUi.pending ? pick('ログアウト中…', 'Logging out…')
      : retryLogout() ? pick('ログアウトを再試行', 'Retry logout')
        : identity.authenticated ? pick('ログアウト', 'Log out') : pick('Discord でログイン', 'Log in with Discord');
    button.disabled = logoutUi.pending;
    // REG-ORDINARY-LOGOUT-UNCERTAIN: an error is not an authoritative
    // logout receipt. Keep retry available and explain another way to check
    // the session without interpreting a 401/403 as successful logout.
    status.textContent = logoutUi.failed && !logoutUi.pending
      ? retryLogout()
        ? pick('ログアウトできませんでした。再試行するか、再読み込みしてセッションを確認してください。', 'Could not log out. Retry, or reload to check your session.')
        : pick('ログアウトできませんでした。接続を確認してください。', 'Could not log out. Check your connection.')
      : '';
  };
  button.onclick = async () => {
    if (logoutUi.pending || destroyed) return;
    if (!retryLogout() && !context.auth.getIdentity().authenticated) { logoutUi.failed = false; notifyLogoutUi(); context.login(); return; }
    logoutUi.pending = true; notifyLogoutUi();
    try { await context.logout(); logoutUi.failed = false; } catch { logoutUi.failed = true; }
    finally { logoutUi.pending = false; notifyLogoutUi(); }
  };
  const unsubscribe = context.auth.subscribe(render); logoutUi.listeners.add(render); render();
  // REG-ORDINARY-ACCOUNT-LOCALE: Settings changes language independently of
  // identity notifications; refresh this ordinary account control as well.
  documentRef.addEventListener?.('hex:language-changed', render);
  return { destroy() {
    if (destroyed) return;
    destroyed = true; unsubscribe(); logoutUi.listeners.delete(render); documentRef.removeEventListener?.('hex:language-changed', render); button.onclick = null; root.remove();
  } };
}
