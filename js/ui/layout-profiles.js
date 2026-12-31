// @ts-check
// A layout is a small, local display preset, not a project snapshot. Do not
// capture the entire prefs/store object: it can contain file/history state.
export const LAYOUT_KEY = 'hexviewer.layout-profiles.v1';
export const LAYOUT_LIMIT = 12;
const THEMES = ['system', 'light', 'dark'];
const SIZES = ['s', 'm', 'l', 'xl'];

export function captureLayout(prefs) {
  return {
    theme: THEMES.includes(prefs.theme) ? prefs.theme : 'system',
    textSize: SIZES.includes(prefs.textSize) ? prefs.textSize : 'm',
    functionList: prefs.functionList !== false,
    sideAssembly: prefs.sideAssembly !== false,
  };
}

const validName = name => typeof name === 'string' && name === name.trim() && name.length > 0 &&
  name.length <= 40 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name);
const validLayout = v => v && Object.keys(v).length === 4 && THEMES.includes(v.theme) &&
  SIZES.includes(v.textSize) && typeof v.functionList === 'boolean' && typeof v.sideAssembly === 'boolean';

export function readLayouts(storage) {
  const raw = storage.getItem(LAYOUT_KEY);
  if (raw === null) return [];
  // REG-LAYOUT-PROFILE: never replace invalid or newer storage with an empty list.
  if (raw.length > 8192) throw new Error('invalid');
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('invalid'); }
  if (data?.version !== 1 || !Array.isArray(data.layouts) || data.layouts.length > LAYOUT_LIMIT ||
      data.layouts.some(v => !v || Object.keys(v).length !== 2 || !validName(v.name) || !validLayout(v.layout)) ||
      new Set(data.layouts.map(v => v.name)).size !== data.layouts.length) throw new Error('invalid');
  return data.layouts;
}

export function saveLayout(storage, name, prefs) {
  name = typeof name === 'string' ? name.trim().normalize('NFC') : '';
  if (!validName(name)) throw new Error('name');
  const layouts = readLayouts(storage);
  if (layouts.some(v => v.name === name)) throw new Error('duplicate');
  if (layouts.length >= LAYOUT_LIMIT) throw new Error('limit');
  storage.setItem(LAYOUT_KEY, JSON.stringify({version: 1, layouts: [...layouts, {name, layout: captureLayout(prefs)}]}));
  return name;
}

// A different tab could have deleted and recreated a name since the UI drew
// its choices. Compare the selected values rather than acting on its array index.
export function currentLayout(storage, selected) {
  const layouts = readLayouts(storage);
  const entry = layouts.find(v => v.name === selected?.name);
  if (!entry || !validLayout(selected.layout) ||
      Object.keys(entry.layout).some(k => entry.layout[k] !== selected.layout[k])) throw new Error('stale');
  return {layouts, entry};
}

export function deleteLayout(storage, selected) {
  const {layouts, entry} = currentLayout(storage, selected);
  storage.setItem(LAYOUT_KEY, JSON.stringify({version: 1, layouts: layouts.filter(v => v !== entry)}));
}
