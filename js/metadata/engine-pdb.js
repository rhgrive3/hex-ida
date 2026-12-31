// @ts-check
import { parsePE } from '../binary/pe.js';
import { mappedFileSpanForRva } from '../binary/pe-loader-core.js';
import {
  parseMsf, createPdbByteBudget, parsePdbInfoStream, parseDbiHeader, parseTpiStream, guidString, describeTypeIndex, fieldListSegments,
  completeAggregateFields, placeBitFields,
} from '../analysis/debug/pdb.js';

// PDB-CLASS (tests/metadata-engine-bindings.test.mjs). An RSDS string or
// matching filename alone cannot associate a PDB with the active image.
export function peCodeView(bytes) {
  const image = parsePE(bytes);
  const entry = image.metadata.directories[6];
  if (!entry?.size || entry.size % 28 || entry.size > 28 * 256) return null;
  const span = mappedFileSpanForRva(image, entry.rva, entry.size);
  if (!span || span.spanEnd > bytes.length) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let identity = null;
  for (let at = span.start; at < span.spanEnd; at += 28) {
    if (view.getUint32(at + 12, true) !== 2) continue;
    const size = view.getUint32(at + 16, true);
    const data = mappedFileSpanForRva(image, view.getUint32(at + 20, true), size);
    if (identity || size < 24 || !data || data.spanEnd > bytes.length ||
        data.start !== view.getUint32(at + 24, true) || view.getUint32(data.start, true) !== 0x53445352) return null;
    identity = { guid: guidString(bytes, data.start + 4), age: view.getUint32(data.start + 20, true) };
  }
  return identity;
}

export function enginePdbLayouts(binary, pdb, wanted) {
  const expected = peCodeView(binary);
  if (!expected?.age || expected.guid.replace(/[-0]/g, '') === '') throw new Error('PE CodeView RSDS unavailable');
  const msf = parseMsf(pdb, createPdbByteBudget(pdb.length));
  if (!msf.complete || msf.streams.length < 4) throw new Error('Invalid PDB');
  const info = parsePdbInfoStream(msf.streams[1].read());
  if (expected.guid !== info?.guid || expected.age !== info.age ||
      parseDbiHeader(msf.streams[3].read())?.age !== info.age) throw new Error('PDB GUID/age mismatch');
  const stream = msf.streams[2].read();
  if (!stream?.length) throw new Error('PDB type stream unavailable');
  return pdbTypeLayouts(parseTpiStream(stream).types, wanted);
}

export function pdbTypeLayouts(types, wanted) {
  const layouts = new Map();
  let remaining = 100000;
  // REG-PDB-LF-INDEX: 28 split structs of 4000 members ran into the limit above
  // and lost every layout. Past this one a type shows its first record, as
  // before; each further record costs one, since it may hold methods only.
  let continued = 100000;
  for (const record of types.values()) {
    if (record.kind !== 'aggregate' || record.forwardReference || !record.sizeBytes) continue;
    const name = record.name;
    if (!wanted.has(name) && !wanted.has(name.replace(/_t[0-9A-F]{40}(?:_StaticFields)?$/i, ''))) continue;
    if (layouts.has(name)) { layouts.set(name, null); continue; }
    const list = types.get(record.fieldList);
    const members = [];
    const shown = [];
    let whole = completeAggregateFields(record, list);
    for (const segment of fieldListSegments(types, list)) {
      const cost = segment === list ? 0 : segment.members.length + 1;
      // A record that does not fit leaves the rest to the types behind it.
      if (cost > continued) { whole = false; break; }
      continued -= cost;
      for (const member of segment.members) {
        if (segment === list && --remaining < 0) throw new Error('PDB field budget exceeded');
        members.push(member);
        shown.push({ type: describeTypeIndex(member.typeIndex, types), bits: null });
      }
    }
    placeBitFields(types, record, members, shown);
    const fields = members.map(({ name: fieldName, offset }, i) => {
      const { type, bits } = shown[i];
      const size = type.widthBits && type.widthBits % 8 === 0 ? type.widthBits / 8 : type.sizeBytes;
      const field = { name: fieldName, offset, type: type.name, size, ...(type.ambiguity && { ambiguity: type.ambiguity }) };
      if (type.class === 'bit-field') {
        // Several share one offset, so the text has the first bit too. The record
        // has it modulo 256 (REG-PDB-BIT-POSITION).
        const first = bits?.startBit === null && !type.complete ? `${type.bitOffset} + 256n` : type.bitOffset;
        Object.assign(field, { type: `${type.name} (bit ${first})`, isBitfield: true, bitOffset: type.bitOffset, bitSize: type.bitSize, bits });
        // The declared type is not where the bits are, or ends behind the structure.
        if (type.bitOffset + type.bitSize > size * 8 || offset + size > record.sizeBytes) delete field.size;
      }
      return field;
    });
    // REG-PDB-PARTIAL: a structure cut off at 1255 of 4000 fields looked whole.
    layouts.set(name, { name, byteSize: record.sizeBytes, fields, source: whole ? 'PDB' : 'PDB (partial)' });
  }
  return layouts;
}
