// @ts-check
/**
 * WO-4 Stage B (L7): Resumable, WorkBudget-driven structural analysis.
 *
 * Splits whole-binary structural analysis into deterministic stages whose
 * intermediate state serializes cleanly via `toJSON()` / `fromJSON()`.
 * Running all-at-once vs. resuming across arbitrary WorkBudget slices yields
 * byte-identical JSON output.
 */
import { WorkBudget, UNLIMITED } from '../platform/work-budget.js';

export const STRUCTURAL_ANALYSIS_STAGES = Object.freeze([
  'functions',
  'calls',
  'objc_swift',
  'class_hierarchy',
  'notable',
  'findings',
  'goals',
]);

const STAGE_REPORT_KEY = Object.freeze({
  functions: 'functions',
  calls: 'callEdges',
  objc_swift: 'objcSwift',
  class_hierarchy: 'classHierarchy',
  notable: 'notable',
  findings: 'findings',
  goals: 'goals',
});

const REPORT_ARRAY_KEYS = Object.freeze(Object.values(STAGE_REPORT_KEY));

function canonicalSortByKey(list, keyFn) {
  return list.slice().sort((a, b) => {
    const ka = String(keyFn(a));
    const kb = String(keyFn(b));
    return ka < kb ? -1 : (ka > kb ? 1 : 0);
  });
}

function itemsForStageFromInput(inp, stage) {
  switch (stage) {
    case 'functions':
      return canonicalSortByKey(Array.isArray(inp.functions) ? inp.functions : [], (f) => f.addr ?? f.id ?? f.name ?? '');
    case 'calls':
      return canonicalSortByKey(Array.isArray(inp.calls) ? inp.calls : [], (e) => `${e.from ?? ''}->${e.to ?? ''}`);
    case 'objc_swift':
      return canonicalSortByKey(Array.isArray(inp.objcSwift) ? inp.objcSwift : [], (m) => m.name ?? m.selector ?? '');
    case 'class_hierarchy':
      return canonicalSortByKey(Array.isArray(inp.classes) ? inp.classes : [], (c) => c.name ?? '');
    case 'notable':
      return canonicalSortByKey(Array.isArray(inp.notable) ? inp.notable : [], (n) => n.addr ?? n.name ?? '');
    case 'findings':
      return canonicalSortByKey(Array.isArray(inp.findings) ? inp.findings : [], (f) => `${f.id ?? ''}:${f.text ?? ''}`);
    case 'goals':
      return canonicalSortByKey(Array.isArray(inp.goals) ? inp.goals : [], (g) => g.id ?? '');
    default:
      return [];
  }
}

