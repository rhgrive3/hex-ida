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
export function installAccountControl(panel, context = getAuthContext()) {
  const root = document.createElement('div'); root.className = 'ai-account';
  const label = document.createElement('span'), button = document.createElement('button'); button.type = 'button'; button.className = 'ai-chip ai-account-action';
  const status = document.createElement('span'); status.setAttribute('role', 'status');
  root.append(label, button, status);
  const target = panel.root.querySelector('.ai-composer-bar') || panel.root.querySelector('.ai-context-bar') || panel.root;
  target.append(root);
  const render = () => {
    const identity = context.auth.getIdentity();
    label.textContent = identity.authenticated ? `${identity.username || identity.discordId} · ${identity.role} ` : '';
    button.textContent = identity.authenticated ? pick('ログアウト', 'Log out') : pick('Discord でログイン', 'Log in with Discord');
  };
  button.onclick = async () => {
    status.textContent = '';
    if (!context.auth.getIdentity().authenticated) { context.login(); return; }
    button.disabled = true;
    try { await context.logout(); } catch { status.textContent = pick('ログアウトできませんでした。接続を確認してください。', 'Could not log out. Check your connection.'); }
    finally { button.disabled = false; render(); }
  };
  const unsubscribe = context.auth.subscribe(render); render();
  return { destroy() { unsubscribe(); button.onclick = null; root.remove(); } };
}
