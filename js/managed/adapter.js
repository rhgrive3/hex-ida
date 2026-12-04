import { BinaryImage } from '../binary/model.js';

const WASM_SECTION_NAMES = Object.freeze({
  0: 'custom',
  1: 'type',
  2: 'import',
  3: 'function',
  4: 'table',
  5: 'memory',
  6: 'global',
  7: 'export',
  8: 'start',
  9: 'element',
  10: 'code',
  11: 'data',
  12: 'datacount',
});

const WASM_ENTITY_KINDS = Object.freeze({
  0: 'function',
  1: 'table',
  2: 'memory',
  3: 'global',
});

function toNonNegativeBigInt(value, code) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new TypeError(code);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(code);
    return BigInt(value);
  }
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]*|0x[0-9a-fA-F]+)$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new TypeError(code);
}

function populateWasmImage(image, managedImage) {
  const sections = Array.isArray(managedImage.sections) ? managedImage.sections : [];
  let customIdx = 0;
  const customSections = Array.isArray(managedImage.customSections) ? managedImage.customSections : [];
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    if (!sec || typeof sec !== 'object' || Array.isArray(sec)) {
      throw new TypeError('managed-adapter-invalid-wasm-section');
    }
    const baseName = WASM_SECTION_NAMES[sec.id] || `section_${sec.id}`;
    const customName = sec.id === 0 ? customSections[customIdx++]?.name : null;
    const name = customName ? `custom.${customName}` : baseName;
    const offset = toNonNegativeBigInt(sec.offset ?? 0, 'managed-adapter-invalid-wasm-section-offset');
    const size = toNonNegativeBigInt(sec.size ?? 0, 'managed-adapter-invalid-wasm-section-size');
    image.addSection({
      name,
      address: offset,
      size,
      fileOffset: offset,
      fileSize: size,
      perms: {
        read: true,
        write: sec.id === 11,
        execute: sec.id === 10,
      },
      type: baseName,
      index: i,
      source: 'wasm',
    });
  }

  const rawImports = Array.isArray(managedImage.imports) ? managedImage.imports : [];
  const rawFunctions = Array.isArray(managedImage.functions) ? managedImage.functions : [];
  const rawCodeBodies = Array.isArray(managedImage.codeBodies) ? managedImage.codeBodies : [];
  const rawExports = Array.isArray(managedImage.exports) ? managedImage.exports : [];

  const libraries = new Set();
  let importedFunctionCount = 0;
  for (let i = 0; i < rawImports.length; i++) {
    const imp = rawImports[i];
    if (imp?.module) libraries.add(imp.module);
    const kindCode = imp?.desc?.kind;
    const isFunc = kindCode === 0;
    const funcIndex = isFunc ? importedFunctionCount++ : null;
    image.imports.push({
      library: imp?.module || '',
      name: imp?.field || '',
      kind: WASM_ENTITY_KINDS[kindCode] || 'unknown',
      funcIndex,
      typeIndex: imp?.desc?.typeIndex ?? null,
      sites: [],
      source: 'wasm-import',
    });
  }
  image.libraries = [...libraries];

  const functionExportNames = new Map();
  for (const exp of rawExports) {
    if (exp?.kind === 0 && !functionExportNames.has(exp.index)) {
      functionExportNames.set(exp.index, exp.name);
    }
  }

  const bodyAddressForFuncIndex = (funcIndex) => {
    if (funcIndex < importedFunctionCount) return null;
    const body = rawCodeBodies[funcIndex - importedFunctionCount];
    return body?.bodyOffset != null ? BigInt(body.bodyOffset) : null;
  };

  for (const exp of rawExports) {
    const address = exp?.kind === 0 ? bodyAddressForFuncIndex(exp.index) : null;
    image.exports.push({
      name: exp?.name || '',
      kind: WASM_ENTITY_KINDS[exp?.kind] || 'unknown',
      index: exp?.index ?? null,
      address,
      source: 'wasm-export',
    });
  }

  for (let i = 0; i < rawFunctions.length; i++) {
    const funcIndex = importedFunctionCount + i;
    const body = rawCodeBodies[i] || null;
    const address = BigInt(body?.bodyOffset ?? 0);
    const size = BigInt(body?.bodySize ?? 0);
    const end = size > 0n ? address + size : null;
    const exportedName = functionExportNames.get(funcIndex) || null;
    const name = exportedName || `func_${funcIndex}`;
    const source = exportedName ? 'export' : 'wasm-code';

    image.functions.push({
      address,
      end,
      size: size > 0n ? size : null,
      name,
      funcIndex,
      typeIndex: rawFunctions[i],
      source,
      exactFunctionStart: true,
      confidence: 1,
      extentConfidence: size > 0n ? 1 : null,
      extentInferred: false,
    });

    image.symbols.push({
      name,
      address,
      size,
      defined: true,
      exported: exportedName != null,
      type: 'function',
      source: exportedName ? 'wasm-export' : 'wasm-code',
    });
  }

  if (managedImage.startFunction != null) {
    const entryAddr = bodyAddressForFuncIndex(managedImage.startFunction);
    if (entryAddr != null) image.entrypoint = entryAddr;
  }
}

