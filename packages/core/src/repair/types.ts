import type {
  EnvironmentCategory,
  EnvironmentPlatform
} from "../environment-library/types.js";
import type {
  ProvisioningManager,
  ProvisioningPlatform
} from "../execution/provisioning.js";
import type { SetupRisk } from "../planner/types.js";

export type RepairActionState =
  | "discovered"
  | "already_satisfied"
  | "planned"
  | "awaiting_approval"
  | "approved"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "blocked"
  | "verification_failed"
  | "requires_manual_action";

export type RequirementStatus =
  | "satisfied"
  | "missing"
  | "incompatible"
  | "unsupported"
  | "conflict"
  | "unresolved"
  | "manual"
  | "blocked-by-policy"
  | "unknown";

export interface RequirementProvenance {
  source: "manifest" | "lockfile" | "version-file" | "environment-inventory" | "dependency-graph" | "language" | "explicit";
  location: string;
  projectRoot?: string;
  manifestKind?: string;
  versionConstraint?: string;
  detail: string;
  optional?: boolean;
}

export interface ExtractedEnvironmentRequirement {
  entryId: string;
  displayName: string;
  category: EnvironmentCategory;
  optional: boolean;
  versionConstraint?: string;
  dependsOn?: readonly string[];
  alternatives?: readonly string[];
  /** Explicit user-selected catalogue provider for this logical requirement. */
  preferredProviderEntryId?: string;
  provenance: RequirementProvenance[];
  evidenceCaveat?: string;
}

export interface ResolvedProviderInfo {
  /** Concrete catalogue entry used to fulfil this logical requirement. */
  catalogEntryId: string;
  catalogDisplayName: string;
  manager: ProvisioningManager;
  packageId: string;
  additionalPackageIds?: string[];
  platform: ProvisioningPlatform;
  scope: "user" | "machine";
  requiresElevation: boolean;
  risk: SetupRisk;
  supportsVersionPin: boolean;
  version?: string;
}

export type ResolvedManagedRuntimeProviderInfo =
  | { entryId: "runtime.rust"; manager: "rustup" | "mise"; tool: "rust"; version: string; versionManagerVersion?: string }
  | { entryId: "runtime.node"; manager: "fnm" | "mise"; tool: "node"; version: string; versionManagerVersion?: string }
  | { entryId: "runtime.python"; manager: "uv" | "mise"; tool: "python"; version: string; versionManagerVersion?: string };

export interface ResolvedEnvironmentRequirement {
  id: string;
  entryId: string;
  displayName: string;
  category: EnvironmentCategory;
  status: RequirementStatus;
  optional: boolean;
  versionConstraints: string[];
  mergedConstraint?: string;
  installedVersion?: string;
  resolvedExecutable?: string;
  resolvedProvider?: ResolvedProviderInfo;
  resolvedManagedRuntime?: ResolvedManagedRuntimeProviderInfo;
  alternatives: string[];
  dependsOn: string[];
  provenance: RequirementProvenance[];
  reason: string;
  evidenceCaveat?: string;
}

export interface RepairGraphEdge {
  from: string;
  to: string;
  kind: "requires" | "optional";
}

export interface RepairConflict {
  entryId: string;
  kind: "version-conflict" | "cycle" | "incompatible-version" | "missing-dependency" | "unsupported-platform" | "policy-blocked";
  message: string;
  constraints?: string[];
  relatedEntryIds?: string[];
}

export interface RepairDependencyGraph {
  nodes: string[];
  edges: RepairGraphEdge[];
  executionOrder: string[];
  parallelGroups: string[][];
  cycles: string[][];
  valid: boolean;
}

export interface RepairPlanMetadata {
  version: 2;
  platform: EnvironmentPlatform;
  architecture: string;
  inventoryFingerprint: string;
  pathFingerprint?: string;
  actionInventoryFingerprints?: Record<string, string>;
  requirements: ResolvedEnvironmentRequirement[];
  dependencyGraph: RepairDependencyGraph;
  actionStates: Record<string, RepairActionState>;
  conflicts: RepairConflict[];
  manualEntryIds: string[];
  unsupportedEntryIds: string[];
  summary: {
    totalRequirements: number;
    satisfied: number;
    missing: number;
    incompatible: number;
    blockedByPolicy: number;
    manual: number;
    unsupported: number;
    conflicts: number;
    unknown: number;
  };
}
