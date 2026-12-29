// Ambient runtime globals shared across classic workers, browser UI, and isomorphic Node modules.
// Keep declarations minimal and grounded in actual runtime definitions (js/words.js, js/macho.js,
// js/address-provenance.js, capstone.js, browser globals, and guarded Node.js built-ins).
// Note: use `declare var` (not `declare const`) so properties are also visible on `typeof globalThis`.

interface HexWordsGlobal {
  readonly KIND: {
    readonly OTHER: 0;
    readonly NOP: 1;
    readonly ADRP: 2;
    readonly MOVIMM: 3;
    readonly MOVREG: 4;
    readonly ARITH: 5;
    readonly MUL: 6;
    readonly DIV: 7;
    readonly LOGIC: 8;
    readonly SHIFT: 9;
    readonly FARITH: 10;
    readonly FMUL: 11;
    readonly FCONV: 12;
    readonly SIMD: 13;
    readonly LOAD: 14;
    readonly STORE: 15;
    readonly CMP: 16;
    readonly CONDBR: 17;
    readonly BRANCH: 18;
    readonly CALL: 19;
    readonly INDCALL: 20;
    readonly RET: 21;
    readonly CSEL: 22;
    readonly ATOMIC: 23;
    readonly SYS: 24;
    readonly TRAP: 25;
    readonly LITERAL: 26;
  };
  readonly KIND_NAME: readonly string[];
  masked(w: number, mask: number): number;
  signExtend(val: number, bits: number): number;
  branchImm26(w: number, pc: bigint): bigint;
  condBranchTarget(w: number, pc: bigint): bigint | null;
  literalTarget(w: number, pc: bigint): bigint | null;
  wordTarget(w: number, pc: bigint): bigint | null;
  pcRelTarget(w: number, pc: bigint): { reg: number; value: bigint; page: boolean } | null;
  pairedOffset(w: number): {
    rn: number;
    rd: number;
    imm: bigint;
    load: boolean;
    store?: boolean;
    prefetch?: boolean;
    size?: number;
    [key: string]: unknown;
  } | null;
  memoryAccess(w: number): {
    statusReg?: number;
    load?: boolean;
    store?: boolean;
    atomic?: boolean;
    acquire?: boolean;
    release?: boolean;
    gpDest?: boolean;
    ordering?: string;
    atomicOp?: string;
    size?: number;
    elementSize?: number;
    signed?: boolean;
    signExtendTo?: number | null;
    base?: number;
    reg?: number;
    disp?: bigint;
    mode?: string;
    isLoad?: boolean;
    isStore?: boolean;
    width?: number;
    rd?: number;
    rt?: number;
    rn?: number;
    rm?: number;
    imm?: number;
    paired?: boolean;
    pair?: boolean;
    vector?: boolean;
    reg2?: number;
    [key: string]: unknown;
  } | null;
  compareImmediate(w: number): bigint | null;
  isPrefetchImmediate(w: number): boolean;
  isPrefetchUnscaled(w: number): boolean;
  isPrefetchRegister(w: number): boolean;
  isPrefetchLiteral(w: number): boolean;
  isCallImm(w: number): boolean;
  isBranchImm(w: number): boolean;
  isCondBranch(w: number): boolean;
  isIndirectCall(w: number): boolean;
  isRet(w: number): boolean;
  isBr(w: number): boolean;
  isCompare(w: number): boolean;
  isMultiply(w: number): boolean;
  isDivide(w: number): boolean;
  isShiftOp(w: number): boolean;
  isFpMulDiv(w: number): boolean;
  isFpAddSub(w: number): boolean;
  isFpCondSelect(w: number): boolean;
  isSimd(w: number): boolean;
  isMoveWide(w: number): boolean;
  isNop(w: number): boolean;
  writesFpDestination(w: number, kind?: number): boolean;
  isStpToSp(w: number): boolean;
  isSubSp(w: number): boolean;
  looksLikePrologue(w: number): boolean;
  looksLikeEnd(w: number): boolean;
  classifyWord(w: number): number;
  decodeWord(w: number, pc?: bigint): Record<string, unknown>;
  classifyWordsBatch(words: Uint32Array | ArrayLike<number>, out?: Uint8Array): Uint8Array;
  decodeWordsBatch(words: Uint32Array | ArrayLike<number>, basePc?: bigint): Array<Record<string, unknown>>;
  setWasmBridge(bridge: unknown): void;
  initWasmBridge(): Promise<Record<string, any> | null>;
}
declare var Words: HexWordsGlobal;

