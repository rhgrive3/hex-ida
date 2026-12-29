// REG-QUALITY-RETURN: the holdout's update method adds health, power and
// amount. Only a single executable return in that method can supply evidence.
// Accept reordering of the three addends, but no extra operations or literals.
export function checkUpdate(code) {
  // Translation phase 2 splices physical lines before // comments end.
  const spliced = code.replace(/\\\r?\n/g, '');
  const source = spliced.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    token => token.startsWith('/') ? ' ' : 'literal');
  const method = /\b_?ZNK5Thing6updateEi\s*\(\s*Thing\s*\*\s*this\s*,\s*\w+\s+(\w+)\s*\)\s*\{\s*return\s+([^;{}]+);\s*\}/.exec(source);
  const terms = method?.[2].replace(/\(\s*(?:u?int32(?:_t)?)\s*\)/g, '').split('+').map(t => t.trim()) ?? [];
  const health = terms.some(t => /^this\s*->\s*field_0x0*8$/.test(t));
  const power = terms.some(t => /^this\s*->\s*field_0x0*[cC]$/.test(t));
  const sum = terms.length === 3 && terms.includes(method[1]) && health && power;
  return { 'type:receiver': !!method, 'decompiler:health': sum && health, 'decompiler:power': sum && power };
}
