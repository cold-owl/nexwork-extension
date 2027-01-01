export {
  assertRepairStateTransition,
  canTransitionRepairState,
  VALID_REPAIR_STATE_TRANSITIONS
} from "./stateMachine.js";
export {
  detectRuntimeVersionConstraint,
  extractEnvironmentRequirements
} from "./requirements.js";
export type { RequirementExtractionOptions } from "./requirements.js";
export {
  computeActionInventoryFingerprint,
  computePathFingerprint,
  mergeVersionConstraints,
  resolveRepairDependencies,
  versionSatisfiesAllConstraints,
  versionSatisfiesConstraint
} from "./resolver.js";
export type {
  ConstraintMergeResult,
  RepairResolutionResult,
  RepairResolverInput
} from "./resolver.js";
export type {
  ExtractedEnvironmentRequirement,
  RepairActionState,
  RepairConflict,
  RepairDependencyGraph,
  RepairGraphEdge,
  RepairPlanMetadata,
  RequirementProvenance,
  RequirementStatus,
  ResolvedEnvironmentRequirement,
  ResolvedManagedRuntimeProviderInfo,
  ResolvedProviderInfo  ResolvedEnvironmentRequirement,
  ResolvedProviderInfo
} from "./types.js";
