import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { readUtf8FileBounded } from "../readUtf8FileBounded.js";
import semver from "semver";
import type { ScanReport, DetectedProject, ProjectManifest } from "../scanner/types.js";
import { getPerformanceBudget, mapWithConcurrency, throwIfAborted, type PerformanceProfile } from "../performance.js";
import {
  isRecord,
  normalizePackageName,
  parseBunLock,
  parseCMakeFindPackages,
  parseConanRequirements,
  parseCargoManifest,
  parseComposerLock,
  parseComposerManifest,
  parseBazelLock,
  parseBazelModule,
  parseDenoLock,
  parseDenoManifest,
  parseGemfile,
  parseGemfileLock,
  parseGoMod,
  parseGoSum,
  parseSbtDependencies,
  parseMixDependencies,
  parseCabalDependencies,
  parseGradleDependencies,
  parseGradleCatalogReferences,
  parseGradleVersionCatalog,
  type GradleVersionCatalog,
  parseGradleLock,
  parseMavenPom,
  parseNugetLock,
  parseNugetProject,
  parseNugetCentralPackages,
  parsePubspecLock,
  parsePubspecYaml,
  parseSwiftPackageManifest,
  parseSwiftResolved,
  parseVcpkgLock,
  parseVcpkgManifest,
  parseJson,
  parsePackageLock,
  parsePnpmLock,
  parseRequirements,
  parseTomlLock,
  parseTomlRecord,
  parseYarnLock,
  readString,
  readStringArray,
  readStringRecord
} from "./parsers.js";
import type {
  CompatibilityResult,
  DependencyDeclaration,
  DependencyProjectReport,
  DependencyRecord,
  DependencyType,
  DependencyWarning,
  DependencyAnalysisReport,
  InstalledNodePackage,
  InstalledPythonPackage,
  InstalledComposerPackage,
  LockfileEntry,
  PackageManager
} from "./types.js";

export interface DependencyAnalyzerOptions {
  now?: () => Date;
  maxMetadataFileBytes?: number;
}

interface ParsedDeclaration {
  name: string;
  requestedRange: string;
  type: DependencyType;
  sourceKind: string;
  sourceManifest: string;
}

interface WorkspacePackage {
  root: string;
  workspaceRoot: string;
  version?: string;
  engines?: string;
  peerDependencies: Map<string, string>;
}

interface WorkspaceContext {
  packages: Map<string, WorkspacePackage>;
  packageManagers: Map<string, PackageManager>;
  lockfiles: Map<string, { entries: LockfileEntry[]; managers: PackageManager[] }>;
  warnings: DependencyWarning[];
}

interface ProjectInput {
  project: DetectedProject;
  packageJson?: Record<string, unknown>;
  toml?: Record<string, unknown>;
  runtimeRequirement?: string;
  declarations: ParsedDeclaration[];
  lockEntries: LockfileEntry[];
  lockfileManagers: PackageManager[];
  packageManager: PackageManager;
  packageManagerField?: PackageManager;
  packageManagerSource: DependencyProjectReport["packageManagerSource"];
  packageManagerConfidence: DependencyProjectReport["packageManagerConfidence"];
  warnings: DependencyWarning[];
  frameworks: string[];
  pythonEnvironmentStatus: "available" | "missing" | "unknown";
}

const FRAMEWORK_PACKAGES: Readonly<Record<string, string>> = {
  react: "React",
  next: "Next.js",
  vite: "Vite",
  vue: "Vue",
  "@angular/core": "Angular",
  express: "Express",
  django: "Django",
  flask: "Flask",
  fastapi: "FastAPI",
  streamlit: "Streamlit"
};

export class DependencyAnalyzer {
  constructor(private readonly options: DependencyAnalyzerOptions = {}) {}

  async analyze(
    scanReport: ScanReport,
    signal?: AbortSignal,
    profile: PerformanceProfile = "balanced"
  ): Promise<DependencyAnalysisReport> {
    throwIfAborted(signal, "Dependency analysis cancelled.");
    const budget = getPerformanceBudget(profile);
    const maxMetadataFileBytes = this.options.maxMetadataFileBytes ?? budget.maxMetadataFileBytes;
    const workspaceContext = await this.buildWorkspacePackages(scanReport, signal, maxMetadataFileBytes);
    const projects = await mapWithConcurrency(
      scanReport.projects,
      budget.workspaceConcurrency,
      (project) => this.analyzeProject(project, workspaceContext, signal, maxMetadataFileBytes),
      signal
    );
    const warnings = [
      ...workspaceContext.warnings,
      ...projects.flatMap((project) => project.warnings)
    ];
    const dependencies = projects.flatMap((project) => project.dependencies);
    const summary = {
      total: dependencies.length,
      production: dependencies.filter((dependency) => dependency.types.includes("production")).length,
      development: dependencies.filter((dependency) => dependency.types.includes("development")).length,
      missing: dependencies.filter((dependency) => dependency.status === "missing").length,
      mismatches: dependencies.filter((dependency) => dependency.status === "mismatch").length,
      conflicts: dependencies.filter((dependency) => dependency.conflict).length,
      invalidRanges: dependencies.filter((dependency) => dependency.invalidRange).length,
      unknown: dependencies.filter((dependency) => dependency.status === "unknown").length
    };
    return {
      analyzedAt: (this.options.now?.() ?? new Date()).toISOString(),
      sourceScanFingerprint: scanReport.workspaceStateFingerprint,
      stateFingerprint: createDependencyAnalysisFingerprint(projects, warnings, summary),
      projects,
      warnings,
      summary
    };
  }

  private async analyzeProject(
    project: DetectedProject,
    workspaceContext: WorkspaceContext,
    signal?: AbortSignal,
    maxMetadataFileBytes?: number
  ): Promise<DependencyProjectReport> {
    throwIfAborted(signal, "Dependency analysis cancelled.");
    const input = await this.readProjectInput(project, signal, maxMetadataFileBytes);
    const workspaceRoot = [...workspaceContext.packages.values()]
      .find((workspacePackage) => workspacePackage.root === project.root)?.workspaceRoot;
    const inheritedManager = workspaceRoot
      ? workspaceContext.packageManagers.get(workspaceRoot)
      : undefined;
    if (input.packageManager === "unknown" && inheritedManager) {
      input.packageManager = inheritedManager;
      input.packageManagerSource = "manifest";
      input.packageManagerConfidence = "medium";
    }
    if (workspaceRoot && !input.lockfileManagers.includes(input.packageManager)) {
      const rootLock = workspaceContext.lockfiles.get(workspaceRoot);
      if (rootLock && rootLock.managers.includes(input.packageManager)) {
        input.lockEntries.push(
          ...rootLock.entries.filter((entry) => entry.manager === input.packageManager)
        );
        input.lockfileManagers.push(input.packageManager);
      }
    }
    const workspaceMembers = [...workspaceContext.packages.values()]
      .filter((workspacePackage) => workspacePackage.workspaceRoot === project.root)
      .map((workspacePackage) => workspacePackage.root)
      .sort();
    throwIfAborted(signal, "Dependency analysis cancelled.");
    const nodeInstalled = await readInstalledNodePackages(project.root, input.declarations, maxMetadataFileBytes, signal);
    input.warnings.push(...nodeInstalled.warnings);
    const nodeMetadata = nodeInstalled.packages;
    const pythonInstalled = await readInstalledPythonPackages(project.root, input.declarations, maxMetadataFileBytes, signal);
    input.warnings.push(...pythonInstalled.warnings);
    const pythonMetadata = pythonInstalled.packages;
    input.pythonEnvironmentStatus = pythonInstalled.environmentStatus;
    const composerInstalled = await readInstalledComposerPackages(
      project.root,
      input.declarations,
      maxMetadataFileBytes,
      signal
    );
    input.warnings.push(...composerInstalled.warnings);
    const composerMetadata = composerInstalled.packages;
    const nugetInstalled = await readInstalledNuGetPackages(
      project.root,
      input.declarations,
      maxMetadataFileBytes,
      signal
    );
    input.warnings.push(...nugetInstalled.warnings);
    const nugetMetadata = nugetInstalled.packages;
    const grouped = new Map<string, ParsedDeclaration[]>();
    for (const declaration of input.declarations) {
      throwIfAborted(signal, "Dependency analysis cancelled.");
      const key = normalizePackageName(declaration.name);
      const declarations = grouped.get(key) ?? [];
      declarations.push(declaration);
      grouped.set(key, declarations);
    }

    const dependencies = [...grouped.entries()].map(([normalizedName, declarations]) =>
      this.createDependency(
        normalizedName,
        declarations,
        input,
        nodeMetadata,
        pythonMetadata,
        composerMetadata,
        nugetMetadata,
        workspaceContext.packages
      )
    );
    dependencies.sort((a, b) => a.name.localeCompare(b.name));
    const scripts = isRecord(input.packageJson?.scripts)
      ? readStringRecord(input.packageJson.scripts)
      : {};
    return {
      root: project.root,
      packageManager: input.packageManager,
      packageManagerSource: input.packageManagerSource,
      packageManagerConfidence: input.packageManagerConfidence,
      dependencies,
      frameworks: input.frameworks,
      ...(input.runtimeRequirement ? { runtimeRequirement: input.runtimeRequirement } : {}),
      pythonEnvironmentStatus: input.pythonEnvironmentStatus,
      ...(workspaceRoot ? { workspaceRoot } : {}),
      workspaceMembers,
      scripts: Object.keys(scripts).sort(),
      ...(scripts.build ? { buildScript: scripts.build } : {}),
      ...(scripts.test ? { testScript: scripts.test } : {}),
      ...(scripts.lint ? { lintScript: scripts.lint } : {}),
      warnings: input.warnings
    };
  }

