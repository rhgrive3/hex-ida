// REG-MACHO-TRIE-FANOUT. m64.dylib with one byte of its export trie changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openBinary } from '../js/binary/index.js';
import { loaderTruth } from './helpers/loader-truth.mjs';

test('a trie whose nodes reach each other by many paths stops at its own size', async () => {
  const intact = await openBinary(loaderTruth('m64.dylib'), {});
  assert.equal(intact.metadata.exportTrie.complete, true);
  const bytes = loaderTruth('m64.dylib');
  bytes.fill(0x7f, 49594, 49598);
  const image = await openBinary(bytes, {});
  const trie = image.metadata.exportTrie;
  assert.equal(trie.complete, false);
  assert.equal(trie.fanoutExceeded, true);
  assert.ok(trie.nodes < 5000, `${trie.nodes} nodes`);
  assert.ok(image.functions.length >= intact.functions.length - 1, 'the rest of the file is still read');
});
