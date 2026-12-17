import { brief, categoryOf, explain, isImmediateBranchMnemonic } from '../arm64.js';

function normalizeArchitecture(value) { return String(value || '').trim().toLowerCase(); }

export function instructionCategory(architecture, mnemonic) {
  const arch = normalizeArchitecture(architecture);
  if (arch === 'arm64' || arch === 'arm64e') return categoryOf(mnemonic);
  return '';
}

export function instructionNote(architecture, { mnemonic, operands, address, style, context, previous = null } = {}) {
  const arch = normalizeArchitecture(architecture);
  if (arch !== 'arm64' && arch !== 'arm64e') return '';
  const base = String(mnemonic || '').toLowerCase();
  const cat = categoryOf(base);
  if ((base === 'add' || cat === 'load' || cat === 'store') && previous && /^adrp$/i.test(previous.mnemonic || '')) {
    const e = explain(mnemonic, operands, address, {
      ...(context || {}),
      prev: { mn: previous.mnemonic, ops: previous.operands || '', address: previous.address ?? null },
    });
    let text = style === 'pseudo' ? e.pseudo
      : style === 'both' ? e.pseudo + '   — ' + e.title
      : (e.summary || e.title);
    const resolvedTarget = e.target ?? e.dataTarget;
    if (resolvedTarget != null && (e.target != null || style === 'pseudo' || style === 'both')) {
      const name = context?.symbolFor?.(resolvedTarget);
      text += '  → ' + (name || '0x' + resolvedTarget.toString(16).toUpperCase());
    }
    return text.replace(/\s+/g, ' ').trim();
  }
  return brief(mnemonic, operands, style, context || {}, address);
}

export function supportsBeginnerInstructionNotes(architecture) {
  const arch = normalizeArchitecture(architecture);
  return arch === 'arm64' || arch === 'arm64e';
}

/**
 * Whether `mnemonic` is a direct, immediate-target branch for `architecture`.
 * PR #10074 (tests/phase5/viewer/fixed-width-regression.test.mjs): the viewer
 * must reach ARM64 mnemonic knowledge only through this owned presentation
 * boundary, never by importing ../arm64.js directly.
 * @param {string} architecture
 * @param {string} mnemonic
 */
export function isImmediateBranchInstruction(architecture, mnemonic) {
  const arch = normalizeArchitecture(architecture);
  if (arch !== 'arm64' && arch !== 'arm64e') return false;
  return isImmediateBranchMnemonic(mnemonic);
}
