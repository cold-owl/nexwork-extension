export interface EnvironmentObservation {
  name: string;
  source: string;
  location?: string;
  version?: string;
  pathOrder?: number;
  extensionOrder?: number;
  installationScope?: "user" | "system" | "unknown";
}

export interface PathDirectoryObservation {
  path: string;
  order: number;
  status: "scanned" | "missing" | "inaccessible" | "error";
  installationScope: "user" | "system" | "unknown";
  scannedFiles: number;
  executablesFound: number;
  brokenSymlinks: number;
  truncated: boolean;
  error?: string;
}

export interface PathExecutableCandidate {
  path: string;
  pathOrder: number;
  extensionOrder: number;
  installationScope: "user" | "system" | "unknown";
}

export interface PathExecutableConflict {
  name: string;
  effectivePath: string;
  shadowedPaths: string[];
  candidates: PathExecutableCandidate[];
}

export interface EnvironmentInventoryReport {
  generatedAt: string;
  workspaceRoot: string;
  hostPlatform?: string;
  runtimeArchitecture?: string;
  pathDirectories?: PathDirectoryObservation[];
  pathConflicts?: PathExecutableConflict[];
  observations: EnvironmentObservation[];
  probes: Array<{
    entryId: string;
    entryName: string;
    probeId: string;
    status: string;
    version?: string;
    resolvedExecutable?: string;
    candidatePath?: string;
    pathOrder?: number;
    isShadowed?: boolean;
    error?: string;
  }>;
  versionManagers?: Array<{
    id: string;
    name: string;
    probeId: string;
    status: string;
    version?: string;
    resolvedExecutable?: string;
    managedVersions: Array<{ tool: string; version: string; state: "installed" | "selected" | "cached" }>;
    summary: string;
    error?: string;
  }>;
  nativeEvidence?: Array<{
    entryId: string;
    entryName: string;
    status: "headers-and-link-metadata" | "headers-only" | "link-metadata-only" | "version-marker-only" | "search-incomplete" | "not-found";
    headers: string[];
    libraries: string[];
    packageConfigs: string[];
    versionFiles: string[];
    packageConfigSearchTruncated: boolean;
    summary: string;
    verified: false;
  }>;
  matches: Array<{
    entryId: string;
    name: string;
    category: string;
    lifecycle: string;
    observations: EnvironmentObservation[];
    guide?: {
      entryId: string;
      entryName: string;
      platform: string;
      lifecycle: string;
      title: string;
      summary: string;
      setupScope: string;
      platformNote: string;
      steps: Array<{
        step: { id: string; kind: string; description?: string; instruction?: string; probeId?: string; operation?: string };
        executableProbeAvailable: boolean;
        note?: string;
      }>;
      canRunReadOnlyProbes: boolean;
      requiresManualOrApprovedSetup: boolean;
    };
  }>;
  unmatched: EnvironmentObservation[];
  ambiguous: Array<{
    observation: EnvironmentObservation;
    candidateEntryIds: string[];
  }>;
  warnings: string[];
  truncated: boolean;
  summary: {
    observedNames: number;
    recognizedObservations: number;
    unrecognizedObservations: number;
    ambiguousObservations: number;
    matchedEntries: number;
  };
}

export interface WorkspaceMetadata {
  typescriptConfigs: string[];
  ciWorkflows: string[];
  documentationDirs: string[];
  environmentVariableNames?: string[];
  environmentVariableReferences?: Array<{ name: string; location: string }>;
  environmentTemplatePaths?: string[];
  environmentMarkers?: string[];
}

export interface ScanReport {
  workspaceRoot: string;
  workspaceRoots: string[];
  scannedAt: string;
  workspaceStateFingerprint: string;
  projects: Array<{
    root: string;
    languages: string[];
    inferredLanguages?: string[];
    manifests: Array<{ kind: string; path: string; name?: string; contentFingerprint?: string }>;
    frameworks: string[];
    packageManagers: string[];
  }>;
  languages: string[];
  inferredLanguages?: string[];
  warnings: Array<{ path: string; message: string }>;
  filesScanned: number;
  directoriesScanned: number;
  truncated: boolean;
  metadata?: WorkspaceMetadata;
}

export interface DependencyDeclaration {
  type: string;
  requestedRange: string;
  sourceKind: string;
  sourceManifest: string;
}

export interface CompatibilityResult {
  status: string;
  details: string[];
}

export interface DependencyRecord {
  name: string;
  declarations: DependencyDeclaration[];
  types: string[];
  requestedRanges: string[];
  sourceKinds: string[];
  sourceManifests: string[];
  packageManager: string;
  installedStatus: string;
  lockfileStatus: string;
  status: string;
  duplicate: boolean;
  conflict: boolean;
  invalidRange: boolean;
  workspace: boolean;
  updateStatus: string;
  compatibility: {
    runtime: CompatibilityResult;
    framework: CompatibilityResult;
  };
  installedVersion?: string;
  lockfileVersion?: string;
  workspaceVersion?: string;
  workspaceProject?: string;
}

export interface DependencyWarning {
  path: string;
  message: string;
  kind: string;
}

export interface DependencyProjectReport {
  root: string;
  packageManager: string;
  packageManagerSource: string;
  packageManagerConfidence: string;
  dependencies: DependencyRecord[];
  frameworks: string[];
  runtimeRequirement?: string;
  pythonEnvironmentStatus: "available" | "missing" | "unknown";
  workspaceRoot?: string;
  workspaceMembers: string[];
  scripts: string[];
  buildScript?: string;
  testScript?: string;
  lintScript?: string;
  warnings: DependencyWarning[];
}