  private createDependency(
    normalizedName: string,
    declarations: ParsedDeclaration[],
    input: ProjectInput,
    nodeMetadata: Map<string, InstalledNodePackage>,
    pythonMetadata: Map<string, InstalledPythonPackage>,
    composerMetadata: Map<string, InstalledComposerPackage>,
    nugetMetadata: Map<string, { name: string; version?: string }>,
    workspacePackages: Map<string, WorkspacePackage>
  ): DependencyRecord {
    const name = declarations[0]?.name ?? normalizedName;
    const requestedRanges = [...new Set(declarations.map((item) => item.requestedRange))];
    const types = [...new Set(declarations.map((item) => item.type))];
    const sourceKinds = [...new Set(declarations.map((item) => item.sourceKind))];
    const sourceManifests = [...new Set(declarations.map((item) => item.sourceManifest))];
    const duplicate = declarations.length > 1;
    const conflict = requestedRanges.length > 1;
    const dependencyManager = dependencyManagerFor(declarations, input);
    const invalidRange = declarations.some((item) =>
      !isValidRange(item.requestedRange, dependencyManager, item.sourceKind)
    );
    const workspace = workspacePackages.get(normalizedName);
    const lock = findLockfileVersion(
      input.lockEntries,
      normalizedName,
      requestedRanges[0] ?? "*",
      dependencyManager
    );
    const isNodeManager = ["npm", "pnpm", "yarn", "bun"].includes(dependencyManager);
    const isPythonManager = ["pip", "uv", "poetry", "pipenv"].includes(dependencyManager);
    const isComposerManager = dependencyManager === "composer";
    const isNugetManager = dependencyManager === "nuget";
    const nodePackage = isNodeManager ? nodeMetadata.get(normalizedName) : undefined;
    const pythonPackage = isPythonManager ? pythonMetadata.get(normalizedName) : undefined;
    const composerPackage = isComposerManager ? composerMetadata.get(normalizedName) : undefined;
    const nugetPackage = isNugetManager ? nugetMetadata.get(normalizedName) : undefined;
    const installedVersion = workspace?.version ??
      nodePackage?.version ??
      pythonPackage?.version ??
      composerPackage?.version ??
      nugetPackage?.version;
    const installedStatus = workspace
      ? workspace.version ? "installed" : "unknown"
      : isNodeManager
        ? nodePackage ? nodePackage.version ? "installed" : "unknown" : "missing"
        : isPythonManager
          ? input.pythonEnvironmentStatus === "available"
            ? pythonPackage ? pythonPackage.version ? "installed" : "unknown" : "missing"
            : "unknown"
          : isComposerManager
            ? composerPackage ? composerPackage.version ? "installed" : "unknown" : "unknown"
            : isNugetManager
              ? nugetPackage ? nugetPackage.version ? "installed" : "unknown" : "unknown"
              : "unknown";
    const lockfileStatus = workspace
      ? "unknown"
      : !input.lockfileManagers.includes(dependencyManager)
        ? "unknown"
        : lock.status;
    const requestedRange = requestedRanges[0] ?? "*";
    const installedMismatch = installedVersion !== undefined &&
      !versionSatisfies(installedVersion, requestedRange, dependencyManager);
    const lockMismatch = lockfileStatus === "missing" ||
      lockfileStatus === "mismatch" ||
      lockfileStatus === "conflict";
    const status = invalidRange
      ? "invalid-range"
      : conflict
        ? "conflict"
        : installedStatus === "missing"
          ? "missing"
          : installedMismatch || lockMismatch
            ? "mismatch"
            : installedStatus === "installed"
              ? "installed"
              : lockfileStatus === "matched"
                ? "declared"
                : "unknown";
    const compatibility = analyzeCompatibility(
      input,
      nodePackage,
      pythonPackage,
      isNodeManager ? nodeMetadata : new Map<string, InstalledNodePackage>(),
      isPythonManager ? pythonMetadata : new Map<string, InstalledPythonPackage>(),
      workspacePackages,
      normalizedName
    );

    return {
      name,
      declarations: declarations.map((item) => ({
        type: item.type,
        requestedRange: item.requestedRange,
        sourceKind: item.sourceKind,
        sourceManifest: item.sourceManifest
      })),
      types,
      requestedRanges,
      sourceKinds,
      sourceManifests,
      packageManager: dependencyManager,
      installedStatus,
      lockfileStatus,
      status,
      duplicate,
      conflict,
      invalidRange,
      workspace: workspace !== undefined,
      updateStatus: "unknown",
      compatibility,
      ...(installedVersion ? { installedVersion } : {}),
      ...(lock.version ? { lockfileVersion: lock.version } : {}),
      ...(workspace?.version ? { workspaceVersion: workspace.version } : {}),
      ...(workspace ? { workspaceProject: workspace.root } : {})
    };
  }

