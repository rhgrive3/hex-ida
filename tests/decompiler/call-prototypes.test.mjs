import test from 'node:test';
import assert from 'node:assert/strict';

import {
  callArgumentIndices,
  knownCallPrototype,
  knownCallSignature,
  normalizeExternalSymbol,
} from '../../js/decompiler/call-prototypes.js';
import { idaStyleText } from '../../js/decompiler/ida-style.js';

test('W7-L8: POSIX pthread & semaphore prototypes and typed signatures', () => {
  const cases = [
    ['pthread_create', 4, 'int', ['ptr', 'ptr', 'ptr', 'ptr']],
    ['pthread_join', 2, 'int', ['size', 'ptr']],
    ['pthread_detach', 1, 'int', ['size']],
    ['pthread_cancel', 1, 'int', ['size']],
    ['pthread_self', 0, 'size', []],
    ['pthread_equal', 2, 'int', ['size', 'size']],
    ['pthread_exit', 1, 'void', ['ptr']],
    ['pthread_mutex_init', 2, 'int', ['ptr', 'ptr']],
    ['pthread_mutex_destroy', 1, 'int', ['ptr']],
    ['pthread_mutex_lock', 1, 'int', ['ptr']],
    ['pthread_mutex_trylock', 1, 'int', ['ptr']],
    ['pthread_mutex_timedlock', 2, 'int', ['ptr', 'ptr']],
    ['pthread_mutex_unlock', 1, 'int', ['ptr']],
    ['pthread_cond_init', 2, 'int', ['ptr', 'ptr']],
    ['pthread_cond_destroy', 1, 'int', ['ptr']],
    ['pthread_cond_wait', 2, 'int', ['ptr', 'ptr']],
    ['pthread_cond_timedwait', 3, 'int', ['ptr', 'ptr', 'ptr']],
    ['pthread_cond_signal', 1, 'int', ['ptr']],
    ['pthread_cond_broadcast', 1, 'int', ['ptr']],
    ['pthread_rwlock_init', 2, 'int', ['ptr', 'ptr']],
    ['pthread_rwlock_rdlock', 1, 'int', ['ptr']],
    ['pthread_rwlock_wrlock', 1, 'int', ['ptr']],
    ['pthread_rwlock_unlock', 1, 'int', ['ptr']],
    ['pthread_once', 2, 'int', ['ptr', 'ptr']],
    ['pthread_key_create', 2, 'int', ['ptr', 'ptr']],
    ['pthread_getspecific', 1, 'ptr', ['int']],
    ['pthread_setspecific', 2, 'int', ['int', 'ptr']],
    ['sem_init', 3, 'int', ['ptr', 'int', 'int']],
    ['sem_wait', 1, 'int', ['ptr']],
    ['sem_post', 1, 'int', ['ptr']],
  ];
  for (const [name, arity, retType, paramTypes] of cases) {
    const sig = knownCallSignature(name);
    assert.ok(sig, `expected signature for ${name}`);
    assert.equal(sig.arity, arity, `${name} arity`);
    assert.equal(sig.variadic, false, `${name} fixed arity`);
    assert.equal(sig.retType, retType, `${name} retType`);
    assert.deepEqual(sig.paramTypes, paramTypes, `${name} paramTypes`);
    assert.equal(callArgumentIndices({ name }).length, arity, `${name} callArgumentIndices`);
  }
});

test('W7-L8: POSIX mman, signal, setjmp, process, stat, IPC, and time signatures', () => {
  const fixedCases = [
    ['mmap', 6, 'ptr', ['ptr', 'size', 'int', 'int', 'int', 'long']],
    ['mmap64', 6, 'ptr', ['ptr', 'size', 'int', 'int', 'int', 'long']],
    ['munmap', 2, 'int', ['ptr', 'size']],
    ['mprotect', 3, 'int', ['ptr', 'size', 'int']],
    ['signal', 2, 'ptr', ['int', 'ptr']],
    ['sigaction', 3, 'int', ['int', 'ptr', 'ptr']],
    ['raise', 1, 'int', ['int']],
    ['kill', 2, 'int', ['int', 'int']],
    ['alarm', 1, 'int', ['int']],
    ['_setjmp', 1, 'int', ['ptr']],
    ['__longjmp_chk', 2, 'void', ['ptr', 'int']],
    ['wait', 1, 'int', ['ptr']],
    ['waitpid', 3, 'int', ['int', 'ptr', 'int']],
    ['sysconf', 1, 'long', ['int']],
    ['__getauxval', 1, 'size', ['size']],
    ['stat', 2, 'int', ['ptr', 'ptr']],
    ['fstat', 2, 'int', ['int', 'ptr']],
    ['lstat', 2, 'int', ['ptr', 'ptr']],
    ['ftok', 2, 'int', ['ptr', 'int']],
    ['shmget', 3, 'int', ['int', 'size', 'int']],
    ['shmat', 3, 'ptr', ['int', 'ptr', 'int']],
    ['shmdt', 1, 'int', ['ptr']],
    ['shmctl', 3, 'int', ['int', 'int', 'ptr']],
    ['fileno', 1, 'int', ['ptr']],
    ['time', 1, 'long', ['ptr']],
    ['clock_gettime', 2, 'int', ['int', 'ptr']],
    ['dlopen', 2, 'ptr', ['ptr', 'int']],
    ['dlsym', 2, 'ptr', ['ptr', 'ptr']],
    ['epoll_ctl', 4, 'int', ['int', 'int', 'int', 'ptr']],
    ['epoll_wait', 4, 'int', ['int', 'ptr', 'int', 'int']],
  ];
  for (const [name, arity, retType, paramTypes] of fixedCases) {
    const sig = knownCallSignature(name);
    assert.ok(sig, `expected signature for ${name}`);
    assert.equal(sig.arity, arity, `${name} arity`);
    assert.equal(sig.variadic, false, `${name} fixed`);
    assert.equal(sig.retType, retType, `${name} retType`);
    assert.deepEqual(sig.paramTypes, paramTypes, `${name} paramTypes`);
  }

  const variadicCases = [
    ['__printf_chk', 2, 'int', ['int', 'ptr']],
    ['__fprintf_chk', 3, 'int', ['ptr', 'int', 'ptr']],
    ['__sprintf_chk', 4, 'int', ['ptr', 'int', 'size', 'ptr']],
    ['__snprintf_chk', 5, 'int', ['ptr', 'size', 'int', 'size', 'ptr']],
    ['open', 2, 'int', ['ptr', 'int']],
    ['openat', 3, 'int', ['int', 'ptr', 'int']],
    ['fcntl', 2, 'int', ['int', 'int']],
    ['ioctl', 2, 'int', ['int', 'size']],
    ['execl', 2, 'int', ['ptr', 'ptr']],
    ['syscall', 1, 'long', ['long']],
  ];
  for (const [name, arity, retType, paramTypes] of variadicCases) {
    const sig = knownCallSignature(name);
    assert.ok(sig, `expected variadic signature for ${name}`);
    assert.equal(sig.arity, arity, `${name} min arity`);
    assert.equal(sig.variadic, true, `${name} variadic`);
    assert.equal(sig.retType, retType, `${name} retType`);
    assert.deepEqual(sig.paramTypes, paramTypes, `${name} paramTypes`);
  }
});

