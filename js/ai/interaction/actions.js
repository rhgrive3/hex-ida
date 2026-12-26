/*
 * Executing an answer.
 *
 * Every action the assistant offers ends in the workbench, not in more chat:
 * an address becomes a scrolled, highlighted row; a function becomes an open
 * function; a proposal becomes a decision. On a narrow layout the panel steps
 * out of the way after navigating, because an answer the user cannot see the
 * code for is not an answer.
 */
import { toast } from '../../ui.js';
import { recordFallback } from '../../core/wasm-telemetry.js';
import { pick } from '../../i18n.js';
import { showDebugger, showPatchEditor } from '../../tools.js';

// The panels facade is loaded on first use (see app.js panelsModule) so the
// assistant does not pull panels-base and ui/panels/* into startup.
let _panelsPromise = null;
function panelsModule() {
  return _panelsPromise ||= import('../../panels.js').catch((err) => {
    _panelsPromise = null;
    throw err;
  });
}
// Only a failed lazy import is handled here (offline, a stale deploy): the
// tap gets a toast instead of an unhandled rejection. Errors of the panel
// itself still reach the caller.
function withPanels(use) {
  return panelsModule().then(use, (err) => {
    recordFallback('ai-actions:panels-import');
    console.error(err);
    toast(pick('画面を開けませんでした。ページを再読み込みしてから再試行してください。', 'Could not open that view. Reload the page and try again.'));
    return null;
  });
}
const showXrefs = (...args) => withPanels((panels) => panels.showXrefs(...args));
const showValueFlow = (...args) => withPanels((panels) => panels.showValueFlow(...args));

function narrow() {
  return typeof window !== 'undefined' && window.innerWidth < 900;
}

function toAddressBigInt(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(trimmed)) return null;
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

function addressesEqual(a, b) {
  const lhs = toAddressBigInt(a);
  const rhs = toAddressBigInt(b);
  return lhs != null && rhs != null && lhs === rhs;
}

function goToCode(app, ui, addr, { select = false } = {}) {
  const normalized = toAddressBigInt(addr);
  if (normalized == null) return false;
  const moved = app.goToAddress(normalized, { announce: true });
  if (!moved) return false;
  if (ui && ui.router) ui.router.navigate('/code/' + normalized.toString());
  if (select) {
    const region = app.store.get('currentRegion');
    if (region) {
      const row = app.viewer?.rowOfAddress ? app.viewer.rowOfAddress(addr) : null;
      if (row != null) {
        app.viewer.select(row, false);
        app.store.set({ selectedRow: row });
      }
    }
  }
  return true;
}

/**
 * @typedef {object} ActionApp
 * @property {(addr: bigint, opts?: object) => boolean} [goToAddress]
 * @property {(addr: bigint) => unknown} [goToFunction]
 * @property {(addr: bigint) => unknown} [emulateFunction]
 * @property {(addr: bigint, action?: ActionSpec) => unknown} [openPatchEditor]
 * @property {{ get: (key: string) => any, set: (patch: Record<string, any>) => void }} [store]
 * @property {{ rowOfAddress?: (addr: any) => number | null, rowData?: (row: number) => any, select?: (row: number, extend?: boolean) => void }} [viewer]
 * @property {{ model?: { instructions?: Array<{ address: any, row?: number }> } }} [semantic]
 */

/**
 * @typedef {object} ActionUi
 * @property {{ navigate: (path: string) => void }} [router]
 * @property {{ has?: (name: string) => boolean, run: (name: string, ...args: any[]) => any }} [actions]
 * @property {(addr: bigint) => any} [onEmulateFunction]
 * @property {(addr: bigint, action?: ActionSpec) => any} [onOpenPatchEditor]
 */

/**
 * @typedef {object} ActionAssistant
 * @property {() => void} [collapse]
 * @property {() => void} [open]
 * @property {(prompt: string, opts?: { mode?: string }) => void} [ask]
 * @property {(target: any) => void} [focusProposal]
 */

/**
 * @typedef {object} ActionSpec
 * @property {string} [kind]
 * @property {bigint | number | string | null} [address]
 * @property {bigint | number | string | null} [target]
 */

/**
 * @param {ActionApp} app
 * @param {{ ui?: ActionUi, assistant?: ActionAssistant }} [deps]
 * @returns {(action: ActionSpec | null | undefined) => Promise<void>}
 */
