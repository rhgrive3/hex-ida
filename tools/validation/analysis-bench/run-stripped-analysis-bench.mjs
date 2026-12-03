import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openProduct } from '../public-benchmark/product-host.mjs';
import { buildElfCases, compileStaticElfPair, extractElfGroundTruth } from './elf-corpus.mjs';
import { buildLibcHexSigIndex, buildBuiltinHexSigIndex, runHexSigOnStrippedElf } from './libc-hexsig.mjs';
import { OBJC_CORPUS_CASES, buildStrippedObjcMacho } from './objc-macho-corpus.mjs';

function parseArgs(argv) {
  const args = {
    out: 'artifacts/stripped-analysis-bench',
    shard: null,
    merge: false,
    axes: new Set([1, 2, 3]),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) args.out = argv[++i];
    else if (a === '--shard' && argv[i + 1]) args.shard = argv[++i];
    else if (a === '--merge') args.merge = true;
    else if (a === '--axis' && argv[i + 1]) {
      args.axes = new Set(argv[++i].split(',').map((s) => Number(s.trim())).filter(Boolean));
    }
  }
  return args;
}

function parseShard(shardStr) {
  if (!shardStr) return null;
  const m = String(shardStr).match(/^(\d+)\/(\d+)$/);
  if (!m) throw new Error(`Invalid --shard format: ${shardStr} (expected k/N)`);
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (index < 0 || index >= total || total < 1) {
    throw new Error(`Invalid --shard range: ${shardStr}`);
  }
  return { index, total };
}

function attachInertUiStubs(app) {
  if (typeof app.updateChrome !== 'function') app.updateChrome = () => {};
  if (typeof app.persistAnalysisSession !== 'function') app.persistAnalysisSession = async () => {};
  if (typeof app.syncSymbolsStore !== 'function') app.syncSymbolsStore = () => {};
}

export function scoreFunctionBoundaries(detectedFuncs, detectedEnds, gtFunctions) {
  const gtSet = new Set(gtFunctions.map((f) => f.start));
  const gtEndByStart = new Map(gtFunctions.map((f) => [f.start, f.end]));
  const detSet = new Set();
  let exactEndMatches = 0;
  let populatedEnds = 0;

  for (let i = 0; i < detectedFuncs.length; i++) {
    const start = BigInt(detectedFuncs[i]);
    detSet.add(start);
    const end = detectedEnds[i] ? BigInt(detectedEnds[i]) : 0n;
    if (end > start) populatedEnds++;
    if (gtEndByStart.has(start) && end === gtEndByStart.get(start)) {
      exactEndMatches++;
    }
  }

  let tp = 0;
  let fp = 0;
  for (const s of detSet) {
    if (gtSet.has(s)) tp++;
    else fp++;
  }
  const fn = gtSet.size - tp;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = gtSet.size > 0 ? tp / gtSet.size : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  return {
    gtCount: gtSet.size,
    detectedCount: detSet.size,
    tp,
    fp,
    fn,
    precision,
    recall,
    f1,
    populatedEnds,
    exactEndMatches,
    exactEndRate: tp > 0 ? exactEndMatches / tp : 0,
  };
}

async function evaluateElfCase(caseDef, workDir, { libcIndex, builtinIndex, runAxis1, runAxis2 }) {
  const caseWork = path.join(workDir, caseDef.id);
  const { unstrippedPath, strippedPath } = await compileStaticElfPair(caseDef, caseWork);
  const gt = await extractElfGroundTruth(unstrippedPath);

  const product = await openProduct(strippedPath);
  try {
    if (product.unsupported) {
      return { id: caseDef.id, axis: 'elf', opt: caseDef.opt, error: product.reason };
    }
    attachInertUiStubs(product.app);

    const funcs = product.app.symbols.funcs ? Array.from(product.app.symbols.funcs) : [];
    const funcEnds = product.app.symbols.funcEnds ? Array.from(product.app.symbols.funcEnds) : [];

    const axis1 = runAxis1 ? scoreFunctionBoundaries(funcs, funcEnds, gt.functions) : null;

    let axis2LibcPack = null;
    let axis2Builtin = null;
    if (runAxis2) {
      axis2LibcPack = await runHexSigOnStrippedElf({
        product,
        hexSigIndex: libcIndex,
        gtFunctions: gt.functions,
        preferWasm: false,
      });
      axis2Builtin = await runHexSigOnStrippedElf({
        product,
        hexSigIndex: builtinIndex,
        gtFunctions: gt.functions,
        preferWasm: false,
      });
    }

    return {
      id: caseDef.id,
      axis: 'elf',
      progId: caseDef.progId,
      opt: caseDef.opt,
      setupMs: Math.round(product.profile?.totalSetupMs ?? 0),
      axis1,
      axis2: runAxis2 ? { libcPack: axis2LibcPack, builtin: axis2Builtin } : null,
    };
  } finally {
    await product.close();
    await rm(caseWork, { recursive: true, force: true });
  }
}

