// PR #9993 lane J2 row 268 (B4, js/controlflow.js): measurement of the still-open
// loop-walk accounting gap. walkSteps charges one step per popped node, while the
// predecessor scan of every popped node is uncharged; on a complete m-node loop the
// charged steps grow ~m^2 but predecessor visits grow ~m^3. The C++ loop engine
// (cpp/src/cfg/loop_engine.cpp) uses the same per-node accounting, so a JS-only fix
// would desynchronise the JS fallback from WASM. Usage: node <this> [root] [m]
import { pathToFileURL } from 'node:url';
const root = process.argv[2] && process.argv[2] !== '.' ? pathToFileURL(process.argv[2].replace(/\/$/, '') + '/') : new URL('../../', import.meta.url);
const { analyzeGraph } = await import(new URL('js/controlflow.js', root));
const m = Number(process.argv[3] ?? 400);
// node 0 -> 1 (header); nodes 1..m form a complete digraph (every node is a latch of header 1); node m -> m+1 exit
const n = m + 2;
const succ = Array.from({ length: n }, () => []);
succ[0].push(1);
for (let i = 1; i <= m; i++) for (let j = 1; j <= m; j++) if (i !== j) succ[i].push(j);
succ[m].push(m + 1);
let edges = 0; for (const s of succ) edges += s.length;
const t = process.hrtime.bigint();
const g = analyzeGraph(succ, 0, null, { budget: { maxEdges: Math.min(4194304, Math.max(262144, edges)) } });
const ms = Number(process.hrtime.bigint() - t) / 1e6;
console.log(JSON.stringify({ m, edges, ms: Math.round(ms), complete: g.loopAnalysis.complete, stop: g.loopAnalysis.stopReason, walkSteps: g.loopAnalysis.walkSteps, loops: g.loops.length, predecessorVisitsLowerBound: (m - 1) * (m - 1) * (m - 1) }));