export interface DependencyAnalysisReport {
  analyzedAt: string;
  sourceScanFingerprint: string;
  stateFingerprint: string;
  projects: DependencyProjectReport[];
  warnings: DependencyWarning[];
  summary: {
    total: number;
    production: number;
    development: number;
    missing: number;
    mismatches: number;
    conflicts: number;
    invalidRanges: number;
    unknown: number;
  };
}

export interface SetupPlanAction {
  id: string;
  type: string;
  title: string;
  explanation: string;
  targetWorkspace: string;
  targetProject: string;
  ecosystem: string;
  risk: string;
  approval: string;
  prerequisites: string[];
  expectedOutcome: string;
  securityDisclosure: string;
  operation: ProposedOperation;
  affectedFiles: string[];
  reversibility: string;
  rollbackStrategy: string;
  diagnostic: {
    status: string;
    evidence: string[];
    source: string;
  };
  excludable: boolean;
  optional: boolean;
  excluded: boolean;
  blockedBy: string[];
  blockedReason?: string;
}

export interface ProposedOperation {
  kind: string;
  executable?: string;
  args?: string[];
  cwd?: string;
  packageManager?: string;
  operation?: string;
  path?: string;
  content?: string;
  preview?: string;
  buildDirectory?: string;
  executables?: string[];
  instructions?: string;
  script?: string;
  entryId?: string;
  displayName?: string;
  platform?: string;
  manager?: string;
  packageId?: string;
  catalogEntryId?: string;
  additionalPackageIds?: string[];
  requiresElevation?: boolean;
  probeIds?: string[];
  version?: string;
  tool?: string;
}

export interface RepairRequirementProvenance {
  source: string;
  location: string;
  projectRoot?: string;
  manifestKind?: string;
  versionConstraint?: string;
  detail: string;
  optional?: boolean;
}

export interface RepairResolvedProviderInfo {
  manager: string;
  packageId: string;
  platform: string;
  scope: "user" | "machine";
  requiresElevation: boolean;
  risk: string;
  supportsVersionPin: boolean;
  version?: string;
}

export type RepairResolvedManagedRuntimeInfo =
  | {
      entryId: "runtime.rust";
      manager: "rustup";
      tool: "rust";
      version: string;
      versionManagerVersion?: string;
    }
  | {
      entryId: "runtime.node";
      manager: "fnm";
      tool: "node";
      version: string;
      versionManagerVersion?: string;
    }
  | {
      entryId: "runtime.python";
      manager: "uv";
      tool: "python";
      version: string;
      versionManagerVersion?: string;
    };

export interface RepairResolvedRequirement {
  id: string;
  entryId: string;
  displayName: string;
  category: string;
  status: string;
  optional: boolean;
  versionConstraints: string[];
  mergedConstraint?: string;
  installedVersion?: string;
  resolvedExecutable?: string;
  resolvedProvider?: RepairResolvedProviderInfo;
  resolvedManagedRuntime?: RepairResolvedManagedRuntimeInfo;
  alternatives: string[];
  dependsOn: string[];
  provenance: RepairRequirementProvenance[];
  reason: string;
  evidenceCaveat?: string;
}

export interface RepairConflict {
  entryId: string;
  kind: string;
  message: string;
  constraints?: string[];
  relatedEntryIds?: string[];
}

export interface RepairDependencyGraph {
  nodes: string[];
  edges: Array<{ from: string; to: string; kind: string }>;
  executionOrder: string[];
  parallelGroups: string[][];
  cycles: string[][];
  valid: boolean;
}

