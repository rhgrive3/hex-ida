// Objective-C / Swift readability: are selectors and Swift names visible in pseudo-C?
// Usage: node m-apple.mjs <bin> <out.json> [samples]
import fs from 'node:fs';
import { openProduct } from '../validation/public-benchmark/product-host.mjs';
const [bin, outPath, nSamples = '4'] = process.argv.slice(2);
const SEL = /\b(hasPrefix|stringWithFormat|length|hash|alloc|init|make\d+|work\d+_\d+|setCount\d+|setLabel\d+|count\d+|label\d+|NSLog|speak|area|apply|summary|append|popLast|reduce)\b/;
const p = await openProduct(bin);
if (p.unsupported) { fs.writeFileSync(outPath, JSON.stringify({ binary: bin, state: 'UNSUPPORTED', reason: p.reason })); console.log('UNSUPPORTED', p.reason); process.exit(0); }
const s = await p.query.snapshot(); const fns = [];
for (let offset = 0; ;) { const pg = await p.query.functions(s, {}, { offset, limit: 1000 }); fns.push(...(pg.value ?? [])); if (pg.page?.next == null) break; offset = pg.page.next; }
const r = { binary: bin, functions: fns.length, objcNamed: 0, swiftDemangled: 0, swiftMangled: 0, withMsgSend: 0, msgSendRawOnly: 0, msgSendWithSelector: 0, complete: 0, partial: 0, crash: 0, samples: [] };
for (const f of fns) {
  const n = String(f.name ?? '');
  if (/^[-+]\[\S+ \S+\]$/.test(n)) r.objcNamed++;
  if (/^\$s|^_\$s/.test(n)) r.swiftMangled++; else if (/\.\w+\(|\w+\.\w+/.test(n) && !n.startsWith('_')) r.swiftDemangled++;
  let code = '';
  try { const d = await p.query.decompile(await p.query.snapshot(), f.address); code = d?.value?.pseudocode ?? ''; (d?.status?.completeness === 'complete') ? r.complete++ : r.partial++; } catch { r.crash++; continue; }
  const body = code.slice(code.lastIndexOf('\n' + (code.match(/^\S[^\n]*\([^\n]*\)\s*$/m)?.[0] ?? '')));
  if (/objc_msgSend|msgSend/.test(body) || /\[[A-Za-z_]\w* [a-zA-Z_]\w*[:\]]/.test(body)) {
    r.withMsgSend++;
    if (SEL.test(body)) r.msgSendWithSelector++; else r.msgSendRawOnly++;
    if (r.samples.length < Number(nSamples) && /^[-+]\[/.test(n)) r.samples.push({ name: n, code: body.slice(-2500) });
  }
}
await p.close();
fs.writeFileSync(outPath, JSON.stringify(r, null, 1));
console.log(JSON.stringify({ ...r, samples: r.samples.map((x) => x.name) }));
process.exit(0);