async function evaluateObjcCase(caseDef, workDir) {
  const caseWork = path.join(workDir, caseDef.id);
  const { binPath, gtMethods, gtClasses, gtClassRefs, gtStrings, gtStringXrefs } =
    await buildStrippedObjcMacho(caseDef, caseWork);

  const product = await openProduct(binPath);
  try {
    if (product.unsupported) {
      return { id: caseDef.id, axis: 'objc', error: product.reason };
    }
    attachInertUiStubs(product.app);

    await product.app.ensureObjc(product.sliceIndex);
    await product.app.ensureStrings();
    const program = await product.app.ensureProgram();

    // 1. ObjC method names (-[Cls0 make0], +[Cls0 shared0], categories)
    let methodsRecovered = 0;
    const missedMethods = [];
    for (const m of gtMethods) {
      const symName = product.app.symbols.nameAt(m.imp);
      if (symName === m.name) {
        methodsRecovered++;
      } else {
        missedMethods.push({ expected: m.name, got: symName || null, imp: `0x${m.imp.toString(16)}` });
      }
    }

    // 2. ObjC classes & classrefs
    let classesRecovered = 0;
    const classesMap = product.app.objcRuntime?.classes;
    for (const c of gtClasses) {
      const info = classesMap?.get(c.name);
      if (info && (info.addr == null || BigInt(info.addr) === c.addr)) {
        classesRecovered++;
      }
    }

    let classRefsRecovered = 0;
    for (const cr of gtClassRefs) {
      const clsFound = classesMap?.has(cr.className);
      const refs = program?.refSitesTo?.(cr.slotVa, 1n, 64) || [];
      if (clsFound && refs.length > 0) {
        classRefsRecovered++;
      }
    }

    // 3. Strings & string xrefs
    const recoveredStrings = Array.isArray(product.app.stringIndex) ? product.app.stringIndex : [];
    const strByAddr = new Map();
    for (const s of recoveredStrings) {
      strByAddr.set(BigInt(s.addr), s.text);
    }
    let stringsRecovered = 0;
    for (const gs of gtStrings) {
      if (strByAddr.get(gs.va) === gs.text) {
        stringsRecovered++;
      }
    }

    let stringXrefsRecovered = 0;
    for (const gx of gtStringXrefs) {
      const refs = program?.refSitesTo?.(gx.targetVa, 1n, 64) || [];
      if (refs.some((r) => BigInt(r.site) === gx.siteVa)) {
        stringXrefsRecovered++;
      }
    }

    return {
      id: caseDef.id,
      axis: 'objc',
      useRelativeMethods: caseDef.useRelativeMethods,
      withCategories: caseDef.withCategories,
      setupMs: Math.round(product.profile?.totalSetupMs ?? 0),
      methods: {
        gt: gtMethods.length,
        recovered: methodsRecovered,
        rate: gtMethods.length > 0 ? methodsRecovered / gtMethods.length : 0,
        missed: missedMethods.slice(0, 5),
      },
      classes: {
        gt: gtClasses.length,
        recovered: classesRecovered,
        rate: gtClasses.length > 0 ? classesRecovered / gtClasses.length : 0,
      },
      classRefs: {
        gt: gtClassRefs.length,
        recovered: classRefsRecovered,
        rate: gtClassRefs.length > 0 ? classRefsRecovered / gtClassRefs.length : 0,
      },
      strings: {
        gt: gtStrings.length,
        recovered: stringsRecovered,
        rate: gtStrings.length > 0 ? stringsRecovered / gtStrings.length : 0,
      },
      stringXrefs: {
        gt: gtStringXrefs.length,
        recovered: stringXrefsRecovered,
        rate: gtStringXrefs.length > 0 ? stringXrefsRecovered / gtStringXrefs.length : 0,
      },
    };
  } finally {
    await product.close();
    await rm(caseWork, { recursive: true, force: true });
  }
}

