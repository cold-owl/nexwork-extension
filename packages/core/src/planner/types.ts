import type {
  DependencyAnalysisReport,
  PackageManager
} from "../dependencies/types.js";
import type {
  EnvironmentInventoryReport,
  EnvironmentPlatform
} from "../environment-library/types.js";
import type {
  ProvisioningManager,
  ProvisioningPlatform
} from "../execution/provisioning.js";
import type {
  ExtractedEnvironmentRequirement,
  RepairPlanMetadata
} from "../repair/types.js";
import type { ScanReport } from "../scanner/types.js";

export type SetupEcosystem =
  | "javascript"
  | "typescript"
  | "python"
  | "c"
  | "cpp"
  | "java"
  | "rust"
  | "go"
  | "csharp"
  | "php"
  | "ruby"
  | "dart"
  | "kotlin"
  | "swift"
  | "scala"
  | "elixir"
  | "haskell"
  | "lua"
  | "perl"
  | "r"
  | "sql"
  | "shell"
  | "powershell"
  | "mixed"
  | "workspace";

export type SetupActionType =
  | "verify-runtime"
  | "install-runtime"
  | "verify-package-manager"
  | "install-dependencies"
  | "create-lockfile"
  | "resolve-version-mismatch"
  | "repair-invalid-range"
  | "resolve-dependency-conflict"
  | "resolve-package-manager-conflict"
  | "resolve-compatibility"
  | "create-virtual-environment"
  | "verify-build-tool"
  | "configure-cmake"
  | "validate-build"
  | "validate-test"
  | "validate-lint"
  | "validate-typecheck"
  | "workspace-bootstrap"
  | "review-malformed-config"
  | "create-environment-template"
  | "skip-runtime"
  | "skip-dependency-install"
  | "remove-virtual-environment"
  | "provision-environment";

export type SetupRisk = "informational" | "low" | "medium" | "high" | "critical";
export type ApprovalRequirement = "automatic" | "required" | "explicit";
export type Reversibility =
  | "fully-reversible"
  | "partially-reversible"
  | "irreversible"
  | "unknown";
export type DiagnosticStatus = "confirmed" | "probable" | "unknown" | "informational";

export type ProposedOperation =
  | {
      kind: "read-only-check";
      executable: string;
      args: string[];
      cwd: string;
    }
  | {
      kind: "dependency-install";
      packageManager: PackageManager;
      args: string[];
      cwd: string;
    }
  | {
      kind: "file-change";
      operation: "create" | "update";
      path: string;
      content?: string;
      preview?: string;
    }
  | {
      kind: "manual-review";
      instructions: string;
    }
  | {
      kind: "workspace-bootstrap";
      packageManager: PackageManager;
      cwd: string;
    }
  | {
      kind: "script-run";
      packageManager: PackageManager;
      script: string;
      cwd: string;
    }
  | {
      kind: "build-validation";
      executable: string;
      args: string[];
      cwd: string;
    }
  | {
      kind: "python-virtual-environment";
      executable: string;
      path: string;
      cwd: string;
    }
  | {
      kind: "cmake-configure";
      executable: string;
      args: string[];
      cwd: string;
      buildDirectory: string;
    }
  | {
      kind: "compiler-detection";
      executables: string[];
      cwd: string;
    }
  | {
      kind: "python-validation";
      executable: string;
      args: string[];
      cwd: string;
    }
  | {
      kind: "environment-provision";
      entryId: string;
      /** Optional concrete catalogue mapping when an alternative fulfils entryId. */
      catalogEntryId?: string;
      displayName: string;
      platform: ProvisioningPlatform;
      manager: ProvisioningManager;
      packageId: string;
      additionalPackageIds?: string[];
      requiresElevation: boolean;
      probeIds: string[];
      cwd: string;
      version?: string;
    }
  | {
      kind: "managed-runtime-install";
      entryId: "runtime.rust";
      manager: "rustup" | "mise";
      tool: "rust";
      version: string;
      cwd: string;
    }
  | {
      kind: "managed-runtime-install";
      entryId: "runtime.node";
      manager: "fnm" | "mise";
      tool: "node";
      version: string;
      cwd: string;
    }
  | {
      kind: "managed-runtime-install";
      entryId: "runtime.python";
      manager: "uv" | "mise";
      tool: "python";
      version: string;
      cwd: string;
    };

export interface SetupDiagnostic {
  status: DiagnosticStatus;
  evidence: string[];
  source: "scan" | "dependency" | "planner";
}

export interface SetupPlanAction {
  id: string;
  type: SetupActionType;
  title: string;
  explanation: string;
  targetWorkspace: string;
  targetProject: string;
  ecosystem: SetupEcosystem;
  risk: SetupRisk;
  approval: ApprovalRequirement;
  prerequisites: string[];
  expectedOutcome: string;
  securityDisclosure: string;
  operation: ProposedOperation;
  affectedFiles: string[];
  reversibility: Reversibility;
  rollbackStrategy: string;
  diagnostic: SetupDiagnostic;
  excludable: boolean;
  optional: boolean;
  excluded: boolean;
  blockedBy: string[];
  blockedReason?: string;
}

export interface ImpossiblePrerequisite {
  actionId: string;
  prerequisiteId: string;
}

export interface ContradictoryAction {
  actionIds: string[];
  reason: string;
}

export interface SetupPlanGraphValidation {
  valid: boolean;
  duplicateActionIds: string[];
  cycles: string[][];
  impossiblePrerequisites: ImpossiblePrerequisite[];
  contradictoryActions: ContradictoryAction[];
}

export interface BlockedPlanAction {
  actionId: string;
  reason: string;
  blockingActionIds: string[];
}

export interface SetupPlanGraph {
  executionOrder: string[];
  parallelGroups: string[][];
  blockedActions: BlockedPlanAction[];
  validation: SetupPlanGraphValidation;
}

export interface SetupPlanSummary {
  readiness: "ready" | "needs-attention" | "blocked" | "unknown";
  totalActions: number;
  includedActions: number;
  excludedActions: number;
  requiredApprovals: number;
  riskCounts: Record<SetupRisk, number>;
  confirmedProblems: number;
  probableProblems: number;
  unknownStates: number;
  informationalRecommendations: number;
}

export interface SetupPlanWarning {
  kind: "graph" | "stale" | "unknown";
  message: string;
  actionIds: string[];
}

export interface SetupPlan {
  id: string;
  workspaceRoot: string;
  workspaceRoots: string[];
  generatedAt: string;
  stateFingerprint: string;
  sourceScanFingerprint: string;
  sourceDependencyFingerprint: string;
  stale: boolean;
  actions: SetupPlanAction[];
  executionOrder: string[];
  parallelGroups: string[][];
  blockedActions: BlockedPlanAction[];
  graphValidation: SetupPlanGraphValidation;
  summary: SetupPlanSummary;
  warnings: SetupPlanWarning[];
  repair?: RepairPlanMetadata;
}

export interface SetupPlanInput {
  scanReport: ScanReport;
  dependencyAnalysis: DependencyAnalysisReport;
  environmentInventory?: EnvironmentInventoryReport;
  requirements?: readonly ExtractedEnvironmentRequirement[];
  platform?: EnvironmentPlatform;
  architecture?: string;
}

export interface SetupPlannerOptions {
  now?: () => Date;
}
