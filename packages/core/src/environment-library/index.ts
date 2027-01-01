export { ENVIRONMENT_CATALOG, findCatalogEntry, matchesCatalogProjectFile, matchesProjectFileMarker } from "./catalog.js";
export { probeNativeDevelopmentEvidence } from "./nativeEvidence.js";
export type { NativeEvidenceProbeOptions } from "./nativeEvidence.js";
export {
  EnvironmentLibrary,
  buildEnvironmentInventory,
  createProjectEnvironmentObservations,
  discoverPathExecutables,
  normalizeEnvironmentName,
  probeEnvironmentInventory,
  resolveEnvironmentPlatform,
  runReadOnlyGuideProbes,
  validateEnvironmentCatalog
} from "./environmentLibrary.js";
export type {
  AmbiguousEnvironmentMatch,
  EnvironmentCatalogEntry,
  EnvironmentCatalogValidation,
  EnvironmentCategory,
  EnvironmentGuide,
  EnvironmentGuideStep,
  EnvironmentInventoryReport,
  EnvironmentInventorySummary,
  EnvironmentLifecycle,
  EnvironmentMatchGroup,
  EnvironmentObservation,
  EnvironmentObservationSource,
  EnvironmentPlatform,
  EnvironmentProbeResult,
  ExecutableInstallationScope,
  PathDirectoryObservation,
  PathDirectoryStatus,
  PathExecutableCandidate,
  PathExecutableConflict,
  NativeDevelopmentEvidence,
  NativeDevelopmentEvidenceStatus,
  ExistingOperationKind,
  PathExecutableInventory,
  ResolvedEnvironmentGuide,
  ResolvedGuideStep
} from "./types.js";
export type { PathInventoryOptions } from "./environmentLibrary.js";
