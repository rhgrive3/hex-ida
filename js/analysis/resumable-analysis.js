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

function canonicalSortByKey(list, keyFn) {
  return list.slice().sort((a, b) => {
    const ka = String(keyFn(a));
    const kb = String(keyFn(b));
    return ka < kb ? -1 : (ka > kb ? 1 : 0);
  });
}

export class ResumableStructuralAnalysis {
  constructor(input = {}, checkpoint = null) {
    this._input = input || {};
    if (checkpoint && typeof checkpoint === 'object') {
      this._stageIndex = Number.isInteger(checkpoint.stageIndex) ? checkpoint.stageIndex : 0;
      this._itemIndex = Number.isInteger(checkpoint.itemIndex) ? checkpoint.itemIndex : 0;
      this._report = structuredClone(checkpoint.report || ResumableStructuralAnalysis._emptyReport());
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
      report: structuredClone(this._report),
      reasons: structuredClone(this._reasons),
    };
  }

  _itemsForStage(stage) {
    const inp = this._input;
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
  const session = checkpoint
    ? ResumableStructuralAnalysis.fromJSON(checkpoint, input)
    : new ResumableStructuralAnalysis(input);
  return session.step(budget);
}
