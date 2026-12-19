// @ts-check

export const ANALYSIS_SCHEDULER_VERSION = 'hex-analysis-scheduler-v1';
export const ANALYSIS_PRIORITY = Object.freeze({ foreground: 0, current: 1, prefetch: 2, background: 3, maintenance: 4 });

export class SchedulerCycleError extends Error {
  /** @param {string[]} path */
  constructor(path) {
    super(`Artifact dependency cycle: ${path.join(' -> ')}`);
    this.name = 'SchedulerCycleError';
    this.code = 'artifact-dependency-cycle';
    this.path = path;
  }
}

export class SchedulerDependencyError extends Error {
  /**
   * @param {string} artifactId
   * @param {any} cause
   */
  constructor(artifactId, cause) {
    const message = cause && typeof cause === 'object' && 'message' in cause ? cause.message : cause;
    super(`Dependency failed for ${artifactId}: ${String(message)}`);
    this.name = 'SchedulerDependencyError';
    this.code = 'artifact-dependency-failed';
    this.artifactId = artifactId;
    this.cause = cause;
  }
}

export class SchedulerDependencyIdentityError extends Error {
  /**
   * @param {string} artifactId
   * @param {unknown} expected
   * @param {unknown} actual
   */
  constructor(artifactId, expected, actual) {
    super(`Artifact dependency identity mismatch for ${artifactId}`);
    this.name = 'SchedulerDependencyIdentityError';
    this.code = 'artifact-dependency-identity-mismatch';
    this.artifactId = artifactId;
    this.expected = expected;
    this.actual = actual;
  }
}
