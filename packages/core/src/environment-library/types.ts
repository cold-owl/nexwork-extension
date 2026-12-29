import type { ToolchainStatus } from "../execution/types.js";

export type EnvironmentPlatform = "windows" | "linux" | "macos";

export type EnvironmentCategory =
  | "language"
  | "runtime"
  | "package-manager"
  | "compiler"
  | "build-system"
  | "sdk"
  | "library"
  | "framework"
  | "database"
  | "service"
  | "developer-tool"
  | "infrastructure";

export type EnvironmentLifecycle = "supported" | "partial" | "catalog-only";

export type EnvironmentObservationSource =
  | "executable"
  | "project-file"
  | "language"
  | "framework"
  | "dependency"
  | "package-manager"
  | "environment-variable";

export interface EnvironmentObservation {
  name: string;
  source: EnvironmentObservationSource;
  location?: string;
  version?: string;
}

export type ExistingOperationKind =
  | "dependency-install"
  | "python-virtual-environment"
  | "cmake-configure"
  | "build-validation"
  | "workspace-bootstrap";

export type EnvironmentGuideStep =
  | {
      id: string;
      kind: "probe";
      probeId: string;
      description: string;
      minimumVersion?: string;
      platforms?: readonly EnvironmentPlatform[];
    }
  | {
      id: string;
      kind: "manual";
      instruction: string;
    }
  | {
      id: string;
      kind: "existing-operation";
      operation: ExistingOperationKind;
      description: string;
    };

export interface EnvironmentGuide {
  title: string;
  summary: string;
  setupScope: "project" | "user" | "machine" | "manual";
  platformNote: string;
  steps: readonly EnvironmentGuideStep[];
}

export interface EnvironmentCatalogEntry {
  id: string;
  name: string;
  category: EnvironmentCategory;
  description: string;
  aliases: readonly string[];
  executables: readonly string[];
  projectFiles: readonly string[];
  dependencyNames: readonly string[];
  languageNames: readonly string[];
  frameworkNames: readonly string[];
  environmentVariables: readonly string[];
  probeIds: readonly string[];
  /** Curated catalogue providers that can fulfil this logical compiler requirement. */
  providerAlternatives?: readonly string[];
  lifecycle: EnvironmentLifecycle;
  evidenceCaveat?: string;
  guides: Readonly<Record<EnvironmentPlatform, EnvironmentGuide>>;
}

export interface PathExecutableInventory {
  scannedDirectories: number;
  scannedFiles: number;
  truncated: boolean;
  observations: EnvironmentObservation[];
  environmentVariables?: EnvironmentObservation[];
  warnings: string[];
}

export interface EnvironmentMatchGroup {
  entryId: string;
  name: string;
  category: EnvironmentCategory;
  lifecycle: EnvironmentLifecycle;
  observations: EnvironmentObservation[];
  guide?: ResolvedEnvironmentGuide;
}

export interface AmbiguousEnvironmentMatch {
  observation: EnvironmentObservation;
  candidateEntryIds: string[];
}

export interface EnvironmentInventorySummary {
  observedNames: number;
  recognizedObservations: number;
  unrecognizedObservations: number;
  ambiguousObservations: number;
  matchedEntries: number;
}

export interface EnvironmentProbeResult {
  entryId: string;
  entryName: string;
  probeId: string;
  status: ToolchainStatus;
  version?: string;
  resolvedExecutable?: string;
  error?: string;
}

export type NativeDevelopmentEvidenceStatus =
  | "headers-and-link-metadata"
  | "headers-only"
  | "link-metadata-only"
  | "not-found";

export interface NativeDevelopmentEvidence {
  entryId: string;
  entryName: string;
  status: NativeDevelopmentEvidenceStatus;
  headers: string[];
  libraries: string[];
  packageConfigs: string[];
  summary: string;
  /** These artifacts are evidence only; a successful compile/link is still required. */
  verified: false;
}

export interface EnvironmentInventoryReport {
  generatedAt: string;
  workspaceRoot: string;
  observations: EnvironmentObservation[];
  probes: EnvironmentProbeResult[];
  nativeEvidence?: NativeDevelopmentEvidence[];
  matches: EnvironmentMatchGroup[];
  unmatched: EnvironmentObservation[];
  ambiguous: AmbiguousEnvironmentMatch[];
  warnings: string[];
  truncated: boolean;
  summary: EnvironmentInventorySummary;
}

export interface EnvironmentCatalogValidation {
  valid: boolean;
  errors: string[];
}

export interface ResolvedGuideStep {
  step: EnvironmentGuideStep;
  executableProbeAvailable: boolean;
  note?: string;
}

export interface ResolvedEnvironmentGuide {
  entryId: string;
  entryName: string;
  platform: EnvironmentPlatform;
  lifecycle: EnvironmentLifecycle;
  title: string;
  summary: string;
  setupScope: EnvironmentGuide["setupScope"];
  platformNote: string;
  steps: ResolvedGuideStep[];
  canRunReadOnlyProbes: boolean;
  requiresManualOrApprovedSetup: boolean;
}
