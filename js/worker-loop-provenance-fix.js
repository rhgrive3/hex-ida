'use strict';

/*
 * #1900: ADR/ADRP provenance must not flow through a control-flow merge point
 * merely because the worker happens to scan instructions in address order.
 *
 * Forward branch entries are already learned by AddressProvenance.control()
 * before their first linear visit. Backward entries are different: their edge
 * is only decoded after the target has already been visited, so a one-pass
 * scanner needs a cheap control-flow prepass. The prepass records only GP
 * registers that may be redefined between a backward target and its edge;
 * unchanged address bases are deliberately preserved.
 */

// REG-WORKER-SCOPE (worker-fixes-hardening.test.mjs): never change the
// global provenance factory. Only internal calls can supply a scan window or
// prepass entries, through positional arguments outside the worker message.
const __scanProgramBeforeLoopProvenanceFix = scanProgram;
const __findXrefsBeforeLoopProvenanceFix = findXrefs;

scanProgram = async function scanProgramWithLoopProvenance(args, region = regions.get(args.regionId)) {
  if (!region) throw new Error('Unknown region.');
  const prepass = await __backwardLoopEntryKills(region, args.requestId, args.epoch);
  if (prepass.cancelled) return { cancelled:true, __transfer:[] };
  return __scanProgramBeforeLoopProvenanceFix(args, region, prepass.entries);
};

findXrefs = async function findXrefsLoopSafe(args, region = regions.get(args.regionId)) {
  if (!region) throw new Error('Unknown region.');
  const prepass = await __backwardLoopEntryKills(region, args.requestId, args.epoch);
  if (prepass.cancelled) return { results:[], cancelled:true, capped:false };
  return __findXrefsBeforeLoopProvenanceFix(args, region, prepass.entries);
};