test('W7-L8: C++ Itanium ABI runtime prototypes and signatures', () => {
  const cases = [
    ['__cxa_allocate_exception', 1, 'ptr', ['size']],
    ['__cxa_free_exception', 1, 'void', ['ptr']],
    ['__cxa_throw', 3, 'void', ['ptr', 'ptr', 'ptr']],
    ['__cxa_rethrow', 0, 'void', []],
    ['__cxa_begin_catch', 1, 'ptr', ['ptr']],
    ['__cxa_end_catch', 0, 'void', []],
    ['__cxa_atexit', 3, 'int', ['ptr', 'ptr', 'ptr']],
    ['__cxa_bad_typeid', 0, 'void', []],
    ['__cxa_throw_bad_array_new_length', 0, 'void', []],
    ['__dynamic_cast', 4, 'ptr', ['ptr', 'ptr', 'ptr', 'long']],
    ['_Unwind_Resume', 1, 'void', ['ptr']],
    ['std::terminate', 0, 'void', []],
    ['std::type_info::name', 1, 'ptr', ['ptr']],
    ['_Znwm', 1, 'ptr', ['size']],
    ['_Znam', 1, 'ptr', ['size']],
    ['_ZdlPv', 1, 'void', ['ptr']],
    ['_ZdaPv', 1, 'void', ['ptr']],
    ['_ZdlPvm', 2, 'void', ['ptr', 'size']],
    ['_ZdaPvm', 2, 'void', ['ptr', 'size']],
  ];
  for (const [name, arity, retType, paramTypes] of cases) {
    const sig = knownCallSignature(name);
    assert.ok(sig, `expected signature for ${name}`);
    assert.equal(sig.arity, arity, `${name} arity`);
    assert.equal(sig.retType, retType, `${name} retType`);
    assert.deepEqual(sig.paramTypes, paramTypes, `${name} paramTypes`);
  }
  assert.equal(normalizeExternalSymbol('j___cxa_begin_catch@PLT'), 'cxa_begin_catch');
  assert.equal(knownCallPrototype('__cxa_begin_catch')?.arity, 1);
});

test('W7-L8: downstream idaStyleText drops redundant casts via new prototypes without breaking POSIX int guards', () => {
  const cxaCode = [
    'int test_catch(void)',
    '{',
    '    int v1;',
    '    v1 = *(_DWORD *)(unsigned __int64)__cxa_begin_catch();',
    '    __cxa_end_catch();',
    '    return v1;',
    '}',
  ].join('\n');
  const styledCxa = idaStyleText(cxaCode).code;
  assert.match(styledCxa, /\*\(_DWORD \*\)__cxa_begin_catch\(\)/);
  assert.doesNotMatch(styledCxa, /\(unsigned __int64\)__cxa_begin_catch/);

  const waitpidCode = [
    'int test_wait(void)',
    '{',
    '    unsigned __int64 v1;',
    '    int status;',
    '    v1 = fork();',
    '    if ( (int)v1 <= 0 )',
    '        return -1;',
    '    waitpid((int)v1, &status, 0);',
    '    return 0;',
    '}',
  ].join('\n');
  const styledWait = idaStyleText(waitpidCode).code;
  assert.match(styledWait, /waitpid\(v1, &status, 0\)/);
  assert.doesNotMatch(styledWait, /waitpid\(\(int\)v1/);

  // Guard: POSIX int-returning calls not in KNOWN_INT_RET_RE keep explicit (int) cast on direct call comparison
  const posixGuard = [
    'int test_stat(const char *p, void *buf)',
    '{',
    '    if ( (int)stat(p, buf) < 0 )',
    '        return -1;',
    '    return 0;',
    '}',
  ].join('\n');
  const styledStat = idaStyleText(posixGuard).code;
  assert.match(styledStat, /\(int\)stat\(/);
});
