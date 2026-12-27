import path from 'node:path';
import { devNull } from 'node:os';
// Opt-in compiler cache only; does not suppress any execution test or gate.
// Never share this cache from an untrusted PR into a trusted release/main job.
export function compilerCommand(compiler,args,env=process.env,platform=process.platform){
  if(typeof compiler!=='string'||!compiler||compiler.startsWith('-')||!Array.isArray(args)||!args.every(a=>typeof a==='string'))throw Error('invalid compiler invocation');
  if(env.HEX_CI_CCACHE!=='1'||!args.includes('-c'))return {command:compiler,args,env};
  // Do not enable direct mode or any sloppiness. Cache the compiler contents,
  // and do not use unreviewed per-user config or remote cache endpoints.
  // #10194 B-R5-002: C:\cache is absolute only on Windows. Reject drive
  // relative paths and mixed-separator traversal (tests/ci/issue-10194-build-audit.test.mjs).
  const dir=env.CCACHE_DIR;
  const absolute=typeof dir==='string' && (platform==='win32'
    ? path.win32.isAbsolute(dir) && path.win32.parse(dir).root.length>1
    : path.posix.isAbsolute(dir));
  if(!absolute||dir.split(/[\\/]/).includes('..'))throw Error('HEX_CI_CCACHE=1 requires an explicit absolute CCACHE_DIR');
  const clean={...env};
  for(const k of Object.keys(clean))if(k.startsWith('CCACHE_')&&k!=='CCACHE_DIR')delete clean[k];
  Object.assign(clean,{CCACHE_CONFIGPATH:devNull,CCACHE_COMPILERCHECK:'content',CCACHE_NODIRECT:'1',CCACHE_SLOPPINESS:''});
  return {command:'ccache',args:[compiler,...args],env:clean};
}
