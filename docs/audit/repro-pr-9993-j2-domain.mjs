// #9993 B7 ledger[322,329]. Run: node docs/audit/repro-pr-9993-j2-domain.mjs [checkout-root]
// A bounded differential, not an equivalence oracle. Rewrite acceptance also
// requires the production interval/order partition proof on the actual output.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const root = process.argv[2] ? pathToFileURL(process.argv[2] + '/') : new URL('../../', import.meta.url);
const { expr } = await import(new URL('js/decompiler/ast/nodes.js', root));
const { DEFAULT_RULES } = await import(new URL('js/decompiler/rewrite/rules.js', root));
const { evaluateExpression: ev, collectVariables, verifyRewrite, verifyWithFunctionSandbox } =
  await import(new URL('js/decompiler/verify/equivalence.js', root));
let failed = 0;
async function check(name, f) {
  try { console.log('ok', name, await f() ?? ''); }
  catch (e) { failed++; console.log('FAIL', name, String(e.message).slice(0, 180)); }
}
const v = (bits, min, max, signed = false) => expr.variable('x', bits, signed, null,
  {range:{bits, min:BigInt(min), max:BigInt(max), signed}});
const k = (n, bits) => expr.constant(BigInt(n), bits, false);
const find = name => DEFAULT_RULES.find(r => r.name === name);
const admit = (rule, n) => {
  const m = rule.match(n);
  if (!m || !rule.precondition(n, m)) return null;
  const out = rule.rewrite(n, m);
  return rule.proof(n, out, m) ? out : null;
};
const range = find('range-proven-compare');
await check('322 / RHS reduced before ordering', () => {
  const x = v(16, 1, 2);
  const cmp = (n, sign) => expr.compare('lt', x, k(n, 8), sign);
  assert.equal(admit(range, cmp(257, false))?.value, 0n);
  assert.equal(admit(range, cmp(255, false))?.value, 1n);
});
await check('322 / ambiguous extension, lost high bits and reads are not folded', () => {
  const x = v(16, 1, 2);
  const read = expr.load('r', 16, null, {range:x.range});
  assert.equal(admit(range, expr.compare('lt', x, k(255, 8), true)), null);
  assert.equal(admit(range, expr.compare('lt', x, k(65539, 32), false)), null);
  assert.equal(admit(range, expr.compare('lt', read, k(4, 8), false)), null);
});
await check('322 / exact interval evidence against independent endpoint values and inverted conclusions', () => {
  let n = 0;
  for (let l = 1; l <= 64; l++) for (const r of [1, 8, 16, 32, 64, 128]) {
    if (l === r) continue;
    const a = 1n << BigInt(l), b = 1n << BigInt(r);
    for (const sign of [false,true]) for (const op of ['eq','ne','lt','le','gt','ge']) {
      for (const [lo,hi,kind] of [[0n,0n,false], [a/2n,a-1n,false], [-a/2n,-1n,true]]) {
        const x = v(l,lo,hi,kind);
        for (const raw of [0n,1n,b+1n,b/2n-1n,b/2n,b-1n,-1n]) {
          const t = expr.compare(op,x,k(raw,r),sign);
          const m = range.match(t);
          if (!m || !range.precondition(t,m)) continue;
          const out = range.rewrite(t,m);
          assert.ok(range.proof(t,out,m));
          const bad = {...m,value:1-m.value};
          assert.ok(!range.proof(t,range.rewrite(t,bad),bad));
          const view = sign ? BigInt.asIntN : BigInt.asUintN;
          const word = BigInt.asUintN(r, raw);
          assert.equal(view(l,word),view(r,word));
          const y = view(r,word);
          for (const i of [lo,(lo+hi)/2n,hi]) {
            const z = view(l,i);
            const expected = BigInt({eq:z===y,ne:z!==y,lt:z<y,le:z<=y,gt:z>y,ge:z>=y}[op]);
            assert.equal(out.value, expected);
            assert.equal(ev(t,{x:i}), expected);
          }
          n++;
        }
      }
    }
  }
  assert.ok(n > 10000);
  return {folds:n,points:3*n,rejectedMutants:n};
});
await check('322 / compare swaps and min/max preserve the ordering width', () => {
  const x = expr.variable('x', 8), wide = k(1,16), inner = k(1,8), y = k(255,8);
  const swap = find('compare-constant-right'), sel = find('select-min-max');
  const lt = (a,b,s) => expr.compare('lt',a,b,s);
  assert.equal(admit(swap,lt(wide,x,true)),null);
  assert.equal(admit(swap,lt(inner,x,true)).op,'gt');
  assert.equal(admit(sel,expr.select(lt(wide,y,false),inner,y,8)),null);
  assert.equal(admit(sel,expr.select(lt(wide,x,true),inner,x,8)),null);
  assert.equal(admit(sel,expr.select(lt(x,k(1,4),false),x,inner,8)),null);
  assert.equal(admit(sel,expr.select(lt(x,wide,false),x,inner,8)).name,'min');
});
await check('329 / mixed comparison is left-width, not C promotion', () => {
  const x = expr.variable('x',8,true);
  const t = expr.compare('lt',x,k(128,16),true);
  assert.equal(ev(t,{x:0n}),0n);
  assert.equal(ev(expr.compare('lt',k(128,16),x,true),{x:255n}),1n);
});
await check('329 / malformed inputs, missing memory, typed loads', () => {
  const bad = {...k(1,8),bits:-1}, malformed = {kind:'intrinsic',name:'min',bits:8,args:{}};
  assert.equal(ev(bad),null);
  assert.equal(ev({kind:'var',name:'x',bits:8},{x:'not-an-integer'}),null);
  assert.equal(ev({...k(1,8),value:NaN}),null);
  assert.equal(ev(expr.unary('neg',bad,8)),null);
  assert.equal(ev(expr.binary('add',k(1,8),k(2,8),512)),null);
  assert.equal(ev(malformed),null);
  assert.equal(collectVariables(malformed).size,0);
  const load = {kind:'load',location:{key:'a'},bits:8};
  assert.equal(ev(load),null);
  assert.equal(ev(load,{}, {a:'0x101'}),1n);
  assert.equal(ev({...load,bits:null},{},{a:257n}),257n);
});
await check('329 / unequal or invalid result width is never a sample pass', () => {
  assert.equal(verifyRewrite(k(1,8),k(1,16)).reason,'result-width-mismatch');
  assert.equal(verifyRewrite(k(1,8),{...k(1,8),bits:0}).reason,'invalid-bits');
});
await check('329 / stride-blind x=1,y=0 counterexample', () => {
  const x = expr.variable('x',8), y = expr.variable('y',8);
  const eq = (x,n) => expr.compare('eq',x,k(n,8),false);
  const both = expr.binary('and',eq(x,1),eq(y,0),1,false);
  const r = verifyRewrite(both,k(0,1),{samples:[0n,1n,2n,3n],widths:[8]});
  assert.equal(r.equivalent,false);
  assert.deepEqual({...r.counterexample.env},{x:1n,y:0n});
});
const sandbox = async (a,b) => (await verifyWithFunctionSandbox({execute:id=>id},a,b,[{}])).equivalent;
await check('329 / differences not preserved by JSON serialization', async () => {
  for (const [a,b] of [[1n,'1n'],[new Map([[1,2]]),new Map([[1,3]])],[new Set([1]),new Set([2])],
      [new Uint8Array([1]),new Int8Array([1])],[new DataView(Uint8Array.of(1).buffer),new DataView(Uint8Array.of(2).buffer)],
      [NaN,null],[-0,0]]) assert.equal(await sandbox(a,b),false);
});
await check('329 / cycles terminate and equal DAGs do not require the same aliasing', async () => {
  const a = {v:1n}, b = {v:1n}; a.next = a; b.next = b;
  assert.equal(await sandbox(a,b),true);
  b.v = 2n;
  assert.equal(await sandbox(a,b),false);
  const p = {x:new Uint8Array([1])};
  assert.equal(await sandbox([p,p],[{x:new Uint8Array([1])},{x:new Uint8Array([1])}]),true);
});
if (failed) process.exitCode = 1;