export interface RepairPlanMetadata {
  version: 2;
  platform: string;
  architecture: string;
  inventoryFingerprint: string;
  pathFingerprint?: string;
  actionInventoryFingerprints?: Record<string, string>;
  requirements: RepairResolvedRequirement[];
  dependencyGraph: RepairDependencyGraph;
  actionStates: Record<string, string>;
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

export interface SetupPlanSummary {
  readiness: string;
  totalActions: number;
  includedActions: number;
  excludedActions: number;
  requiredApprovals: number;
  riskCounts: Record<string, number>;
  confirmedProblems: number;
  probableProblems: number;
  unknownStates: number;
  informationalRecommendations: number;
}

export interface SetupPlanGraphValidation {
  valid: boolean;
  duplicateActionIds: string[];
  cycles: string[][];
  impossiblePrerequisites: Array<{ actionId: string; prerequisiteId: string }>;
  contradictoryActions: Array<{ actionIds: string[]; reason: string }>;
}

export interface BlockedPlanAction {
  actionId: string;
  reason: string;
  blockingActionIds: string[];
}

export interface SetupPlanWarning {
  kind: string;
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

export interface ExecutionOperationResult {
  operationId: string;
  actionId: string;
  status: string;
  startedAt: string;
  finishedAt: string;
  exitCode?: number;
  durationMs?: number;
  commandCompleted?: boolean;
  setupOperationCompleted?: boolean;
  verificationStatus?: string;
  verificationDetails?: string;
  stdout: string;
  stderr: string;
  error?: string;
  probeStatus?: string;
  approvalId?: string;
  affectedFiles?: string[];
  recoveryStatus?: string;
  recoveryDetails?: string;
  journalRecord?: OperationJournalRecord;
}

export interface ExecutionRun {
  runId: string;
  planId: string;
  workspaceId: string;
  status: string;
  startedAt: string;
  finishedAt?: string;
  operations: ExecutionOperationResult[];
  currentActionId?: string;
  progress: {
    completed: number;
    total: number;
  };
  cancelled: boolean;
  error?: string;
  actionStates?: Record<string, string>;
}

export interface ExecutionProgress {
  runId: string;
  planId: string;
  currentActionId?: string;
  completed: number;
  total: number;
  status: string;
}

export interface ApprovalRecord {
  approvalId: string;
  workspaceId: string;
  planId: string;
  planFingerprint: string;
  actionId: string;
  operationFingerprint: string;
  risk: string;
  scope: string;
  approvedAt: string;
  expiresAt: string;
}

export interface OperationJournalRecord {
  schemaVersion: 1;
  operationId: string;
  planId: string;
  actionId: string;
  workspaceId: string;
  operationType: string;
  startedAt: string;
  finishedAt?: string;
  executable?: string;
  args: string[];
  cwd: string;
  approval?: ApprovalRecord;
  status: string;
  exitCode?: number;
  durationMs?: number;
  commandCompleted?: boolean;
  setupOperationCompleted?: boolean;
  verificationStatus?: string;
  verificationDetails?: string;
  stdout: string;
  stderr: string;
  error?: string;
  affectedFiles: string[];
  reversibility: string;
  recovery?: {
    snapshotId?: string;
    restored: boolean;
    reason?: string;
  };
  probeStatus?: string;
}

export type IncomingMessage =
  | {
      type: "scan-result";
      report: ScanReport;
      dependencies: DependencyAnalysisReport;
      plan: SetupPlan;
      environmentInventory?: EnvironmentInventoryReport;
    }
  | { type: "plan-updated"; plan: SetupPlan }
  | { type: "execution-result"; run: ExecutionRun }
  | { type: "execution-progress"; progress: ExecutionProgress }
  | { type: "history-result"; records: OperationJournalRecord[] }
  | { type: "scan-started" }
  | { type: "execution-finalizing" }
  | { type: "scan-cancelled" }
  | { type: "scan-error"; message: string };

export function isIncomingMessage(value: unknown): value is IncomingMessage {
  if (!isRecord(value) || typeof value.type !== "string") {
    return false;
  }
  if (value.type === "scan-error") {
    return typeof value.message === "string";
  }
  if (value.type === "scan-started" || value.type === "execution-finalizing" || value.type === "scan-cancelled") {
    return true;
  }
  if (value.type === "scan-result") {
    return isScanReport(value.report) &&
      isDependencyAnalysisReport(value.dependencies) &&
      isSetupPlan(value.plan) &&
      (value.environmentInventory === undefined || isEnvironmentInventoryReport(value.environmentInventory));
  }
  if (value.type === "plan-updated") {
    return isSetupPlan(value.plan);
  }
  if (value.type === "execution-result") {
    return isExecutionRun(value.run);
  }
  if (value.type === "execution-progress") {
    return isExecutionProgress(value.progress);
  }
  if (value.type === "history-result") {
    return Array.isArray(value.records) && value.records.every(isOperationJournalRecord);
  }
  return false;
}


function isEnvironmentObservation(value: unknown): value is EnvironmentObservation {
  return isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.source === "string" &&
    (value.location === undefined || typeof value.location === "string") &&
    (value.version === undefined || typeof value.version === "string") &&
    (value.pathOrder === undefined || (typeof value.pathOrder === "number" && Number.isInteger(value.pathOrder) && value.pathOrder >= 0)) &&
    (value.extensionOrder === undefined || (typeof value.extensionOrder === "number" && Number.isInteger(value.extensionOrder) && value.extensionOrder >= 0)) &&
    (value.installationScope === undefined || ["user", "system", "unknown"].includes(value.installationScope as string));
}


function isEnvironmentGuide(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.entryId === "string" &&
    typeof value.entryName === "string" &&
    typeof value.platform === "string" &&
    typeof value.lifecycle === "string" &&
    typeof value.title === "string" &&
    typeof value.summary === "string" &&
    typeof value.setupScope === "string" &&
    typeof value.platformNote === "string" &&
    Array.isArray(value.steps) && value.steps.every((item) =>
      isRecord(item) &&
      typeof item.executableProbeAvailable === "boolean" &&
      isRecord(item.step) &&
      typeof item.step.id === "string" &&
      typeof item.step.kind === "string" &&
      (item.note === undefined || typeof item.note === "string")
    ) &&
    typeof value.canRunReadOnlyProbes === "boolean" &&
    typeof value.requiresManualOrApprovedSetup === "boolean";
}

function isEnvironmentInventoryReport(value: unknown): value is EnvironmentInventoryReport {
  if (!isRecord(value) || typeof value.generatedAt !== "string" ||
      typeof value.workspaceRoot !== "string" ||
      (value.hostPlatform !== undefined && typeof value.hostPlatform !== "string") ||
      (value.runtimeArchitecture !== undefined && typeof value.runtimeArchitecture !== "string") ||
      (value.pathDirectories !== undefined && (!Array.isArray(value.pathDirectories) || !value.pathDirectories.every((item) =>
        isRecord(item) &&
        typeof item.path === "string" &&
        typeof item.order === "number" && Number.isInteger(item.order) && item.order >= 0 &&
        ["scanned", "missing", "inaccessible", "error"].includes(item.status as string) &&
        ["user", "system", "unknown"].includes(item.installationScope as string) &&
        typeof item.scannedFiles === "number" && Number.isFinite(item.scannedFiles) && item.scannedFiles >= 0 &&
        typeof item.executablesFound === "number" && Number.isFinite(item.executablesFound) && item.executablesFound >= 0 &&
        typeof item.brokenSymlinks === "number" && Number.isFinite(item.brokenSymlinks) && item.brokenSymlinks >= 0 &&
        typeof item.truncated === "boolean" &&
        (item.error === undefined || typeof item.error === "string")
      ))) ||
      (value.pathConflicts !== undefined && (!Array.isArray(value.pathConflicts) || !value.pathConflicts.every((item) =>
        isRecord(item) &&
        typeof item.name === "string" &&
        typeof item.effectivePath === "string" &&
        isStringArray(item.shadowedPaths) &&
        Array.isArray(item.candidates) && item.candidates.every((candidate) =>
          isRecord(candidate) &&
          typeof candidate.path === "string" &&
          typeof candidate.pathOrder === "number" && Number.isInteger(candidate.pathOrder) && candidate.pathOrder >= 0 &&
          typeof candidate.extensionOrder === "number" && Number.isInteger(candidate.extensionOrder) && candidate.extensionOrder >= 0 &&
          ["user", "system", "unknown"].includes(candidate.installationScope as string)
        )
      ))) ||
      (value.versionManagers !== undefined && (!Array.isArray(value.versionManagers) || !value.versionManagers.every((manager) =>
        isRecord(manager) &&
        typeof manager.id === "string" &&
        typeof manager.name === "string" &&
        typeof manager.probeId === "string" &&
        typeof manager.status === "string" &&
        (manager.version === undefined || typeof manager.version === "string") &&
        (manager.resolvedExecutable === undefined || typeof manager.resolvedExecutable === "string") &&
        typeof manager.summary === "string" &&
        (manager.error === undefined || typeof manager.error === "string") &&
        Array.isArray(manager.managedVersions) && manager.managedVersions.every((item) =>
          isRecord(item) &&
          typeof item.tool === "string" &&
          typeof item.version === "string" &&
          ["installed", "selected", "cached"].includes(item.state as string)
        )
      ))) ||
      (value.nativeEvidence !== undefined && (!Array.isArray(value.nativeEvidence) || !value.nativeEvidence.every((item) =>
        isRecord(item) &&
        typeof item.entryId === "string" &&
        typeof item.entryName === "string" &&
        ["headers-and-link-metadata", "headers-only", "link-metadata-only", "version-marker-only", "search-incomplete", "not-found"].includes(item.status as string) &&
        isStringArray(item.headers) &&
        isStringArray(item.libraries) &&
        isStringArray(item.packageConfigs) &&
        isStringArray(item.versionFiles) &&
        typeof item.packageConfigSearchTruncated === "boolean" &&
        typeof item.summary === "string" &&
        item.verified === false
      ))) ||
      !Array.isArray(value.observations) || !value.observations.every(isEnvironmentObservation) ||
      !Array.isArray(value.probes) || !value.probes.every((probe) =>
        isRecord(probe) &&
        typeof probe.entryId === "string" &&
        typeof probe.entryName === "string" &&
        typeof probe.probeId === "string" &&
        typeof probe.status === "string" &&
        (probe.version === undefined || typeof probe.version === "string") &&
        (probe.resolvedExecutable === undefined || typeof probe.resolvedExecutable === "string") &&
        (probe.candidatePath === undefined || typeof probe.candidatePath === "string") &&
        (probe.pathOrder === undefined || (typeof probe.pathOrder === "number" && Number.isInteger(probe.pathOrder) && probe.pathOrder >= 0)) &&
        (probe.isShadowed === undefined || typeof probe.isShadowed === "boolean") &&
        (probe.error === undefined || typeof probe.error === "string")
      ) ||
      !Array.isArray(value.matches) || !value.matches.every((match) =>
        isRecord(match) &&
        typeof match.entryId === "string" &&
        typeof match.name === "string" &&
        typeof match.category === "string" &&
        typeof match.lifecycle === "string" &&
        Array.isArray(match.observations) &&
        match.observations.every(isEnvironmentObservation) &&
        (match.guide === undefined || isEnvironmentGuide(match.guide))
      ) ||
      !Array.isArray(value.unmatched) || !value.unmatched.every(isEnvironmentObservation) ||
      !Array.isArray(value.ambiguous) || !value.ambiguous.every((item) =>
        isRecord(item) &&
        isEnvironmentObservation(item.observation) &&
        isStringArray(item.candidateEntryIds)
      ) ||
      !isStringArray(value.warnings) ||
      typeof value.truncated !== "boolean" ||
      !isRecord(value.summary)) {
    return false;
  }
  const summary = value.summary;
  if (!isRecord(summary)) {
    return false;
  }
  return ["observedNames", "recognizedObservations", "unrecognizedObservations",
    "ambiguousObservations", "matchedEntries"].every((key) => {
      const count = summary[key];
      return typeof count === "number" &&
        Number.isFinite(count) &&
        count >= 0;
    });
}

function isScanReport(value: unknown): value is ScanReport {
  if (!isRecord(value)) {
    return false;
  }
  return typeof value.workspaceRoot === "string" &&
    isStringArray(value.workspaceRoots) &&
    typeof value.scannedAt === "string" &&
    typeof value.workspaceStateFingerprint === "string" &&
    isStringArray(value.languages) &&
    (value.inferredLanguages === undefined || isStringArray(value.inferredLanguages)) &&
    Array.isArray(value.projects) && value.projects.every(isProject) &&
    Array.isArray(value.warnings) && value.warnings.every(isWarning) &&
    typeof value.filesScanned === "number" &&
    typeof value.directoriesScanned === "number" &&
    typeof value.truncated === "boolean" &&
    (value.metadata === undefined || isWorkspaceMetadata(value.metadata));
}

function isWorkspaceMetadata(value: unknown): value is WorkspaceMetadata {
  return isRecord(value) &&
    isStringArray(value.typescriptConfigs) &&
    isStringArray(value.ciWorkflows) &&
    isStringArray(value.documentationDirs) &&
    (value.environmentVariableNames === undefined || isStringArray(value.environmentVariableNames)) &&
    (value.environmentVariableReferences === undefined ||
      (Array.isArray(value.environmentVariableReferences) && value.environmentVariableReferences.every((reference) =>
        isRecord(reference) && typeof reference.name === "string" && typeof reference.location === "string"
      ))) &&
    (value.environmentMarkers === undefined || isStringArray(value.environmentMarkers));
}

function isProject(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.root === "string" &&
    isStringArray(value.languages) &&
    (value.inferredLanguages === undefined || isStringArray(value.inferredLanguages)) &&
    Array.isArray(value.manifests) && value.manifests.every(isManifest) &&
    isStringArray(value.frameworks) &&
    isStringArray(value.packageManagers);
}

function isManifest(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.kind === "string" &&
    typeof value.path === "string" &&
    (value.name === undefined || typeof value.name === "string") &&
    (value.contentFingerprint === undefined || typeof value.contentFingerprint === "string");
}

function isWarning(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.message === "string";
}

function isDependencyAnalysisReport(value: unknown): value is DependencyAnalysisReport {
  if (!isRecord(value)) {
    return false;
  }
  return typeof value.analyzedAt === "string" &&
    typeof value.sourceScanFingerprint === "string" &&
    typeof value.stateFingerprint === "string" &&
    Array.isArray(value.projects) && value.projects.every(isDependencyProject) &&
    Array.isArray(value.warnings) && value.warnings.every(isDependencyWarning) &&
    isDependencySummary(value.summary);
}

function isDependencyProject(value: unknown): value is DependencyProjectReport {
  return isRecord(value) &&
    typeof value.root === "string" &&
    typeof value.packageManager === "string" &&
    typeof value.packageManagerSource === "string" &&
    typeof value.packageManagerConfidence === "string" &&
    Array.isArray(value.dependencies) && value.dependencies.every(isDependencyRecord) &&
    isStringArray(value.frameworks) &&
    (value.runtimeRequirement === undefined || typeof value.runtimeRequirement === "string") &&
    (value.pythonEnvironmentStatus === "available" ||
      value.pythonEnvironmentStatus === "missing" ||
      value.pythonEnvironmentStatus === "unknown") &&
    (value.workspaceRoot === undefined || typeof value.workspaceRoot === "string") &&
    isStringArray(value.workspaceMembers) &&
    isStringArray(value.scripts) &&
    (value.buildScript === undefined || typeof value.buildScript === "string") &&
    (value.testScript === undefined || typeof value.testScript === "string") &&
    (value.lintScript === undefined || typeof value.lintScript === "string") &&
    Array.isArray(value.warnings) && value.warnings.every(isDependencyWarning);
}

function isDependencyRecord(value: unknown): value is DependencyRecord {
  if (!isRecord(value)) {
    return false;
  }
  return typeof value.name === "string" &&
    Array.isArray(value.declarations) && value.declarations.every(isDeclaration) &&
    isStringArray(value.types) &&
    isStringArray(value.requestedRanges) &&
    isStringArray(value.sourceKinds) &&
    isStringArray(value.sourceManifests) &&
    typeof value.packageManager === "string" &&
    typeof value.installedStatus === "string" &&
    typeof value.lockfileStatus === "string" &&
    typeof value.status === "string" &&
    typeof value.duplicate === "boolean" &&
    typeof value.conflict === "boolean" &&
    typeof value.invalidRange === "boolean" &&
    typeof value.workspace === "boolean" &&
    typeof value.updateStatus === "string" &&
    isCompatibilityObject(value.compatibility) &&
    (value.installedVersion === undefined || typeof value.installedVersion === "string") &&
    (value.lockfileVersion === undefined || typeof value.lockfileVersion === "string") &&
    (value.workspaceVersion === undefined || typeof value.workspaceVersion === "string") &&
    (value.workspaceProject === undefined || typeof value.workspaceProject === "string");
}

function isCompatibilityObject(value: unknown): boolean {
  return isRecord(value) &&
    isCompatibility(value.runtime) &&
    isCompatibility(value.framework);
}

function isDeclaration(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.type === "string" &&
    typeof value.requestedRange === "string" &&
    typeof value.sourceKind === "string" &&
    typeof value.sourceManifest === "string";
}

function isCompatibility(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.status === "string" &&
    Array.isArray(value.details) && value.details.every((item) => typeof item === "string");
}

function isDependencyWarning(value: unknown): value is DependencyWarning {
  return isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.message === "string" &&
    typeof value.kind === "string";
}

function isDependencySummary(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.total === "number" &&
    typeof value.production === "number" &&
    typeof value.development === "number" &&
    typeof value.missing === "number" &&
    typeof value.mismatches === "number" &&
    typeof value.conflicts === "number" &&
    typeof value.invalidRanges === "number" &&
    typeof value.unknown === "number";
}

function isSetupPlan(value: unknown): value is SetupPlan {
  if (!isRecord(value)) {
    return false;
  }
  return typeof value.id === "string" &&
    typeof value.workspaceRoot === "string" &&
    isStringArray(value.workspaceRoots) &&
    typeof value.generatedAt === "string" &&
    typeof value.stateFingerprint === "string" &&
    typeof value.sourceScanFingerprint === "string" &&
    typeof value.sourceDependencyFingerprint === "string" &&
    typeof value.stale === "boolean" &&
    Array.isArray(value.actions) && value.actions.every(isSetupPlanAction) &&
    isStringArray(value.executionOrder) &&
    Array.isArray(value.parallelGroups) &&
      value.parallelGroups.every(isStringArray) &&
    Array.isArray(value.blockedActions) && value.blockedActions.every(isBlockedPlanAction) &&
    isGraphValidation(value.graphValidation) &&
    isSetupPlanSummary(value.summary) &&
    Array.isArray(value.warnings) && value.warnings.every(isSetupPlanWarning) &&
    (value.repair === undefined || isRepairPlanMetadata(value.repair));
}

function isSetupPlanAction(value: unknown): value is SetupPlanAction {
  if (!isRecord(value)) {
    return false;
  }
  return typeof value.id === "string" &&
    typeof value.type === "string" &&
    typeof value.title === "string" &&
    typeof value.explanation === "string" &&
    typeof value.targetWorkspace === "string" &&
    typeof value.targetProject === "string" &&
    typeof value.ecosystem === "string" &&
    typeof value.risk === "string" &&
    typeof value.approval === "string" &&
    isStringArray(value.prerequisites) &&
    typeof value.expectedOutcome === "string" &&
    typeof value.securityDisclosure === "string" &&
    isProposedOperation(value.operation) &&
    isStringArray(value.affectedFiles) &&
    typeof value.reversibility === "string" &&
    typeof value.rollbackStrategy === "string" &&
    isDiagnostic(value.diagnostic) &&
    typeof value.excludable === "boolean" &&
    typeof value.optional === "boolean" &&
    typeof value.excluded === "boolean" &&
    isStringArray(value.blockedBy) &&
    (value.blockedReason === undefined || typeof value.blockedReason === "string");
}

function isProposedOperation(value: unknown): value is ProposedOperation {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return false;
  }
  if (value.kind === "read-only-check" || value.kind === "build-validation") {
    return typeof value.executable === "string" &&
      isStringArray(value.args) &&
      typeof value.cwd === "string";
  }
  if (value.kind === "dependency-install") {
    return typeof value.packageManager === "string" &&
      isStringArray(value.args) &&
      typeof value.cwd === "string";
  }
  if (value.kind === "file-change") {
    return typeof value.operation === "string" &&
      typeof value.path === "string" &&
      (value.content === undefined || typeof value.content === "string") &&
      (value.preview === undefined || typeof value.preview === "string");
  }
  if (value.kind === "manual-review") {
    return typeof value.instructions === "string";
  }
  if (value.kind === "workspace-bootstrap") {
    return typeof value.packageManager === "string" &&
      typeof value.cwd === "string";
  }
  if (value.kind === "script-run") {
    return typeof value.packageManager === "string" &&
      typeof value.script === "string" &&
      typeof value.cwd === "string";
  }
  if (value.kind === "python-virtual-environment") {
    return typeof value.executable === "string" &&
      typeof value.path === "string" &&
      typeof value.cwd === "string";
  }
  if (value.kind === "cmake-configure") {
    return typeof value.executable === "string" &&
      isStringArray(value.args) &&
      typeof value.cwd === "string" &&
      typeof value.buildDirectory === "string";
  }
  if (value.kind === "compiler-detection") {
    return isStringArray(value.executables) &&
      typeof value.cwd === "string";
  }
  if (value.kind === "python-validation") {
    return typeof value.executable === "string" &&
      isStringArray(value.args) &&
      typeof value.cwd === "string";
  }
  if (value.kind === "managed-runtime-install") {
    return typeof value.version === "string" &&
      /^(?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*)$/u.test(value.version) &&
      typeof value.cwd === "string" &&
      ((value.entryId === "runtime.rust" && value.manager === "rustup" && value.tool === "rust") ||
       (value.entryId === "runtime.node" && value.manager === "fnm" && value.tool === "node") ||
       (value.entryId === "runtime.python" && value.manager === "uv" && value.tool === "python"));
  }
  if (value.kind === "environment-provision") {
    return typeof value.entryId === "string" &&
      typeof value.displayName === "string" &&
      (value.platform === "windows" || value.platform === "linux" || value.platform === "macos") &&
      (value.manager === "winget" || value.manager === "brew" || value.manager === "apt-get" ||
        value.manager === "dnf" || value.manager === "pacman" || value.manager === "zypper" ||
        value.manager === "apk") &&
      typeof value.packageId === "string" &&
      (value.catalogEntryId === undefined || typeof value.catalogEntryId === "string") &&
      (value.additionalPackageIds === undefined || isStringArray(value.additionalPackageIds)) &&
      typeof value.requiresElevation === "boolean" &&
      isStringArray(value.probeIds) &&
      typeof value.cwd === "string" &&
      (value.version === undefined || typeof value.version === "string");
  }
  return false;
}

function isDiagnostic(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.status === "string" &&
    isStringArray(value.evidence) &&
    typeof value.source === "string";
}

function isSetupPlanSummary(value: unknown): value is SetupPlanSummary {
  return isRecord(value) &&
    typeof value.readiness === "string" &&
    typeof value.totalActions === "number" &&
    typeof value.includedActions === "number" &&
    typeof value.excludedActions === "number" &&
    typeof value.requiredApprovals === "number" &&
    isRiskCounts(value.riskCounts) &&
    typeof value.confirmedProblems === "number" &&
    typeof value.probableProblems === "number" &&
    typeof value.unknownStates === "number" &&
    typeof value.informationalRecommendations === "number";
}

function isRiskCounts(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.informational === "number" &&
    typeof value.low === "number" &&
    typeof value.medium === "number" &&
    typeof value.high === "number" &&
    typeof value.critical === "number";
}

function isGraphValidation(value: unknown): value is SetupPlanGraphValidation {
  return isRecord(value) &&
    typeof value.valid === "boolean" &&
    isStringArray(value.duplicateActionIds) &&
    Array.isArray(value.cycles) && value.cycles.every(isStringArray) &&
    Array.isArray(value.impossiblePrerequisites) &&
      value.impossiblePrerequisites.every(isImpossiblePrerequisite) &&
    Array.isArray(value.contradictoryActions) &&
      value.contradictoryActions.every(isContradictoryAction);
}

function isImpossiblePrerequisite(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.actionId === "string" &&
    typeof value.prerequisiteId === "string";
}

function isContradictoryAction(value: unknown): boolean {
  return isRecord(value) &&
    isStringArray(value.actionIds) &&
    typeof value.reason === "string";
}

function isBlockedPlanAction(value: unknown): value is BlockedPlanAction {
  return isRecord(value) &&
    typeof value.actionId === "string" &&
    typeof value.reason === "string" &&
    isStringArray(value.blockingActionIds);
}

function isSetupPlanWarning(value: unknown): value is SetupPlanWarning {
  return isRecord(value) &&
    typeof value.kind === "string" &&
    typeof value.message === "string" &&
    isStringArray(value.actionIds);
}

function isExecutionRun(value: unknown): value is ExecutionRun {
  if (!isRecord(value)) {
    return false;
  }
  return typeof value.runId === "string" &&
    typeof value.planId === "string" &&
    typeof value.workspaceId === "string" &&
    typeof value.status === "string" &&
    typeof value.startedAt === "string" &&
    (value.finishedAt === undefined || typeof value.finishedAt === "string") &&
    Array.isArray(value.operations) && value.operations.every(isExecutionOperationResult) &&
    (value.currentActionId === undefined || typeof value.currentActionId === "string") &&
    isExecutionProgressSummary(value.progress) &&
    typeof value.cancelled === "boolean" &&
    (value.error === undefined || typeof value.error === "string") &&
    (value.actionStates === undefined || isStringRecord(value.actionStates));
}

function isExecutionOperationResult(value: unknown): value is ExecutionOperationResult {
  if (!isRecord(value)) {
    return false;
  }
  return typeof value.operationId === "string" &&
    typeof value.actionId === "string" &&
    typeof value.status === "string" &&
    typeof value.startedAt === "string" &&
    typeof value.finishedAt === "string" &&
    (value.exitCode === undefined || typeof value.exitCode === "number") &&
    (value.durationMs === undefined || typeof value.durationMs === "number") &&
    (value.commandCompleted === undefined || typeof value.commandCompleted === "boolean") &&
    (value.setupOperationCompleted === undefined || typeof value.setupOperationCompleted === "boolean") &&
    (value.verificationStatus === undefined || typeof value.verificationStatus === "string") &&
    (value.verificationDetails === undefined || typeof value.verificationDetails === "string") &&
    typeof value.stdout === "string" &&
    typeof value.stderr === "string" &&
    (value.error === undefined || typeof value.error === "string") &&
    (value.probeStatus === undefined || typeof value.probeStatus === "string") &&
    (value.approvalId === undefined || typeof value.approvalId === "string") &&
    (value.affectedFiles === undefined || isStringArray(value.affectedFiles)) &&
    (value.recoveryStatus === undefined || typeof value.recoveryStatus === "string") &&
    (value.recoveryDetails === undefined || typeof value.recoveryDetails === "string") &&
    (value.journalRecord === undefined || isOperationJournalRecord(value.journalRecord));
}

function isExecutionProgress(value: unknown): value is ExecutionProgress {
  return isRecord(value) &&
    typeof value.runId === "string" &&
    typeof value.planId === "string" &&
    (value.currentActionId === undefined || typeof value.currentActionId === "string") &&
    typeof value.completed === "number" &&
    typeof value.total === "number" &&
    typeof value.status === "string";
}

function isExecutionProgressSummary(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.completed === "number" &&
    typeof value.total === "number";
}

function isApprovalRecord(value: unknown): value is ApprovalRecord {
  return isRecord(value) &&
    typeof value.approvalId === "string" &&
    typeof value.workspaceId === "string" &&
    typeof value.planId === "string" &&
    typeof value.planFingerprint === "string" &&
    typeof value.actionId === "string" &&
    typeof value.operationFingerprint === "string" &&
    typeof value.risk === "string" &&
    typeof value.scope === "string" &&
    typeof value.approvedAt === "string" &&
    typeof value.expiresAt === "string";
}

function isOperationJournalRecord(value: unknown): value is OperationJournalRecord {
  if (!isRecord(value)) {
    return false;
  }
  return value.schemaVersion === 1 &&
    typeof value.operationId === "string" &&
    typeof value.planId === "string" &&
    typeof value.actionId === "string" &&
    typeof value.workspaceId === "string" &&
    typeof value.operationType === "string" &&
    typeof value.startedAt === "string" &&
    (value.finishedAt === undefined || typeof value.finishedAt === "string") &&
    (value.executable === undefined || typeof value.executable === "string") &&
    isStringArray(value.args) &&
    typeof value.cwd === "string" &&
    (value.approval === undefined || isApprovalRecord(value.approval)) &&
    typeof value.status === "string" &&
    (value.exitCode === undefined || typeof value.exitCode === "number") &&
    (value.durationMs === undefined || typeof value.durationMs === "number") &&
    (value.commandCompleted === undefined || typeof value.commandCompleted === "boolean") &&
    (value.setupOperationCompleted === undefined || typeof value.setupOperationCompleted === "boolean") &&
    (value.verificationStatus === undefined || typeof value.verificationStatus === "string") &&
    (value.verificationDetails === undefined || typeof value.verificationDetails === "string") &&
    typeof value.stdout === "string" &&
    typeof value.stderr === "string" &&
    (value.error === undefined || typeof value.error === "string") &&
    isStringArray(value.affectedFiles) &&
    typeof value.reversibility === "string" &&
    (value.recovery === undefined || isRecovery(value.recovery)) &&
    (value.probeStatus === undefined || typeof value.probeStatus === "string");
}

function isRecovery(value: unknown): boolean {
  return isRecord(value) &&
    (value.snapshotId === undefined || typeof value.snapshotId === "string") &&
    typeof value.restored === "boolean" &&
    (value.reason === undefined || typeof value.reason === "string");
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) {
    return false;
  }
  return Object.entries(value).every(([key, item]) =>
    key !== "__proto__" &&
    key !== "constructor" &&
    key !== "prototype" &&
    typeof item === "string"
  );
}

