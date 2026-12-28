import { validateWasmFunctionTypes } from '../../../js/managed/wasm/validator.js';
import assert from 'node:assert/strict';
import { WasmFrontend } from '../../../js/managed/wasm/frontend.js';
import { liftWasmFunction } from '../../../js/managed/wasm/lifter.js';

console.log('[phase11] running WASM typed operand-stack regression for #3884...');

const I32 = 0x7f;
const I64 = 0x7e;
const FUNCREF = 0x70;
const EXTERNREF = 0x6f;

function moduleWith(bytecode, options = {}) {
  const types = options.types ?? [{ params: [], results: [] }];
  const functions = options.functions ?? [0];
  const codeBodies = options.codeBodies ?? [{
    bodyOffset: 0,
    locals: options.locals ?? [],
    bytecode: Uint8Array.from(bytecode),
  }];
  return {
    moduleId: 'wasm:issue-3884',
    imageId: 'image:issue-3884',
    formatVersion: 1,
    vmSpecEdition: 'core-1',
    imports: options.imports ?? [],
    types,
    functions,
    tables: options.tables ?? [],
    globals: options.globals ?? [],
    codeBodies,
    exports: [],
  };
}

assert.throws(
  () => liftWasmFunction(0, moduleWith([0x41, 0x00, 0x41, 0x00, 0x7c, 0x1a, 0x0b])),
  /wasm-stack-type-mismatch/,
  'two i32 values cannot satisfy i64.add merely because the stack height balances',
);

const validI64 = liftWasmFunction(0, moduleWith([0x42, 0x00, 0x42, 0x00, 0x7c, 0x1a, 0x0b]));
assert.equal(validI64.metadata.wasmSpecValidation, 'valid');

{
  const types = [
    { params: [], results: [] },
    { params: [I64], results: [] },
  ];
  const codeBodies = [
    { bodyOffset: 0, locals: [], bytecode: Uint8Array.from([0x41, 0x00, 0x10, 0x01, 0x0b]) },
    { bodyOffset: 0, locals: [], bytecode: Uint8Array.from([0x0b]) },
  ];
  assert.throws(
    () => liftWasmFunction(0, moduleWith([], { types, functions: [0, 1], codeBodies })),
    /wasm-stack-type-mismatch/,
    'direct call parameters must use the callee signature types',
  );
}

assert.throws(
  () => liftWasmFunction(0, moduleWith([0x02, I64, 0x41, 0x00, 0x0b, 0x1a, 0x0b])),
  /wasm-stack-type-mismatch/,
  'a balanced block stack still must match the block result type',
);

assert.throws(
  () => liftWasmFunction(0, moduleWith([0x41, 0x00, 0x04, I32, 0x41, 0x01, 0x0b, 0x1a, 0x0b])),
  /wasm-invalid-if-without-else-type/,
  'an if without else must typecheck its implicit empty else branch',
);

assert.throws(
  () => liftWasmFunction(0, moduleWith([0x41, 0x00, 0x21, 0x00, 0x0b], { locals: [I64] })),
  /wasm-stack-type-mismatch/,
  'local.set must consume the declared local type',
);

assert.doesNotThrow(
  () => liftWasmFunction(0, moduleWith([0x00, 0x7c, 0x1a, 0x0b])),
  'unreachable code keeps the WASM polymorphic-bottom stack rule',
);

assert.throws(
  () => liftWasmFunction(0, moduleWith([0x00, 0x04, 0x40, 0x7c, 0x1a, 0x05, 0x7c, 0x1a, 0x0b, 0x0b])),
  /wasm-stack-underflow/,
  'a nested control frame must start reachable even when its enclosing frame is polymorphic',
);

assert.doesNotThrow(
  () => liftWasmFunction(0, moduleWith([0x00, 0x02, 0x40, 0x0b, 0x7c, 0x1a, 0x0b])),
  'ending a nested block must not clear the enclosing polymorphic state',
);

assert.throws(
  () => liftWasmFunction(0, moduleWith([0x42, 0x00, 0x41, 0x00, 0x41, 0x01, 0x1b, 0x1a, 0x0b])),
  /wasm-stack-type-mismatch/,
  'select operands must agree on their value type',
);

for (const referenceType of [FUNCREF, EXTERNREF]) {
  assert.throws(
    () => liftWasmFunction(0, moduleWith(
      [0x20, 0x00, 0x20, 0x01, 0x41, 0x00, 0x1b, 0x1a, 0x0b],
      { locals: [referenceType, referenceType] },
    )),
    /wasm-invalid-select-type/,
    'plain select must reject reference operands unless the typed-select form is decoded and validated',
  );
}

