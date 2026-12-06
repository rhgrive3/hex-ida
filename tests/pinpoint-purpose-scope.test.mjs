import assert from 'node:assert/strict';
import test from 'node:test';
import { FieldIndex } from '../js/fields.js';
import { parseGoal } from '../js/goals.js';
import { pinpointField } from '../js/pinpoint.js';

function metadata(name) {
  const type = { kind: 'int', bytes: 4, signed: true, enc: 'i' };
  return new FieldIndex({ classes: [{
    name,
    addr: 1n,
    superName: null,
    instanceSize: 40,
    ivars: ['_currency', '_coinAmount', '_currencyPrice', '_count'].map((name, i) => ({
      name, offset: 8 + i * 4, size: 4, type,
    })),
    properties: [],
    methods: [{ sel: 'currency', addr: 2n }],
    classMethods: [],
  }] });
}

test('field confidence guard retains peripheral evidence but requires requested scope', async () => {
  const fields = metadata('BillingPluginProxy');
  const broad = await pinpointField({ goal: parseGoal('currency'), fields });
  assert.equal(broad.top.className, 'BillingPluginProxy');
  assert.equal(broad.top.field.name, '_currency');
  assert.ok(broad.top.evidence.some((e) => e.code === 'storage-consistent'));
  assert.ok(broad.top.probability > 0.85, 'the guard is independent of lexical/structural probability');
  assert.equal(broad.verdict, 'ambiguous');
  assert.ok(broad.missing.includes('scope-unverified'));
  assert.ok(broad.top.stars <= 3);

  const scoped = await pinpointField({ goal: parseGoal('billing currency'), fields });
  assert.equal(scoped.top.className, 'BillingPluginProxy');
  assert.equal(scoped.verdict, 'likely');
  assert.ok(!scoped.missing.includes('scope-unverified'));

  const wallet = await pinpointField({ goal: parseGoal('currency'), fields: metadata('WalletLedger') });
  assert.equal(wallet.top.className, 'WalletLedger');
  assert.equal(wallet.verdict, 'likely');
  assert.ok(!wallet.missing.includes('scope-unverified'));
});


test('fallback verdict cannot discard an unresolved peripheral purpose scope', async () => {
  const { __investigationInternalsForTests:{ beats } } = await import('../js/analysis/investigation-service.js');
  const capped = { verdict:'ambiguous', missing:['scope-unverified'], top:{ fusion:{ probability:0.85 } } };
  for (const verdict of ['ambiguous','likely','confirmed']) {
    const fallback = { verdict, top:{ fusion:{ probability:0.99 } } };
    assert.equal(beats(fallback,capped),false);
  }
  assert.equal(beats({ verdict:'confirmed', top:{} },{ ...capped, missing:[] }),true);
});