function isRepairPlanMetadata(value: unknown): value is RepairPlanMetadata {
  if (!isRecord(value) || value.version !== 2) {
    return false;
  }
  return typeof value.platform === "string" &&
    typeof value.architecture === "string" &&
    typeof value.inventoryFingerprint === "string" &&
    (value.pathFingerprint === undefined || typeof value.pathFingerprint === "string") &&
    (value.actionInventoryFingerprints === undefined || isStringRecord(value.actionInventoryFingerprints)) &&
    Array.isArray(value.requirements) && value.requirements.every(isRepairResolvedRequirement) &&
    isRepairDependencyGraph(value.dependencyGraph) &&
    isStringRecord(value.actionStates) &&
    Array.isArray(value.conflicts) && value.conflicts.every(isRepairConflict) &&
    isStringArray(value.manualEntryIds) &&
    isStringArray(value.unsupportedEntryIds) &&
    isRepairSummary(value.summary);
}

function isRepairResolvedRequirement(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.entryId === "string" &&
    typeof value.displayName === "string" &&
    typeof value.category === "string" &&
    typeof value.status === "string" &&
    typeof value.optional === "boolean" &&
    isStringArray(value.versionConstraints) &&
    (value.mergedConstraint === undefined || typeof value.mergedConstraint === "string") &&
    (value.installedVersion === undefined || typeof value.installedVersion === "string") &&
    (value.resolvedExecutable === undefined || typeof value.resolvedExecutable === "string") &&
    (value.resolvedProvider === undefined || isRepairResolvedProvider(value.resolvedProvider)) &&
    (value.resolvedManagedRuntime === undefined || isRepairResolvedManagedRuntime(value.resolvedManagedRuntime)) &&
    isStringArray(value.alternatives) &&
    isStringArray(value.dependsOn) &&
    Array.isArray(value.provenance) && value.provenance.every(isRepairProvenance) &&
    typeof value.reason === "string" &&
    (value.evidenceCaveat === undefined || typeof value.evidenceCaveat === "string");
}

