import assert from 'node:assert/strict';
import { fingerprintBinarySdk } from '../js/analysis/types/core/sdk-fingerprint.js';
import { scorePackAgainstFingerprint } from '../js/analysis/types/core/sdk-matcher.js';

  const fp = (dlls) => fingerprintBinarySdk({ format:'pe', arch:'x86_64', dlls });
  const pack = { id:'msvcrt-control', category:'runtime', matchRules:{ platforms:['windows'], libc:'msvcrt', dylibs:['msvcrt.dll'] } };
  const original = scorePackAgainstFingerprint(pack, fp(['msvcrt.dll']));
  assert.equal(original.qualified, true);
  for (const name of ['myucrtbase.dll','ucrtbase.dll.backup','my-api-ms-win-crt-runtime-l1-1-0.dll','ucrtbase-helper.dll','C:/ucrtbase.dll/other.dll']) {
    const candidate = fp(['msvcrt.dll',name]);
    assert.equal(candidate.libc,'msvcrt',name);
    assert.equal(scorePackAgainstFingerprint(pack,candidate).score,original.score,name);
  }
  for (const name of ['UCRTBASE.DLL','ucrtbased.dll','C:/Windows/System32/api-ms-win-crt-runtime-l1-1-0.dll']) {
    assert.equal(fp(['msvcrt.dll',name]).libc,'ucrt',name);
  }
  assert.equal(fp(['C:/Windows/System32/VCRUNTIME140_1.DLL']).libc,'msvcrt');
  assert.equal(fp(['mymsvcrt.dll','vcruntime-helper.dll']).libc,'');

console.log('Windows CRT fingerprint regression: PASS');
