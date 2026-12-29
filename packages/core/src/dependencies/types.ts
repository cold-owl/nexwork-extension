export type PackageManager =
  | "npm"
  | "pnpm"
  | "yarn"
  | "bun"
  | "pip"
  | "pipenv"
  | "uv"
  | "poetry"
  | "conan"
  | "cmake"
  | "cargo"
  | "go"
  | "composer"
  | "bundler"
  | "deno"
  | "pub"
  | "maven"
  | "gradle"
  | "nuget"
  | "swiftpm"
  | "vcpkg"
  | "bazel"
  | "sbt"
  | "mix"
  | "stack"
  | "multiple"
  | "unknown";

export type DependencyType =
  | "production"
  | "development"
  | "optional"
  | "peer"
  | "build"
  | "runtime";

export type DependencyStatus =
  | "declared"
  | "missing"
  | "installed"
  | "mismatch"
  | "invalid-range"
  | "conflict"
  | "unknown";

export type InstalledStatus = "installed" | "missing" | "unknown";
export type LockfileStatus = "matched" | "missing" | "mismatch" | "conflict" | "unknown";
export type CompatibilityStatus = "compatible" | "incompatible" | "unknown" | "not-applicable";

export interface DependencyDeclaration {
  type: DependencyType;
  requestedRange: string;
  sourceKind: string;
  sourceManifest: string;
}

export interface CompatibilityResult {
  status: CompatibilityStatus;
  details: string[];
}

export interface DependencyRecord {
  name: string;
  declarations: DependencyDeclaration[];
  types: DependencyType[];
  requestedRanges: string[];
  sourceKinds: string[];
  sourceManifests: string[];
  packageManager: PackageManager;
  installedStatus: InstalledStatus;
  lockfileStatus: LockfileStatus;
  status: DependencyStatus;
  duplicate: boolean;
  conflict: boolean;
  invalidRange: boolean;
  workspace: boolean;
  updateStatus: "unknown";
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
  kind: "malformed" | "multiple-package-managers" | "lockfile" | "workspace" | "compatibility";
}

export interface DependencyProjectReport {
  root: string;
  packageManager: PackageManager;
  packageManagerSource: "field" | "lockfile" | "manifest" | "multiple" | "unknown";
  packageManagerConfidence: "high" | "medium" | "low";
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

export interface DependencyAnalysisSummary {
  total: number;
  production: number;
  development: number;
  missing: number;
  mismatches: number;
  conflicts: number;
  invalidRanges: number;
  unknown: number;
}

export interface DependencyAnalysisReport {
  analyzedAt: string;
  sourceScanFingerprint: string;
  stateFingerprint: string;
  projects: DependencyProjectReport[];
  warnings: DependencyWarning[];
  summary: DependencyAnalysisSummary;
}

export interface LockfileEntry {
  name: string;
  version: string;
  requestedRange?: string;
  manager?: PackageManager;
}

export interface InstalledNodePackage {
  name: string;
  version?: string;
  engines?: string;
  peerDependencies: Map<string, string>;
}

export interface InstalledPythonPackage {
  name: string;
  version?: string;
  requiresPython?: string;
}

export interface InstalledComposerPackage {
  name: string;
  version?: string;
}
