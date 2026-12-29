// @ts-check

// Each provider checks the allowed selectors and supplies its own list normalization.
// All selectors present must match. An empty selector set alone grants no authority.
/**
 * @param {Record<string, unknown>} coverage
 * @param {{entityId?: unknown, kind?: unknown, address?: unknown, buildIdentity?: unknown, descriptor?: {module?: unknown, moduleId?: unknown}}} record
 * @param {(value: unknown) => Set<string> | null} coverageList
 * @param {{requireEntityIds?: boolean, ecosystem?: string}} [options]
 */
export function matchesRecordCoverage(coverage, record, coverageList, { requireEntityIds = false, ecosystem } = {}) {
  let constrained = false;
  const entityIds = coverageList(coverage.entityIds);
  if (requireEntityIds && !entityIds?.size) return false;
  if (entityIds) {
    constrained = true;
    if (typeof record.entityId !== 'string' || !entityIds.has(record.entityId)) return false;
  } else if (coverage.entityIds != null) return false;

  const recordKinds = coverageList(coverage.recordKinds);
  if (recordKinds) {
    constrained = true;
    if (typeof record.kind !== 'string' || !recordKinds.has(record.kind)) return false;
  } else if (coverage.recordKinds != null) return false;

  const addresses = coverageList(coverage.addresses);
  if (addresses) {
    constrained = true;
    if (typeof record.address !== 'string' || !addresses.has(record.address)) return false;
  } else if (coverage.addresses != null) return false;

  const buildIdentities = coverageList(coverage.buildIdentities);
  if (buildIdentities) {
    constrained = true;
    if (typeof record.buildIdentity !== 'string' || !buildIdentities.has(record.buildIdentity)) return false;
  } else if (coverage.buildIdentities != null) return false;

  const modules = coverageList(coverage.modules);
  if (modules) {
    constrained = true;
    const moduleId = record.descriptor?.module ?? record.descriptor?.moduleId ?? null;
    if (typeof moduleId !== 'string' || !modules.has(moduleId)) return false;
  } else if (coverage.modules != null) return false;

  if (coverage.module != null) {
    constrained = true;
    const moduleId = record.descriptor?.module ?? record.descriptor?.moduleId ?? null;
    if (typeof coverage.module !== 'string' || !coverage.module.trim()) return false;
    if (typeof moduleId !== 'string' || moduleId !== coverage.module.trim()) return false;
  }

  if (ecosystem !== undefined && coverage.ecosystem != null) {
    constrained = true;
    if (typeof coverage.ecosystem !== 'string' || coverage.ecosystem.trim() !== ecosystem) return false;
  }
  return constrained;
}
