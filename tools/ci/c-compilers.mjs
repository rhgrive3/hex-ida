// PR #10308: compilation tests and their registry preflight must agree.
// An explicit CC is an executable name/path (not a shell command); never
// discard a broken override or claim a compilation passed without a compiler.
import { spawnSync } from 'node:child_process';

export function availableCCompilers(env = process.env) {
  const present = command => {
    const { status, error } = spawnSync(command, ['--version'], { env, stdio:'ignore' });
    return !error && status === 0;
  };
  if (env.CC) return present(env.CC) ? [env.CC] : [];
  const named = ['clang', 'gcc'].filter(present);
  return named.length ? named : present('cc') ? ['cc'] : [];
}

export function requireCCompilers(env = process.env) {
  const compilers = availableCCompilers(env);
  if (!compilers.length) throw new Error('C compiler required: ' + (env.CC || 'clang, gcc or cc'));
  return compilers;
}
