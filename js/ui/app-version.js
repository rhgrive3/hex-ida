// @ts-check
/*
 * Which build is running, in words a reader can compare.
 *
 * REG-VERSION-SAME-ACROSS-BUILDS (tests/ui/app-version.test.mjs):
 * `2.0.<serial>` comes from the committed release state, which moves only when
 * a generated publication lands. Three production deployments in a row
 * (83eead798, 221380968, c319c1dd2) all called themselves 2.0.2322242554, so
 * nobody could tell from the screen whether a fix had arrived. The build id is
 * the hash of the running code and the commit comes from the deployment, so at
 * least one of them differs whenever the deployed source does.
 */

/** @returns {{ version: string, build: string, commit: string }} empty strings for what is unknown */
export function appVersion(globalObject = globalThis) {
  const scope = /** @type {any} */ (globalObject);
  const loader = scope?.__HEX_SECURE_LOADER__;
  const pick = (value, pattern) => pattern.exec(String(value ?? ''))?.[0] ?? '';
  return {
    version:pick(loader?.version, /^\d+(?:\.\d+)+$/),
    build:pick(loader?.buildId, /^[0-9a-f]{24}$/).slice(0, 8),
    commit:pick(scope?.__HEX_DEPLOYMENT_COMMIT__, /^[0-9a-f]{40}$/).slice(0, 9),
  };
}

/** One line for the About card. `text` picks the language. */
export function appVersionText(text, identity = appVersion()) {
  const { version, build, commit } = identity;
  return [
    version && text(`バージョン ${version}`, `Version ${version}`),
    build && text(`ビルド ${build}`, `Build ${build}`),
    commit && text(`コミット ${commit}`, `Commit ${commit}`),
  ].filter(Boolean).join(' · ') || text('ローカルで実行中（公開版の番号はありません）', 'Running locally (no published version)');
}
