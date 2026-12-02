// Regression: dyld's ChainedFixupPointerOnDisk::strideSize() walks
// DYLD_CHAINED_PTR_ARM64E (1), ARM64E_USERLAND (9) and ARM64E_USERLAND24 (12)
// chains in 8-byte units; only ARM64E_KERNEL (7) and ARM64E_FIRMWARE (10) use
// 4. Formats 9/12 (modern Xcode / system arm64e images) were walked with
// stride 4, so every hop landed half-way to the next fixup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeChainedPointer } from '../../../js/binary/macho-dyld.js';

const rebase = (next, target) => (BigInt(next) << 51n) | BigInt(target);

for (const [format, stride] of [[1, 8], [9, 8], [12, 8], [7, 4], [10, 4]]) {
  test(`arm64e chained pointer format ${format} uses stride ${stride}`, () => {
    const decoded = decodeChainedPointer(rebase(3, 0x4000), format, 0x100000000n);
    assert.ok(decoded, `format ${format} must decode`);
    assert.equal(decoded.next, 3);
    assert.equal(decoded.stride, stride);
  });
}