assert.doesNotThrow(
  () => liftWasmFunction(0, moduleWith([0x41, 0x00, 0x41, 0x01, 0x41, 0x00, 0x1b, 0x1a, 0x0b])),
  'plain select must continue to accept matching numeric operands',
);

assert.throws(
  () => liftWasmFunction(0, moduleWith(
    [0x41, 0x00, 0x11, 0x00, 0x00, 0x0b],
    { tables: [{ elemType: EXTERNREF }] },
  )),
  /wasm-invalid-call-indirect-table-type/,
  'call_indirect must reject an externref table as a callee authority',
);

assert.doesNotThrow(
  () => liftWasmFunction(0, moduleWith(
    [0x41, 0x00, 0x11, 0x00, 0x00, 0x0b],
    { tables: [{ elemType: FUNCREF }] },
  )),
  'call_indirect must continue to accept a funcref table with a matching signature',
);

{
  const partial = liftWasmFunction(0, moduleWith([0x41, 0x00, 0x67, 0x1a, 0x0b]));
  assert.equal(partial.aggregateCompleteness, 'partial');
  assert.equal(partial.metadata.wasmSpecValidation, 'partial');
  const validation = await new WasmFrontend().validateMethod(partial);
  assert.equal(validation.completeness.specValidation, 'partial');
  assert.equal(validation.completeness.semanticEffect, 'partial');
}

{
  const imported = moduleWith([], {
    imports: [{ module: 'env', field: 'host', desc: { kind: 0, typeIndex: 0 } }],
    functions: [],
    codeBodies: [],
  });
  const hostImport = liftWasmFunction(0, imported);
  assert.equal(hostImport.aggregateCompleteness, 'partial');
  assert.equal(hostImport.metadata.wasmSpecValidation, 'valid');
  const validation = await new WasmFrontend().validateMethod(hostImport);
  assert.equal(validation.completeness.specValidation, 'valid');
  assert.equal(validation.completeness.semanticEffect, 'partial');
}

// REG-WASM-SCALAR-STACK. Verify the validator independently of the semantic
// lifter, which still stops at the first unsupported operation.
const F32 = 0x7d;
const F64 = 0x7c;
const constant = new Map([
  [I32, [0x41, 0]], [I64, [0x42, 0]],
  [F32, [0x43, 0x0b, 0x41, 0x00, 0x00]],
  [F64, [0x44, 0x0b, 0x41, 0x00, 0x00, 0x43, 0x44, 0x00, 0x00]],
]);
function checkScalar(ops, result, valid) {
  const body = [0, ...ops, 0x0b];
  const binary = Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 5, 1, 0x60, 0, 1, result,
    3, 2, 1, 0,
    10, body.length + 2, 1, body.length, ...body,
  ]);
  assert.equal(WebAssembly.validate(binary), valid, String(ops));
  const mod = moduleWith(body.slice(1), { types: [{ params: [], results: [result] }] });
  if (valid) assert.equal(validateWasmFunctionTypes(0, mod).complete, true, String(ops));
  else assert.throws(() => validateWasmFunctionTypes(0, mod), /wasm-stack-(?:type-mismatch|underflow)/, String(ops));
}
for (const type of [F32, F64]) {
  const bytes = constant.get(type);
  checkScalar(bytes, type, true);
  checkScalar(bytes, type === F32 ? I32 : I64, false);
  assert.throws(() => validateWasmFunctionTypes(0, moduleWith(bytes.slice(0, -1))), /wasm-truncated-f(?:32|64)-immediate/);
  assert.throws(() => liftWasmFunction(0, moduleWith([...bytes, 0x0b])), /wasm-invalid-block-result-stack/);
  const lifted = liftWasmFunction(0, moduleWith([...bytes, 0x1a, 0x0b]));
  assert.equal(lifted.metadata.wasmSpecValidation, 'valid');
  assert.equal(lifted.aggregateCompleteness, 'partial');
}
for (const [first, last, type, result] of [
  [0x46, 0x4f, I32, I32], [0x51, 0x5a, I64, I32], [0x5b, 0x60, F32, I32], [0x61, 0x66, F64, I32],
  [0x6a, 0x78, I32, I32], [0x7c, 0x8a, I64, I64], [0x92, 0x98, F32, F32], [0xa0, 0xa6, F64, F64],
]) {
  const operand = constant.get(type);
  const wrong = constant.get(type === I32 ? F32 : I32);
  for (let opcode = first; opcode <= last; opcode++) {
    checkScalar([...operand, ...operand, opcode], result, true);
    checkScalar([...operand, ...wrong, opcode], result, false);
    checkScalar([...wrong, ...operand, opcode], result, false);
    checkScalar([...operand, opcode], result, false);
  }
}

console.log('  ok WASM typed operand-stack regression passed');