function fnv1aHex(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (code + i) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function computeInputSignature(inp) {
  const counts = {};
  const canonical = {};
  for (const stage of STRUCTURAL_ANALYSIS_STAGES) {
    const items = itemsForStageFromInput(inp, stage);
    counts[stage] = items.length;
    canonical[stage] = items;
  }
  const digest = fnv1aHex(JSON.stringify(canonical));
  return { counts, digest };
}

function validateCheckpoint(checkpoint, inputSignature) {
  if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
    throw new TypeError('Invalid ResumableStructuralAnalysis checkpoint: expected a non-null object');
  }
  if (checkpoint.schemaVersion !== 1) {
    throw new RangeError(
      `Invalid checkpoint schemaVersion: expected 1, got ${String(checkpoint.schemaVersion)}`,
    );
  }
  if (
    !Number.isInteger(checkpoint.stageIndex)
    || checkpoint.stageIndex < 0
    || checkpoint.stageIndex > STRUCTURAL_ANALYSIS_STAGES.length
  ) {
    throw new RangeError(
      `Invalid checkpoint stageIndex: expected integer in [0, ${STRUCTURAL_ANALYSIS_STAGES.length}], got ${String(checkpoint.stageIndex)}`,
    );
  }
  if (!Number.isInteger(checkpoint.itemIndex) || checkpoint.itemIndex < 0) {
    throw new RangeError(
      `Invalid checkpoint itemIndex: expected non-negative integer, got ${String(checkpoint.itemIndex)}`,
    );
  }
  if (!checkpoint.report || typeof checkpoint.report !== 'object' || Array.isArray(checkpoint.report)) {
    throw new TypeError('Invalid checkpoint report: expected an object');
  }
  for (const key of REPORT_ARRAY_KEYS) {
    if (!Array.isArray(checkpoint.report[key])) {
      throw new TypeError(`Invalid checkpoint report: missing or non-array "${key}"`);
    }
  }
  if (checkpoint.reasons !== undefined && !Array.isArray(checkpoint.reasons)) {
    throw new TypeError('Invalid checkpoint reasons: expected an array');
  }

  // Verify input digest & per-stage count consistency
  if (typeof checkpoint.inputDigest !== 'string' || !checkpoint.inputDigest) {
    throw new Error('Invalid checkpoint: missing inputDigest');
  }
  if (checkpoint.inputDigest !== inputSignature.digest) {
    throw new Error(
      `Checkpoint inputDigest mismatch: expected ${inputSignature.digest}, got ${checkpoint.inputDigest}`,
    );
  }
  if (!checkpoint.inputCounts || typeof checkpoint.inputCounts !== 'object' || Array.isArray(checkpoint.inputCounts)) {
    throw new Error('Invalid checkpoint: missing inputCounts');
  }
  for (const stage of STRUCTURAL_ANALYSIS_STAGES) {
    const expectedCount = inputSignature.counts[stage];
    const actualCount = checkpoint.inputCounts[stage];
    if (actualCount !== expectedCount) {
      throw new Error(
        `Checkpoint inputCounts mismatch for stage "${stage}": expected ${expectedCount}, got ${String(actualCount)}`,
      );
    }
  }

  // Verify stage/item cursor bounds and report array length alignment
  if (checkpoint.stageIndex === STRUCTURAL_ANALYSIS_STAGES.length) {
    if (checkpoint.itemIndex !== 0) {
      throw new RangeError(
        `Invalid checkpoint itemIndex for completed analysis: expected 0, got ${checkpoint.itemIndex}`,
      );
    }
  } else {
    const currentStage = STRUCTURAL_ANALYSIS_STAGES[checkpoint.stageIndex];
    const maxItems = inputSignature.counts[currentStage];
    if (checkpoint.itemIndex > maxItems) {
      throw new RangeError(
        `Invalid checkpoint itemIndex for stage "${currentStage}": ${checkpoint.itemIndex} exceeds input count ${maxItems}`,
      );
    }
  }

  for (let s = 0; s < STRUCTURAL_ANALYSIS_STAGES.length; s++) {
    const stage = STRUCTURAL_ANALYSIS_STAGES[s];
    const reportKey = STAGE_REPORT_KEY[stage];
    const expectedLen = s < checkpoint.stageIndex
      ? inputSignature.counts[stage]
      : (s === checkpoint.stageIndex ? checkpoint.itemIndex : 0);
    if (checkpoint.report[reportKey].length !== expectedLen) {
      throw new Error(
        `Checkpoint report.${reportKey} length mismatch: expected ${expectedLen}, got ${checkpoint.report[reportKey].length}`,
      );
    }
  }
}

export class ResumableStructuralAnalysis {
  constructor(input = {}, checkpoint = null) {
    this._input = input || {};
    this._inputSignature = computeInputSignature(this._input);
    if (checkpoint !== null && checkpoint !== undefined) {
      validateCheckpoint(checkpoint, this._inputSignature);
      this._stageIndex = checkpoint.stageIndex;
      this._itemIndex = checkpoint.itemIndex;
      this._report = structuredClone(checkpoint.report);
      this._reasons = Array.isArray(checkpoint.reasons) ? structuredClone(checkpoint.reasons) : [];
    } else {
      this._stageIndex = 0;
      this._itemIndex = 0;
      this._report = ResumableStructuralAnalysis._emptyReport();
      this._reasons = [];
    }
  }

  static _emptyReport() {
    return {
      functions: [],
      callEdges: [],
      objcSwift: [],
      classHierarchy: [],
      notable: [],
      findings: [],
      goals: [],
    };
  }

