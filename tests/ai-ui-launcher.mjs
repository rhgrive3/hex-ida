/*
 * Launcher and panel shell: reachability, layout per width, focus, and the
 * rule that matters most — opening the assistant must never make the code
 * unreachable.
 */
import { openApp, reporter, run, stubEngine, ask, waitForLayoutReady } from './ai-ui-support.mjs';
import { openSourceList } from './ui/phone-shell.mjs';

const VIEWPORTS = [
  ['desktop', 1440, 900, 'dock'],
  ['tablet-portrait', 744, 1133, 'sheet'],
  ['tablet-landscape', 1133, 744, 'dock'],
  ['phone', 390, 844, 'full'],
];

await run(async ({ browser }) => {
  const { check, state } = reporter();

  for (const [name, width, height, expectedLayout] of VIEWPORTS) {
    const { context, page, errors } = await openApp(browser, { width, height });

    if (name === 'desktop') {
      const prefs = await page.evaluate(() => {
        try { return JSON.parse(localStorage.getItem('hexviewer.prefs.v1') || 'null'); } catch { return null; }
      });
      check('assistant harness marks onboarding seen before app boot', prefs?.guideSeen === true, JSON.stringify(prefs));
    }

    await openSourceList(page); // where a phone keeps the launcher
    const closed = await page.evaluate(() => {
      const launcher = document.getElementById('ai-launcher');
      const rect = launcher.getBoundingClientRect();
      const panel = document.getElementById('ai-panel');
      return {
        expanded: launcher.getAttribute('aria-expanded'),
        label: launcher.getAttribute('aria-label') || '',
        controls: launcher.getAttribute('aria-controls'),
        tag: launcher.tagName,
        rect: { w: rect.width, h: rect.height, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        panelHidden: panel.hidden,
        nav: [...document.querySelectorAll('.ui-bottom-nav .ui-nav-item')]
          .map((node) => node.getBoundingClientRect().toJSON()),
      };
    });
    check(`${name}: launcher is a real button with a name`, closed.tag === 'BUTTON' && closed.label.length > 0 && closed.controls === 'ai-panel');
    check(`${name}: launcher is a 44px+ target inside the viewport`,
      closed.rect.w >= 44 && closed.rect.h >= 44 && closed.rect.left >= -1 && closed.rect.top >= -1 && closed.rect.right <= width + 1 && closed.rect.bottom <= height + 1,
      JSON.stringify(closed.rect));
    check(`${name}: the panel is closed until asked for`, closed.panelHidden === true && closed.expanded === 'false');
    // A touch launcher is a sibling of the route buttons. Compare actual
    // rectangles on both axes, including the side rail and wide layouts.
    const overlapsNav = closed.nav.filter((item) =>
      Math.min(item.right, closed.rect.right) > Math.max(item.left, closed.rect.left)
      && Math.min(item.bottom, closed.rect.bottom) > Math.max(item.top, closed.rect.top));
    check(`${name}: launcher does not sit on top of the primary navigation`, overlapsNav.length === 0,
      JSON.stringify({ launcher: closed.rect, overlapsNav }));

    await page.click('#ai-launcher');
    await waitForLayoutReady(page, '#ai-panel', expectedLayout);
    const open = await page.evaluate(() => {
      const panel = document.getElementById('ai-panel');
      const rect = panel.getBoundingClientRect();
      const app = document.getElementById('app').getBoundingClientRect();
      const segmentedValues = (root) => new Set([...root.querySelectorAll('.ai-seg')].map((node) => node.dataset.value));
      const modeToggle = [...panel.querySelectorAll('.ai-panel-head .ai-segmented')]
        .some((root) => { const values = segmentedValues(root); return values.has('chat') && values.has('agent'); });
      const styleToggle = [...panel.querySelectorAll('.ai-context-bar .ai-segmented')]
        .some((root) => { const values = segmentedValues(root); return values.has('beginner') && values.has('analyst'); });
      return {
        hidden: panel.hidden,
        layout: panel.dataset.layout,
        expanded: document.getElementById('ai-launcher').getAttribute('aria-expanded'),
        focus: document.activeElement && document.activeElement.className,
        rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height, right: rect.right, bottom: rect.bottom },
        appRight: app.right,
        docked: document.documentElement.classList.contains('ai-docked'),
        role: panel.getAttribute('role'),
        modal: panel.getAttribute('aria-modal'),
        composer: !!panel.querySelector('.ai-input'),
        modeToggle,
        styleToggle,
      };
    });
    check(`${name}: opens as the ${expectedLayout} layout`, open.hidden === false && open.layout === expectedLayout, open.layout);
    check(`${name}: panel stays inside the viewport`, open.rect.right <= width + 1 && open.rect.bottom <= height + 1 && open.rect.x >= -1, JSON.stringify(open.rect));
    check(`${name}: focus moves to the composer`, /ai-input/.test(open.focus || ''), String(open.focus));
    check(`${name}: mode and style toggles are both present`, open.modeToggle && open.styleToggle && open.composer);
    check(`${name}: launcher reports the open state`, open.expanded === 'true');
    if (expectedLayout === 'dock') {
      check(`${name}: docked panel shrinks the workspace instead of covering it`, open.docked === true);
    } else {
      check(`${name}: overlay layouts are announced as modal`, open.role === 'dialog' && open.modal === 'true');
    }

    /* The point of the whole layout: the code must remain usable. */
    const code = await page.evaluate(() => {
      const panel = document.getElementById('ai-panel').getBoundingClientRect();
      const viewport = document.getElementById('viewport').getBoundingClientRect();
      const covered = !(viewport.right <= panel.left || viewport.left >= panel.right || viewport.bottom <= panel.top || viewport.top >= panel.bottom);
      return { width: viewport.width, height: viewport.height, covered };
    });
    if (expectedLayout === 'dock') {
      check(`${name}: the disassembly keeps real width beside the panel`, code.width > 300 && !code.covered, JSON.stringify(code));
    }

    await page.keyboard.press('Escape');
    await page.locator('#ai-panel').waitFor({ state: 'hidden', timeout: 2000 });
    const afterEscape = await page.evaluate(() => ({
      hidden: document.getElementById('ai-panel').hidden,
      focus: document.activeElement && document.activeElement.id,
      classes: document.activeElement ? document.activeElement.className : '',
      docked: document.documentElement.classList.contains('ai-docked'),
    }));
    check(`${name}: Escape closes and returns focus to the launcher`,
      afterEscape.hidden === true && (name === 'phone' ? /nt-side-button/.test(afterEscape.classes) : afterEscape.focus === 'ai-launcher') && !afterEscape.docked, JSON.stringify(afterEscape));

    check(`${name}: no page errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
    await context.close();
  }

  /* A deterministic finite animation longer than every historical fixed wait
   * must still settle through the readiness helper before bounds are sampled. */
  {
    const { context, page, errors } = await openApp(browser, { width: 1440, height: 900 });
    const delayedDuration = 650;
    await page.addStyleTag({ content: `#ai-panel { animation-duration: ${delayedDuration}ms !important; }` });
    await page.click('#ai-launcher');
    const started = await page.evaluate(() => {
      const panel = document.getElementById('ai-panel');
      const animation = panel.getAnimations({ subtree: true }).find((item) => {
        const timing = item.effect?.getComputedTiming?.();
        return timing?.iterations !== Infinity && (item.playState === 'running' || item.playState === 'pending');
      });
      const timing = animation?.effect?.getComputedTiming?.();
      return { layout: panel.dataset.layout, state: animation?.playState || null, duration: timing?.duration || null };
    });
    check('readiness regression delays a finite panel animation beyond fixed waits',
      started.layout === 'dock' && (started.state === 'running' || started.state === 'pending') && started.duration >= delayedDuration,
      JSON.stringify(started));
    await waitForLayoutReady(page, '#ai-panel', 'dock');
    const settled = await page.evaluate(() => {
      const panel = document.getElementById('ai-panel');
      const rect = panel.getBoundingClientRect();
      return { layout: panel.dataset.layout, x: rect.x, right: rect.right, bottom: rect.bottom };
    });
    check('readiness regression samples exact settled viewport bounds',
      settled.layout === 'dock' && settled.x >= -1 && settled.right <= 1441 && settled.bottom <= 901,
      JSON.stringify(settled));

    const timeoutStarted = Date.now();
    let timeoutMessage = '';
    try { await waitForLayoutReady(page, '#ai-panel', 'layout-that-never-arrives', 120); }
    catch (error) { timeoutMessage = String(error?.message || error); }
    const timeoutElapsed = Date.now() - timeoutStarted;
    check('layout readiness rejects an impossible layout within its bound',
      /Timed out waiting for #ai-panel layout/.test(timeoutMessage) && timeoutElapsed < 1000,
      JSON.stringify({ timeoutElapsed, timeoutMessage }));
    check('deterministic animation readiness probe has no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    await context.close();
  }

  /* The non-onboarding path must not schedule the guide at all.  The timer
     probe is installed before app.js boots, so this remains deterministic
     even if the page is slow enough to expose the old cleanup race. */
  {
    const { context, page, errors } = await openApp(browser, { width: 1440, height: 900, controlWelcomeTimer: true });
    const initial = await page.evaluate(() => ({
      scheduled: window.__hexWelcomeTimerState?.welcomeScheduled ?? null,
      cleanup: window.__hexWelcomeInitialCleanupComplete === true,
      guide: !!document.querySelector('#overlays .guide-nav'),
    }));
    check('default assistant boot schedules no delayed welcome guide',
      initial.scheduled === 0 && initial.cleanup && !initial.guide, JSON.stringify(initial));
    await page.click('#ai-launcher');
    await page.locator('#ai-panel').waitFor({ state: 'visible', timeout: 2000 });
    const opened = await page.evaluate(() => ({
      hidden: document.getElementById('ai-panel').hidden,
      expanded: document.getElementById('ai-launcher').getAttribute('aria-expanded'),
    }));
    check('default assistant launcher remains unobstructed after cleanup',
      opened.hidden === false && opened.expanded === 'true', JSON.stringify(opened));
    check('default assistant timer probe has no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    await context.close();
  }

  /* Reproduce the old ordering without relying on wall-clock timing: the
     welcome callback is captured before boot, the legacy one-shot cleanup
     completes, and only then is the real product callback released. */
  {
    const { context, page, errors } = await openApp(browser, {
      width: 1440,
      height: 900,
      onboarding: true,
      cleanupOnboarding: true,
      controlWelcomeTimer: true,
    });
    const beforeRelease = await page.evaluate(() => ({
      scheduled: window.__hexWelcomeTimerState?.welcomeScheduled ?? null,
      released: window.__hexWelcomeTimerState?.welcomeReleased ?? null,
      cleanup: window.__hexWelcomeInitialCleanupComplete === true,
      guide: !!document.querySelector('#overlays .guide-nav'),
    }));
    check('legacy cleanup completes before the delayed welcome callback',
      beforeRelease.scheduled === 1 && beforeRelease.released === 0 && beforeRelease.cleanup && !beforeRelease.guide,
      JSON.stringify(beforeRelease));
    const released = await page.evaluate(() => window.__hexReleaseWelcomeGuide());
    check('the controlled welcome callback releases after cleanup', released === true, String(released));
    await page.locator('#overlays .guide-nav').waitFor({ state: 'visible', timeout: 2000 });
    const guide = await page.evaluate(() => ({
      title: document.querySelector('#overlays .sheet .sheet-title')?.textContent || '',
      navigation: document.querySelectorAll('#overlays .guide-nav button').length,
      released: window.__hexWelcomeTimerState?.welcomeReleased ?? null,
    }));
    check('a guide arriving after the old cleanup remains real product UI',
      guide.navigation > 0 && guide.title.length > 0 && guide.released === 1, JSON.stringify(guide));
    await page.keyboard.press('Escape');
    await page.locator('#overlays .guide-nav').waitFor({ state: 'detached', timeout: 2000 });
    check('the delayed guide remains dismissible after controlled release',
      await page.locator('#overlays .guide-nav').count() === 0);
    check('controlled delayed-guide regression has no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    await context.close();
  }

  /* Onboarding remains an explicit, independently testable product path. */
  {
    const { context, page, errors } = await openApp(browser, { width: 1440, height: 900, onboarding: true });
    const prefs = await page.evaluate(() => {
      try { return JSON.parse(localStorage.getItem('hexviewer.prefs.v1') || 'null'); } catch { return null; }
    });
    check('explicit onboarding mode leaves the welcome guide enabled', prefs?.guideSeen === false, JSON.stringify(prefs));
    await page.locator('#overlays .guide-nav').waitFor({ state: 'visible', timeout: 2000 });
    const guide = await page.evaluate(() => ({
      title: document.querySelector('#overlays .sheet .sheet-title')?.textContent || '',
      navigation: document.querySelectorAll('#overlays .guide-nav button').length,
    }));
    check('explicit onboarding mode renders the delayed welcome guide', guide.navigation > 0 && guide.title.length > 0, JSON.stringify(guide));
    await page.keyboard.press('Escape');
    await page.locator('#overlays .guide-nav').waitFor({ state: 'detached', timeout: 2000 });
    const dismissed = await page.locator('#overlays .guide-nav').count();
    check('explicit onboarding mode can dismiss the welcome guide', dismissed === 0, String(dismissed));
    check('explicit onboarding mode has no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    await context.close();
  }

  /* An answer that lands while the panel is closed must be findable later. */
  {
    const { context, page } = await openApp(browser, { width: 1440, height: 900 });
    await stubEngine(page, { answer: 'background answer' }, { hang: true });
    await page.click('#ai-launcher');
    await page.waitForTimeout(150);
  await ask(page, 'これは何？');
  await page.waitForTimeout(120);
  const runningRing = await page.evaluate(() => {
    const launcher = document.getElementById('ai-launcher');
    const ring = getComputedStyle(launcher, '::after');
    return {
      state: launcher.dataset.state,
      busy: launcher.getAttribute('aria-busy'),
      top: parseFloat(ring.top),
      right: parseFloat(ring.right),
      bottom: parseFloat(ring.bottom),
      left: parseFloat(ring.left),
      borderTopWidth: parseFloat(ring.borderTopWidth),
      borderTopStyle: ring.borderTopStyle,
      animationName: ring.animationName,
      pointerEvents: ring.pointerEvents,
    };
  });
  check('running launcher uses a complete inset ring instead of a clipped missing segment',
    runningRing.state === 'running' && runningRing.busy === 'true' &&
    runningRing.top >= 0 && runningRing.right >= 0 && runningRing.bottom >= 0 && runningRing.left >= 0 &&
    runningRing.borderTopWidth > 0 && runningRing.borderTopStyle === 'solid' &&
    runningRing.animationName === 'ai-launcher-spin' && runningRing.pointerEvents === 'none',
    JSON.stringify(runningRing));
  await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    await page.evaluate(() => window.__hexStub.resolve());
    await page.waitForTimeout(300);
    const badge = await page.evaluate(() => {
      const launcher = document.getElementById('ai-launcher');
      return { unread: launcher.dataset.unread, state: launcher.dataset.state, hidden: document.getElementById('ai-panel').hidden };
    });
    check('an answer that arrives while closed marks the launcher unread', badge.unread === '1' && badge.state === 'attention', JSON.stringify(badge));
    await page.click('#ai-launcher');
    await page.waitForTimeout(200);
    const cleared = await page.evaluate(() => document.getElementById('ai-launcher').dataset.unread);
    check('opening the panel clears the unread marker', !cleared, String(cleared));
    await context.close();
  }

  /* Rotating a tablet must re-pick the layout rather than strand the panel. */
  {
    const { context, page } = await openApp(browser, { width: 1133, height: 744 });
    await page.click('#ai-launcher');
    await waitForLayoutReady(page, '#ai-panel', 'dock');
    await page.setViewportSize({ width: 744, height: 1133 });
    await waitForLayoutReady(page, '#ai-panel', 'sheet');
    const rotated = await page.evaluate(() => {
      const panel = document.getElementById('ai-panel');
      const rect = panel.getBoundingClientRect();
      return { layout: panel.dataset.layout, right: rect.right, bottom: rect.bottom };
    });
    check('rotation re-picks the layout and keeps the panel on screen',
      rotated.layout === 'sheet' && rotated.right <= 745 && rotated.bottom <= 1134, JSON.stringify(rotated));
    await context.close();
  }

  return state.failures;
});