  private async readProjectInput(
    project: DetectedProject,
    signal?: AbortSignal,
    maxMetadataFileBytes?: number
  ): Promise<ProjectInput> {
    const warnings: DependencyWarning[] = [];
    const declarations: ParsedDeclaration[] = [];
    const frameworks = new Set<string>();
    const lockEntries: LockfileEntry[] = [];
    const lockfileManagers: PackageManager[] = [];
    let packageJson: Record<string, unknown> | undefined;
    let toml: Record<string, unknown> | undefined;
    let runtimeRequirement: string | undefined;
    let packageManagerField: PackageManager | undefined;
    const manifestManagers: PackageManager[] = [];
    const lockManagers: PackageManager[] = [];
    const gradleBuildScripts: Array<{ text: string; path: string }> = [];
    let gradleVersionCatalog: GradleVersionCatalog | undefined;
    const nugetCentralVersions = new Map<string, string>();

    for (const manifest of project.manifests) {
      throwIfAborted(signal, "Dependency analysis cancelled.");
      try {
        const text = await readUtf8FileBounded(manifest.path, maxMetadataFileBytes);
        if (manifest.kind === "package-json") {
          packageJson = parseJson(text);
          const packageManager = readString(packageJson.packageManager)?.split("@")[0];
          if (isPackageManager(packageManager)) {
            packageManagerField = packageManager;
          }
          collectPackageJsonDeclarations(packageJson, manifest.path, declarations, frameworks);
          runtimeRequirement = readString(isRecord(packageJson.engines)
            ? packageJson.engines.node
            : undefined);
        } else if (manifest.kind === "pyproject") {
          toml = parseTomlRecord(text);
          collectPyprojectDeclarations(toml, manifest.path, declarations, frameworks);
          runtimeRequirement = getPythonRuntimeRequirement(toml);
          if (isRecord(toml.tool) && isRecord(toml.tool.poetry)) {
            manifestManagers.push("poetry");
          } else if (isRecord(toml.tool) && isRecord(toml.tool.uv)) {
            manifestManagers.push("uv");
          } else {
            manifestManagers.push("pip");
          }
        } else if (manifest.kind === "requirements") {
          for (const dependency of parseRequirements(text)) {
            declarations.push({
              name: dependency.name,
              requestedRange: dependency.requestedRange,
              type: "production",
              sourceKind: "requirements",
              sourceManifest: manifest.path
            });
          }
          manifestManagers.push("pip");
        } else if (manifest.kind === "pipfile") {
          manifestManagers.push("pipenv");
        } else if (manifest.kind === "cmake") {
          for (const dependency of parseCMakeFindPackages(text)) {
            declarations.push({
              name: dependency.name,
              requestedRange: dependency.requestedRange,
              type: "build",
              sourceKind: "cmake",
              sourceManifest: manifest.path
            });
          }
          manifestManagers.push("cmake");
        } else if (manifest.kind === "conan") {
          const dependencies = manifest.path.toLowerCase().endsWith(".txt")
            ? parseConanRequirements(text)
            : parseConanPythonRequirements(text);
          for (const dependency of dependencies) {
            declarations.push({
              name: dependency.name,
              requestedRange: dependency.requestedRange,
              type: "build",
              sourceKind: "conan",
              sourceManifest: manifest.path
            });
          }
          manifestManagers.push("conan");
        } else if (manifest.kind === "cargo") {
          if (path.basename(manifest.path).toLowerCase() === "cargo.toml") {
            for (const dependency of parseCargoManifest(text)) {
              declarations.push({
                name: dependency.name, requestedRange: dependency.requestedRange,
                type: dependency.type, sourceKind: "cargo", sourceManifest: manifest.path
              });
            }
            manifestManagers.push("cargo");
          } else {
            lockEntries.push(...parseTomlLock(text).map((entry) => ({ ...entry, manager: "cargo" as const })));
            lockManagers.push("cargo");
            lockfileManagers.push("cargo");
          }
        } else if (manifest.kind === "go-mod") {
          if (path.basename(manifest.path).toLowerCase() === "go.mod") {
            const parsed = parseGoMod(text);
            for (const dependency of parsed.dependencies) {
              declarations.push({
                name: dependency.name, requestedRange: dependency.requestedRange,
                type: dependency.type, sourceKind: "go", sourceManifest: manifest.path
              });
            }
            if (parsed.goVersion) runtimeRequirement = parsed.goVersion;
            manifestManagers.push("go");
          } else if (path.basename(manifest.path).toLowerCase() === "go.sum") {
            lockEntries.push(...parseGoSum(text).map((entry) => ({ ...entry, manager: "go" as const })));
            lockManagers.push("go");
            lockfileManagers.push("go");
          }
        } else if (manifest.kind === "composer") {
          for (const dependency of parseComposerManifest(text)) {
            declarations.push({
              name: dependency.name, requestedRange: dependency.requestedRange,
              type: dependency.type, sourceKind: "composer", sourceManifest: manifest.path
            });
          }
          manifestManagers.push("composer");
        } else if (manifest.kind === "composer-lock") {
          lockEntries.push(...parseComposerLock(text).map((entry) => ({ ...entry, manager: "composer" as const })));
          lockManagers.push("composer");
          lockfileManagers.push("composer");
        } else if (manifest.kind === "gemfile") {
          for (const dependency of parseGemfile(text)) {
            declarations.push({
              name: dependency.name, requestedRange: dependency.requestedRange,
              type: dependency.type, sourceKind: "bundler", sourceManifest: manifest.path
            });
          }
          manifestManagers.push("bundler");
        } else if (manifest.kind === "gemfile-lock") {
          lockEntries.push(...parseGemfileLock(text).map((entry) => ({ ...entry, manager: "bundler" as const })));
          lockManagers.push("bundler");
          lockfileManagers.push("bundler");
        } else if (manifest.kind === "deno") {
          for (const dependency of parseDenoManifest(text)) {
            declarations.push({
              name: dependency.name, requestedRange: dependency.requestedRange,
              type: dependency.type, sourceKind: "deno", sourceManifest: manifest.path
            });
          }
          manifestManagers.push("deno");
        } else if (manifest.kind === "deno-lock") {
          lockEntries.push(...parseDenoLock(text).map((entry) => ({ ...entry, manager: "deno" as const })));
          lockManagers.push("deno");
          lockfileManagers.push("deno");
        } else if (manifest.kind === "pubspec") {
          for (const dependency of parsePubspecYaml(text)) {
            declarations.push({
              name: dependency.name, requestedRange: dependency.requestedRange,
              type: dependency.type, sourceKind: "pub", sourceManifest: manifest.path
            });
          }
          manifestManagers.push("pub");
        } else if (manifest.kind === "pubspec-lock") {
          lockEntries.push(...parsePubspecLock(text).map((entry) => ({ ...entry, manager: "pub" as const })));
          lockManagers.push("pub");
          lockfileManagers.push("pub");
        } else if (manifest.kind === "dotnet-project") {
          for (const dependency of parseNugetProject(text)) {
            declarations.push({
              name: dependency.name, requestedRange: dependency.requestedRange,
              type: dependency.type, sourceKind: "nuget", sourceManifest: manifest.path
            });
          }
          manifestManagers.push("nuget");
        } else if (manifest.kind === "dotnet-central-packages") {
          for (const [name, version] of Object.entries(parseNugetCentralPackages(text))) {
            nugetCentralVersions.set(name, version);
          }
          manifestManagers.push("nuget");
        } else if (manifest.kind === "nuget-lock") {
          lockEntries.push(...parseNugetLock(text).map((entry) => ({ ...entry, manager: "nuget" as const })));
          lockManagers.push("nuget");
          lockfileManagers.push("nuget");
        } else if (manifest.kind === "maven") {
          if (path.basename(manifest.path).toLowerCase() === "pom.xml") {
            for (const dependency of parseMavenPom(text)) {
              declarations.push({
                name: dependency.name, requestedRange: dependency.requestedRange,
                type: dependency.type, sourceKind: "maven", sourceManifest: manifest.path
              });
            }
          }
          manifestManagers.push("maven");
        } else if (manifest.kind === "gradle") {
          for (const dependency of parseGradleDependencies(text)) {
            declarations.push({
              name: dependency.name, requestedRange: dependency.requestedRange,
              type: dependency.type, sourceKind: "gradle", sourceManifest: manifest.path
            });
          }
          gradleBuildScripts.push({ text, path: manifest.path });
          manifestManagers.push("gradle");
        } else if (manifest.kind === "gradle-version-catalog") {
          gradleVersionCatalog = parseGradleVersionCatalog(text);
          manifestManagers.push("gradle");
        } else if (manifest.kind === "gradle-lock") {
          lockEntries.push(...parseGradleLock(text).map((entry) => ({ ...entry, manager: "gradle" as const })));
          lockManagers.push("gradle");
          lockfileManagers.push("gradle");
        } else if (manifest.kind === "swift-package") {
          if (path.basename(manifest.path).toLowerCase() === "package.swift") {
            for (const dependency of parseSwiftPackageManifest(text)) {
              declarations.push({
                name: dependency.name, requestedRange: dependency.requestedRange,
                type: dependency.type, sourceKind: "swiftpm", sourceManifest: manifest.path
              });
            }
            manifestManagers.push("swiftpm");
          } else {
            lockEntries.push(...parseSwiftResolved(text).map((entry) => ({ ...entry, manager: "swiftpm" as const })));
            lockManagers.push("swiftpm");
            lockfileManagers.push("swiftpm");
          }
        } else if (manifest.kind === "bazel") {
          for (const dependency of parseBazelModule(text)) {
            declarations.push({
              name: dependency.name, requestedRange: dependency.requestedRange,
              type: dependency.type, sourceKind: "bazel", sourceManifest: manifest.path
            });
          }
          manifestManagers.push("bazel");
        } else if (manifest.kind === "bazel-lock") {
          lockEntries.push(...parseBazelLock(text).map((entry) => ({ ...entry, manager: "bazel" as const })));
          lockManagers.push("bazel");
          lockfileManagers.push("bazel");
        } else if (manifest.kind === "vcpkg" || manifest.kind === "vcpkg-lock") {
          if (path.basename(manifest.path).toLowerCase() === "vcpkg.json") {
            for (const dependency of parseVcpkgManifest(text)) {
              declarations.push({
                name: dependency.name, requestedRange: dependency.requestedRange,
                type: dependency.type, sourceKind: "vcpkg", sourceManifest: manifest.path
              });
            }
            manifestManagers.push("vcpkg");
          } else {
            lockEntries.push(...parseVcpkgLock(text).map((entry) => ({ ...entry, manager: "vcpkg" as const })));
            lockManagers.push("vcpkg");
            lockfileManagers.push("vcpkg");
          }
        } else if (manifest.kind === "sbt") {
          for (const dependency of parseSbtDependencies(text)) {
            declarations.push({
              name: dependency.name, requestedRange: dependency.requestedRange,
              type: dependency.type, sourceKind: "sbt", sourceManifest: manifest.path
            });
          }
          manifestManagers.push("sbt");
        } else if (manifest.kind === "mix") {
          for (const dependency of parseMixDependencies(text)) {
            declarations.push({
              name: dependency.name, requestedRange: dependency.requestedRange,
              type: dependency.type, sourceKind: "mix", sourceManifest: manifest.path
            });
          }
          manifestManagers.push("mix");
        } else if (manifest.kind === "stack") {
          if (path.basename(manifest.path).toLowerCase().endsWith(".cabal")) {
            for (const dependency of parseCabalDependencies(text)) {
              declarations.push({
                name: dependency.name, requestedRange: dependency.requestedRange,
                type: dependency.type, sourceKind: "stack", sourceManifest: manifest.path
              });
            }
          }
          manifestManagers.push("stack");
        } else if (manifest.kind === "python-version") {
          runtimeRequirement = text.trim();
        } else if (manifest.kind === "npm-lock") {
          lockEntries.push(...parsePackageLock(text).map((entry) => ({ ...entry, manager: "npm" as const })));
          lockManagers.push("npm");
          lockfileManagers.push("npm");
        } else if (manifest.kind === "pnpm-lock") {
          lockEntries.push(...parsePnpmLock(text).map((entry) => ({ ...entry, manager: "pnpm" as const })));
          lockManagers.push("pnpm");
          lockfileManagers.push("pnpm");
        } else if (manifest.kind === "yarn-lock") {
          lockEntries.push(...parseYarnLock(text).map((entry) => ({ ...entry, manager: "yarn" as const })));
          lockManagers.push("yarn");
          lockfileManagers.push("yarn");
        } else if (manifest.kind === "bun-lock") {
          lockEntries.push(...parseBunLock(text).map((entry) => ({ ...entry, manager: "bun" as const })));
          lockManagers.push("bun");
          lockfileManagers.push("bun");
        } else if (manifest.kind === "uv-lock") {
          lockEntries.push(...parseTomlLock(text).map((entry) => ({ ...entry, manager: "uv" as const })));
          lockManagers.push("uv");
          lockfileManagers.push("uv");
        } else if (manifest.kind === "poetry-lock") {
          lockEntries.push(...parseTomlLock(text).map((entry) => ({ ...entry, manager: "poetry" as const })));
          lockManagers.push("poetry");
          lockfileManagers.push("poetry");
        } else if (manifest.kind === "conan-lock") {
          lockEntries.push(...parseConanLock(text).map((entry) => ({ ...entry, manager: "conan" as const })));
          lockManagers.push("conan");
          lockfileManagers.push("conan");
        }
      } catch (error) {
        warnings.push({
          path: manifest.path,
          message: error instanceof Error ? error.message : "Unable to read manifest",
          kind: "malformed"
        });
      }
    }

    if (gradleVersionCatalog) {
      for (const buildScript of gradleBuildScripts) {
        for (const dependency of parseGradleCatalogReferences(buildScript.text, gradleVersionCatalog)) {
          declarations.push({
            name: dependency.name,
            requestedRange: dependency.requestedRange,
            type: dependency.type,
            sourceKind: "gradle",
            sourceManifest: buildScript.path
          });
        }
      }
    }
    if (nugetCentralVersions.size > 0) {
      for (const declaration of declarations) {
        if (declaration.sourceKind !== "nuget" || declaration.requestedRange !== "*") continue;
        const version = nugetCentralVersions.get(declaration.name.toLowerCase());
        if (version) declaration.requestedRange = version;
      }
    }

    const selected = selectPackageManager(packageManagerField, lockManagers, manifestManagers);
    const uniqueJsLockManagers = [...new Set(lockManagers)].filter((manager) =>
      manager === "npm" || manager === "pnpm" || manager === "yarn" || manager === "bun"
    );
    if (selected.manager === "multiple") {
      warnings.push({
        path: project.root,
        message: "Multiple package managers were detected; dependency interpretation is ambiguous.",
        kind: "multiple-package-managers"
      });
    } else if (uniqueJsLockManagers.length > 1) {
      warnings.push({
        path: project.root,
        message: `Conflicting JavaScript lockfiles were detected (${uniqueJsLockManagers.join(", ")}); selected ${selected.manager}.`,
        kind: "multiple-package-managers"
      });
    }
    return {
      project,
      ...(packageJson ? { packageJson } : {}),
      ...(toml ? { toml } : {}),
      ...(runtimeRequirement ? { runtimeRequirement } : {}),
      declarations,
      lockEntries,
      lockfileManagers,
      packageManager: selected.manager,
      ...(packageManagerField ? { packageManagerField } : {}),
      packageManagerSource: selected.source,
      packageManagerConfidence: selected.confidence,
      warnings,
      frameworks: [...frameworks],
      pythonEnvironmentStatus: "missing"
    };
  }