function populateDexImage(image, managedImage) {
  const dataSec = managedImage.dataSection;
  if (dataSec != null && (typeof dataSec !== 'object' || Array.isArray(dataSec))) {
    throw new TypeError('managed-adapter-invalid-dex-data-section');
  }
  if (dataSec && dataSec.size != null && toNonNegativeBigInt(dataSec.size, 'managed-adapter-invalid-dex-data-section') > 0n) {
    const offset = toNonNegativeBigInt(dataSec.offset ?? 0, 'managed-adapter-invalid-dex-data-section');
    const size = toNonNegativeBigInt(dataSec.size, 'managed-adapter-invalid-dex-data-section');
    image.addSection({
      name: 'dex.data',
      address: offset,
      size,
      fileOffset: offset,
      fileSize: size,
      perms: { read: true, write: false, execute: true },
      type: 'dex-data',
      index: 0,
      source: 'dex',
    });
  }

  const methods = Array.isArray(managedImage.methods) ? managedImage.methods : [];
  const classes = Array.isArray(managedImage.classes) ? managedImage.classes : [];
  const seenMethodIndices = new Set();

  for (const cls of classes) {
    const allDefs = [
      ...(Array.isArray(cls?.directMethods) ? cls.directMethods : []),
      ...(Array.isArray(cls?.virtualMethods) ? cls.virtualMethods : []),
    ];
    for (const def of allDefs) {
      if (!def || typeof def !== 'object' || Array.isArray(def)) {
        throw new TypeError('managed-adapter-invalid-dex-method-definition');
      }
      const meth = methods[def.methodIdx];
      const name = meth ? `${meth.classType}->${meth.name}` : `method_${def.methodIdx}`;
      const isPublic = ((def.accessFlags || 0) & 0x1) !== 0;
      if (def.codeOff != null && def.codeOff !== 0) {
        const address = toNonNegativeBigInt(def.codeOff, 'managed-adapter-invalid-dex-code-offset');
        if (address === 0n) continue;
        if (seenMethodIndices.has(def.methodIdx)) continue;
        seenMethodIndices.add(def.methodIdx);
        image.functions.push({
          address,
          end: null,
          size: null,
          name,
          methodIdx: def.methodIdx,
          source: 'dex-class-data',
          exactFunctionStart: true,
          confidence: 1,
          extentConfidence: null,
          extentInferred: false,
        });
        image.symbols.push({
          name,
          address,
          size: 0n,
          defined: true,
          exported: isPublic,
          type: 'function',
          source: 'dex-class-data',
        });
        if (isPublic) {
          image.exports.push({
            name,
            kind: 'method',
            index: def.methodIdx,
            address,
            source: 'dex-class-data',
          });
        }
      } else {
        image.imports.push({
          library: meth?.classType || cls?.classType || '',
          name: meth?.name || name,
          kind: 'method',
          sites: [],
          source: 'dex-method',
        });
      }
    }
  }
}

function populateCilImage(image, managedImage) {
  const bodies = Array.isArray(managedImage?.methodBodies) ? managedImage.methodBodies : [];
  const methods = Array.isArray(managedImage?.methods) ? managedImage.methods : [];
  const methodByBodyIndex = new Map();
  const methodByToken = new Map();
  for (const m of methods) {
    if (!m) continue;
    if (Number.isInteger(m.bodyIndex) && m.bodyIndex >= 0 && !methodByBodyIndex.has(m.bodyIndex)) {
      methodByBodyIndex.set(m.bodyIndex, m);
    }
    if (m.token != null && !methodByToken.has(m.token)) {
      methodByToken.set(m.token, m);
    }
  }
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    if (!body) continue;
    const offset = BigInt(body.codeOffset ?? body.headerOffset ?? 0);
    const size = BigInt(body.bytecode?.byteLength ?? body.codeSize ?? 0);
    const fallbackMethod = methods.length === bodies.length && methods[i]?.bodyIndex === undefined
      ? methods[i]
      : null;
    const method = methodByBodyIndex.get(i)
      ?? (body.token != null ? methodByToken.get(body.token) : null)
      ?? fallbackMethod;
    const name = method?.name || `cil_method_${i}`;
    image.functions.push({
      address: offset,
      end: size > 0n ? offset + size : null,
      size: size > 0n ? size : null,
      name,
      methodIdx: i,
      source: 'cil-method-body',
      exactFunctionStart: true,
      confidence: 1,
      extentConfidence: size > 0n ? 1 : null,
      extentInferred: false,
    });
    image.symbols.push({
      name,
      address: offset,
      size,
      defined: true,
      exported: false,
      type: 'function',
      source: 'cil-method-body',
    });
  }
}

