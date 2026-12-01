import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { analysisFromBinaryImage } from '../js/platform/analysis-result.js';
import { SymbolIndex } from '../js/symbols.js';
import { rewritePointers } from '../js/decompiler/ida-pointers.js';
import { idaStyleLines } from '../js/decompiler/ida-style.js';
import { openProduct } from '../tools/validation/public-benchmark/product-host.mjs';

function linesToRecs(lines) {
  return lines.map((line, i) => {
    const m = /^(\s*)(.*?)(\s*\/\/.*)?$/.exec(line);
    const indent = Math.floor(m[1].length / 4);
    const code = m[2].trim();
    const cmt = m[3] ? m[3].trim() : '';
    return {
      src: i,
      indent,
      code,
      lits: [],
      cmt,
      blank: code === '',
      kind: 'stmt',
      removed: false,
    };
  });
}

function recsToText(recs) {
  return recs
    .filter((r) => !r.removed)
    .map((r) => (r.blank ? '' : '    '.repeat(r.indent) + r.code + (r.cmt ? ' ' + r.cmt : '')))
    .join('\n');
}

test('1. analysisFromBinaryImage has zero DWARF struct overhead when no .debug_info section exists', () => {
  const result = analysisFromBinaryImage({
    format: 'elf',
    endian: 'little',
    sections: [{ name: '.text', bytes: new Uint8Array([0xc0, 0x03, 0x5f, 0xd6]) }],
    symbols: [{ name: 'foo', address: 0x1000n, defined: true }],
    functions: [{ address: 0x1000n, source: 'symbol-table', exactFunctionStart: true }],
  });
  assert.deepEqual(result.dwarfTypes, {});
  assert.deepEqual(result.functionDwarfTypes, {});
  const syms = new SymbolIndex(result);
  assert.equal(syms.dwarfTypes.size, 0);
  assert.equal(syms.allDwarfTypes(), null);
  assert.equal(syms.dwarfTypeByName('Point3D'), null);
  assert.equal(syms.functionDwarfTypesAt(0x1000n), null);
});

test('2. SymbolIndex stores and resolves dwarfTypes and functionDwarfTypes', () => {
  const pointDef = {
    name: 'Point3D',
    kind: 'struct',
    byteSize: 12,
    fields: [
      { name: 'x', offset: 0, size: 4, type: 'int32_t' },
      { name: 'y', offset: 4, size: 4, type: 'int32_t' },
      { name: 'z', offset: 8, size: 4, type: 'int32_t' },
    ],
  };
  const syms = new SymbolIndex({
    addrs: new BigUint64Array([0x2000n]),
    kinds: new Uint8Array([0]),
    flags: new Uint8Array([1]),
    names: ['sum_point'],
    funcs: new BigUint64Array([0x2000n]),
    dwarfTypes: { Point3D: pointDef },
    functionDwarfTypes: {
      '8192': {
        params: { p: { structName: 'Point3D', type: 'struct Point3D *', isPointer: true, isConst: false, paramIndex: 0 } },
        locals: {},
      },
    },
  });

  assert.deepEqual(syms.dwarfTypeByName('Point3D'), pointDef);
  assert.deepEqual(syms.dwarfTypeByName('struct Point3D'), pointDef);
  assert.deepEqual(syms.dwarfTypeByName('const struct Point3D'), pointDef);
  assert.deepEqual(syms.allDwarfTypes(), { Point3D: pointDef });
  assert.equal(syms.functionDwarfTypesAt(0x2000n)?.params?.p?.structName, 'Point3D');
  assert.equal(syms.functionDwarfTypesAt('0x2000')?.params?.p?.structName, 'Point3D');
});

