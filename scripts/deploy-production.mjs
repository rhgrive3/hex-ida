import { assertWorkersMain } from './write-deployment-identity.mjs';
import { withOutputRollback } from './output-rollback.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseJsonc } from './validate-auth-config.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const validatorPath = resolve(repoRoot, 'scripts/validate-auth-config.mjs');
const userscriptBuilderPath = resolve(repoRoot, 'scripts/build-userscript.mjs');
const deploymentIdentityPath = resolve(repoRoot, 'scripts/write-deployment-identity.mjs');
const wranglerPath = resolve(repoRoot, 'node_modules/wrangler/bin/wrangler.js');
const productionConfigPath = resolve(repoRoot, 'wrangler.jsonc');
const HANDOFF_CONFIG_NAME = 'wrangler.jsonc';
const HANDOFF_ENTRY_NAME = 'worker-entry.js';

export class SubprocessSignalError extends Error {
  constructor(label, signal) {
    super(`${label} terminated by signal ${signal}`);
    this.name = 'SubprocessSignalError';
    this.signal = signal;
  }
}

export function subprocessStatus(result, label) {
  if (result?.error) throw result.error;
  if (result?.signal) throw new SubprocessSignalError(label, result.signal);
  if (!Number.isInteger(result?.status)) throw new Error(`${label} returned no exit status`);
  return result.status;
}

function sameIdentity(left, right) {
  return left && right && String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino);
}

function sameFileMetadata(left, right) {
  if (!sameIdentity(left, right)) return false;
  if (left.size != null && right.size != null && String(left.size) !== String(right.size)) {
    return false;
  }
  if (left.mtimeNs != null && right.mtimeNs != null) {
    if (String(left.mtimeNs) !== String(right.mtimeNs)) return false;
  } else if (left.mtimeMs != null && right.mtimeMs != null) {
    if (Number(left.mtimeMs) !== Number(right.mtimeMs)) return false;
  }
  if (left.ctimeNs != null && right.ctimeNs != null) {
    if (String(left.ctimeNs) !== String(right.ctimeNs)) return false;
  } else if (left.ctimeMs != null && right.ctimeMs != null) {
    if (Number(left.ctimeMs) !== Number(right.ctimeMs)) return false;
  }
  return true;
}

function statDescriptor(fstatImpl, fd) {
  try {
    return fstatImpl(fd, { bigint: true });
  } catch {
    return fstatImpl(fd);
  }
}

export function closeDescriptorPreservingPrimary(closeImpl, fd, primaryError = null) {
  try {
    closeImpl(fd);
  } catch (closeError) {
    if (primaryError === null) throw closeError;
    return closeError;
  }
  return null;
}

function resolveEsbuildSync(esbuildImpl) {
  if (typeof esbuildImpl === 'function') return esbuildImpl;
  if (esbuildImpl && typeof esbuildImpl.buildSync === 'function') return esbuildImpl.buildSync.bind(esbuildImpl);
  let loaded;
  try {
    const require = createRequire(import.meta.url);
    loaded = require('esbuild');
  } catch (error) {
    throw new Error('Production deploy requires esbuild to bundle worker-entry.js.', { cause: error });
  }
  if (!loaded || typeof loaded.buildSync !== 'function') {
    throw new Error('Production deploy requires esbuild.buildSync to bundle worker-entry.js.');
  }
  return loaded.buildSync.bind(loaded);
}

function bundleWorkerEntrypointBytes(sourceBytes, resolveDir, esbuildImpl) {
  const buildSync = resolveEsbuildSync(esbuildImpl);
  const result = buildSync({
    stdin: {
      contents: sourceBytes.toString('utf8'),
      resolveDir,
      sourcefile: HANDOFF_ENTRY_NAME,
      loader: 'js',
    },
    absWorkingDir: resolveDir,
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers'],
  });
  const output = result?.outputFiles?.[0];
  const contents = output?.contents ?? (typeof output?.text === 'string' ? Buffer.from(output.text, 'utf8') : null);
  if (!contents || contents.length === 0) {
    throw new Error('Production worker entrypoint bundling produced no output.');
  }
  return Buffer.from(contents);
}

