// @ts-check
// COCOS-RTTI (tests/metadata-engine-bindings.test.mjs). The SDK namespace
// matters. A game's unqualified Scene or Sprite is not an engine base.
// Public SDK classes and source revision are listed in docs/ENGINE_METADATA.md.
const roots = new Map();
for (const role of ['Scene', 'Layer', 'Sprite', 'Menu', 'MenuItem', 'Label', 'Director',
  'Action', 'Node', 'Texture2D', 'Application', 'Scheduler', 'ActionManager', 'FileUtils']) {
  for (const prefix of ['CC', '']) roots.set('cocos2d::' + prefix + role, role);
}
roots.set('cocos2d::CCLabelTTF', 'Label');
roots.set('cocos2d::CCLabelBMFont', 'Label');
roots.set('cocos2d::CCObject', 'Object');
roots.set('cocos2d::Ref', 'Object');

// A string that starts like a version of the SDK but is in none of the forms
// its version function returns: "cocos2d-x5.0.2", "cocos2d-2.1rc0-x-2.1.3".
const LOOKALIKE = /^cocos2d[-\w]*?[- ]?v?\d+\.\d/i;

/** @param {any[]} classes @param {any[] & {truncated?: boolean, complete?: boolean}} strings @param {string[]} symbols */
export function inferCocos2d(classes = [], strings = [], symbols = []) {
  const versions = new Set(), paths = new Set(), evidence = new Set(), similar = new Set();
  let stringsLimited = strings.length > 500000 || !!strings.truncated || strings.complete === false;
  let limited = symbols.length > 500000 || classes.length > 16384;
  let bytes = 32 * 1024 * 1024;
  const observeTypeName = raw => {
    const rtti = /^(?:_?_ZT[ISV])?N7cocos2d(\d+)([A-Za-z_]\w*)E$/.exec(raw);
    if (rtti && +rtti[1] === rtti[2].length && roots.has('cocos2d::' + rtti[2])) evidence.add('cocos2d::' + rtti[2]);
  };
  for (let i = 0; i < Math.min(symbols.length, 500000); i++) {
    if (symbols[i]?.length <= 1024) observeTypeName(symbols[i]);
  }
  for (const item of strings.slice(0, 500000)) {
    const text = typeof item === 'string' ? item : item?.text;
    if (!text || typeof text !== 'string') continue;
    bytes -= text.length * 2;
    if (bytes < 0) { stringsLimited = true; break; }
    if (text.length > 1024) continue;
    // The 2.2.6 fixture also contains "cocos2d-x5.0.2". The SDK version
    // function uses a space (2.2.6, 3.0) or a hyphen (3.17.2, 4.0). Never
    // silently pick between conflicting builds.
    // REG-COCOS-VERSION (tests/metadata-cocos-version.test.mjs):
    // "cocos2d-x-3.17.2" is the exact text cocos2dVersion() returns in that
    // release, and it was reported as "version unresolved".
    const version = /^cocos2d-x[ -](\d+\.\d+(?:\.\d+)?)$/.exec(text);
    if (version) versions.add(version[1]);
    else if (text.length <= 64 && similar.size < 4 && LOOKALIKE.test(text)) similar.add(text);
    const path = /(?:^|[\\/])cocos2d-x-(\d+\.\d+(?:\.\d+)?)[\\/](?:cocos2dx|cocos)[\\/]/.exec(text);
    if (path) paths.add(path[1]);
    observeTypeName(text);
  }
  const unique = new Map(), children = new Map();
  for (const cls of classes.slice(0, 16384)) {
    const name = cls?.className;
    if (!name || typeof name !== 'string') continue;
    if (roots.has(name)) evidence.add(name);
    unique.set(name, unique.has(name) ? null : cls);
  }
  // Breadth-first propagation prefers the nearest SDK base and terminates
  // even if a corrupt inheritance graph contains a cycle.
  const queue = [], inferred = new Map();
  const seed = name => {
    if (roots.has(name) && !inferred.has(name)) {
      evidence.add(name);
      inferred.set(name, { root: name, distance: 0 });
      queue.push(name);
    }
  };
  for (const [name, cls] of unique) {
    if (!cls) continue;
    seed(name);
    const parents = cls.baseClassNames ?? [];
    if (parents.length > 64) { limited = true; continue; }
    for (const parent of parents) {
      if (unique.get(parent) === null) continue;
      seed(parent);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(name);
    }
  }
  for (const parent of queue) {
    const parentInfo = inferred.get(parent);
    for (const child of children.get(parent) ?? []) {
      const prev = inferred.get(child);
      const distance = parentInfo.distance + 1;
      if (!prev) {
        inferred.set(child, { root: parentInfo.root, distance });
        queue.push(child);
      } else if (prev.distance === distance && prev.root !== parentInfo.root) prev.root = null;
    }
  }
  const versionsSeen = new Set([...versions, ...paths]);
  const detected = evidence.size >= 2 || (evidence.size > 0 && versionsSeen.size > 0) ||
    [...versions].some(v => paths.has(v));
  const rows = [];
  if (detected) {
    for (const [name, cls] of unique) {
      if (!cls) continue;
      const root = inferred.get(name)?.root;
      if (root || name.startsWith('cocos2d::')) rows.push({ name, cls, root, role: roots.get(root) });
    }
  }
  // REG-COCOS-VERSION: a bare "unresolved" could mean two builds in one file,
  // no version text, or a scan that stopped early. Say which one it is.
  const versionReason = versionsSeen.size > 1 ? 'conflict' : versionsSeen.size === 1 ? (versions.size ? 'string' : 'path')
    : similar.size ? 'unrecognised' : 'none';
  return { detected, evidence: [...evidence], versions: [...versions], paths: [...paths], similar: [...similar],
    limited: limited || stringsLimited, stringsLimited, versionReason, rows,
    version: detected && versionsSeen.size === 1 ? [...versionsSeen][0] : null };
}

export function cocosVirtualTargets(cls, symbols) {
  const targets = [];
  for (const method of cls.methods ?? []) {
    const addr = method.fnVa;
    if (typeof addr !== 'bigint' || method.isPureVirtualBind || !symbols.isFunctionStart(addr) ||
        !symbols._functionRegion(addr)) continue;
    targets.push({ addr, slot: method.slotIndex, table: method.vtableVa, name: symbols.nameAt(addr) });
  }
  return targets;
}
