// REG-VERSION-SAME-ACROSS-BUILDS: production at 83eead798, 221380968 and
// c319c1dd2 all showed "2.0.2322242554". What the reader sees must differ when
// the build differs, and must not invent a number when there is none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { appVersion, appVersionText } from '../../js/ui/app-version.js';

const ja = text => text;
const scope = (buildId, commit, version = '2.0.2322242554') =>
  ({ __HEX_SECURE_LOADER__:{ version, buildId }, __HEX_DEPLOYMENT_COMMIT__:commit });

test('two deployments with the same serial can be told apart', () => {
  const a = appVersionText(ja, appVersion(scope('15f3db6f61774d836db0dc43', 'c319c1dd2'.padEnd(40, '0'))));
  const b = appVersionText(ja, appVersion(scope('a5f3db6f61774d836db0dc43', '83eead798'.padEnd(40, '0'))));
  assert.equal(a, 'バージョン 2.0.2322242554 · ビルド 15f3db6f · コミット c319c1dd2');
  assert.notEqual(a, b);
  // Same runtime bytes, other commit (only the Worker changed).
  assert.notEqual(a, appVersionText(ja, appVersion(scope('15f3db6f61774d836db0dc43', '1'.repeat(40)))));
});

test('unknown parts are left out and a local run says so', () => {
  assert.equal(appVersionText(ja, appVersion({})), 'ローカルで実行中（公開版の番号はありません）');
  // An unreplaced build token or a missing commit is not a version.
  assert.deepEqual(appVersion(scope('__HEX_BUILD_ID__', null, '__HEX_LOADER_VERSION__')), { version:'', build:'', commit:'' });
  assert.equal(appVersionText(ja, appVersion(scope('15f3db6f61774d836db0dc43', null))), 'バージョン 2.0.2322242554 · ビルド 15f3db6f');
});

test('the settings screen and the loader button both show the build', async () => {
  const read = path => readFile(new URL(path, import.meta.url), 'utf8');
  assert.match(await read('../../js/ui/secondary.js'), /'ui-about-build', appVersionText\(pick\)/);
  const loader = await read('../../js/userscript/loader.js');
  assert.match(loader, /LOADER_LABEL = `\$\{LOADER_VERSION\} \(\$\{EXPECTED_BUILD\.slice\(0, 8\)\}\)`/);
  // Every message a reader sees uses the label with the build in it.
  assert.doesNotMatch(loader, /Hex \$\{LOADER_VERSION\}/);
  assert.equal(loader.match(/Hex \$\{LOADER_LABEL\}/g)?.length, 3);
  // Declared before the first use: boot() runs while the module is evaluated.
  assert.ok(loader.indexOf('const LOADER_LABEL') < loader.indexOf('boot().catch'));
});

test('REG-LOADER-LANG: the startup message includes the version and build before app translation is ready', async () => {
  const { runInNewContext } = await import('node:vm');
  const loader = await readFile(new URL('../../js/userscript/loader.js', import.meta.url), 'utf8');
  const start = loader.slice(loader.indexOf('async function boot()'), loader.indexOf('async function loadRuntime()'));
  for (const [language, expected] of [['ja-JP', 'Hex 2.0 (abcd1234) を読み込んでいます…'], ['en-US', 'Loading Hex 2.0 (abcd1234)…']]) {
    const messages = [];
    await runInNewContext(start + '\nboot()', {
      navigator:{ language }, crypto:{ subtle:{} }, LOADER_LABEL:'2.0 (abcd1234)', RETRIES:0,
      waitForDocumentElement: async () => {}, loadRuntime: async () => {},
      launcher: value => { messages.push(value); return { remove() {} }; },
    });
    assert.deepEqual(messages, [expected]);
  }
});