test('3. rewritePointers rewrites direct, nested, array-of-structs, and self-referential DWARF struct accesses', () => {
  const dwarfTypes = {
    Point3D: {
      name: 'Point3D',
      kind: 'struct',
      byteSize: 12,
      fields: [
        { name: 'x', offset: 0, size: 4, type: 'int32_t' },
        { name: 'y', offset: 4, size: 4, type: 'int32_t' },
        { name: 'z', offset: 8, size: 4, type: 'int32_t' },
      ],
    },
    Size: {
      name: 'Size',
      kind: 'struct',
      byteSize: 8,
      fields: [
        { name: 'width', offset: 0, size: 4, type: 'int32_t' },
        { name: 'height', offset: 4, size: 4, type: 'int32_t' },
      ],
    },
    Rect: {
      name: 'Rect',
      kind: 'struct',
      byteSize: 20,
      fields: [
        { name: 'position', offset: 0, size: 12, type: 'struct Point3D', isStruct: true, structName: 'Point3D' },
        { name: 'size', offset: 12, size: 8, type: 'struct Size', isStruct: true, structName: 'Size' },
      ],
    },
    Edge: {
      name: 'Edge',
      kind: 'struct',
      byteSize: 16,
      fields: [
        { name: 'dest', offset: 0, size: 4, type: 'int32_t' },
        { name: 'next', offset: 8, size: 8, type: 'struct Edge *', isPointer: true, pointeeStruct: 'Edge' },
      ],
    },
    Graph: {
      name: 'Graph',
      kind: 'struct',
      byteSize: 88,
      fields: [
        { name: 'adjList', offset: 0, size: 80, type: 'struct Edge *[10]', isArray: true, arrayLen: 10, elemType: 'struct Edge *', elemSize: 8, elemIsPointer: true, elemPointeeStruct: 'Edge' },
        { name: 'numVertices', offset: 80, size: 4, type: 'int32_t' },
      ],
    },
  };

  // (a) Nested struct + byte-pointer cast offset in reexecutable mode
  const rectLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __UINT8_TYPE__ uint8_t;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'int rect_area(void * r)',
    '{',
    '    return *(uint32_t *)((const uint8_t *)(uint64)(uintptr_t)r + 12) * *(uint32_t *)((uintptr_t)r + 16) + *(uint32_t *)(uintptr_t)r;',
    '}',
  ];
  const rectOut = recsToText(rewritePointers(linesToRecs(rectLines), {
    dwarfTypes,
    functionDwarfTypes: { params: { r: { structName: 'Rect', paramIndex: 0 } }, locals: {} },
    reexecutable: true,
  }));
  assert.match(rectOut, /struct Point3D \{/);
  assert.match(rectOut, /struct Size \{/);
  assert.match(rectOut, /struct Rect \{/);
  assert.match(rectOut, /int rect_area\(struct Rect \*r\)/);
  assert.match(rectOut, /r->size\.width \* r->size\.height \+ r->position\.x/);
  const tmpRect = '/tmp/test_dwarf_rect_area.c';
  fs.writeFileSync(tmpRect, rectOut);
  execFileSync('cc', ['-fsyntax-only', '-Wno-everything', tmpRect], { stdio: 'pipe' });

  // (b) Array-of-structs indexing + alias chain
  const ptsLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'int sum_pts(void * pts, int n)',
    '{',
    '    uint64 v5 = (uint64)(uintptr_t)pts;',
    '    uint64 v4 = v5;',
    '    int i = 0;',
    '    int acc = 0;',
    '    while ( i < n )',
    '    {',
    '        acc += *(uint32_t *)(v4 + 12ULL * i) + *(uint32_t *)(v4 + 12ULL * i + 4) + *(uint32_t *)(v4 + 12ULL * i + 8);',
    '        ++i;',
    '    }',
    '    return acc;',
    '}',
  ];
  const ptsOut = recsToText(rewritePointers(linesToRecs(ptsLines), {
    dwarfTypes,
    functionDwarfTypes: { params: { pts: { structName: 'Point3D', paramIndex: 0 } }, locals: {} },
    reexecutable: true,
  }));
  assert.match(ptsOut, /v4\[i\]\.x \+ v4\[i\]\.y \+ v4\[i\]\.z/);
  const tmpPts = '/tmp/test_dwarf_sum_pts.c';
  fs.writeFileSync(tmpPts, ptsOut);
  execFileSync('cc', ['-fsyntax-only', '-Wno-everything', tmpPts], { stdio: 'pipe' });

  // (c) Graph array-field indexing + self-referential Edge* propagation
  const graphLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'int walk_graph(void * g)',
    '{',
    '    uint64 v1;',
    '    int v2 = 0;',
    '    uint32_t v3 = 0;',
    '    uint64 v4 = (uint64)(uintptr_t)g;',
    '    while ( v2 < (int)*(uint32_t *)(v4 + 80) )',
    '    {',
    '        v1 = *(uint64 *)(v4 + 8LL * v2);',
    '        while ( v1 != 0 )',
    '        {',
    '            v3 += *(uint32_t *)(uintptr_t)v1;',
    '            v1 = *(uint64 *)(v1 + 8);',
    '        }',
    '        ++v2;',
    '    }',
    '    return v3;',
    '}',
  ];
  const graphOut = recsToText(rewritePointers(linesToRecs(graphLines), {
    dwarfTypes,
    functionDwarfTypes: { params: { g: { structName: 'Graph', paramIndex: 0 } }, locals: {} },
    reexecutable: true,
  }));
  assert.match(graphOut, /struct Edge \*v1;/);
  assert.match(graphOut, /v4->numVertices/);
  assert.match(graphOut, /v1 = v4->adjList\[v2\];/);
  assert.match(graphOut, /v3 \+= v1->dest;/);
  assert.match(graphOut, /v1 = v1->next;/);
  const tmpGraph = '/tmp/test_dwarf_walk_graph.c';
  fs.writeFileSync(tmpGraph, graphOut);
  execFileSync('cc', ['-fsyntax-only', '-Wno-everything', tmpGraph], { stdio: 'pipe' });
});

