/*
 * How a reader reaches things on a phone, for the browser suites.
 *
 * A phone shows one pane of the desktop window at a time: the navigation and
 * the assistant wait in the source list behind the top left button, and the
 * views and the display options of what is open are in the menu under its
 * title. The same calls press the visible controls in a wide window.
 */
const NAME = '.nt-title-name';

export const isPhone = (page) => page.locator('.nt-side-button').isVisible();

export async function openSourceList(page) {
  if (!await isPhone(page) || await page.locator('#app.nt-side-open').count()) return;
  await page.locator('.nt-side-button').click();
  await page.locator('#app.nt-side-open').waitFor();
  // The list slides in: wait until it stands still before anything is measured or pressed.
  await page.waitForFunction(() => document.querySelector('.ui-bottom-nav').getBoundingClientRect().left >= -1
    && document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().iterations === Infinity));
}

export async function closeSourceList(page) {
  if (!await page.locator('#app.nt-side-open').count()) return;
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#app.nt-side-open'));
}

/** The title a reader sees: in the toolbar on a phone, in the screen elsewhere. */
export const shownTitle = async (page, wide = '.ui-workspace-head .ui-screen-title') => page.locator(await isPhone(page) ? NAME : wide);

export async function openTitleMenu(page) {
  await page.locator('.nt-title').click();
  await page.locator('.menu').waitFor();
}

/** One line of the menu under the title. */
export const titleItem = (page, name) => page.locator('.menu').getByRole(/** @type {any} */ ('menuitemcheckbox'), { name })
  .or(page.locator('.menu').getByRole('menuitem', { name }));

/** The menu of the open function: a button of its own, or the last line of the title menu. */
export async function openFunctionMenu(page) {
  if (!await isPhone(page)) {
    await page.getByRole('button', { name: /^(関数の操作|Function actions)$/ }).click();
    return;
  }
  await openTitleMenu(page);
  await titleItem(page, /^(関数の操作|Function actions)…$/).click();
  await page.waitForFunction(() => {
    const open = document.querySelector('.menu');
    return !!open && !/関数の操作…|Function actions…/.test(open.textContent);
  });
}