  static fromJSON(checkpoint, input = {}) {
    if (checkpoint === null || checkpoint === undefined) {
      throw new TypeError('Invalid ResumableStructuralAnalysis checkpoint: expected a non-null object');
    }
    return new ResumableStructuralAnalysis(input, checkpoint);
  }

  get complete() {
    return this._stageIndex >= STRUCTURAL_ANALYSIS_STAGES.length;
  }

  get currentStage() {
    return this.complete ? null : STRUCTURAL_ANALYSIS_STAGES[this._stageIndex];
  }

  toJSON() {
    return {
      schemaVersion: 1,
      stageIndex: this._stageIndex,
      itemIndex: this._itemIndex,
      complete: this.complete,
      inputDigest: this._inputSignature.digest,
      inputCounts: { ...this._inputSignature.counts },
      report: structuredClone(this._report),
      reasons: structuredClone(this._reasons),
    };
  }

  _itemsForStage(stage) {
    return itemsForStageFromInput(this._input, stage);
  }

  _processItem(stage, item) {
    switch (stage) {
      case 'functions':
        this._report.functions.push({
          addr: String(item.addr ?? ''),
          name: String(item.name ?? ''),
          size: Number(item.size ?? 0),
        });
        break;
      case 'calls':
        this._report.callEdges.push({
          from: String(item.from ?? ''),
          to: String(item.to ?? ''),
          kind: String(item.kind ?? 'direct'),
        });
        break;
      case 'objc_swift':
        this._report.objcSwift.push({
          lang: String(item.lang ?? 'objc'),
          name: String(item.name ?? item.selector ?? ''),
          owner: item.owner != null ? String(item.owner) : null,
        });
        break;
      case 'class_hierarchy':
        this._report.classHierarchy.push({
          name: String(item.name ?? ''),
          parent: item.parent != null ? String(item.parent) : null,
          methodCount: Number(item.methodCount ?? 0),
        });
        break;
      case 'notable':
        this._report.notable.push({
          addr: String(item.addr ?? ''),
          name: String(item.name ?? ''),
          score: Number(item.score ?? 0),
        });
        break;
      case 'findings':
        this._report.findings.push({
          id: String(item.id ?? ''),
          text: String(item.text ?? ''),
          severity: String(item.severity ?? 'info'),
        });
        break;
      case 'goals':
        this._report.goals.push({
          id: String(item.id ?? ''),
          score: Number(item.score ?? 0),
          bestAddr: item.bestAddr != null ? String(item.bestAddr) : null,
        });
        break;
      default:
        break;
    }
  }

  step(budget = UNLIMITED) {
    const activeBudget = budget instanceof WorkBudget ? budget : new WorkBudget(budget || {});
    activeBudget.throwIfAborted();

    while (this._stageIndex < STRUCTURAL_ANALYSIS_STAGES.length) {
      const stage = STRUCTURAL_ANALYSIS_STAGES[this._stageIndex];
      const items = this._itemsForStage(stage);

      while (this._itemIndex < items.length) {
        if (!activeBudget.spend(1)) {
          const reason = {
            feature: 'structural_analysis',
            reason: 'budget_exhausted',
            stage,
            itemIndex: this._itemIndex,
            totalItems: items.length,
          };
          return {
            complete: false,
            partial: true,
            stage,
            reasons: [...this._reasons, reason],
            budget: activeBudget.toJSON(),
            checkpoint: this.toJSON(),
            report: structuredClone(this._report),
          };
        }
        this._processItem(stage, items[this._itemIndex]);
        this._itemIndex += 1;
      }

      this._stageIndex += 1;
      this._itemIndex = 0;
    }

    return {
      complete: true,
      partial: false,
      stage: null,
      reasons: structuredClone(this._reasons),
      budget: activeBudget.toJSON(),
      checkpoint: this.toJSON(),
      report: structuredClone(this._report),
    };
  }
}

export function runResumableStructuralAnalysis(input = {}, { budget = UNLIMITED, checkpoint = null } = {}) {
  const session = checkpoint !== null && checkpoint !== undefined
    ? ResumableStructuralAnalysis.fromJSON(checkpoint, input)
    : new ResumableStructuralAnalysis(input);
  return session.step(budget);
}