function isRepairResolvedManagedRuntime(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.version === "string" &&
    /^(?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*)$/u.test(value.version) &&
    ((value.entryId === "runtime.rust" && value.manager === "rustup" && value.tool === "rust") ||
     (value.entryId === "runtime.node" && value.manager === "fnm" && value.tool === "node") ||
     (value.entryId === "runtime.python" && value.manager === "uv" && value.tool === "python")) &&
    (value.versionManagerVersion === undefined || typeof value.versionManagerVersion === "string");
}

function isRepairResolvedProvider(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.manager === "string" &&
    typeof value.packageId === "string" &&
    typeof value.platform === "string" &&
    (value.scope === "user" || value.scope === "machine") &&
    typeof value.requiresElevation === "boolean" &&
    typeof value.risk === "string" &&
    typeof value.supportsVersionPin === "boolean";
}

function isRepairProvenance(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.source === "string" &&
    typeof value.location === "string" &&
    (value.projectRoot === undefined || typeof value.projectRoot === "string") &&
    (value.manifestKind === undefined || typeof value.manifestKind === "string") &&
    (value.versionConstraint === undefined || typeof value.versionConstraint === "string") &&
    typeof value.detail === "string" &&
    (value.optional === undefined || typeof value.optional === "boolean");
}

function isRepairConflict(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.entryId === "string" &&
    typeof value.kind === "string" &&
    typeof value.message === "string" &&
    (value.constraints === undefined || isStringArray(value.constraints)) &&
    (value.relatedEntryIds === undefined || isStringArray(value.relatedEntryIds));
}

function isRepairDependencyGraph(value: unknown): boolean {
  return isRecord(value) &&
    isStringArray(value.nodes) &&
    Array.isArray(value.edges) && value.edges.every((edge) =>
      isRecord(edge) &&
      typeof edge.from === "string" &&
      typeof edge.to === "string" &&
      typeof edge.kind === "string"
    ) &&
    isStringArray(value.executionOrder) &&
    Array.isArray(value.parallelGroups) && value.parallelGroups.every(isStringArray) &&
    Array.isArray(value.cycles) && value.cycles.every(isStringArray) &&
    typeof value.valid === "boolean";
}

function isRepairSummary(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return [
    "totalRequirements",
    "satisfied",
    "missing",
    "incompatible",
    "blockedByPolicy",
    "manual",
    "unsupported",
    "conflicts",
    "unknown"
  ].every((key) => typeof value[key] === "number" && Number.isFinite(value[key]) && value[key] >= 0);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
