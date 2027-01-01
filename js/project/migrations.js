export class ProjectMigrationError extends Error {
  constructor(message, { code = "HEX_PROJECT_MIGRATION_ERROR", fromVersion = null, toVersion = null } = {}) {
    super(message);
    this.name = "ProjectMigrationError";
    this.code = code;
    this.fromVersion = fromVersion;
    this.toVersion = toVersion;
  }
}

export const PROJECT_MIGRATIONS = Object.freeze({
  1(project) {
    // REG-PROJECT-V1-USER-SECTION (tests/project-migration-contract.mjs):
    // user: [] in a v1 project must be rejected, not erased by migration.
    const user = project?.user;
    if (user != null && (typeof user !== 'object' || Array.isArray(user))) {
      throw new ProjectMigrationError('project.user must be an object', {
        code: 'HEX_PROJECT_INVALID_SECTION', fromVersion: 1, toVersion: 2,
      });
    }
    const sourceUser = user ?? {};
    const hasVars = Object.prototype.hasOwnProperty.call(sourceUser, 'vars') || Object.prototype.hasOwnProperty.call(sourceUser, 'varNames');
    return {
      ...project,
      version: 2,
      user: {
        ...sourceUser,
        vars: hasVars ? (sourceUser.vars ?? sourceUser.varNames ?? []) : [],
        varsPresent: hasVars,
      },
    };
  },
});

const DEFAULT_PROJECT_VERSION = Math.max(1, ...Object.keys(PROJECT_MIGRATIONS).map((k) => Number(k) + 1));

export function migrateHexProject(raw, {
  currentVersion = DEFAULT_PROJECT_VERSION,
  migrations = PROJECT_MIGRATIONS,
} = {}) {
  if (!Number.isInteger(currentVersion) || currentVersion < 1) {
    throw new ProjectMigrationError(
      `invalid target project version: ${currentVersion}`,
      { code: "HEX_PROJECT_MIGRATION_INVALID", toVersion: currentVersion }
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const rawVersion = raw.version;
  if (!Number.isInteger(rawVersion) || rawVersion < 1) return raw;
  if (rawVersion > currentVersion) {
    throw new ProjectMigrationError(
      `project version ${rawVersion} is newer than supported version ${currentVersion}`,
      { code: "HEX_PROJECT_FUTURE_VERSION", fromVersion: rawVersion, toVersion: currentVersion }
    );
  }
  let working = raw;
  let version = rawVersion;
  while (version < currentVersion) {
    const migration = migrations[version];
    if (typeof migration !== "function") {
      throw new ProjectMigrationError(
        `missing project migration ${version} -> ${version + 1}`,
        { code: "HEX_PROJECT_MIGRATION_MISSING", fromVersion: version, toVersion: version + 1 }
      );
    }
    const next = migration(working);
    if (!next || typeof next !== "object" || Array.isArray(next) || next.version !== version + 1) {
      throw new ProjectMigrationError(
        `invalid project migration result for ${version} -> ${version + 1}`,
        { code: "HEX_PROJECT_MIGRATION_INVALID", fromVersion: version, toVersion: version + 1 }
      );
    }
    working = next;
    version = next.version;
  }
  return working;
}