interface MachOTruncatableList<T = Record<string, unknown>> extends Array<T> {
  truncated?: boolean;
  truncationReason?: string;
  partialReason?: string;
}

interface HexMachOGlobal {
  readonly CPU_TYPE_ARM64: number;
  readonly CPU_TYPE_ARM64_32: number;
  detect(buf: ArrayBuffer): { kind: string; is64?: boolean; bigEndian?: boolean } | null;
  parseFat(buf: ArrayBuffer, fileSize?: bigint | number): MachOTruncatableList<Record<string, unknown>>;
  parseFatDetailed(buf: ArrayBuffer, fileSize?: bigint | number): {
    arches: Array<Record<string, any>> | null;
    truncated: boolean;
    warnings: string[];
  };
  parseSlice(buf: ArrayBuffer, sliceOff?: bigint | number, sliceSize?: bigint | number): Record<string, unknown>;
  regionsFrom(info: Record<string, unknown>, sliceOff?: bigint | number, sliceSize?: bigint | number, fileSize?: bigint | number): MachOTruncatableList<Record<string, unknown>>;
  cpuName(cpuType: number, cpuSubtype?: number): { cpu: string; sub: string; arm64: boolean; ilp32?: boolean };
  parseSymbols(symBuf: Uint8Array, strBuf: Uint8Array, is64: boolean, options?: Record<string, unknown>): {
    names: string[];
    values: BigUint64Array;
    types: Uint8Array;
    sects: Uint8Array;
    capped?: boolean;
    truncated?: boolean;
    truncationReason?: string;
    [key: string]: unknown;
  };
  definedSymbols(sym: Record<string, unknown>, opts?: Record<string, unknown>): MachOTruncatableList<{ addr: bigint; name: string; [key: string]: unknown }>;
  parseSectionRelocations(...args: unknown[]): MachOTruncatableList<Record<string, unknown>>;
  parseFunctionStarts(buf: Uint8Array, base: bigint | number, options?: Record<string, unknown>): MachOTruncatableList<bigint>;
  parseDataInCode(buf: Uint8Array, info?: Record<string, unknown>): MachOTruncatableList<[bigint, bigint, number]>;
  parseUnwindStarts(buf: Uint8Array, imageBase: bigint | number, options?: Record<string, unknown>): MachOTruncatableList<bigint>;
  parseUnwindLsdaEntries(buf: Uint8Array, imageBase: bigint | number, options?: Record<string, unknown>): MachOTruncatableList<Record<string, unknown>>;
  parseLsdaLandingPads(buf: Uint8Array, sectionVM: bigint | number, entries: unknown, options?: Record<string, unknown>): MachOTruncatableList<bigint>;
  parseEhFrameRanges(buf: Uint8Array, sectionVM: bigint | number, options?: Record<string, unknown>): MachOTruncatableList<Record<string, unknown>>;
  parseObjcMethodStarts(buf: Uint8Array, sectionVM: bigint | number, options?: Record<string, unknown>): MachOTruncatableList<bigint>;
  stubSymbols(info: Record<string, unknown>, indirectBuf: Uint8Array, sym: Record<string, unknown>): MachOTruncatableList<Record<string, unknown>>;
}
declare var MachO: HexMachOGlobal;

interface HexAddressProvenanceGlobal {
  readonly DEFAULT_WINDOW: number;
  readonly CALLER_SAVED_LAST: number;
  readonly LINK_REGISTER: number;
  create(options?: {
    words?: HexWordsGlobal;
    pairWindow?: number;
    materializedEntryOnly?: boolean;
    rangeStart?: bigint | number;
    rangeEnd?: bigint | number;
    functionStarts?: Iterable<bigint | number>;
    branchEntries?: Iterable<bigint | number>;
    entryKills?: Iterable<readonly [bigint | number, Iterable<number>]> | null;
  }): {
    enter(pc: bigint, word?: number): boolean;
    note(reg: number, value: bigint, index: number, materialized?: boolean): void;
    base(reg: number, index: number, options?: { allowEntryFallback?: boolean }): bigint | null;
    resolvePair(pair: NonNullable<ReturnType<HexWordsGlobal['pairedOffset']>>, index: number): bigint | null;
    kill(reg: number): void;
    clear(): void;
    control(word: number, pc: bigint, kind: number): {
      barrier: boolean; target: bigint | null; call?: boolean; conditional?: boolean;
    };
    readonly generation: number;
    readonly pendingEntries: number;
    readonly branchEntryCount: number;
    readonly pairWindow: number;
    entryKillsSnapshot(): Map<bigint, Set<number>> | null;
  };
}
declare var AddressProvenance: HexAddressProvenanceGlobal;

