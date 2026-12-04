# WO-3 証拠グラフの引き渡し

対象は [#9951](https://github.com/rhgrive3/hex-ida/pull/9951) と [#9953](https://github.com/rhgrive3/hex-ida/pull/9953) です。main `64aa023` と更新前の `c0c2d426`、#9951 `80f29795`、#9953 `905a5643` で同じ5件が失敗しました。担当テストは #9951 で2件、#9953 で8件合格しました。候補昇格や予算の検証と、辺の保存・照会・投影の検証は対象が異なります。

## 最小再現

対象 checkout のルートで実行します。依存の追加インストールは不要です。完全なアサーション付きの版は [evidence-graph.test.mjs](evidence-graph.test.mjs) です。

```sh
node --input-type=module <<'JS'
import { ProgramIndex, mergeProgramScans } from './js/program.js';
import { runWasmStructuralAnalysis } from './js/analysis/wasm-suite.js';
import { initHexEngineWasmAsync } from './js/core/hex-engine-bridge.js';

const starts = [0x1000n, 0x2000n, 0x3000n, 0x4000n];
const [caller, tail, indirect, candidate] = starts;
const symbols = {
  funcs: BigUint64Array.from(starts), functionCount: starts.length,
  functionAt(address) {
    const start = starts.find(s => address >= s && address < s + 0x40n);
    return start == null ? null : { start, end: start + 0x40n };
  },
  nameAt() { return null; },
};
const region = { id: 'text', vmAddr: caller, size: 0x40n };
const empty = { regionId: 'cold', vmAddr: 0x5000n };
const scan = {
  regionId: region.id, vmAddr: caller,
  callFrom: BigUint64Array.of(caller + 4n), callTo: BigUint64Array.of(tail),
  callKind: Uint8Array.of(1),
  indirectResolvedCalls: [{ from: caller, to: indirect, site: caller + 8n, how: 'constant-target' }],
};
const view = rows => ({
  complete: rows.complete,
  edges: rows.map(e => [e.kind, e.site.toString(16), e.evidence?.how]),
});
for (const scans of [[scan], [empty, scan]]) {
  const g = new ProgramIndex(mergeProgramScans(scans), symbols, region);
  console.log('merge', scans.length, view(g.edgesOf(tail)), view(g.edgesOf(indirect)));
}
const g = new ProgramIndex({
  ...scan,
  refFrom: BigUint64Array.of(caller + 12n), refTo: BigUint64Array.of(candidate), refKind: Uint8Array.of(0),
}, symbols, region);
console.log('bidirectional', view(g.edgesOf(indirect)),
  view(g.edgesOf(caller, { direction: 'out', include: ['indirect-resolved'] })));
const short = mergeProgramScans([{ ...scan, callKind: new Uint8Array(0), indirectResolvedCalls: [] }]);
console.log('short kind column', view(new ProgramIndex(short, symbols, region).edgesOf(tail)));
await initHexEngineWasmAsync();
const { callgraph: cg } = runWasmStructuralAnalysis({ program: g, symbols });
console.log('wasm edges', Array.from(cg.edgeSrc, (src, i) =>
  [cg.nodes[src], cg.nodes[cg.edgeDst[i]]].map(address => address.toString(16))));
JS
```

## 期待値、実測値、修正対象

| 再現 | 期待 | 実測 | 根本原因と修正対象 |
|---|---|---|---|
| 合成1領域 | `tail@1004 / tail-branch`、`indirect-resolved@1008 / constant-target` | `direct@1004 / direct-call`、間接辺は空 | `mergeProgramScans` の単一領域経路と戻り値が `callKind`・`indirectResolvedCalls` を渡さない。 |
| 合成2領域 | 領域の並べ替え後も同じ種別と根拠 | 単一領域と同じ欠落 | `mergeProgramScans` の複数領域チャンク合成も、サイト・宛先だけをコピーする。関連列を一緒に並べ、上限適用時も対応を保つ。 |
| 双方向 | `1000 → 3000` を入口・出口が同じ証拠付きで返す | 入口は `indirect-resolved@1008`、出口は空で `complete: true` | `ProgramIndex.callersOf` は解決証拠を参照し、`calleesOf` は直接呼出列を走査する。両方向を一つの辺集合から投影する。 |
| 短い種別列 | proven 0件、`complete: false` | `direct` 1件、`complete: true` | `mergeProgramScans` は明示された列と call count の不一致を検出せず、`ProgramIndex._directEdgeKindAt` が欠落を `direct` にする。集約と照会の完全性に欠落を伝える。 |
| WASM 入力 | `1000→2000`、`1000→3000`。address-taken の `4000` は除外 | `1000→2000` のみ | `wasm-suite.js` の `extractCallGraphFromProgram` が高速経路で `callFrom/callTo` を直接読む。proven の数値列を生成してから WASM に渡す。 |

関連箇所は [合成](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/js/program.js#L281-L367)、[種類の既定](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/js/program.js#L550-L556)、[入口の間接辺](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/js/program.js#L648-L692)、[出口の列走査](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/js/program.js#L929-L1025)、[WASM の入力組み立て](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/js/analysis/wasm-suite.js#L684-L706) です。5ケースと未走査領域の対照が合格し、同じ候補上で担当の候補昇格・予算テストも通れば、この境界の受け入れ条件を満たします。