export function createActionRunner(app, { ui, assistant } = {}) {
  return async function runAction(action) {
    if (!action) return;
    const addr = action.address != null ? action.address : action.target != null ? action.target : null;
    switch (action.kind) {
      case 'open-function': {
        const targetAddr = toAddressBigInt(addr);
        if (targetAddr == null) return;
        app.goToFunction(targetAddr);
        if (ui && ui.router) ui.router.navigate('/code/' + targetAddr.toString());
        if (narrow() && assistant) assistant.collapse();
        return;
      }
      case 'open-address': {
        if (!goToCode(app, ui, addr, { select: true })) {
          toast(pick('指定されたアドレスは開けませんでした。', 'That address could not be opened.'));
          return;
        }
        if (narrow() && assistant) assistant.collapse();
        return;
      }
      case 'emulate-function': {
        const targetAddr = toAddressBigInt(addr);
        if (targetAddr == null) return;
        if (ui?.actions?.has?.('emulate.function')) {
          await ui.actions.run('emulate.function', targetAddr);
        } else if (typeof app?.emulateFunction === 'function') {
          await app.emulateFunction(targetAddr);
        } else if (typeof ui?.onEmulateFunction === 'function') {
          await ui.onEmulateFunction(targetAddr);
        } else if (ui?.router) {
          ui.router.navigate('/function/' + targetAddr.toString() + '/runtime');
        } else {
          await showDebugger(app, targetAddr);
        }
        if (narrow() && assistant) assistant.collapse();
        return;
      }
      case 'open-patch-editor': {
        const targetAddr = toAddressBigInt(addr);
        if (targetAddr == null) return;
        if (ui?.actions?.has?.('patch.open')) {
          await ui.actions.run('patch.open', targetAddr, action);
        } else if (ui?.actions?.has?.('showPatchEditor')) {
          await ui.actions.run('showPatchEditor', targetAddr, action);
        } else if (typeof app?.openPatchEditor === 'function') {
          await app.openPatchEditor(targetAddr, action);
        } else if (typeof ui?.onOpenPatchEditor === 'function') {
          await ui.onOpenPatchEditor(targetAddr, action);
        } else {
          if (typeof app?.goToAddress === 'function') {
            goToCode(app, ui, targetAddr, { select: true });
          }
          const row = app?.viewer?.rowOfAddress ? app.viewer.rowOfAddress(targetAddr) : null;
          const insn = row != null && app?.viewer?.rowData ? app.viewer.rowData(row) : null;
          const insnArg = insn && insn.mnemonic
            ? { mnemonic: insn.mnemonic, operands: insn.operands || '', address: targetAddr }
            : undefined;
          await showPatchEditor(app, targetAddr, insnArg);
        }
        if (narrow() && assistant) assistant.collapse();
        return;
      }
      case 'show-xrefs': {
        const targetAddr = toAddressBigInt(addr);
        if (targetAddr == null) return;
        await showXrefs(app, targetAddr);
        if (narrow() && assistant) assistant.collapse();
        return;
      }
      case 'show-callers':
      case 'show-callees': {
        const targetAddr = toAddressBigInt(addr);
        if (targetAddr == null || !ui || !ui.router) return;
        ui.router.navigate('/function/' + targetAddr.toString() + '/calls');
        if (narrow() && assistant) assistant.collapse();
        return;
      }
      case 'show-cfg':
      case 'show-pseudocode': {
        const targetAddr = toAddressBigInt(addr);
        if (targetAddr == null || !ui?.router) return;
        ui.router.navigate('/function/' + targetAddr.toString() + (action.kind === 'show-cfg' ? '/flow' : '/pseudocode'));
        if (narrow() && assistant) assistant.collapse();
        return;
      }
      case 'open-evidence': {
        // Schema-valid empty args must not escape the AIError boundary as a
        // raw TypeError (BigInt(null)): navigation without a target is a
        // no-op like the other null-guarded branches (#5383).
        const targetAddr = toAddressBigInt(addr);
        if (targetAddr == null) return;
        if (!goToCode(app, ui, targetAddr, { select: true })) return;
        if (narrow() && assistant) assistant.collapse();
        return;
      }
      case 'trace-value': {
        const targetAddr = toAddressBigInt(addr);
        if (targetAddr == null) return;
        const semantic = app.semantic;
        const region = app.store.get('currentRegion');
        const model = semantic && semantic.model;
        const insn = model?.instructions?.find((i) => i.address === targetAddr || addressesEqual(i.address, targetAddr));
        const row = insn?.row ?? (app.viewer?.rowOfAddress ? app.viewer.rowOfAddress(targetAddr) : null);
        if (model && row != null && Number.isFinite(row)) await showValueFlow(app, model, row, region);
        else if (ui && ui.router) ui.router.navigate('/function/' + targetAddr.toString() + '/overview');
        if (narrow() && assistant) assistant.collapse();
        return;
      }
      case 'run-agent': {
        const target = typeof action.target === 'string' ? action.target.trim() : '';
        if (!assistant || !target) return;
        assistant.open();
        assistant.ask(target, { mode: 'agent' });
        return;
      }
      case 'review-proposal': {
        if (assistant) assistant.focusProposal(action.target);
        return;
      }
      default:
        toast(pick('この操作にはまだ対応していません。', 'That action is not supported yet.'));
    }
  };
}

export default createActionRunner;
