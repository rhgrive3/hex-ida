/* Compatibility bootstrap only. Canonical product UI lives under js/ui/*. */
import { installHardenedProductUI as installProductUI } from './ui/product-hardened.js';
import { installCanonicalProductEvidence } from './ui/product-evidence-hardened.js';
import { installViewerDragReturnGuard } from './ui/viewer-gesture-guard.js';
import { installDyldRuntimeNavigation } from './ui/dyld-runtime-navigation.js';
import { closeMenu } from './ui.js';
import { installDemandDrivenAnalysis } from './analysis/demand-driven-runtime.js';
import { installSharedAppArtifacts } from './analysis/shared-app-artifacts.js';
import { installAutoReportIdentityBoundary } from './analysis/auto-report-identity.js';
import { installSharedWorkerBinaryIdentity } from './analysis/shared-binary-identity.js';
import { installSymmetricWorkspaceDiff } from './diff/symmetric-workspace-runtime.js';

const LEGACY_ACTION_IDS = [
  'btn-help', 'btn-more',
  'btn-investigate', 'btn-tools', 'btn-functions',
  'btn-search', 'btn-jump', 'btn-overflow',
  'btn-strings', 'btn-sections', 'btn-struct', 'btn-select',
  'btn-open-2',
];

/*
 * Menu positioning listens to resize/orientation/VisualViewport events while a menu is
 * open. Those event targets are Window/VisualViewport rather than DOM Nodes, so the
 * legacy menu dismissal path must not reach Node.contains() with them. Register this
 * guard before any menu is opened: it closes and unregisters the transient menu's own
 * listeners first, which also matches the intended mobile UX (orientation/keyboard
 * geometry changes always dismiss context menus).
 */
function installTransientMenuViewportGuard() {
  const dismiss = () => closeMenu();
  window.addEventListener('resize', dismiss, { passive: true });
  window.addEventListener('orientationchange', dismiss, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', dismiss, { passive: true });
    window.visualViewport.addEventListener('scroll', dismiss, { passive: true });
  }
}

installTransientMenuViewportGuard();

function retireLegacyActionDom() {
  /* app.js has already bound its compatibility handlers by the time this module boots.
     Canonical UI never delegates through these nodes, so remove them from the live DOM
     instead of leaving invisible source buttons behind. The ASM/Hex segmented control
     and Explain toggle are intentionally retained as contextual Code controls. */
  for (const id of LEGACY_ACTION_IDS) document.getElementById(id)?.remove();
  document.querySelector('.toolbar .workspace-nav')?.remove();
  document.querySelector('.toolbar .offscreen')?.remove();
  document.getElementById('nav-history')?.remove();
}

function migrateRootControls(ui) {
  /* Rebind the surviving visible Open control through the action registry. This also
     keeps the old browser-regression selector on a real, visible canonical action. */
  const oldOpen = document.getElementById('btn-open');
  if (oldOpen) {
    const open = /** @type {HTMLElement} */ (oldOpen.cloneNode(true)); // clone intentionally drops app.js listeners
    open.id = 'btn-open-2';
    oldOpen.replaceWith(open);
    ui.actions.register('file.open', () => document.getElementById('file-input')?.click());
    open.addEventListener('click', () => ui.actions.run('file.open'));
  }

  const investigate = document.querySelector('.ui-nav-item[data-route-id="investigate"]');
  if (investigate) investigate.id = 'btn-investigate';
}

function boot() {
  if (!window.__app) return;
  retireLegacyActionDom();
  installDemandDrivenAnalysis(window.__app);
  installSharedAppArtifacts(window.__app);
  installAutoReportIdentityBoundary(window.__app);
  installSharedWorkerBinaryIdentity(window.__app);
  installSymmetricWorkspaceDiff(window.__app);
  installViewerDragReturnGuard(window.__app.viewer);
  // Every route override is in place before the router draws the first
  // route, so a deep link renders once.
  const ui = installProductUI(window.__app, {
    beforeStart: (installed) => installCanonicalProductEvidence(window.__app, installed),
  });
  if (ui) {
    migrateRootControls(ui);
    installDyldRuntimeNavigation(window.__app);
  }
}

const scheduleBoot = () => {
  if (window.__app) {
    boot();
  } else {
    requestAnimationFrame(boot);
  }
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', scheduleBoot, { once: true });
} else {
  scheduleBoot();
}
