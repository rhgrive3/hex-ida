import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildVirtualFolderTree } from '../js/analysis/virtual-tree.js';
import { buildSemanticNames } from '../js/analysis/semantic-namer.js';

function assertTreeInvariants(tree) {
  const s = tree.stats;
  assert.equal(
    s.tier1Count + s.tier2Count + s.tier3Count + s.tier4Count,
    s.totalFunctions,
    'tier1 + tier2 + tier3 + tier4 must equal totalFunctions',
  );
  assert.equal(
    s.vaLocalityCount,
    s.vaLocalityClassCount + s.vaLocalityNamespaceCount,
    'vaLocalityCount must equal class + namespace counts',
  );
  assert.equal(
    tree.vaLocalityByAddr.size,
    s.vaLocalityCount,
    'vaLocalityByAddr.size must match stats.vaLocalityCount',
  );
  assert.equal(
    tree.functionToFolderId.size,
    s.totalFunctions,
    'functionToFolderId.size must equal totalFunctions',
  );
  assert.equal(
    tree.nodes.get(tree.rootId).functionCount,
    s.totalFunctions,
    'root node recursive functionCount must equal totalFunctions',
  );
}

describe('virtual-tree VA-locality (sandwich) classification', () => {
  it('assigns exact-class sandwiches (Case A) across C++, ObjC, and Swift and handles unsorted inputs', () => {
    const cppL = 0x100100000n;
    const cppMid1 = 0x100100040n;
    const cppMid2 = 0x100100080n;
    const cppR = 0x1001000c0n;

    const objcL = 0x100200000n;
    const objcMid = 0x100200040n;
    const objcR = 0x100200080n;

    const swiftL = 0x100300000n;
    const swiftMid = 0x100300040n;
    const swiftR = 0x100300080n;

    const unifiedMetadata = {
      methodsByFn: new Map([
        [cppL, { fnVa: cppL, className: 'Game::System::Coin', language: 'cpp' }],
        [cppR, { fnVa: cppR, className: 'Game::System::Coin', language: 'cpp' }],
        [objcL, { fnVa: objcL, className: 'AppDelegate', language: 'objc' }],
        [objcR, { fnVa: objcR, className: 'AppDelegate', language: 'objc' }],
        [swiftL, { fnVa: swiftL, className: 'MyApp.Wallet.Manager', language: 'swift' }],
        [swiftR, { fnVa: swiftR, className: 'MyApp.Wallet.Manager', language: 'swift' }],
      ]),
    };

    // Deliberately unsorted function array (fastBigIntFunctions path)
    const tree = buildVirtualFolderTree({
      unifiedMetadata,
      functions: [swiftMid, cppR, objcMid, cppMid2, swiftL, objcR, cppL, cppMid1, swiftR, objcL],
    });

    assert.equal(tree.functionToFolderId.get(cppMid1), 'Game/System/Coin');
    assert.equal(tree.functionToFolderId.get(cppMid2), 'Game/System/Coin');
    assert.equal(tree.functionToFolderId.get(objcMid), 'ObjC/AppDelegate');
    assert.equal(tree.functionToFolderId.get(swiftMid), 'MyApp/Wallet/Manager');

    assert.equal(tree.vaLocalityByAddr.get(cppMid1), 'va-locality-class');
    assert.equal(tree.vaLocalityByAddr.get(cppMid2), 'va-locality-class');
    assert.equal(tree.vaLocalityByAddr.get(objcMid), 'va-locality-class');
    assert.equal(tree.vaLocalityByAddr.get(swiftMid), 'va-locality-class');

    assert.equal(tree.getFunctionSource(cppMid1), 'va-locality-class');
    assert.equal(tree.getFunctionSource(`0x${objcMid.toString(16)}`), 'va-locality-class');
    assert.equal(tree.getFunctionSource(cppL), 'cxx-rtti');
    assert.equal(tree.getFunctionSource(objcL), 'objc');
    assert.equal(tree.getFunctionSource(swiftL), 'swift');

    assert.equal(tree.stats.tier1Count, 6);
    assert.equal(tree.stats.tier2Count, 0);
    assert.equal(tree.stats.tier3Count, 4);
    assert.equal(tree.stats.tier4Count, 0);
    assert.equal(tree.stats.vaLocalityCount, 4);
    assert.equal(tree.stats.vaLocalityClassCount, 4);
    assert.equal(tree.stats.vaLocalityNamespaceCount, 0);
    assertTreeInvariants(tree);
  });

  it('assigns shared-namespace/parent sandwiches (Case B) and excludes generic ObjC/Shared buckets', () => {
    // Immediate shared parent: Game/System/Coin & Game/System/Shop -> Game/System
    const f1 = 0x100400000n;
    const f1Mid = 0x100400040n;
    const f2 = 0x100400080n;

    // Top-level shared namespace: Game/System/Shop & Game/UI/Button -> Game
    const f2Mid = 0x1004000c0n;
    const f3 = 0x100400100n;

    // Different ObjC classes share only synthetic 'ObjC' bucket -> must be rejected
    const objcA = 0x100500000n;
    const objcBetween = 0x100500040n;
    const objcB = 0x100500080n;

    // Top-level generic Shared bucket -> must be rejected
    const shL = 0x100600000n;
    const shMid = 0x100600040n;
    const shR = 0x100600080n;

    const unifiedMetadata = {
      methodsByFn: new Map([
        [f1, { fnVa: f1, className: 'Game::System::Coin', language: 'cpp' }],
        [f2, { fnVa: f2, className: 'Game::System::Shop', language: 'cpp' }],
        [f3, { fnVa: f3, className: 'Game::UI::Button', language: 'cpp' }],
        [objcA, { fnVa: objcA, className: 'ViewControllerA', language: 'objc' }],
        [objcB, { fnVa: objcB, className: 'ViewControllerB', language: 'objc' }],
        [shL, { fnVa: shL, className: null, language: 'cpp', isShared: true, sharedOwners: ['Alpha::A', 'Beta::B'] }],
        [shR, { fnVa: shR, className: null, language: 'cpp', isShared: true, sharedOwners: ['Gamma::C', 'Delta::D'] }],
      ]),
    };

    const tree = buildVirtualFolderTree({
      unifiedMetadata,
      functions: new BigUint64Array([
        f1, f1Mid, f2, f2Mid, f3,
        objcA, objcBetween, objcB,
        shL, shMid, shR,
      ]),
    });

    assert.equal(tree.functionToFolderId.get(f1Mid), 'Game/System');
    assert.equal(tree.vaLocalityByAddr.get(f1Mid), 'va-locality-ns');
    assert.equal(tree.getFunctionSource(f1Mid), 'va-locality-ns');

    assert.equal(tree.functionToFolderId.get(f2Mid), 'Game');
    assert.equal(tree.vaLocalityByAddr.get(f2Mid), 'va-locality-ns');

    assert.equal(tree.functionToFolderId.get(objcBetween), 'Unclassified');
    assert.equal(tree.vaLocalityByAddr.has(objcBetween), false);
    assert.equal(tree.getFunctionSource(objcBetween), 'unclassified');

    assert.equal(tree.functionToFolderId.get(shMid), 'Unclassified');
    assert.equal(tree.vaLocalityByAddr.has(shMid), false);

    assert.equal(tree.stats.tier1Count, 7);
    assert.equal(tree.stats.tier3Count, 2);
    assert.equal(tree.stats.tier4Count, 2);
    assert.equal(tree.stats.vaLocalityCount, 2);
    assert.equal(tree.stats.vaLocalityClassCount, 0);
    assert.equal(tree.stats.vaLocalityNamespaceCount, 2);
    assertTreeInvariants(tree);
  });

  it('enforces exact gap limits: <= 64 functions and <= 256 KB (262144 bytes) VA span', () => {
    // 1. Exactly 64 functions in gap -> accepted
    const base64 = 0x101000000n;
    const fns64 = [base64];
    for (let i = 1; i <= 64; i++) fns64.push(base64 + BigInt(i * 0x10));
    const end64 = base64 + BigInt(65 * 0x10);
    fns64.push(end64);

    // 2. 65 functions in gap -> rejected
    const base65 = 0x102000000n;
    const fns65 = [base65];
    for (let i = 1; i <= 65; i++) fns65.push(base65 + BigInt(i * 0x10));
    const end65 = base65 + BigInt(66 * 0x10);
    fns65.push(end65);

    // 3. Exactly 256 KB (262144n) span -> accepted
    const spanOkL = 0x103000000n;
    const spanOkMid = spanOkL + 0x20000n;
    const spanOkR = spanOkL + 262144n;

    // 4. 256 KB + 1 byte (262145n) span -> rejected
    const spanBadL = 0x104000000n;
    const spanBadMid = spanBadL + 0x20000n;
    const spanBadR = spanBadL + 262145n;

    const byFunction = new Map([
      [base64, { fnVa: base64, primaryOwner: 'Engine::Math' }],
      [end64, { fnVa: end64, primaryOwner: 'Engine::Math' }],
      [base65, { fnVa: base65, primaryOwner: 'Engine::Physics' }],
      [end65, { fnVa: end65, primaryOwner: 'Engine::Physics' }],
      [spanOkL, { fnVa: spanOkL, primaryOwner: 'Engine::Render' }],
      [spanOkR, { fnVa: spanOkR, primaryOwner: 'Engine::Render' }],
      [spanBadL, { fnVa: spanBadL, primaryOwner: 'Engine::Audio' }],
      [spanBadR, { fnVa: spanBadR, primaryOwner: 'Engine::Audio' }],
    ]);

    const tree = buildVirtualFolderTree({
      cxxRtti: { byFunction },
      functions: [...fns64, ...fns65, spanOkL, spanOkMid, spanOkR, spanBadL, spanBadMid, spanBadR],
    });

    // Gap 64 accepted
    for (let i = 1; i <= 64; i++) {
      assert.equal(tree.functionToFolderId.get(fns64[i]), 'Engine/Math');
      assert.equal(tree.vaLocalityByAddr.get(fns64[i]), 'va-locality-class');
    }
    // Gap 65 rejected
    for (let i = 1; i <= 65; i++) {
      assert.equal(tree.functionToFolderId.get(fns65[i]), 'Unclassified');
      assert.equal(tree.vaLocalityByAddr.has(fns65[i]), false);
    }
    // 256 KB accepted
    assert.equal(tree.functionToFolderId.get(spanOkMid), 'Engine/Render');
    assert.equal(tree.vaLocalityByAddr.get(spanOkMid), 'va-locality-class');
    // 256 KB + 1 rejected
    assert.equal(tree.functionToFolderId.get(spanBadMid), 'Unclassified');
    assert.equal(tree.vaLocalityByAddr.has(spanBadMid), false);

    assert.equal(tree.stats.tier1Count, 8);
    assert.equal(tree.stats.tier3Count, 65);
    assert.equal(tree.stats.tier4Count, 66);
    assert.equal(tree.stats.vaLocalityCount, 65);
    assert.equal(tree.stats.vaLocalityClassCount, 65);
    assert.equal(tree.stats.vaLocalityNamespaceCount, 0);
    assertTreeInvariants(tree);
  });

  it('rejects mismatched namespaces, unbracketed leading/trailing functions, and preserves Tier 2/3 assignments', () => {
    const leading = 0x105000000n;
    const alphaL = 0x105000100n;
    const mismatchMid = 0x105000140n;
    const betaR = 0x105000180n;

    // Tight same-class sandwich containing a Tier-2 role fn, a Tier-3 callgraph helper fn, and an unassigned fn
    const gameL = 0x105010000n;
    const tier2RoleFn = 0x105010040n;
    const tier3HelperFn = 0x105010080n;
    const vaLocFn = 0x1050100c0n;
    const gameR = 0x105010100n;
    const trailing = 0x105010140n;

    const byFunction = new Map([
      [alphaL, { fnVa: alphaL, primaryOwner: 'Alpha::Service' }],
      [betaR, { fnVa: betaR, primaryOwner: 'Beta::Service' }],
      [gameL, { fnVa: gameL, primaryOwner: 'Game::Battle::Core' }],
      [gameR, { fnVa: gameR, primaryOwner: 'Game::Battle::Core' }],
    ]);

    const tree = buildVirtualFolderTree({
      cxxRtti: { byFunction },
      functions: [
        leading, alphaL, mismatchMid, betaR,
        gameL, tier2RoleFn, tier3HelperFn, vaLocFn, gameR, trailing,
      ],
      stringsByFunc: new Map([
        [tier2RoleFn, ['AES-256-GCM', 'SHA256 digest']],
      ]),
      callgraph: new Map([
        [gameL, [tier3HelperFn]],
      ]),
    });

    // Leading, trailing, and mismatched-namespace functions stay Unclassified
    assert.equal(tree.functionToFolderId.get(leading), 'Unclassified');
    assert.equal(tree.functionToFolderId.get(mismatchMid), 'Unclassified');
    assert.equal(tree.functionToFolderId.get(trailing), 'Unclassified');

    // Tier 2 and Tier 3 callgraph assignments are preserved (never overwritten by VA-locality)
    assert.equal(tree.functionToFolderId.get(tier2RoleFn), 'Roles/Crypto');
    assert.equal(tree.getFunctionSource(tier2RoleFn), 'api-role');
    assert.equal(tree.vaLocalityByAddr.has(tier2RoleFn), false);

    assert.equal(tree.functionToFolderId.get(tier3HelperFn), 'Game/Battle/Core/helpers');
    assert.equal(tree.getFunctionSource(tier3HelperFn), 'callgraph');
    assert.equal(tree.vaLocalityByAddr.has(tier3HelperFn), false);

    // Remaining unassigned function inside the tight sandwich is placed via VA-locality
    assert.equal(tree.functionToFolderId.get(vaLocFn), 'Game/Battle/Core');
    assert.equal(tree.vaLocalityByAddr.get(vaLocFn), 'va-locality-class');
    assert.equal(tree.getFunctionSource(vaLocFn), 'va-locality-class');

    // tier3Count = 1 (callgraph) + 1 (va-locality) = 2
    assert.equal(tree.stats.tier1Count, 4);
    assert.equal(tree.stats.tier2Count, 1);
    assert.equal(tree.stats.tier3Count, 2);
    assert.equal(tree.stats.tier4Count, 3);
    assert.equal(tree.stats.vaLocalityCount, 1);
    assert.equal(tree.stats.vaLocalityClassCount, 1);
    assert.equal(tree.stats.vaLocalityNamespaceCount, 0);
    assert.equal(tree.getFunctionSource(0xdeadbeefn), null);
    assertTreeInvariants(tree);
  });

  it('excludes namespace-scoped Shared buckets (<Ns>/Shared) from va-locality-class and walks up to parent namespace', () => {
    // Two functions in Game/System/Shared sandwiching an unassigned function -> Game/System (va-locality-ns)
    const shL = 0x106000000n;
    const shMid = 0x106000040n;
    const shR = 0x106000080n;
    // Game/System/Shared + Game/System/Coin sandwiching an unassigned function -> Game/System (va-locality-ns)
    const mixMid = 0x1060000c0n;
    const coinFn = 0x106000100n;

    const unifiedMetadata = {
      methodsByFn: new Map([
        [shL, { fnVa: shL, className: null, language: 'cpp', isShared: true, sharedOwners: ['Game::System::Coin', 'Game::System::Shop'] }],
        [shR, { fnVa: shR, className: null, language: 'cpp', isShared: true, sharedOwners: ['Game::System::Shop', 'Game::System::Bag'] }],
        [coinFn, { fnVa: coinFn, className: 'Game::System::Coin', language: 'cpp' }],
      ]),
    };

    const tree = buildVirtualFolderTree({
      unifiedMetadata,
      functions: new BigUint64Array([shL, shMid, shR, mixMid, coinFn]),
    });

    assert.equal(tree.functionToFolderId.get(shL), 'Game/System/Shared');
    assert.equal(tree.functionToFolderId.get(shR), 'Game/System/Shared');
    assert.equal(tree.functionToFolderId.get(shMid), 'Game/System');
    assert.equal(tree.vaLocalityByAddr.get(shMid), 'va-locality-ns');
    assert.equal(tree.getFunctionSource(shMid), 'va-locality-ns');

    assert.equal(tree.functionToFolderId.get(mixMid), 'Game/System');
    assert.equal(tree.vaLocalityByAddr.get(mixMid), 'va-locality-ns');
    assert.equal(tree.getFunctionSource(mixMid), 'va-locality-ns');

    assert.equal(tree.stats.tier1Count, 3);
    assert.equal(tree.stats.tier3Count, 2);
    assert.equal(tree.stats.tier4Count, 0);
    assert.equal(tree.stats.vaLocalityCount, 2);
    assert.equal(tree.stats.vaLocalityClassCount, 0);
    assert.equal(tree.stats.vaLocalityNamespaceCount, 2);
    assertTreeInvariants(tree);
  });

  it('merges missing Tier-1 VAs into sorted fastBigIntFunctions without losing sandwich anchors', () => {
    // Sorted unique BigUint64Array where anchorR and anchor2L are absent from o.functions
    const anchorL = 0x107000000n;
    const mid1 = 0x107000040n;
    const anchorR = 0x107000080n; // absent from o.functions

    const anchor2L = 0x107100000n; // absent from o.functions
    const mid2 = 0x107100040n;
    const anchor2R = 0x107100080n;

    const trailing = 0x107200000n;

    const unifiedMetadata = {
      methodsByFn: new Map([
        [anchorL, { fnVa: anchorL, className: 'Game::System::Coin', language: 'cpp' }],
        [anchorR, { fnVa: anchorR, className: 'Game::System::Coin', language: 'cpp' }],
        [anchor2L, { fnVa: anchor2L, className: 'Game::System::Shop', language: 'cpp' }],
        [anchor2R, { fnVa: anchor2R, className: 'Game::System::Shop', language: 'cpp' }],
      ]),
    };

    const tree = buildVirtualFolderTree({
      unifiedMetadata,
      functions: new BigUint64Array([anchorL, mid1, mid2, anchor2R, trailing]),
    });

    assert.equal(tree.functionToFolderId.get(anchorR), 'Game/System/Coin');
    assert.equal(tree.functionToFolderId.get(anchor2L), 'Game/System/Shop');
    assert.equal(tree.functionToFolderId.get(mid1), 'Game/System/Coin');
    assert.equal(tree.vaLocalityByAddr.get(mid1), 'va-locality-class');
    assert.equal(tree.functionToFolderId.get(mid2), 'Game/System/Shop');
    assert.equal(tree.vaLocalityByAddr.get(mid2), 'va-locality-class');
    assert.equal(tree.functionToFolderId.get(trailing), 'Unclassified');
    assert.equal(tree.vaLocalityByAddr.has(trailing), false);

    assert.equal(tree.stats.tier1Count, 4);
    assert.equal(tree.stats.tier3Count, 2);
    assert.equal(tree.stats.tier4Count, 1);
    assert.equal(tree.stats.vaLocalityCount, 2);
    assert.equal(tree.stats.vaLocalityClassCount, 2);
    assert.equal(tree.stats.vaLocalityNamespaceCount, 0);
    assertTreeInvariants(tree);
  });

  it('uses va-locality-ns when maxNodes truncation collapses class anchors onto a namespace folder', () => {
    const f1 = 0x108000000n;
    const mid = 0x108000040n;
    const f2 = 0x108000080n;

    const unifiedMetadata = {
      methodsByFn: new Map([
        [f1, { fnVa: f1, className: 'Game::System::Coin', language: 'cpp' }],
        [f2, { fnVa: f2, className: 'Game::System::Coin', language: 'cpp' }],
      ]),
    };

    // maxNodes = 3 allows only root, Game, and Game/System (kind: 'namespace'); Coin is truncated
    const tree = buildVirtualFolderTree({
      unifiedMetadata,
      functions: new BigUint64Array([f1, mid, f2]),
      maxNodes: 3,
    });

    assert.equal(tree.truncated, true);
    assert.equal(tree.completeness, 'partial');
    assert.equal(tree.nodes.size, 3);
    assert.equal(tree.nodes.get('Game/System').kind, 'namespace');
    assert.equal(tree.functionToFolderId.get(f1), 'Game/System');
    assert.equal(tree.functionToFolderId.get(f2), 'Game/System');
    assert.equal(tree.functionToFolderId.get(mid), 'Game/System');
    assert.equal(tree.vaLocalityByAddr.get(mid), 'va-locality-ns');
    assert.equal(tree.getFunctionSource(mid), 'va-locality-ns');

    assert.equal(tree.stats.tier1Count, 2);
    assert.equal(tree.stats.tier3Count, 1);
    assert.equal(tree.stats.tier4Count, 0);
    assert.equal(tree.stats.vaLocalityCount, 1);
    assert.equal(tree.stats.vaLocalityClassCount, 0);
    assert.equal(tree.stats.vaLocalityNamespaceCount, 1);
    assertTreeInvariants(tree);
  });

  it('merges missing Tier-1 anchors even when Tier-2 functions exist with BigUint64Array functions', () => {
    const anchorL = 0x109000000n;
    const mid1 = 0x109000040n;
    const anchorR = 0x109000080n; // absent from o.functions
    const tier2InFnList = 0x109000100n; // present in o.functions, assigned to Tier-2 role

    const unifiedMetadata = {
      methodsByFn: new Map([
        [anchorL, { fnVa: anchorL, className: 'Game::System::Coin', language: 'cpp' }],
        [anchorR, { fnVa: anchorR, className: 'Game::System::Coin', language: 'cpp' }],
      ]),
    };

    const tree = buildVirtualFolderTree({
      unifiedMetadata,
      functions: new BigUint64Array([anchorL, mid1, tier2InFnList]),
      stringsByFunc: new Map([
        [tier2InFnList, ['AES-256-GCM', 'SHA256 digest']],
      ]),
    });

    assert.equal(tree.functionToFolderId.get(tier2InFnList), 'Roles/Crypto');
    assert.equal(tree.functionToFolderId.get(anchorR), 'Game/System/Coin');
    assert.equal(tree.functionToFolderId.get(mid1), 'Game/System/Coin');
    assert.equal(tree.vaLocalityByAddr.get(mid1), 'va-locality-class');
    assert.equal(tree.getFunctionSource(mid1), 'va-locality-class');

    assert.equal(tree.stats.tier1Count, 2);
    assert.equal(tree.stats.tier2Count, 1);
    assert.equal(tree.stats.tier3Count, 1);
    assert.equal(tree.stats.tier4Count, 0);
    assert.equal(tree.stats.vaLocalityCount, 1);
    assert.equal(tree.stats.vaLocalityClassCount, 1);
    assert.equal(tree.stats.vaLocalityNamespaceCount, 0);
    assertTreeInvariants(tree);
  });

  it('does not inflate semantic-namer confidence for VA-locality-placed functions', () => {
    const anchorL = 0x10a000000n;
    const vaLocZero = 0x10a000040n; // zero direct evidence -> must stay low
    const vaLocWithString = 0x10a000080n; // direct evidence -> medium (not high)
    const anchorR = 0x10a0000c0n; // true Tier-1 anchor with the same evidence -> high

    const unifiedMetadata = {
      methodsByFn: new Map([
        [anchorL, { fnVa: anchorL, className: 'Game::System::Coin', language: 'cpp' }],
        [anchorR, { fnVa: anchorR, className: 'Game::System::Coin', language: 'cpp' }],
      ]),
    };
    const stringsByFunc = new Map([
      [vaLocWithString, ['save_coin_balance']],
      [anchorR, ['save_coin_balance']],
    ]);
    // The word alone only suggests saving (REG-NAME-CONFIDENCE). The call shows it.
    const apisByFunc = new Map([[vaLocWithString, ['_fwrite']], [anchorR, ['_fwrite']]]);
    const functions = new BigUint64Array([anchorL, vaLocZero, vaLocWithString, anchorR]);

    const virtualTree = buildVirtualFolderTree({
      unifiedMetadata,
      functions,
    });

    assert.equal(virtualTree.functionToFolderId.get(vaLocZero), 'Game/System/Coin');
    assert.equal(virtualTree.vaLocalityByAddr.get(vaLocZero), 'va-locality-class');
    assert.equal(virtualTree.vaLocalityByAddr.get(vaLocWithString), 'va-locality-class');

    const semantic = buildSemanticNames({
      unifiedMetadata,
      virtualTree,
      stringsByFunc,
      apisByFunc,
      functions,
    });

    const cardZero = semantic.byFunction.get(vaLocZero);
    assert.ok(cardZero, 'VA-locality zero-evidence function should have a semantic card');
    assert.equal(cardZero.naming.confidence, 'low');
    assert.equal(cardZero.naming.nameEn, null);
    assert.equal(cardZero.folderPath, 'Game/System/Coin');

    const cardWithStr = semantic.byFunction.get(vaLocWithString);
    assert.ok(cardWithStr, 'VA-locality function with string should have a semantic card');
    assert.equal(cardWithStr.naming.confidence, 'medium');

    const cardAnchorL = semantic.byFunction.get(anchorL);
    assert.equal(cardAnchorL.naming.confidence, 'medium');

    const cardAnchorR = semantic.byFunction.get(anchorR);
    assert.equal(cardAnchorR.naming.confidence, 'high');

    assert.equal(semantic.byFunction.size, virtualTree.functionToFolderId.size);
    assert.equal(semantic.stats.highCount, 1);
    assert.equal(semantic.stats.mediumCount, 2);
    assert.equal(semantic.stats.lowCount, 1);
  });
});