  private async buildWorkspacePackages(
    scanReport: ScanReport,
    signal?: AbortSignal,
    maxMetadataFileBytes?: number
  ): Promise<WorkspaceContext> {
    const workspacePatterns = new Map<string, string[]>();
    const packageProjects: Array<{ project: DetectedProject; packageJson: Record<string, unknown> }> = [];
    const warnings: DependencyWarning[] = [];

    for (const project of scanReport.projects) {
      throwIfAborted(signal, "Dependency analysis cancelled.");
      const packageManifest = project.manifests.find((manifest) => manifest.kind === "package-json");
      if (!packageManifest) {
        continue;
      }
      try {
        const packageJson = parseJson(await readUtf8FileBounded(packageManifest.path, maxMetadataFileBytes));
        packageProjects.push({ project, packageJson });
        const workspaces = getWorkspacePatterns(packageJson);
        if (workspaces.length > 0) {
          workspacePatterns.set(project.root, workspaces);
        }
      } catch (error) {
        warnings.push({
          path: packageManifest.path,
          message: error instanceof Error ? error.message : "Unable to read workspace package",
          kind: "malformed"
        });
      }
    }

    for (const project of scanReport.projects) {
      throwIfAborted(signal, "Dependency analysis cancelled.");
      const pnpmWorkspace = project.manifests.find((manifest) => manifest.kind === "pnpm-workspace");
      if (!pnpmWorkspace) {
        continue;
      }
      try {
        const text = await readUtf8FileBounded(pnpmWorkspace.path, maxMetadataFileBytes);
        workspacePatterns.set(project.root, parsePnpmWorkspace(text));
      } catch (error) {
        warnings.push({
          path: pnpmWorkspace.path,
          message: error instanceof Error ? error.message : "Unable to read pnpm workspace",
          kind: "malformed"
        });
      }
    }

    const result = new Map<string, WorkspacePackage>();
    const packageManagers = new Map<string, PackageManager>();
    for (const project of scanReport.projects) {
      throwIfAborted(signal, "Dependency analysis cancelled.");
      const packageManifest = project.manifests.find((manifest) => manifest.kind === "package-json");
      if (!packageManifest) {
        continue;
      }
      try {
        const packageJson = parseJson(await readUtf8FileBounded(packageManifest.path, maxMetadataFileBytes));
        const field = readString(packageJson.packageManager)?.split("@")[0];
        if (isPackageManager(field)) {
          packageManagers.set(project.root, field);
          continue;
        }
        const lockManager = project.manifests
          .map((manifest) => manifest.kind)
          .map((kind) => lockKindToPackageManager(kind))
          .find((manager): manager is PackageManager => manager !== undefined);
        if (lockManager) {
          packageManagers.set(project.root, lockManager);
        }
      } catch (error) {
        warnings.push({
          path: packageManifest.path,
          message: error instanceof Error ? error.message : "Unable to read workspace package manager",
          kind: "malformed"
        });
      }
    }
    for (const { project, packageJson } of packageProjects) {
      throwIfAborted(signal, "Dependency analysis cancelled.");
      const name = readString(packageJson.name);
      if (!name) {
        continue;
      }
      const workspaceRoot = [...workspacePatterns.entries()].find(([root, patterns]) =>
        isWithinWorkspace(project.root, root, patterns)
      )?.[0];
      if (!workspaceRoot) {
        continue;
      }
      const peerDependencies = readStringRecord(packageJson.peerDependencies);
      const engines = isRecord(packageJson.engines) ? readString(packageJson.engines.node) : undefined;
      const version = readString(packageJson.version);
      result.set(normalizePackageName(name), {
        root: project.root,
        workspaceRoot,
        ...(version ? { version } : {}),
        ...(engines ? { engines } : {}),
        peerDependencies: new Map(Object.entries(peerDependencies))
      });
    }
    const lockfiles = new Map<string, { entries: LockfileEntry[]; managers: PackageManager[] }>();
    for (const [root] of workspacePatterns) {
      throwIfAborted(signal, "Dependency analysis cancelled.");
      const rootProject = scanReport.projects.find((candidate) => candidate.root === root);
      if (!rootProject) {
        continue;
      }
      const entries: LockfileEntry[] = [];
      const managers: PackageManager[] = [];
      for (const manifest of rootProject.manifests) {
        throwIfAborted(signal, "Dependency analysis cancelled.");
        const manager = lockKindToPackageManager(manifest.kind);
        if (manager !== "npm" && manager !== "pnpm" && manager !== "yarn" && manager !== "bun") {
          continue;
        }
        try {
          const text = await readUtf8FileBounded(manifest.path, maxMetadataFileBytes);
          const parsed = manifest.kind === "npm-lock"
            ? parsePackageLock(text)
            : manifest.kind === "pnpm-lock"
              ? parsePnpmLock(text)
              : manifest.kind === "yarn-lock"
                ? parseYarnLock(text)
                : parseBunLock(text);
          entries.push(...parsed.map((entry) => ({ ...entry, manager })));
          if (!managers.includes(manager)) {
            managers.push(manager);
          }
        } catch {
          // Malformed lockfile warnings are reported when analyzing the root project.
        }
      }
      if (managers.length > 0) {
        lockfiles.set(root, { entries, managers });
      }
    }
    return { packages: result, packageManagers, lockfiles, warnings };
  }
}

function createDependencyAnalysisFingerprint(
  projects: readonly DependencyProjectReport[],
  warnings: readonly DependencyWarning[],
  summary: DependencyAnalysisReport["summary"]
): string {
  return createHash("sha256")
    .update(JSON.stringify({ projects, warnings, summary }))
    .digest("hex");
}

function collectPackageJsonDeclarations(
  packageJson: Record<string, unknown>,
  manifestPath: string,
  declarations: ParsedDeclaration[],
  frameworks: Set<string>
): void {
  const sections: Array<[string, DependencyType]> = [
    ["dependencies", "production"],
    ["devDependencies", "development"],
    ["optionalDependencies", "optional"],
    ["peerDependencies", "peer"]
  ];
  for (const [section, type] of sections) {
    const dependencies = isRecord(packageJson[section]) ? packageJson[section] : {};
    for (const [name, requestedRange] of Object.entries(dependencies)) {
      if (typeof requestedRange !== "string") {
        continue;
      }
      declarations.push({ name, requestedRange, type, sourceKind: "package-json", sourceManifest: manifestPath });
      const framework = FRAMEWORK_PACKAGES[normalizePackageName(name)];
      if (framework) {
        frameworks.add(framework);
      }
    }
  }
}