export function summarizeReceipts(receipts) {
  const elfReceipts = receipts.filter((r) => r.axis === 'elf' && !r.error);
  const objcReceipts = receipts.filter((r) => r.axis === 'objc' && !r.error);

  const aggAxis1 = { cases: 0, gtCount: 0, detectedCount: 0, tp: 0, fp: 0, fn: 0, populatedEnds: 0, exactEndMatches: 0 };
  const aggAxis2Libc = { cases: 0, tp: 0, fp: 0, fn: 0, discoveredGtCount: 0, totalGtCount: 0 };
  const aggAxis2Builtin = { cases: 0, tp: 0, fp: 0, fn: 0, discoveredGtCount: 0, totalGtCount: 0 };

  for (const r of elfReceipts) {
    if (r.axis1) {
      aggAxis1.cases++;
      aggAxis1.gtCount += r.axis1.gtCount;
      aggAxis1.detectedCount += r.axis1.detectedCount;
      aggAxis1.tp += r.axis1.tp;
      aggAxis1.fp += r.axis1.fp;
      aggAxis1.fn += r.axis1.fn;
      aggAxis1.populatedEnds += r.axis1.populatedEnds;
      aggAxis1.exactEndMatches += r.axis1.exactEndMatches;
    }
    if (r.axis2?.libcPack) {
      const lp = r.axis2.libcPack;
      aggAxis2Libc.cases++;
      aggAxis2Libc.tp += lp.tp;
      aggAxis2Libc.fp += lp.fp;
      aggAxis2Libc.fn += lp.fn;
      aggAxis2Libc.discoveredGtCount += lp.discoveredGtCount;
      aggAxis2Libc.totalGtCount += lp.totalGtCount;
    }
    if (r.axis2?.builtin) {
      const bp = r.axis2.builtin;
      aggAxis2Builtin.cases++;
      aggAxis2Builtin.tp += bp.tp;
      aggAxis2Builtin.fp += bp.fp;
      aggAxis2Builtin.fn += bp.fn;
      aggAxis2Builtin.discoveredGtCount += bp.discoveredGtCount;
      aggAxis2Builtin.totalGtCount += bp.totalGtCount;
    }
  }

  const prf = (tp, fp, denom) => {
    const p = tp + fp > 0 ? tp / (tp + fp) : 0;
    const rec = denom > 0 ? tp / denom : 0;
    const f1 = p + rec > 0 ? (2 * p * rec) / (p + rec) : 0;
    return { precision: p, recall: rec, f1 };
  };

  const aggObjc = {
    cases: objcReceipts.length,
    methods: { gt: 0, recovered: 0 },
    classes: { gt: 0, recovered: 0 },
    classRefs: { gt: 0, recovered: 0 },
    strings: { gt: 0, recovered: 0 },
    stringXrefs: { gt: 0, recovered: 0 },
  };
  for (const r of objcReceipts) {
    for (const k of ['methods', 'classes', 'classRefs', 'strings', 'stringXrefs']) {
      aggObjc[k].gt += r[k].gt;
      aggObjc[k].recovered += r[k].recovered;
    }
  }
  for (const k of ['methods', 'classes', 'classRefs', 'strings', 'stringXrefs']) {
    aggObjc[k].rate = aggObjc[k].gt > 0 ? aggObjc[k].recovered / aggObjc[k].gt : 0;
  }

  return {
    generatedAt: new Date().toISOString(),
    totalReceipts: receipts.length,
    errors: receipts.filter((r) => r.error),
    axis1_stripped_static_glibc_boundaries: {
      ...aggAxis1,
      ...prf(aggAxis1.tp, aggAxis1.fp, aggAxis1.gtCount),
      exactEndRate: aggAxis1.tp > 0 ? aggAxis1.exactEndMatches / aggAxis1.tp : 0,
    },
    axis2_stripped_libc_hexsig: {
      libcArchivePack: {
        ...aggAxis2Libc,
        ...prf(aggAxis2Libc.tp, aggAxis2Libc.fp, aggAxis2Libc.discoveredGtCount),
        recallOverTotalGt: aggAxis2Libc.totalGtCount > 0 ? aggAxis2Libc.tp / aggAxis2Libc.totalGtCount : 0,
      },
      builtinDb: {
        ...aggAxis2Builtin,
        ...prf(aggAxis2Builtin.tp, aggAxis2Builtin.fp, aggAxis2Builtin.discoveredGtCount),
        recallOverTotalGt: aggAxis2Builtin.totalGtCount > 0 ? aggAxis2Builtin.tp / aggAxis2Builtin.totalGtCount : 0,
      },
    },
    axis3_stripped_macho_objc_strings: aggObjc,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(args.out);
  const casesDir = path.join(outDir, 'cases');
  const workDir = path.join(outDir, 'work');
  await mkdir(casesDir, { recursive: true });

  if (args.merge) {
    const files = (await readdir(casesDir)).filter((f) => f.endsWith('.json')).sort();
    if (files.length === 0) {
      throw new Error(`No case receipt JSON files found in ${casesDir}`);
    }
    const receipts = [];
    for (const f of files) {
      receipts.push(JSON.parse(await readFile(path.join(casesDir, f), 'utf8')));
    }
    const summary = summarizeReceipts(receipts);
    await writeFile(path.join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const runAxis1 = args.axes.has(1);
  const runAxis2 = args.axes.has(2);
  const runAxis3 = args.axes.has(3);

  const allCases = [];
  if (runAxis1 || runAxis2) {
    allCases.push(...buildElfCases());
  }
  if (runAxis3) {
    for (const c of OBJC_CORPUS_CASES) {
      allCases.push({ ...c, axis: 'objc' });
    }
  }

  const shard = parseShard(args.shard);
  const selected = shard
    ? allCases.filter((_, idx) => idx % shard.total === shard.index)
    : allCases;

  let libcIndex = null;
  let builtinIndex = null;
  if (runAxis2 && selected.some((c) => c.axis === 'elf')) {
    const built = await buildLibcHexSigIndex(workDir);
    libcIndex = built.index;
    builtinIndex = buildBuiltinHexSigIndex();
    console.log(`[hexsig] built libc.a/libm.a index: ${built.entryCount} entries`);
  }

  const receipts = [];
  try {
    for (const c of selected) {
      const rec = c.axis === 'elf'
        ? await evaluateElfCase(c, workDir, { libcIndex, builtinIndex, runAxis1, runAxis2 })
        : await evaluateObjcCase(c, workDir);
      receipts.push(rec);
      await writeFile(path.join(casesDir, `${c.id}.json`), `${JSON.stringify(rec, null, 2)}\n`, 'utf8');
      const statusText = rec.error
        ? `ERROR=${rec.error}`
        : rec.axis === 'elf'
          ? `F1=${((rec.axis1?.f1 ?? 0) * 100).toFixed(2)}% libcRec=${((rec.axis2?.libcPack?.recallDiscovered ?? 0) * 100).toFixed(2)}%`
          : `methods=${rec.methods.recovered}/${rec.methods.gt} refs=${rec.classRefs.recovered}/${rec.classRefs.gt} strs=${rec.strings.recovered}/${rec.strings.gt} xrefs=${rec.stringXrefs.recovered}/${rec.stringXrefs.gt}`;
      console.log(`[bench] ${c.id}: ${statusText}`);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  if (!shard) {
    const summary = summarizeReceipts(receipts);
    await writeFile(path.join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(summary, null, 2));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