test('4. End-to-end DWARF struct extraction and Clean View rewriting on codefuse-arm64 -g binaries', async () => {
  const bin4O2 = 'benchmarks/public/codefuse-arm64/inputs/803965cc025c3d8c70aceaa522da565cfe1dda7ba59a647f52a7f862dc2b8cf2.bin';
  if (!fs.existsSync(bin4O2)) return;

  const product = await openProduct(bin4O2);
  try {
    const syms = product.app.symbols;
    assert.ok(syms.dwarfTypeByName('SmallStruct'), 'SmallStruct must be extracted from DWARF');
    const snapshot = await product.query.snapshot();
    let fnAddr = null;
    for (const [addr, info] of syms.functionDwarfTypes.entries()) {
      if (syms.nameAt(BigInt(addr)) === 'func_struct_byptr') {
        fnAddr = BigInt(addr);
        assert.equal(info.params.p.structName, 'SmallStruct');
      }
    }
    assert.ok(fnAddr != null, 'func_struct_byptr must have functionDwarfTypes');
    const resp = await product.query.decompile(snapshot, fnAddr);
    const pseudo = resp?.value?.pseudocode || '';
    assert.ok(pseudo.length > 0);
    const clean = idaStyleLines(pseudo.split('\n'), {
      dwarfTypes: syms.allDwarfTypes(),
      functionDwarfTypes: syms.functionDwarfTypesAt(fnAddr),
      functionPrototype: syms.functionPrototypeAt(fnAddr),
    });
    const cleanText = clean.lines.join('\n');
    assert.match(cleanText, /struct SmallStruct \*p/);
    assert.match(cleanText, /->x/);
    assert.match(cleanText, /->y/);
    assert.doesNotMatch(cleanText, /\*\([^)]+\*\)\s*\([^)]*[+-]/);
  } finally {
    await product.close();
  }
});