function collectPyprojectDeclarations(
  toml: Record<string, unknown>,
  manifestPath: string,
  declarations: ParsedDeclaration[],
  frameworks: Set<string>
): void {
  const project = isRecord(toml.project) ? toml.project : {};
  for (const requirement of readStringArray(project.dependencies)) {
    const parsed = parsePythonRequirement(requirement);
    if (parsed) {
      declarations.push({
        name: parsed.name,
        requestedRange: parsed.requestedRange,
        type: "production",
        sourceKind: "pyproject",
        sourceManifest: manifestPath
      });
      addFramework(parsed.name, frameworks);
    }
  }
  const optional = isRecord(project["optional-dependencies"]) ? project["optional-dependencies"] : {};
  for (const requirements of Object.values(optional)) {
    for (const requirement of readStringArray(requirements)) {
      const parsed = parsePythonRequirement(requirement);
      if (parsed) {
        declarations.push({
          name: parsed.name,
          requestedRange: parsed.requestedRange,
          type: "optional",
          sourceKind: "pyproject",
          sourceManifest: manifestPath
        });
        addFramework(parsed.name, frameworks);
      }
    }
  }

  const tool = isRecord(toml.tool) ? toml.tool : {};
  const poetry = isRecord(tool.poetry) ? tool.poetry : {};
  collectPoetryDependencies(poetry.dependencies, "production", manifestPath, declarations, frameworks);
  collectPoetryDependencies(poetry["dev-dependencies"], "development", manifestPath, declarations, frameworks);
  const groups = isRecord(poetry.group) ? poetry.group : {};
  for (const [groupName, groupValue] of Object.entries(groups)) {
    if (!isRecord(groupValue)) {
      continue;
    }
    collectPoetryDependencies(
      groupValue.dependencies,
      groupName === "main" ? "production" : "development",
      manifestPath,
      declarations,
      frameworks
    );
  }
}

function collectPoetryDependencies(
  value: unknown,
  type: DependencyType,
  manifestPath: string,
  declarations: ParsedDeclaration[],
  frameworks: Set<string>
): void {
  if (!isRecord(value)) {
    return;
  }
  for (const [name, constraint] of Object.entries(value)) {
    if (name.toLowerCase() === "python") {
      continue;
    }
    const requestedRange = poetryConstraint(constraint);
    if (!requestedRange) {
      continue;
    }
    declarations.push({
      name,
      requestedRange,
      type,
      sourceKind: "pyproject",
      sourceManifest: manifestPath
    });
    addFramework(name, frameworks);
  }
}

function poetryConstraint(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.version === "string") {
    return value.version;
  }
  if (typeof value.path === "string") {
    return `file:${value.path}`;
  }
  if (typeof value.git === "string") {
    return `git:${value.git}`;
  }
  return undefined;
}

function parsePythonRequirement(requirement: string): { name: string; requestedRange: string } | undefined {
  const text = requirement.split(";")[0]?.trim() ?? "";
  const match = /^([A-Za-z0-9][A-Za-z0-9_.-]*)(?:\[[^\]]+\])?\s*(.*)$/u.exec(text);
  if (!match) {
    return undefined;
  }
  const name = match[1] ?? "";
  const requestedRange = (match[2] ?? "").trim().replace(/^@\s*/u, "") || "*";
  return { name, requestedRange };
}