function populateJvmImage(image, managedImage) {
  const methods = Array.isArray(managedImage?.methods) ? managedImage.methods : [];
  const className = managedImage?.thisClassName || managedImage?.className || '';
  for (let i = 0; i < methods.length; i++) {
    const method = methods[i];
    if (!method?.code) continue;
    const offset = BigInt(method.code.offset ?? 0);
    const size = BigInt(method.code.bytecode?.byteLength ?? method.code.codeLength ?? 0);
    const name = className ? `${className}.${method.name || `method_${i}`}` : (method.name || `jvm_method_${i}`);
    const isPublic = ((method.accessFlags || 0) & 0x0001) !== 0;
    image.functions.push({
      address: offset,
      end: size > 0n ? offset + size : null,
      size: size > 0n ? size : null,
      name,
      methodIdx: i,
      source: 'jvm-method-code',
      exactFunctionStart: true,
      confidence: 1,
      extentConfidence: size > 0n ? 1 : null,
      extentInferred: false,
    });
    image.symbols.push({
      name,
      address: offset,
      size,
      defined: true,
      exported: isPublic,
      type: 'function',
      source: 'jvm-method-code',
    });
    if (isPublic) {
      image.exports.push({
        name,
        kind: 'method',
        index: i,
        address: offset,
        source: 'jvm-method-code',
      });
    }
  }
}

/** @param {any} managedImage @param {any} [options] */
export function adaptManagedImage(managedImage, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const { frontendId, bytes = null, source = null, fileSize = null } = opts;
  const id = String(frontendId || '').toLowerCase();
  if (!id) throw new TypeError('managed-adapter-frontend-id-required');
  if (id !== 'wasm' && id !== 'dex' && id !== 'cil' && id !== 'jvm') {
    throw new TypeError(`managed-adapter-unsupported-frontend:${id}`);
  }
  if (!managedImage || typeof managedImage !== 'object' || Array.isArray(managedImage)) {
    throw new TypeError('managed-adapter-image-invalid');
  }
  const rawBytes = bytes instanceof Uint8Array
    ? bytes
    : (managedImage.rawBytes instanceof Uint8Array ? managedImage.rawBytes : new Uint8Array(0));
  const resolvedFileSize = fileSize != null
    ? toNonNegativeBigInt(fileSize, 'managed-adapter-invalid-file-size')
    : toNonNegativeBigInt(rawBytes.byteLength || (source?.size ?? 0n), 'managed-adapter-invalid-file-size');

  const isWasm64 = id === 'wasm' && (
    (Array.isArray(managedImage.memories) && managedImage.memories.some((m) => m?.addressType === 'i64'))
    || (Array.isArray(managedImage.imports) && managedImage.imports.some((imp) => imp?.desc?.kind === 2 && (imp?.desc?.limits?.addressType === 'i64' || imp?.desc?.addressType === 'i64')))
  );
  const arch = id === 'wasm' ? (isWasm64 ? 'wasm64' : 'wasm32') : (id === 'dex' ? 'dalvik' : id);
  const bits = isWasm64
    ? 64
    : (id === 'cil' && managedImage?.requires64Bit === true ? 64 : 32);
  const platform = id === 'wasm' ? 'wasm' : (id === 'dex' ? 'android' : (id === 'cil' ? 'dotnet' : 'jvm'));
  const endian = id === 'jvm' ? 'big' : 'little';

  const image = new BinaryImage(rawBytes, {
    source,
    format: id,
    arch,
    bits,
    endian,
    platform,
    fileSize: resolvedFileSize,
    metadata: {
      managed: true,
      managedFrontend: id,
      formatVersion: managedImage?.formatVersion ?? null,
      vmSpecEdition: managedImage?.vmSpecEdition ?? null,
      imageId: managedImage?.imageId ?? null,
      moduleId: managedImage?.moduleId ?? null,
      sourceBacked: !!source,
      functionDiscovery: { complete: true },
    },
  });

  image.managedFrontend = id;
  image.managedImage = managedImage;

  if (id === 'wasm') {
    populateWasmImage(image, managedImage);
  } else if (id === 'dex') {
    populateDexImage(image, managedImage);
  } else if (id === 'cil') {
    populateCilImage(image, managedImage);
  } else if (id === 'jvm') {
    populateJvmImage(image, managedImage);
  }

  const originalFunctions = image.functions.slice();
  image.finalize();
  if (originalFunctions.length > image.functions.length) {
    const fnKey = (f) => f.methodIdx ?? f.funcIndex ?? f.name;
    const byKey = new Map(image.functions.map((f) => [fnKey(f), f]));
    image.functions = originalFunctions
      .map((f) => byKey.get(fnKey(f)) ?? f)
      .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : ((a.methodIdx ?? a.funcIndex ?? 0) - (b.methodIdx ?? b.funcIndex ?? 0))));
  }
  return image;
}