function stripWranglerBuildCommandBytes(approvedConfig) {
  const cloned = structuredClone(approvedConfig);
  if (cloned && typeof cloned === 'object' && cloned.build && typeof cloned.build === 'object') {
    delete cloned.build.command;
    if (Object.keys(cloned.build).length === 0) delete cloned.build;
  }
  return Buffer.from(`${JSON.stringify(cloned, null, 2)}
`, 'utf8');
}

export function describeDeployError(error) {
  if (!(error instanceof Error)) return 'Production deploy failed.';
  return error instanceof AggregateError
    ? [error.message, ...error.errors.map(describeDeployError)].join('\n')
    : error.message;
}

export function runPrebuild(run, root = repoRoot) {
  const outputs = ['dist', '.runtime-build', 'userscript/hex.user.template.js',
    'userscript/release-version.json', 'js/userscript/deployment-identity.generated.js'];
  // Exclude standalone publishers throughout snapshot, both steps and recovery.
  const lock = resolve(root, '.tmp-dist-previous');
  fs.mkdirSync(lock, { mode: 0o700 });
  try {
    fs.writeFileSync(resolve(lock, `parent-${process.pid}`), '', { flag: 'wx' });
    const env = { ...process.env, HEX_PREBUILD_LOCK: lock, HEX_PRODUCTION_DEPLOY: '1' };
    return withOutputRollback(root, 'production', outputs.map(file => resolve(root, file)), () => {
      for (const [script, label] of [[userscriptBuilderPath, 'userscript'], [deploymentIdentityPath, 'deployment identity']]) {
        const result = run(process.execPath, [script], { cwd: root, stdio: 'inherit', env });
        const status = subprocessStatus(result, `Production ${label} prebuild`);
        if (status !== 0) return status;
      }
      return 0;
    });
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

export function runProductionDeploy({
  run = spawnSync,
  args = [],
  configPath = productionConfigPath,
  readFileSync = fs.readFileSync,
  openSync = fs.openSync,
  writeFileSync = fs.writeFileSync,
  closeSync = fs.closeSync,
  readSnapshotSync = fs.readFileSync,
  lstatSync = fs.lstatSync,
  fstatSync = fs.fstatSync,
  fchmodSync = fs.fchmodSync,
  mkdirSync = fs.mkdirSync,
  linkSync = fs.linkSync,
  unlinkSync = fs.unlinkSync,
  rmSync = fs.rmSync,
  readdirSync = fs.readdirSync,
  readSync = fs.readSync,
  randomUUIDImpl = randomUUID,
  snapshotDirectory = repoRoot,
  prebuild = false,
  bundleEntrypoint = false,
  stripBuildCommand = false,
  esbuildImpl = null,
  onCleanupError = (error, details) => console.warn(
    details.deploymentCommitted
      ? `Production deployment succeeded, but snapshot cleanup failed: ${describeDeployError(error)}`
      : `Production deploy snapshot cleanup failed after status ${details.status}: ${describeDeployError(error)}`,
  ),
} = {}) {
  if (args.length) throw new Error('Production deploy does not accept Wrangler config or environment overrides; edit wrangler.jsonc and retry.');
  if (process.platform !== 'linux') {
    throw new Error('Production deploy requires Linux /proc file-descriptor handoff support.');
  }

  const rawApprovedBytes = Buffer.from(readFileSync(configPath));
  const approvedConfig = parseJsonc(rawApprovedBytes.toString('utf8'));
  const approvedAssetsDirectory = approvedConfig?.assets?.directory;
  if (approvedAssetsDirectory !== './dist' && approvedAssetsDirectory !== 'dist') {
    throw new Error('Production assets directory must be ./dist.');
  }
  const approvedBytes = stripBuildCommand
    ? stripWranglerBuildCommandBytes(approvedConfig)
    : rawApprovedBytes;
  const configRoot = dirname(resolve(configPath));

  if (prebuild) {
    const status = runPrebuild(run);
    if (status !== 0) return status;
  }
  const token = randomUUIDImpl();
  const snapshotPath = resolve(snapshotDirectory, `.wrangler.production-snapshot-${process.pid}-${token}.jsonc`);
  const handoffDirectoryPath = resolve(snapshotDirectory, `.wrangler.production-handoff-${process.pid}-${token}`);
  const handoffConfigPath = resolve(handoffDirectoryPath, HANDOFF_CONFIG_NAME);

  let ownsSnapshot = false;
  let snapshotIdentity = null;
  let ownsHandoffDirectory = false;
  let handoffDirectoryFd = null;
  let handoffDirectoryIdentity = null;
  let ownsHandoffConfig = false;
  let ownsHandoffEntrypoint = false;
  let parentStableConfigPath = null;
  let parentStableMainPath = null;
  let primaryError = null;
  let status = null;
  let deploymentAttempted = false;

  try {
    const writeFd = openSync(snapshotPath, 'wx', 0o400);
    ownsSnapshot = true;
    try {
      writeFileSync(writeFd, approvedBytes);
    } finally {
      closeSync(writeFd);
    }

    const snapshotEntry = lstatSync(snapshotPath);
    if (snapshotEntry.isSymbolicLink() || !snapshotEntry.isFile()) throw new Error('Production config snapshot is not a regular file.');
    snapshotIdentity = { dev: snapshotEntry.dev, ino: snapshotEntry.ino };

    mkdirSync(handoffDirectoryPath, { mode: 0o700 });
    ownsHandoffDirectory = true;
    const handoffDirectoryEntry = lstatSync(handoffDirectoryPath);
    if (handoffDirectoryEntry.isSymbolicLink() || !handoffDirectoryEntry.isDirectory()) {
      throw new Error('Production config handoff path is not a real directory.');
    }

    const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
    handoffDirectoryFd = openSync(handoffDirectoryPath, directoryFlags);
    const openedDirectory = fstatSync(handoffDirectoryFd);
    if (!openedDirectory.isDirectory() || !sameIdentity(openedDirectory, handoffDirectoryEntry)) {
      throw new Error('Production config handoff directory identity changed before lock.');
    }
    handoffDirectoryIdentity = { dev: openedDirectory.dev, ino: openedDirectory.ino };
    parentStableConfigPath = `/proc/self/fd/${handoffDirectoryFd}/${HANDOFF_CONFIG_NAME}`;

    // Publish the approved inode through the already-open directory rather than
    // resolving the handoff directory pathname again. If the source snapshot
    // races, the inode comparison below fails closed before validation.
    linkSync(snapshotPath, parentStableConfigPath);
    ownsHandoffConfig = true;
    const handoffEntry = lstatSync(parentStableConfigPath);
    if (handoffEntry.isSymbolicLink() || !handoffEntry.isFile() || !sameIdentity(handoffEntry, snapshotEntry)) {
      throw new Error('Production config handoff file is not the approved snapshot inode.');
    }

    const approvedMain = approvedConfig?.main;
    if (approvedMain !== './worker-entry.js' && approvedMain !== 'worker-entry.js') {
      throw new Error('Production worker entrypoint must be worker-entry.js.');
    }
    const mainCandidate = resolve(configRoot, approvedMain);
    let mainEntry;
    try {
      mainEntry = lstatSync(mainCandidate);
    } catch (error) {
      throw new Error('Production worker entrypoint provenance could not be established.', { cause: error });
    }
    if (mainEntry.isSymbolicLink() || !mainEntry.isFile()) {
      throw new Error('Production worker entrypoint must be a real regular file.');
    }
    const mainFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
    const mainFd = openSync(mainCandidate, mainFlags);
    try {
      const openedMain = statDescriptor(fstatSync, mainFd);
      if (!openedMain.isFile() || !sameIdentity(openedMain, mainEntry)) {
        throw new Error('Production worker entrypoint identity changed before snapshot.');
      }

      // A hardlink would only stabilize the inode name: in-place writes through
      // the workspace path would still mutate the bytes Wrangler later reads.
      // Snapshot the bytes from the already-open validated file into a distinct
      // handoff inode instead.
      const approvedMainBytes = Buffer.from(readSnapshotSync(mainFd));
      const afterReadMain = statDescriptor(fstatSync, mainFd);
      if (!afterReadMain.isFile()
          || !sameFileMetadata(openedMain, afterReadMain)) {
        throw new Error('Production worker entrypoint changed while snapshotting.');
      }

      const handoffMainBytes = bundleEntrypoint
        ? bundleWorkerEntrypointBytes(approvedMainBytes, configRoot, esbuildImpl)
        : approvedMainBytes;

      parentStableMainPath = `/proc/self/fd/${handoffDirectoryFd}/${HANDOFF_ENTRY_NAME}`;
      const stableMainFd = openSync(parentStableMainPath, 'wx', 0o400);
      ownsHandoffEntrypoint = true;
      try {
        writeFileSync(stableMainFd, handoffMainBytes);
      } finally {
        closeSync(stableMainFd);
      }

      const stableMainEntry = lstatSync(parentStableMainPath);
      if (stableMainEntry.isSymbolicLink()
          || !stableMainEntry.isFile()
          || sameIdentity(stableMainEntry, openedMain)) {
        throw new Error('Production worker entrypoint handoff is not an independent regular snapshot.');
      }
      const stableMainBytes = Buffer.from(readSnapshotSync(parentStableMainPath));
      if (!stableMainBytes.equals(handoffMainBytes)) {
        throw new Error('Production worker entrypoint snapshot changed before validation.');
      }
    } finally {
      closeSync(mainFd);
    }

    // Create every direct handoff entry before removing write permission from
    // the parent. The asset tree itself can still be populated through this
    // child directory after the parent is locked.
    const handoffAssetsDirName = 'assets-snapshot';
    const handoffAssetsPath = `/proc/self/fd/${handoffDirectoryFd}/${handoffAssetsDirName}`;
    mkdirSync(handoffAssetsPath, { mode: 0o700 });

    // Once locked, ordinary processes with workspace write access cannot swap
    // the config entry. The child receives the directory descriptor directly,
    // so replacing/renaming any ancestor pathname cannot redirect its lookup.
    fchmodSync(handoffDirectoryFd, 0o500);
    const lockedDirectory = fstatSync(handoffDirectoryFd);
    if ((lockedDirectory.mode & 0o222) !== 0 || !sameIdentity(lockedDirectory, handoffDirectoryEntry)) {
      throw new Error('Production config handoff directory could not be write-locked.');
    }
    const lockedBytes = Buffer.from(readSnapshotSync(parentStableConfigPath));
    if (!lockedBytes.equals(approvedBytes)) throw new Error('Production config handoff changed before validation.');

    // Remove the original writable-workspace pathname only if it still names
    // our inode. A replacement belongs to another actor and must never be
    // removed by cleanup or publication logic.
    let currentSnapshot = null;
    try {
      currentSnapshot = lstatSync(snapshotPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (currentSnapshot && sameIdentity(currentSnapshot, snapshotIdentity)) unlinkSync(snapshotPath);
    ownsSnapshot = false;

    const inheritedDirectoryFd = 3;
    const stableConfigPath = `/proc/self/fd/${inheritedDirectoryFd}/${HANDOFF_CONFIG_NAME}`;
    const childOptions = { cwd: repoRoot, stdio: ['inherit', 'inherit', 'inherit', handoffDirectoryFd] };
    const validation = run(process.execPath, [validatorPath, `--config=${stableConfigPath}`], childOptions);
    const validationStatus = subprocessStatus(validation, 'Production auth validator');
    if (validationStatus !== 0) {
      status = validationStatus;
    } else {
      const beforeDeploy = Buffer.from(readSnapshotSync(parentStableConfigPath));
      if (!beforeDeploy.equals(approvedBytes)) throw new Error('Production config snapshot changed after validation.');

      // #9356 (Wrangler subprocesses): the launcher uses fd 3 for IPC,
      // and esbuild does not inherit the launcher's fds. Keep addressing
      // the locked snapshots held by this process until spawnSync returns.
      const deployDirectory = `/proc/${process.pid}/fd/${handoffDirectoryFd}`;

      const assetsCandidate = resolve(configRoot, approvedAssetsDirectory);
      let assetsEntry;
      try {
        assetsEntry = lstatSync(assetsCandidate);
      } catch (error) {
        throw new Error('Production assets directory provenance could not be established.', { cause: error });
      }
      if (assetsEntry.isSymbolicLink() || !assetsEntry.isDirectory()) {
        throw new Error('Production assets path must be a real directory.');
      }

      const assetsFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
      const assetsFd = openSync(assetsCandidate, assetsFlags);
      let assetsPrimaryError = null;
      try {
        const openedAssets = fstatSync(assetsFd);
        if (!openedAssets.isDirectory() || !sameIdentity(openedAssets, assetsEntry)) {
          throw new Error('Production assets directory identity changed before deployment.');
        }

        const copyTree = (srcDir, dstDir) => {
          const entries = readdirSync(srcDir, { withFileTypes: true });
          for (const entry of entries) {
            const isDir = entry.isDirectory();
            const isReg = entry.isFile();
            if (!isDir && !isReg) {
              // Pre-existing symlink entries stay skipped as today
              continue;
            }

            const srcChild = resolve(srcDir, entry.name);
            const dstChild = resolve(dstDir, entry.name);

            let childLstat;
            try {
              childLstat = lstatSync(srcChild);
            } catch (err) {
              const mismatchErr = new Error(`Asset child ${srcChild} disappeared or cannot be stated: ${err.message}`, { cause: err });
              mismatchErr.code = 'DEPLOY_ASSET_CHILD_CHANGED';
              throw mismatchErr;
            }

            if (isDir) {
              if (childLstat.isSymbolicLink() || !childLstat.isDirectory()) {
                const err = new Error(`Asset directory child ${srcChild} kind mismatch with Dirent`);
                err.code = 'DEPLOY_ASSET_CHILD_CHANGED';
                throw err;
              }
              const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
              let childDirFd;
              try {
                childDirFd = openSync(srcChild, dirFlags);
              } catch (err) {
                const openErr = new Error(`Asset directory ${srcChild} failed no-follow open: ${err.message}`, { cause: err });
                openErr.code = 'DEPLOY_ASSET_CHILD_CHANGED';
                throw openErr;
              }
              let childDirPrimaryError = null;
              try {
                const openedDirStat = statDescriptor(fstatSync, childDirFd);
                if (!openedDirStat.isDirectory() || !sameIdentity(openedDirStat, childLstat)) {
                  const err = new Error(`Asset directory child ${srcChild} identity mismatch with lstat`);
                  err.code = 'DEPLOY_ASSET_CHILD_CHANGED';
                  throw err;
                }
                mkdirSync(dstChild, { mode: 0o700 });
                copyTree(`/proc/self/fd/${childDirFd}`, dstChild);
                const postRecurseStat = statDescriptor(fstatSync, childDirFd);
                // Recursion enumerates by pathname: the path must still name the
                // opened directory afterwards, or a swapped-in symlink could have
                // redirected the nested traversal.
                let postRecursePathStat = null;
                try { postRecursePathStat = lstatSync(srcChild); } catch {}
                if (!postRecurseStat.isDirectory() || !sameIdentity(postRecurseStat, openedDirStat)
                    || !postRecursePathStat || postRecursePathStat.isSymbolicLink()
                    || !sameIdentity(postRecursePathStat, openedDirStat)) {
                  const err = new Error(`Asset directory child ${srcChild} identity changed after recursion`);
                  err.code = 'DEPLOY_ASSET_CHILD_CHANGED';
                  throw err;
                }
              } catch (error) {
                childDirPrimaryError = error;
                throw error;
              } finally {
                closeDescriptorPreservingPrimary(closeSync, childDirFd, childDirPrimaryError);
              }
            } else if (isReg) {
              if (childLstat.isSymbolicLink() || !childLstat.isFile()) {
                const err = new Error(`Asset file child ${srcChild} kind mismatch with Dirent`);
                err.code = 'DEPLOY_ASSET_CHILD_CHANGED';
                throw err;
              }
              const fileFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
              let fileFd;
              try {
                fileFd = openSync(srcChild, fileFlags);
              } catch (err) {
                const openErr = new Error(`Asset file ${srcChild} failed no-follow open: ${err.message}`, { cause: err });
                openErr.code = 'DEPLOY_ASSET_CHILD_CHANGED';
                throw openErr;
              }
              let filePrimaryError = null;
              try {
                const openedFileStat = statDescriptor(fstatSync, fileFd);
                if (!openedFileStat.isFile() || !sameIdentity(openedFileStat, childLstat)) {
                  const err = new Error(`Asset file child ${srcChild} identity mismatch with lstat`);
                  err.code = 'DEPLOY_ASSET_CHILD_CHANGED';
                  throw err;
                }
                const chunks = [];
                const bufSize = 64 * 1024;
                const buffer = Buffer.alloc(bufSize);
                while (true) {
                  const bytesRead = readSync(fileFd, buffer, 0, bufSize, null);
                  if (bytesRead === 0) break;
                  chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
                }
                const fileData = Buffer.concat(chunks);
                const postReadStat = statDescriptor(fstatSync, fileFd);
                if (!postReadStat.isFile() || !sameFileMetadata(openedFileStat, postReadStat)) {
                  const err = new Error(`Asset file child ${srcChild} changed while reading`);
                  err.code = 'DEPLOY_ASSET_CHILD_CHANGED';
                  throw err;
                }
                writeFileSync(dstChild, fileData);
              } catch (error) {
                filePrimaryError = error;
                throw error;
              } finally {
                closeDescriptorPreservingPrimary(closeSync, fileFd, filePrimaryError);
              }
            }
          }
        };
        const stableAssetsSourcePath = `/proc/self/fd/${assetsFd}`;
        copyTree(stableAssetsSourcePath, handoffAssetsPath);

        const snapshotAssetsFd = openSync(handoffAssetsPath, assetsFlags);
        let snapshotAssetsPrimaryError = null;
        try {
          const deploymentArgs = [
            wranglerPath,
            'deploy',
            `${deployDirectory}/${HANDOFF_ENTRY_NAME}`,
            '--config',
            `${deployDirectory}/${HANDOFF_CONFIG_NAME}`,
            '--assets',
            `/proc/${process.pid}/fd/${snapshotAssetsFd}`,
          ];
          const deploymentOptions = {
            ...childOptions,
            stdio: ['inherit', 'inherit', 'inherit', handoffDirectoryFd, snapshotAssetsFd],
          };

          // Recheck after snapshotting: main can move while Wrangler's inputs are prepared.
          assertWorkersMain(process.env);
          deploymentAttempted = true;
          const deployment = run(process.execPath, deploymentArgs, deploymentOptions);
          status = subprocessStatus(deployment, 'Wrangler deployment');
        } catch (error) {
          snapshotAssetsPrimaryError = error;
          throw error;
        } finally {
          closeDescriptorPreservingPrimary(closeSync, snapshotAssetsFd, snapshotAssetsPrimaryError);
        }
      } catch (error) {
        assetsPrimaryError = error;
        throw error;
      } finally {
        closeDescriptorPreservingPrimary(closeSync, assetsFd, assetsPrimaryError);
      }
    }
  } catch (error) {
    primaryError = error;
  }

  const cleanupErrors = [];
  const recordCleanup = (fn) => {
    try { fn(); } catch (error) { cleanupErrors.push(error); }
  };

  if (handoffDirectoryFd !== null) {
    // Re-enable owner writes on the exact opened directory so cleanup itself
    // does not depend on a potentially replaced pathname.
    recordCleanup(() => fchmodSync(handoffDirectoryFd, 0o700));
    if (ownsHandoffConfig && parentStableConfigPath) {
      recordCleanup(() => rmSync(parentStableConfigPath, { force: true }));
      ownsHandoffConfig = false;
    }
    if (ownsHandoffEntrypoint && parentStableMainPath) {
      recordCleanup(() => rmSync(parentStableMainPath, { force: true }));
      ownsHandoffEntrypoint = false;
    }
    recordCleanup(() => rmSync(`/proc/self/fd/${handoffDirectoryFd}/assets-snapshot`, { recursive: true, force: true }));

    // If removing a stable handoff entry failed, leave the directory in place rather
    // than stacking a second derivative cleanup error on the same root cause.
    if (cleanupErrors.length === 0 && ownsHandoffDirectory && handoffDirectoryIdentity) {
      recordCleanup(() => {
        let current = null;
        try { current = lstatSync(handoffDirectoryPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
        if (current && sameIdentity(current, handoffDirectoryIdentity)) rmSync(handoffDirectoryPath, { recursive: true, force: true });
      });
      ownsHandoffDirectory = false;
    }
    recordCleanup(() => closeSync(handoffDirectoryFd));
    handoffDirectoryFd = null;
  } else if (ownsHandoffDirectory) {
    recordCleanup(() => rmSync(handoffDirectoryPath, { recursive: true, force: true }));
    ownsHandoffDirectory = false;
  }

  if (ownsSnapshot) {
    recordCleanup(() => {
      let current = null;
      try { current = lstatSync(snapshotPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      if (current && (!snapshotIdentity || sameIdentity(current, snapshotIdentity))) rmSync(snapshotPath, { force: true });
    });
  }

  const cleanupError = cleanupErrors.length === 0
    ? null
    : cleanupErrors.length === 1
      ? cleanupErrors[0]
      : new AggregateError(cleanupErrors, 'Multiple production deploy snapshot cleanup operations failed.');

  if (primaryError) {
    if (cleanupError) {
      const errors = cleanupError instanceof AggregateError ? cleanupError.errors : [cleanupError];
      throw new AggregateError([primaryError, ...errors], 'Production deploy failed and snapshot cleanup also failed.');
    }
    throw primaryError;
  }
  if (cleanupError) {
    onCleanupError?.(cleanupError, {
      snapshotPath,
      handoffDirectoryPath,
      status,
      deploymentAttempted,
      deploymentCommitted: deploymentAttempted && status === 0,
    });
  }
  return status;
}

export function main(args = process.argv.slice(2), {
  run = spawnSync,
  reportError = console.error,
  prebuild = run === spawnSync,
  bundleEntrypoint = run === spawnSync,
  stripBuildCommand = run === spawnSync,
  esbuildImpl = null,
} = {}) {
  try {
    return runProductionDeploy({
      args,
      run,
      prebuild,
      bundleEntrypoint,
      stripBuildCommand,
      esbuildImpl,
    });
  } catch (error) {
    reportError(describeDeployError(error));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