function parseConanPythonRequirements(text: string): Array<{ name: string; requestedRange: string }> {
  const dependencies: Array<{ name: string; requestedRange: string }> = [];
  const requiresRegex = /\brequires\s*=\s*(?:\(([^)]*)\)|["']([^"']+)["'])/gu;
  for (const match of text.matchAll(requiresRegex)) {
    const values = (match[1] ?? match[2] ?? "").split(",").map((item) => item.trim().replace(/^["']|["']$/gu, ""));
    for (const value of values) {
      const separator = value.indexOf("/");
      if (separator > 0) {
        dependencies.push({ name: value.slice(0, separator), requestedRange: value.slice(separator + 1) });
      }
    }
  }
  const selfRequiresRegex = /self\.requires\s*\(\s*["']([^/"']+)\/([^"']+)["']/gu;
  for (const match of text.matchAll(selfRequiresRegex)) {
    dependencies.push({ name: match[1] ?? "", requestedRange: match[2] ?? "*" });
  }
  return dependencies;
}

function parseConanLock(text: string): LockfileEntry[] {
  const parsed = parseJson(text);
  const entries: LockfileEntry[] = [];
  const requires = Array.isArray(parsed.requires) ? parsed.requires : [];
  for (const item of requires) {
    if (typeof item !== "string") {
      continue;
    }
    const separator = item.indexOf("/");
    if (separator <= 0) {
      continue;
    }
    const version = item.slice(separator + 1).split("#")[0] ?? "";
    if (version) {
      entries.push({ name: item.slice(0, separator), version });
    }
  }
  const graphLock = isRecord(parsed.graph_lock) ? parsed.graph_lock : {};
  const nodes = isRecord(graphLock.nodes) ? graphLock.nodes : {};
  for (const node of Object.values(nodes)) {
    if (!isRecord(node)) {
      continue;
    }
    const reference = readString(node.ref);
    if (!reference) {
      continue;
    }
    const separator = reference.indexOf("/");
    if (separator <= 0) {
      continue;
    }
    const version = reference.slice(separator + 1).split("#")[0] ?? "";
    if (version) {
      entries.push({ name: reference.slice(0, separator), version });
    }
  }
  return entries;
}

function selectPackageManager(
  field: PackageManager | undefined,
  lockManagers: readonly PackageManager[],
  manifestManagers: readonly PackageManager[]
): {
  manager: PackageManager;
  source: DependencyProjectReport["packageManagerSource"];
  confidence: DependencyProjectReport["packageManagerConfidence"];
} {
  const uniqueLocks = [...new Set(lockManagers)];
  const uniqueManifests = [...new Set(manifestManagers)];
  if (field && uniqueLocks.length > 0 && !uniqueLocks.includes(field)) {
    return { manager: "multiple", source: "multiple", confidence: "high" };
  }
  if (field) {
    const conflictingManifest = uniqueManifests.find((manager) => manager !== field);
    if (conflictingManifest) {
      return { manager: "multiple", source: "multiple", confidence: "high" };
    }
    return { manager: field, source: "field", confidence: "high" };
  }
  if (uniqueLocks.length === 1) {
    const lockManager = uniqueLocks[0] ?? "unknown";
    const conflictingManifest = uniqueManifests.find((manager) => manager !== lockManager);
    if (conflictingManifest) {
      return { manager: "multiple", source: "multiple", confidence: "high" };
    }
    return { manager: lockManager, source: "lockfile", confidence: "high" };
  }
  if (uniqueLocks.length > 1) {
    return { manager: "multiple", source: "multiple", confidence: "high" };
  }
  if (uniqueManifests.length === 1) {
    return { manager: uniqueManifests[0] ?? "unknown", source: "manifest", confidence: "medium" };
  }
  if (uniqueManifests.length > 1) {
    return { manager: "multiple", source: "multiple", confidence: "medium" };
  }
  return { manager: "unknown", source: "unknown", confidence: "low" };
}

function isPackageManager(value: string | undefined): value is PackageManager {
  return value === "npm" || value === "pnpm" || value === "yarn" || value === "bun";
}

function dependencyManagerFor(
  declarations: readonly ParsedDeclaration[],
  input: ProjectInput
): PackageManager {
  const sourceKinds = new Set(declarations.map((item) => item.sourceKind));
  if (sourceKinds.size > 1) {
    return input.packageManager === "multiple" ? "unknown" : input.packageManager;
  }
  if (sourceKinds.has("conan")) {
    return "conan";
  }
  const ecosystemManager: Readonly<Record<string, PackageManager>> = {
    cargo: "cargo", go: "go", composer: "composer", bundler: "bundler",
    deno: "deno", pub: "pub", nuget: "nuget", maven: "maven",
    gradle: "gradle", swiftpm: "swiftpm", vcpkg: "vcpkg",
    sbt: "sbt", mix: "mix", stack: "stack", bazel: "bazel"
  };
  for (const sourceKind of sourceKinds) {
    const manager = ecosystemManager[sourceKind];
    if (manager) return manager;
  }
  if (sourceKinds.has("cmake")) {
    return "cmake";
  }
  if (sourceKinds.has("requirements")) {
    return "pip";
  }
  if (sourceKinds.has("pyproject")) {
    const tool = input.toml && isRecord(input.toml.tool) ? input.toml.tool : undefined;
    if (tool && isRecord(tool.poetry)) {
      return "poetry";
    }
    if (tool && isRecord(tool.uv)) {
      return "uv";
    }
    return "pip";
  }
  if (sourceKinds.has("package-json")) {
    if (input.packageManagerField) return input.packageManagerField;
    const javascriptManagers = [...new Set(
      input.lockfileManagers.filter((manager) =>
        manager === "npm" || manager === "pnpm" || manager === "yarn" || manager === "bun"
      )
    )];
    if (javascriptManagers.length === 1) return javascriptManagers[0]!;
    if (input.packageManager === "npm" || input.packageManager === "pnpm" ||
        input.packageManager === "yarn" || input.packageManager === "bun") {
      return input.packageManager;
    }
    return "unknown";
  }
  if (input.packageManager !== "multiple") {
    return input.packageManager;
  }
  return input.packageManagerField ?? "unknown";
}

function lockKindToPackageManager(kind: ProjectManifest["kind"]): PackageManager | undefined {
  const managers: Partial<Record<ProjectManifest["kind"], PackageManager>> = {
    "npm-lock": "npm",
    "pnpm-lock": "pnpm",
    "yarn-lock": "yarn",
    "bun-lock": "bun",
    "uv-lock": "uv",
    "poetry-lock": "poetry",
    "conan-lock": "conan",
    "cargo": "cargo",
    "go-mod": "go",
    "composer-lock": "composer",
    "gemfile-lock": "bundler",
    "deno-lock": "deno",
    "pubspec-lock": "pub",
    "nuget-lock": "nuget",
    "gradle-lock": "gradle",
    "swift-package": "swiftpm",
    "vcpkg-lock": "vcpkg",
    "bazel-lock": "bazel"
  };
  return managers[kind];
}

function getPythonRuntimeRequirement(toml: Record<string, unknown>): string | undefined {
  const project = isRecord(toml.project) ? toml.project : {};
  const projectRequirement = readString(project["requires-python"]);
  if (projectRequirement) {
    return projectRequirement;
  }
  const tool = isRecord(toml.tool) ? toml.tool : {};
  const poetry = isRecord(tool.poetry) ? tool.poetry : {};
  const dependencies = isRecord(poetry.dependencies) ? poetry.dependencies : {};
  return readString(dependencies.python);
}

function getWorkspacePatterns(packageJson: Record<string, unknown>): string[] {
  const workspaces = packageJson.workspaces;
  if (Array.isArray(workspaces)) {
    return workspaces.filter((item): item is string => typeof item === "string");
  }
  if (isRecord(workspaces) && Array.isArray(workspaces.packages)) {
    return workspaces.packages.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function parsePnpmWorkspace(text: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const line of text.split(/\r?\n/u)) {
    if (/^packages:\s*$/u.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages && line && !line.startsWith(" ") && !line.startsWith("\t")) {
      break;
    }
    const match = /^\s+-\s+['"]?([^'"#]+)['"]?\s*(?:#.*)?$/u.exec(line);
    if (inPackages && match) {
      patterns.push(match[1]?.trim() ?? "");
    }
  }
  return patterns.filter(Boolean);
}

function isWithinWorkspace(
  projectRoot: string,
  workspaceRoot: string,
  patterns: readonly string[]
): boolean {
  if (projectRoot === workspaceRoot) {
    return false;
  }
  const relative = path.relative(workspaceRoot, projectRoot).replace(/\\/gu, "/");
  return patterns.some((pattern) => {
    if (pattern.startsWith("!")) {
      return false;
    }
    const regex = pattern
      .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
      .replace(/\*\*/gu, ".*")
      .replace(/\*/gu, "[^/]+");
    return new RegExp(`^${regex}$`, "u").test(relative);
  });
}

function findLockfileVersion(
  entries: readonly LockfileEntry[],
  normalizedName: string,
  requestedRange: string,
  manager: PackageManager
): { status: DependencyRecord["lockfileStatus"]; version?: string } {
  const matches = entries.filter((entry) =>
    entry.manager === manager &&
    normalizePackageName(entry.name) === normalizedName
  );
  if (matches.length === 0) {
    return { status: "missing" };
  }
  const satisfying = matches.filter((entry) => versionSatisfies(entry.version, requestedRange, manager));
  if (satisfying.length === 1) {
    const match = satisfying[0];
    return match ? { status: "matched", version: match.version } : { status: "mismatch" };
  }
  if (satisfying.length > 1) {
    return { status: "conflict" };
  }
  return { status: "mismatch" };
}

function versionSatisfies(version: string, range: string, manager: PackageManager): boolean {
  if (range === "*" || range === "workspace:*") {
    return true;
  }
  if (version === range || version.replace(/^v/u, "") === range.replace(/^v/u, "")) {
    return true;
  }
  if (manager === "npm" || manager === "pnpm" || manager === "yarn" || manager === "bun") {
    return semver.validRange(range) !== null && semver.satisfies(version, range, { includePrerelease: true });
  }
  if (manager === "pip" || manager === "pipenv" || manager === "uv" || manager === "poetry") {
    if (manager === "poetry" && (range.startsWith("^") || range.startsWith("~"))) {
      return poetryVersionSatisfies(version, range);
    }
    return pythonVersionSatisfies(version, range);
  }
  if (manager === "conan") {
    return conanVersionSatisfies(version, range);
  }
  if (manager === "cargo") {
    const normalized = normalizeCargoRange(range);
    const candidate = semver.coerce(version);
    return normalized === "*" || Boolean(
      normalized && candidate && semver.satisfies(candidate, normalized, { includePrerelease: true })
    );
  }
  if (manager === "go") {
    return version.replace(/^v/u, "") === range.replace(/^v/u, "");
  }
  if (manager === "bundler" || manager === "mix") {
    return bundlerVersionSatisfies(version, range);
  }
  if (manager === "stack") {
    return cabalVersionSatisfies(version, range);
  }
  if (manager === "nuget" || manager === "maven" || manager === "gradle") {
    // Preserve exact ecosystem versions with qualifiers (for example Gradle's
    // "33.3.0-jre") instead of stripping them with semver.coerce.
    if (version.trim() === range.trim()) return true;
    const candidate = semver.valid(version) ?? semver.coerce(version)?.version ?? version;
    return intervalVersionSatisfies(version, range) ??
      semver.satisfies(candidate, range, { includePrerelease: true });
  }
  if (["composer", "deno", "pub", "swiftpm", "vcpkg"].includes(manager)) {
    const candidate = semver.coerce(version);
    return Boolean(candidate && semver.validRange(range) &&
      semver.satisfies(candidate, range, { includePrerelease: true }));
  }
  return version === range || range === "*";
}

function isValidRange(range: string, manager: PackageManager, sourceKind?: string): boolean {
  if (range === "*" || range.startsWith("workspace:") || range.startsWith("file:") ||
      range.startsWith("link:") || range.startsWith("git+") || range.startsWith("http") ||
      range.startsWith("npm:")) {
    return true;
  }
  if (manager === "npm" || manager === "pnpm" || manager === "yarn" || manager === "bun" ||
      (manager === "unknown" && sourceKind === "package-json")) {
    return semver.validRange(range) !== null ||
      /^[A-Za-z][A-Za-z0-9._-]*$/u.test(range);
  }
  if (manager === "pip" || manager === "pipenv" || manager === "uv" || manager === "poetry") {
    return range.startsWith("http") || range.startsWith("git+") ||
      range.startsWith("file:") ||
      (manager === "poetry" && /^[\^~][0-9][0-9A-Za-z.*+_-]*$/u.test(range)) ||
      /^(?:===|==|~=|!=|>=|<=|>|<)?\s*[0-9][0-9A-Za-z.*+_-]*(?:\s*,\s*(?:===|==|~=|!=|>=|<=|>|<)?\s*[0-9][0-9A-Za-z.*+_-]*)*$/u.test(range);
  }
  if (manager === "conan") {
    return /^(?:>=|<=|>|<|=)?[0-9][0-9A-Za-z.*+_-]*$/u.test(range);
  }
  if (manager === "cargo") {
    const normalized = normalizeCargoRange(range);
    return normalized === "*" || Boolean(normalized && semver.validRange(normalized));
  }
  if (manager === "bundler" || manager === "mix") {
    return /^~>\s*[0-9][0-9A-Za-z.*+_-]*$/u.test(range) ||
      semver.validRange(range) !== null ||
      /^[0-9][0-9A-Za-z.*+_-]*$/u.test(range);
  }
  if (manager === "stack") {
    const normalized = normalizeCabalRange(range);
    return normalized !== undefined && semver.validRange(normalized) !== null;
  }
  if (manager === "go") {
    return /^v?[0-9]+\.[0-9]+\.[0-9A-Za-z.+_-]+$/u.test(range);
  }
  if (manager === "nuget" || manager === "maven" || manager === "gradle") {
    return /^[[(]?\s*[0-9A-Za-z.+_-]*(?:\s*,\s*[0-9A-Za-z.+_-]*)?\s*[)\]]?$/u.test(range);
  }
  if (["cargo", "composer", "deno", "pub", "swiftpm", "vcpkg"].includes(manager)) {
    return semver.validRange(range) !== null || /^[0-9][0-9A-Za-z.*+_-]*$/u.test(range);
  }
  return /^[0-9][0-9A-Za-z.*+_-]*$/u.test(range);
}




function normalizeCargoRange(range: string): string | undefined {
  const trimmed = range.trim();
  if (trimmed === "*") return "*";
  const normalizedSeparators = trimmed.replace(/,\s*/gu, " ");
  const hasComparator = /^(?:\^|~|>=|<=|>|<|=)/u.test(normalizedSeparators);
  const normalized = hasComparator ? normalizedSeparators : "^" + normalizedSeparators;
  return semver.validRange(normalized) ? normalized : undefined;
}

function normalizeCabalRange(range: string): string | undefined {
  let normalized = range.replace(/&&/gu, " ").replace(/==/gu, "=").trim();
  const caret = /\^>=\s*([0-9]+(?:\.[0-9]+){1,2})/u.exec(normalized);
  if (caret) {
    const parts = caret[1]!.split(".").map(Number);
    const upper = parts.length >= 3
      ? `${parts[0]}.${parts[1]! + 1}.0`
      : `${parts[0]! + 1}.0.0`;
    normalized = normalized.replace(caret[0], `>=${caret[1]} <${upper}`);
  }
  return normalized && semver.validRange(normalized) ? normalized : undefined;
}

function cabalVersionSatisfies(version: string, range: string): boolean {
  if (range === "*") return true;
  const normalized = normalizeCabalRange(range);
  const candidate = semver.coerce(version);
  return Boolean(normalized && candidate && semver.satisfies(candidate, normalized, { includePrerelease: true }));
}

function bundlerVersionSatisfies(version: string, range: string): boolean {
  const pessimistic = /^~>\s*([0-9]+(?:\.[0-9]+){0,2})$/u.exec(range);
  if (!pessimistic) {
    const candidate = semver.coerce(version);
    return range === "*" || Boolean(candidate && semver.validRange(range) &&
      semver.satisfies(candidate, range, { includePrerelease: true }));
  }
  const target = pessimistic[1]!;
  const parts = target.split(".");
  const upper = parts.length >= 3
    ? `${parts[0]}.${Number(parts[1]) + 1}.0`
    : `${Number(parts[0]) + 1}.0.0`;
  const candidate = semver.coerce(version);
  return Boolean(candidate && semver.satisfies(candidate, `>=${target} <${upper}`));
}

function intervalVersionSatisfies(version: string, range: string): boolean | undefined {
  const match = /^([[(])\s*([^,\]]*)\s*(?:,\s*([^\])]*))?\s*([)\]])$/u.exec(range);
  if (!match) return undefined;
  const lower = match[2]?.trim();
  const upper = match[3]?.trim();
  const candidate = semver.coerce(version);
  if (!candidate) return false;
  if (lower) {
    const bound = semver.coerce(lower);
    if (!bound || (match[1] === "[" ? semver.lt(candidate, bound) : semver.lte(candidate, bound))) return false;
  }
  if (upper) {
    const bound = semver.coerce(upper);
    if (!bound || (match[4] === "]" ? semver.gt(candidate, bound) : semver.gte(candidate, bound))) return false;
  }
  return true;
}

function analyzeCompatibility(
  input: ProjectInput,
  nodePackage: InstalledNodePackage | undefined,
  pythonPackage: InstalledPythonPackage | undefined,
  nodeMetadata: Map<string, InstalledNodePackage>,
  pythonMetadata: Map<string, InstalledPythonPackage>,
  workspacePackages: Map<string, WorkspacePackage>,
  normalizedName: string
): DependencyRecord["compatibility"] {
  const runtime = analyzeRuntimeCompatibility(
    input.runtimeRequirement,
    nodePackage,
    pythonPackage,
    workspacePackages.get(normalizedName)
  );
  const framework = analyzeFrameworkCompatibility(
    normalizedName,
    nodePackage,
    nodeMetadata,
    pythonMetadata,
    workspacePackages
  );
  return { runtime, framework };
}

function analyzeRuntimeCompatibility(
  runtimeRequirement: string | undefined,
  nodePackage: InstalledNodePackage | undefined,
  pythonPackage: InstalledPythonPackage | undefined,
  workspacePackage: WorkspacePackage | undefined
): CompatibilityResult {
  if (!runtimeRequirement) {
    return { status: "unknown", details: ["Project runtime requirement was not detected."] };
  }
  const dependencyRange = nodePackage?.engines ??
    pythonPackage?.requiresPython ??
    workspacePackage?.engines;
  if (!dependencyRange) {
    return { status: "unknown", details: ["Dependency runtime requirement was not available."] };
  }
  if (nodePackage || workspacePackage) {
    const intersects = semver.validRange(runtimeRequirement) !== null &&
      semver.validRange(dependencyRange) !== null &&
      semver.intersects(runtimeRequirement, dependencyRange);
    return {
      status: intersects ? "compatible" : "incompatible",
      details: [`Project Node range ${runtimeRequirement}; dependency range ${dependencyRange}.`]
    };
  }
  const intersects = pythonRangesIntersect(runtimeRequirement, dependencyRange);
  return {
    status: intersects === true ? "compatible" : intersects === false ? "incompatible" : "unknown",
    details: [`Project Python range ${runtimeRequirement}; dependency range ${dependencyRange}.`]
  };
}

function analyzeFrameworkCompatibility(
  normalizedName: string,
  nodePackage: InstalledNodePackage | undefined,
  nodeMetadata: Map<string, InstalledNodePackage>,
  pythonMetadata: Map<string, InstalledPythonPackage>,
  workspacePackages: Map<string, WorkspacePackage>
): CompatibilityResult {
  const peers = nodePackage?.peerDependencies;
  if (!peers || peers.size === 0) {
    return { status: "not-applicable", details: ["No framework peer requirements were available."] };
  }
  const details: string[] = [];
  let incompatible = false;
  let unknown = false;
  for (const [peerName, peerRange] of peers) {
    const peerKey = normalizePackageName(peerName);
    const installed = nodeMetadata.get(peerKey)?.version ??
      pythonMetadata.get(peerKey)?.version ??
      workspacePackages.get(peerKey)?.version;
    if (!installed) {
      unknown = true;
      details.push(`Peer ${peerName} was not installed.`);
      continue;
    }
    if (semver.validRange(peerRange) !== null && semver.satisfies(installed, peerRange)) {
      details.push(`Peer ${peerName} ${installed} satisfies ${peerRange}.`);
    } else {
      incompatible = true;
      details.push(`Peer ${peerName} ${installed} does not satisfy ${peerRange}.`);
    }
  }
  return {
    status: incompatible ? "incompatible" : unknown ? "unknown" : "compatible",
    details
  };
}

function pythonRangesIntersect(left: string, right: string): boolean | undefined {
  const leftBounds = parsePythonBounds(left);
  const rightBounds = parsePythonBounds(right);
  if (!leftBounds || !rightBounds) {
    return undefined;
  }
  if (leftBounds.upper && rightBounds.lower &&
      compareVersions(leftBounds.upper.value, rightBounds.lower.value) < 0) {
    return false;
  }
  if (rightBounds.upper && leftBounds.lower &&
      compareVersions(rightBounds.upper.value, leftBounds.lower.value) < 0) {
    return false;
  }
  return true;
}

function parsePythonBounds(range: string): {
  lower?: { value: string; inclusive: boolean };
  upper?: { value: string; inclusive: boolean };
} | undefined {
  const clauses = range.split(",").map((item) => item.trim());
  let lower: { value: string; inclusive: boolean } | undefined;
  let upper: { value: string; inclusive: boolean } | undefined;
  for (const clause of clauses) {
    const match = /^(===|==|~=|!=|>=|<=|>|<)?\s*([0-9]+(?:\.[0-9]+)*(?:[A-Za-z0-9.+_-]*))$/u.exec(clause);
    if (!match) {
      return undefined;
    }

    const operator = match[1] ?? "==";
    const value = match[2] ?? "";
    if (operator === "!=") {
      return undefined;
    }
    if (operator === ">=" || operator === ">") {
      lower = { value, inclusive: operator === ">=" };
    } else if (operator === "<=" || operator === "<") {
      upper = { value, inclusive: operator === "<=" };
    } else if (operator === "~=") {
      lower = { value, inclusive: true };
      const parts = value.split(".");
      const next = parts.length > 2 ? `${parts[0]}.${Number(parts[1]) + 1}` : `${Number(parts[0]) + 1}`;
      upper = { value: next, inclusive: false };
    } else if (operator === "==" && value.endsWith(".*")) {
      const prefix = value.slice(0, -2);
      lower = { value: prefix, inclusive: true };
      const parts = prefix.split(".");
      const next = parts.length > 1
        ? `${parts[0]}.${Number(parts[1]) + 1}`
        : `${Number(parts[0]) + 1}`;
      upper = { value: next, inclusive: false };
    } else if (operator === "==" || operator === "===") {
      lower = { value, inclusive: true };
      upper = { value, inclusive: true };
    }
  }
  return { ...(lower ? { lower } : {}), ...(upper ? { upper } : {}) };
}

function pythonVersionSatisfies(version: string, range: string): boolean {
  if (range === "*" || range === "") {
    return true;
  }
  const bounds = parsePythonBounds(range);
  if (!bounds) {
    return false;
  }
  if (bounds.lower && compareVersions(version, bounds.lower.value) < 0) {
    return false;
  }
  if (bounds.lower && !bounds.lower.inclusive &&
      compareVersions(version, bounds.lower.value) === 0) {
    return false;
  }
  if (bounds.upper && compareVersions(version, bounds.upper.value) > 0) {
    return false;
  }
  if (bounds.upper && !bounds.upper.inclusive &&
      compareVersions(version, bounds.upper.value) === 0) {
    return false;
  }
  return true;
}

function conanVersionSatisfies(version: string, range: string): boolean {
  if (range === "*" || range === "") {
    return true;
  }
  const match = /^(>=|<=|>|<|=)?([0-9][0-9A-Za-z.*+_-]*)$/u.exec(range);
  if (!match) {
    return false;
  }
  const operator = match[1] ?? "=";
  const target = match[2] ?? "";
  const comparison = compareVersions(version, target);
  if (operator === "=") {
    return comparison === 0;
  }
  if (operator === ">=") {
    return comparison >= 0;
  }
  if (operator === ">") {
    return comparison > 0;
  }
  if (operator === "<=") {
    return comparison <= 0;
  }
  return comparison < 0;
}

function poetryVersionSatisfies(version: string, range: string): boolean {
  const operator = range[0];
  const target = range.slice(1);
  if (!target) {
    return false;
  }
  const parts = target.split(".");
  const lower = target;
  let upper: string;
  if (operator === "~") {
    upper = parts.length > 2
      ? `${parts[0]}.${Number(parts[1]) + 1}`
      : `${Number(parts[0]) + 1}`;
  } else {
    const first = Number(parts[0]) || 0;
    const second = Number(parts[1]) || 0;
    upper = first === 0
      ? parts.length > 2
        ? `0.${second}.${Number(parts[2]) + 1}`
        : `0.${second + 1}`
      : `${first + 1}`;
  }
  return compareVersions(version, lower) >= 0 &&
    compareVersions(version, upper) < 0;
}

function compareVersions(left: string, right: string): number {
  const leftParts = left.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const rightParts = right.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

async function readInstalledNodePackages(
  root: string,
  declarations: readonly ParsedDeclaration[],
  maxMetadataFileBytes?: number,
  signal?: AbortSignal
): Promise<{
  packages: Map<string, InstalledNodePackage>;
  warnings: DependencyWarning[];
}> {
  const result = new Map<string, InstalledNodePackage>();
  const warnings: DependencyWarning[] = [];
  for (const name of new Set(declarations.map((item) => normalizePackageName(item.name)))) {
    throwIfAborted(signal, "Dependency analysis cancelled.");
    const packagePath = path.join(root, "node_modules", ...name.split("/"), "package.json");
    try {
      const packageJson = parseJson(await readUtf8FileBounded(packagePath, maxMetadataFileBytes));
      const engines = isRecord(packageJson.engines) ? readString(packageJson.engines.node) : undefined;
      const peerDependencies = readStringRecord(packageJson.peerDependencies);
      const version = readString(packageJson.version);
      result.set(name, {
        name,
        ...(version ? { version } : {}),
        ...(engines ? { engines } : {}),
        peerDependencies: new Map(Object.entries(peerDependencies))
      });
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) {
        continue;
      }
      warnings.push({
        path: packagePath,
        message: error instanceof Error ? error.message : "Unable to read installed package metadata",
        kind: "malformed"
      });
    }
  }
  return { packages: result, warnings };
}


async function readInstalledComposerPackages(
  root: string,
  declarations: readonly ParsedDeclaration[],
  maxMetadataFileBytes?: number,
  signal?: AbortSignal
): Promise<{
  packages: Map<string, InstalledComposerPackage>;
  warnings: DependencyWarning[];
}> {
  const result = new Map<string, InstalledComposerPackage>();
  const warnings: DependencyWarning[] = [];
  const declaredNames = new Set(
    declarations
      .filter((declaration) => declaration.sourceKind === "composer")
      .map((declaration) => normalizePackageName(declaration.name))
  );
  if (declaredNames.size === 0) return { packages: result, warnings };

  const installedPath = path.join(root, "vendor", "composer", "installed.json");
  try {
    throwIfAborted(signal, "Dependency analysis cancelled.");
    const parsed: unknown = parseJson(
      await readUtf8FileBounded(installedPath, maxMetadataFileBytes)
    );
    const packages = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.packages)
        ? parsed.packages
        : [];
    for (const item of packages) {
      throwIfAborted(signal, "Dependency analysis cancelled.");
      if (!isRecord(item)) continue;
      const name = readString(item.name);
      if (!name) continue;
      const normalized = normalizePackageName(name);
      if (!declaredNames.has(normalized)) continue;
      const version = readString(item.pretty_version) ?? readString(item.version);
      result.set(normalized, {
        name,
        ...(version ? { version: version.replace(/^v(?=\d)/u, "") } : {})
      });
    }
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return { packages: result, warnings };
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    warnings.push({
      path: installedPath,
      message: error instanceof Error ? error.message : "Unable to read Composer installed package metadata",
      kind: "malformed"
    });
  }
  return { packages: result, warnings };
}

async function readInstalledNuGetPackages(
  root: string,
  declarations: readonly ParsedDeclaration[],
  maxMetadataFileBytes?: number,
  signal?: AbortSignal
): Promise<{
  packages: Map<string, { name: string; version?: string }>;
  warnings: DependencyWarning[];
}> {
  const result = new Map<string, { name: string; version?: string }>();
  const warnings: DependencyWarning[] = [];
  const declaredNames = new Set(
    declarations
      .filter((declaration) => declaration.sourceKind === "nuget")
      .map((declaration) => normalizePackageName(declaration.name))
  );
  if (declaredNames.size === 0) return { packages: result, warnings };

  const installedPath = path.join(root, "obj", "project.assets.json");
  try {
    throwIfAborted(signal, "Dependency analysis cancelled.");
    const parsed: unknown = parseJson(
      await readUtf8FileBounded(installedPath, maxMetadataFileBytes)
    );
    if (!isRecord(parsed) || !isRecord(parsed.libraries)) {
      throw new Error("NuGet project.assets.json does not contain a valid libraries map.");
    }

    const versionsByPackage = new Map<string, { name: string; versions: Set<string> }>();
    for (const [packageKey, metadata] of Object.entries(parsed.libraries)) {
      throwIfAborted(signal, "Dependency analysis cancelled.");
      if (!isRecord(metadata) || readString(metadata.type)?.toLowerCase() !== "package") continue;
      const separator = packageKey.lastIndexOf("/");
      if (separator <= 0 || separator === packageKey.length - 1) continue;
      const name = packageKey.slice(0, separator);
      const version = packageKey.slice(separator + 1);
      const normalized = normalizePackageName(name);
      if (!declaredNames.has(normalized)) continue;
      const item = versionsByPackage.get(normalized) ?? { name, versions: new Set<string>() };
      item.versions.add(version);
      versionsByPackage.set(normalized, item);
    }

    for (const [normalized, item] of versionsByPackage) {
      if (item.versions.size === 1) {
        const [version] = item.versions;
        if (version !== undefined) {
          result.set(normalized, { name: item.name, version });
        }
      } else {
        warnings.push({
          path: installedPath,
          message: `NuGet package ${item.name} resolves to multiple versions across target frameworks; installed version is left unknown.`,
          kind: "compatibility"
        });
      }
    }
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return { packages: result, warnings };
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    warnings.push({
      path: installedPath,
      message: error instanceof Error ? error.message : "Unable to read NuGet restored package metadata",
      kind: "malformed"
    });
  }
  return { packages: result, warnings };
}

async function readInstalledPythonPackages(
  root: string,
  declarations: readonly ParsedDeclaration[],
  maxMetadataFileBytes?: number,
  signal?: AbortSignal
): Promise<{
  packages: Map<string, InstalledPythonPackage>;
  environmentStatus: "available" | "missing" | "unknown";
  warnings: DependencyWarning[];
}> {
  const result = new Map<string, InstalledPythonPackage>();
  const warnings: DependencyWarning[] = [];
  const environment = await findPythonEnvironment(root);
  if (environment.status !== "available" || !environment.sitePackages) {
    if (environment.status === "unknown") {
      warnings.push({
        path: path.join(root, ".venv"),
        message: "Unable to inspect the Python virtual environment.",
        kind: "malformed"
      });
    }
    return { packages: result, environmentStatus: environment.status, warnings };
  }
  const declaredNames = new Set(declarations.map((item) => normalizePackageName(item.name)));
  if (declaredNames.size === 0) {
    return { packages: result, environmentStatus: "available", warnings };
  }
  let handle;
  try {
    handle = await fs.opendir(environment.sitePackages);
    while (true) {
      throwIfAborted(signal, "Dependency analysis cancelled.");
      const entry = await handle.read();
      if (!entry) break;
      if (!entry.isDirectory() || !entry.name.endsWith(".dist-info")) continue;
      const metadataPath = path.join(environment.sitePackages, entry.name, "METADATA");
      try {
        const metadata = await readUtf8FileBounded(metadataPath, maxMetadataFileBytes);
        const fields = parseMetadata(metadata);
        const name = fields.get("Name");
        if (!name) continue;
        const normalized = normalizePackageName(name);
        if (!declaredNames.has(normalized)) continue;
        const version = fields.get("Version");
        const requiresPython = fields.get("Requires-Python");
        result.set(normalized, {
          name,
          ...(version ? { version } : {}),
          ...(requiresPython ? { requiresPython } : {})
        });
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
        warnings.push({
          path: metadataPath,
          message: error instanceof Error ? error.message : "Unable to read Python package metadata",
          kind: "malformed"
        });
      }
    }
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    warnings.push({
      path: environment.sitePackages,
      message: error instanceof Error ? error.message : "Unable to read Python environment",
      kind: "malformed"
    });
    return { packages: result, environmentStatus: "unknown", warnings };
  } finally {
    await handle?.close().catch(() => undefined);
  }
  return { packages: result, environmentStatus: "available", warnings };
}

async function findPythonEnvironment(root: string): Promise<{
  status: "available" | "missing" | "unknown";
  sitePackages?: string;
}> {
  const venv = path.join(root, ".venv");
  try {
    await fs.access(venv);
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) {
      return { status: "missing" };
    }
    return { status: "unknown" };
  }
  const windowsCandidate = path.join(root, ".venv", "Lib", "site-packages");
  try {
    await fs.access(windowsCandidate);
    return { status: "available", sitePackages: windowsCandidate };
  } catch (error) {
    if (!isErrorCode(error, "ENOENT")) {
      return { status: "unknown" };
    }
  }
  const lib = path.join(root, ".venv", "lib");
  try {
    const entries = await fs.readdir(lib, { withFileTypes: true });
    const pythonDirectory = entries.find((entry) => entry.isDirectory() && entry.name.startsWith("python"));
    if (pythonDirectory) {
      return {
        status: "available",
        sitePackages: path.join(lib, pythonDirectory.name, "site-packages")
      };
    }
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) {
      return { status: "available" };
    }
    return { status: "unknown" };
  }
  return { status: "available" };
}

function isErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function parseMetadata(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/u)) {
    const separator = line.indexOf(":");
    if (separator <= 0) {
      continue;
    }
    fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
  }
  return fields;
}

function addFramework(name: string, frameworks: Set<string>): void {
  const framework = FRAMEWORK_PACKAGES[normalizePackageName(name)];
  if (framework) {
    frameworks.add(framework);
  }
}