interface MCapstoneModule {
  _malloc(size: number): number;
  _free(ptr: number): void;
  _cs_open?(arch: number, mode: number, handlePtr: number): number;
  _cs_close?(handlePtr: number): number;
  _cs_disasm?(handle: number, codePtr: number, codeSize: number, address: bigint | number, count: number, insnPtr: number): number;
  _cs_free?(insnPtr: number, count: number): void;
  _cs_option?(handle: number, type: number, value: number): number;
  _cs_errno?(handle: number): number;
  ccall(ident: string, returnType: string | null, argTypes: readonly string[], args: readonly unknown[]): number;
  cwrap?(ident: string, returnType: string | null, argTypes: readonly string[]): (...args: unknown[]) => unknown;
  getValue(ptr: number, type: string): number;
  setValue(ptr: number, value: number, type: string): void;
  UTF8ToString(ptr: number, maxBytesToRead?: number): string;
  HEAPU8: Uint8Array;
  HEAP32: Int32Array;
  HEAPU32: Uint32Array;
  readonly ARCH_ARM64: number;
  readonly ARCH_X86: number;
  readonly ARCH_RISCV: number;
  readonly MODE_ARM: number;
  readonly MODE_64: number;
  readonly MODE_RISCV64: number;
  readonly MODE_RISCVC: number;
  readonly MODE_LITTLE_ENDIAN: number;
  [key: string]: unknown;
}
declare function MCapstone(options?: Record<string, unknown>): Promise<MCapstoneModule>;

interface GMGlobal {
  xmlHttpRequest?: (details: Record<string, unknown>) => unknown;
  getValue?: (key: string, defaultValue?: unknown) => Promise<unknown>;
  setValue?: (key: string, value: unknown) => Promise<void>;
  deleteValue?: (key: string) => Promise<void>;
  info?: Record<string, unknown>;
  [key: string]: unknown;
}
declare var GM: GMGlobal;

declare var Float16Array: Float32ArrayConstructor;

interface NodeProcessEnv {
  [key: string]: string | undefined;
}
interface NodeWritableStream {
  write(chunk: string | Uint8Array): boolean;
}
interface NodeProcess {
  readonly env: NodeProcessEnv;
  readonly stderr: NodeWritableStream;
  readonly stdout: NodeWritableStream;
  readonly versions?: { readonly node?: string; [key: string]: string | undefined };
  readonly hrtime?: { (): [number, number]; bigint(): bigint };
  getBuiltinModule?: (id: string) => Record<string, unknown> | undefined;
  cwd?: () => string;
}
declare var process: NodeProcess;

interface BufferConstructor {
  isBuffer(obj: unknown): obj is Uint8Array;
  from(value: string, encoding?: string): Uint8Array;
  from(value: ArrayBufferLike | ArrayLike<number>, byteOffset?: number, length?: number): Uint8Array;
  alloc(size: number, fill?: number | string): Uint8Array;
  allocUnsafe(size: number): Uint8Array;
  concat(list: readonly Uint8Array[], totalLength?: number): Uint8Array;
  byteLength(value: string | ArrayBufferView | ArrayBufferLike, encoding?: string): number;
}
declare var Buffer: BufferConstructor;

interface Error {
  code?: string | number;
  reason?: unknown;
  stale?: boolean;
  status?: number | string;
  stage?: string;
  detail?: unknown;
  details?: unknown;
  executionMayContinue?: boolean;
  operationId?: string;
  mismatches?: unknown;
  results?: unknown;
  log?: unknown;
  pinpointWorkerFallback?: unknown;
  identityStructureInvalid?: boolean;
  budgetReason?: string;
  patternIdentityStop?: boolean;
}

interface HexUiGlobal {
  router?: {
    navigate(path: string, options?: Record<string, unknown>): unknown;
    [key: string]: unknown;
  };
  actions?: {
    has?: (id: string) => boolean;
    register?: (...args: unknown[]) => unknown;
    has?: (id: string) => boolean;
    run?: (...args: unknown[]) => unknown;
    list?: (...args: unknown[]) => unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface HexAiGlobal {
  panel?: Element | null;
  open?: (...args: unknown[]) => unknown;
  close?: (...args: unknown[]) => unknown;
  ask?: (...args: unknown[]) => unknown;
  [key: string]: unknown;
}

interface Window {
  __hexUi?: HexUiGlobal;
  __hexAi?: HexAiGlobal;
  __app?: Record<string, unknown>;
}
