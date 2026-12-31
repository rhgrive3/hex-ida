import { installProductUI as installBaseProductUI, syncRouteNavigation } from './product-base.js';
import { updateScreenTitle, focusRouteHostSoon, wrapRouteView } from './primitives.js';
import { installNativeShell } from './native-shell.js';
import { renderProductResultsRoute } from './product-results.js';

export * from './product-base.js';

function renderCanonicalProductRoute(app, router, route, routeContext = {}) {
  const appRoot = document.getElementById('app');
  const routeHost = document.getElementById('ui-route-host');
  if (!appRoot || !routeHost) {
    const error = new Error('product-route-host-unavailable');
    error.code = 'PRODUCT_ROUTE_HOST_UNAVAILABLE';
    throw error;
  }

  appRoot.classList.remove('ui-code-route');
  appRoot.classList.add('ui-screen-route');
  for (const button of appRoot.querySelectorAll('.ui-bottom-nav [data-route-id]')) {
    button.setAttribute('aria-current', button.dataset.routeId === 'results' ? 'page' : 'false');
  }

  const landingHost = appRoot.querySelector('.ui-quickstart-host');
  if (landingHost) {
    landingHost.firstElementChild?._cleanupMission?.();
    landingHost.replaceChildren();
    landingHost.hidden = true;
  }
  routeHost.hidden = false;
  routeHost.replaceChildren();
  routeHost.scrollTop = 0;
  const view = renderProductResultsRoute(app, router, route, routeContext);
  routeHost.append(view.root);
  updateScreenTitle(view.root);
  syncRouteNavigation(app, router, route, routeContext);
  focusRouteHostSoon(routeHost);

  return wrapRouteView(view, routeHost);
}

/**
 * Product Results is migrated independently from the rest of the product shell.
 * The results/finding override is installed through installProductUI's
 * beforeStart hook, before the router draws its first route, so the very first
 * deep-link render is canonical too. Overrides installed after it (the
 * hardened layers) wrap this one, and the first of them to own a route draws
 * it; no route is drawn twice. Results/Finding never fall back to the legacy
 * renderer.
 * @param {Parameters<typeof installBaseProductUI>[0]} app
 * @param {Parameters<typeof installBaseProductUI>[1]} [options]
 */
export function installProductUI(app, { beforeStart } = {}) {
  const ui = installBaseProductUI(app, {
    beforeStart: (installed) => {
      const router = installed.router;
      const baseOnRoute = router.onRoute.bind(router);
      router.onRoute = (route, routeContext = {}) => {
        if (route?.route?.id === 'results' || route?.route?.id === 'finding') {
          return renderCanonicalProductRoute(app, router, route, routeContext);
        }
        const view = baseOnRoute(route, routeContext);
        // REG-CODE-EMPTY-RESTORE (tests/ui/source-list.browser.mjs): WebKit
        // can replay /code on reload before any file is open. Scheduling
        // its ASM restore would open a modal over the next screen.
        if (route?.route?.id === 'code' && routeContext?.restoredState &&
            view?.restoreState && !app.store?.get?.('fileInfo')) {
          return { ...view, restoreState: undefined };
        }
        return view;
      };
      if (typeof beforeStart === 'function') beforeStart(installed);
    },
  });
  return installNativeShell(app, ui);
}
