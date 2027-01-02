import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { readDirectoryEntriesBounded } from "../readDirectoryEntriesBounded.js";
import path from "node:path";
import { getPerformanceBudget, mapWithConcurrency, throwIfAborted, type PerformanceProfile } from "../performance.js";
import type { DependencyAnalysisReport } from "../dependencies/types.js";
import type { ScanReport } from "../scanner/types.js";
import { TOOLCHAIN_DEFINITIONS, ToolchainProbe } from "../execution/toolchainProbe.js";
import { ENVIRONMENT_CATALOG, matchesProjectFileMarker } from "./catalog.js";
import { probeNativeDevelopmentEvidence } from "./nativeEvidence.js";
import { inspectVersionManagers } from "./versionManagers.js";
import type {
  AmbiguousEnvironmentMatch,
  EnvironmentCatalogEntry,
  EnvironmentCatalogValidation,
  EnvironmentCategory,
  EnvironmentGuideStep,
  EnvironmentInventoryReport,
  EnvironmentMatchGroup,
  EnvironmentObservation,
  EnvironmentPlatform,
  EnvironmentProbeResult,
  NativeDevelopmentEvidence,
  PathExecutableInventory,
  PathDirectoryObservation,
  PathExecutableConflict,
  ExecutableInstallationScope,
  ResolvedEnvironmentGuide,
  ResolvedGuideStep
} from "./types.js";

const VALID_CATEGORIES = new Set<EnvironmentCategory>([
  "language", "runtime", "package-manager", "compiler", "build-system", "sdk",
  "library", "framework", "database", "service", "developer-tool", "infrastructure"
]);

export function validateEnvironmentCatalog(value: unknown): EnvironmentCatalogValidation {
  const errors: string[] = [];
  if (!Array.isArray(value)) return { valid: false, errors: ["The environment catalogue must be an array."] };
  const ids = new Set<string>();
  const lifecycles = new Set(["supported", "partial", "catalog-only"]);
  const scopes = new Set(["project", "user", "machine", "manual"]);
  const platforms = new Set(["windows", "linux", "macos"]);
  const operations = new Set(["dependency-install", "python-virtual-environment", "cmake-configure", "build-validation", "workspace-bootstrap"]);
  const lists = ["aliases", "executables", "projectFiles", "dependencyNames", "languageNames", "frameworkNames", "environmentVariables", "probeIds"] as const;
  for (const [index, item] of value.entries()) {
    if (!isRecord(item)) { errors.push(`Entry ${index} must be an object.`); continue; }
    const id = item.id;
    const label = typeof id === "string" && id.trim() ? id : `entry ${index}`;
    if (typeof id !== "string" || !id.trim()) errors.push(`Entry ${index} has no valid id.`);
    else if (ids.has(id)) errors.push(`Duplicate catalogue id: ${id}.`);
    else ids.add(id);
    if (typeof item.name !== "string" || !item.name.trim()) errors.push(`Entry ${label} has no valid name.`);
    if (typeof item.description !== "string" || !item.description.trim()) errors.push(`Entry ${label} has no valid description.`);
    if (typeof item.category !== "string" || !VALID_CATEGORIES.has(item.category as EnvironmentCategory)) errors.push(`Entry ${label} has an unsupported category.`);
    if (typeof item.lifecycle !== "string" || !lifecycles.has(item.lifecycle)) errors.push(`Entry ${label} has an unsupported lifecycle.`);
    for (const key of lists) if (!isStringArray(item[key]) || (item[key] as string[]).some((entry) => !entry.trim())) errors.push(`Entry ${label} has an invalid ${key} list.`);
    if (item.providerAlternatives !== undefined &&
        (item.category !== "compiler" || !isStringArray(item.providerAlternatives) ||
          (item.providerAlternatives as string[]).length === 0 ||
          new Set(item.providerAlternatives as string[]).size !== (item.providerAlternatives as string[]).length ||
          !(item.providerAlternatives as string[]).includes(label))) {
      errors.push(`Entry ${label} has an invalid provider alternatives list.`);
    }
    if (item.evidenceCaveat !== undefined && (typeof item.evidenceCaveat !== "string" || !item.evidenceCaveat.trim())) errors.push(`Entry ${label} has an invalid evidence caveat.`);
    if (!isRecord(item.guides)) { errors.push(`Entry ${label} is missing platform guides.`); continue; }
    for (const probeId of isStringArray(item.probeIds) ? item.probeIds : []) {
      if (!Object.prototype.hasOwnProperty.call(TOOLCHAIN_DEFINITIONS, probeId)) errors.push(`Entry ${label} references an unregistered read-only probe: ${probeId}.`);
    }
    for (const platform of ["windows", "linux", "macos"] as const) {
      const guide = item.guides[platform];
      if (!isRecord(guide) || typeof guide.title !== "string" || !guide.title.trim() ||
          typeof guide.summary !== "string" || !guide.summary.trim() ||
          typeof guide.platformNote !== "string" || !guide.platformNote.trim() ||
          typeof guide.setupScope !== "string" || !scopes.has(guide.setupScope) || !Array.isArray(guide.steps)) {
        errors.push(`Entry ${label} has no valid ${platform} guide.`); continue;
      }
      const stepIds = new Set<string>();
      for (const [stepIndex, step] of guide.steps.entries()) {
        if (!isRecord(step) || typeof step.id !== "string" || !step.id.trim()) {
          errors.push(`Entry ${label} has an invalid ${platform} guide step at index ${stepIndex}.`); continue;
        }
        if (stepIds.has(step.id)) errors.push(`Entry ${label} has duplicate step id ${step.id} in its ${platform} guide.`);
        stepIds.add(step.id);
        if (step.kind === "probe") {
          const allowed = new Set(["id", "kind", "probeId", "description", "minimumVersion", "platforms"]);
          if (Object.keys(step).some((key) => !allowed.has(key)) || typeof step.probeId !== "string" ||
              !Object.prototype.hasOwnProperty.call(TOOLCHAIN_DEFINITIONS, step.probeId) ||
              typeof step.description !== "string" || !step.description.trim() ||
              (step.minimumVersion !== undefined && (typeof step.minimumVersion !== "string" || !step.minimumVersion.trim())) ||
              (step.platforms !== undefined && (!isStringArray(step.platforms) || step.platforms.length === 0 ||
                step.platforms.some((candidate) => !platforms.has(candidate))))) {
            errors.push(`Entry ${label} has an invalid probe step in its ${platform} guide.`);
          }
        } else if (step.kind === "manual") {
          if (Object.keys(step).some((key) => !new Set(["id", "kind", "instruction"]).has(key)) ||
              typeof step.instruction !== "string" || !step.instruction.trim()) errors.push(`Entry ${label} has an invalid manual step in its ${platform} guide.`);
        } else if (step.kind === "existing-operation") {
          if (Object.keys(step).some((key) => !new Set(["id", "kind", "operation", "description"]).has(key)) ||
              typeof step.operation !== "string" || !operations.has(step.operation) ||
              typeof step.description !== "string" || !step.description.trim()) errors.push(`Entry ${label} has an invalid existing-operation step in its ${platform} guide.`);
        } else errors.push(`Entry ${label} has an unknown guide step kind in its ${platform} guide.`);
      }
    }
  }
  const catalogById = new Map(
    value.filter(isRecord).map((item) => [item.id, item] as const)
  );
  for (const item of value.filter(isRecord)) {
    if (!isStringArray(item.providerAlternatives)) continue;
    for (const providerId of item.providerAlternatives) {
      const provider = catalogById.get(providerId);
      if (!provider || provider.category !== "compiler") {
        errors.push(`Entry ${String(item.id)} references an unknown or non-compiler provider: ${providerId}.`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

export function normalizeEnvironmentName(value: string): string {
  const trimmed = value.trim().replaceAll("\\", "/");
  const baseName = (trimmed.startsWith("@") ? trimmed : trimmed.split("/").pop() ?? trimmed).toLowerCase();
  return baseName
    .replace(/\.(?:exe|cmd|bat|com|ps1)$/u, "")
    .replace(/[\s_]+/gu, "-");
}

export class EnvironmentLibrary {
  readonly catalog: readonly EnvironmentCatalogEntry[];

  constructor(catalog: readonly EnvironmentCatalogEntry[] = ENVIRONMENT_CATALOG) {
    const validation = validateEnvironmentCatalog(catalog);
    if (!validation.valid) {
      throw new Error(`Invalid environment catalogue: ${validation.errors.join(" ")}`);
    }
    this.catalog = catalog;
  }

  find(id: string): EnvironmentCatalogEntry | undefined {
    return this.catalog.find((entry) => entry.id === id);
  }

  match(observations: readonly EnvironmentObservation[]): {
    matches: EnvironmentMatchGroup[];
    unmatched: EnvironmentObservation[];
    ambiguous: AmbiguousEnvironmentMatch[];
  } {
    const matchedById = new Map<string, EnvironmentMatchGroup>();
    const unmatched: EnvironmentObservation[] = [];
    const ambiguous: AmbiguousEnvironmentMatch[] = [];

    for (const observation of observations) {
      const candidateEntries = this.catalog.filter((entry) =>
        entryMatchesObservation(entry, observation)
      );
      if (candidateEntries.length === 0) {
        unmatched.push(observation);
        continue;
      }
      const categoryCounts = new Map<string, number>();
      for (const entry of candidateEntries) {
        categoryCounts.set(entry.category, (categoryCounts.get(entry.category) ?? 0) + 1);
      }
      const multiProviderLanguage = observation.source === "language" &&
        ["c", "cpp", "c++"].includes(normalizeEnvironmentName(observation.name));
      const ambiguousEntries = candidateEntries.filter((entry) =>
        (categoryCounts.get(entry.category) ?? 0) > 1 &&
        !(multiProviderLanguage && entry.category === "compiler")
      );
      if (ambiguousEntries.length > 0) {
        ambiguous.push({
          observation,
          candidateEntryIds: ambiguousEntries.map((entry) => entry.id).sort()
        });
      }
      for (const entry of candidateEntries) {
        if (ambiguousEntries.includes(entry)) continue;
        const group = matchedById.get(entry.id) ?? {
          entryId: entry.id,
          name: entry.name,
          category: entry.category,
          lifecycle: entry.lifecycle,
          observations: []
        };
        group.observations.push(observation);
        matchedById.set(entry.id, group);
      }
    }

    return {
      matches: [...matchedById.values()].sort((a, b) => a.name.localeCompare(b.name)),
      unmatched,
      ambiguous
    };
  }

  resolveGuide(id: string, platform: EnvironmentPlatform): ResolvedEnvironmentGuide | undefined {
    const entry = this.find(id);
    if (!entry) return undefined;
    const guide = entry.guides[platform];
    const steps: ResolvedGuideStep[] = guide.steps.map((step) => {
      if (step.kind !== "probe") {
        return { step, executableProbeAvailable: false };
      }
      const registered = Object.prototype.hasOwnProperty.call(TOOLCHAIN_DEFINITIONS, step.probeId);
      const platformAllowed = !step.platforms || step.platforms.includes(platform);
      const supported = registered && platformAllowed;
      return {
        step,
        executableProbeAvailable: supported,
        ...(!registered
          ? { note: "No read-only probe is registered for this tool yet; this step remains informational." }
          : !platformAllowed ? { note: `This probe is not applicable on ${platform}.` } : {})
      };
    });
    return {
      entryId: entry.id,
      entryName: entry.name,
      platform,
      lifecycle: entry.lifecycle,
      title: guide.title,
      summary: guide.summary,
      setupScope: guide.setupScope,
      platformNote: guide.platformNote,
      steps,
      canRunReadOnlyProbes: steps.some((item) =>
        item.step.kind === "probe" && item.executableProbeAvailable
      ),
      requiresManualOrApprovedSetup: steps.some((item) =>
        item.step.kind !== "probe"
      ) || entry.lifecycle !== "supported"
    };
  }
}

function isVersionedExecutableName(observed: string, knownExecutable: string): boolean {
  if (!observed.startsWith(knownExecutable) || observed.length === knownExecutable.length) return false;
  const suffix = observed.slice(knownExecutable.length);
  return /^[-.]?v?\d+(?:[.-]\d+)*$/u.test(suffix);
}

function entryMatchesObservation(
  entry: EnvironmentCatalogEntry,
  observation: EnvironmentObservation
): boolean {
  const observed = normalizeEnvironmentName(observation.name);
  const aliases = entry.aliases.map(normalizeEnvironmentName);
  const executables = entry.executables.map(normalizeEnvironmentName);
  const dependencies = entry.dependencyNames.map(normalizeEnvironmentName);
  const languages = entry.languageNames.map(normalizeEnvironmentName);
  const frameworks = entry.frameworkNames.map(normalizeEnvironmentName);
  const environmentVariables = entry.environmentVariables.map((item) => item.toLowerCase());
  switch (observation.source) {
    case "project-file": {
      return entry.projectFiles.some((candidate) => matchesProjectFileMarker(observation.name, candidate));
    }
    case "executable":
      return executables.includes(observed) ||
        executables.some((executable) => isVersionedExecutableName(observed, executable)) ||
        aliases.includes(observed);
    case "dependency":
      return dependencies.includes(observed) || aliases.includes(observed);
    case "language":
      return languages.includes(observed) || aliases.includes(observed);
    case "framework":
      return frameworks.includes(observed) || aliases.includes(observed);
    case "package-manager":
      return aliases.includes(observed) || executables.includes(observed);
    case "environment-variable":
      return environmentVariables.includes(observation.name.toLowerCase());
  }
}

export interface PathInventoryOptions {
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  maxDirectories?: number;
  maxFilesPerDirectory?: number;
  maxExecutables?: number;
  profile?: PerformanceProfile;
  signal?: AbortSignal;
}

type PathApi = typeof path.posix | typeof path.win32;

function pathApiFor(platform: NodeJS.Platform): PathApi {
  return platform === "win32" ? path.win32 : path.posix;
}

function pathIsWithin(candidate: string, root: string, pathApi: PathApi): boolean {
  const relative = pathApi.relative(pathApi.resolve(root), pathApi.resolve(candidate));
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative));
}

/** Directory-based scope hint only; it never grants executable trust. */
function classifyExecutableScope(
  directory: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): ExecutableInstallationScope {
  const pathApi = pathApiFor(platform);
  const candidate = pathApi.resolve(directory);
  const userRoots = platform === "win32"
    ? [environment.USERPROFILE, environment.APPDATA, environment.LOCALAPPDATA]
    : [environment.HOME];
  if (userRoots.some((root) => root && pathIsWithin(candidate, root, pathApi))) return "user";

  const systemRoots = platform === "win32"
    ? [
        environment.SystemRoot,
        environment.WINDIR,
        environment.ProgramFiles,
        environment["ProgramFiles(x86)"],
        environment.ProgramData
      ]
    : [
        "/usr/bin", "/usr/sbin", "/bin", "/sbin",
        "/usr/local/bin", "/usr/local/sbin",
        "/opt/homebrew/bin", "/opt/local/bin", "/snap/bin"
      ];
  if (systemRoots.some((root) => root && pathIsWithin(candidate, root, pathApi))) return "system";
  return "unknown";
}

function pathErrorStatus(error: unknown): "missing" | "inaccessible" | "error" {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    if (code === "EACCES" || code === "EPERM") return "inaccessible";
  }
  return "error";
}

function pathErrorMessage(error: unknown): string {
  if (error && typeof error === "object" && "message" in error &&
      typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return "The directory could not be inspected.";
}

export async function discoverPathExecutables(
  options: PathInventoryOptions = {}
): Promise<PathExecutableInventory> {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathApi = pathApiFor(platform);
  const pathValue = environment.PATH ?? environment.Path ?? "";
  const rawDirectories = pathValue.split(platform === "win32" ? ";" : ":")
    .map((directory) => directory.trim().replace(/^"(.*)"$/u, "$1"))
    .filter(Boolean);

  // PATH is ordered. De-duplicate equivalent entries without changing the
  // first occurrence, because that order determines command resolution.
  const directories: string[] = [];
  const seenDirectories = new Set<string>();
  for (const directory of rawDirectories) {
    const resolved = pathApi.resolve(directory);
    const identity = platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seenDirectories.has(identity)) continue;
    seenDirectories.add(identity);
    directories.push(resolved);
  }

  const budget = getPerformanceBudget(options.profile ?? "balanced");
  const maxDirectories = Number.isSafeInteger(options.maxDirectories) && options.maxDirectories! >= 0
    ? options.maxDirectories!
    : budget.maxPathDirectories;
  const maxFilesPerDirectory = Number.isSafeInteger(options.maxFilesPerDirectory) && options.maxFilesPerDirectory! > 0
    ? options.maxFilesPerDirectory!
    : budget.maxPathFilesPerDirectory;
  const maxExecutables = Number.isSafeInteger(options.maxExecutables) && options.maxExecutables! >= 0
    ? options.maxExecutables!
    : budget.maxExecutables;
  const windowsExtensions = [...new Set((environment.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";").map((extension) => extension.trim().toLowerCase()).filter(Boolean))];
  const extensionOrder = new Map(windowsExtensions.map((extension, index) => [extension, index]));
  const observations: EnvironmentObservation[] = [];
  const pathDirectories: PathDirectoryObservation[] = [];
  const warnings: string[] = [];
  let scannedDirectories = 0;
  let scannedFiles = 0;
  let truncated = directories.length > maxDirectories;
  const seen = new Set<string>();

  if (truncated) {
    warnings.push(`PATH directory limit reached: inspected ${maxDirectories} of ${directories.length} unique directories.`);
  }

  for (const [pathOrder, directory] of directories.slice(0, maxDirectories).entries()) {
    throwIfAborted(options.signal, "PATH discovery cancelled.");
    scannedDirectories += 1;
    const scope = classifyExecutableScope(directory, environment, platform);
    const directoryResult: PathDirectoryObservation = {
      path: directory,
      order: pathOrder,
      status: "scanned",
      installationScope: scope,
      scannedFiles: 0,
      executablesFound: 0,
      brokenSymlinks: 0,
      truncated: false
    };
    pathDirectories.push(directoryResult);

    let entries;
    try {
      const result = await readDirectoryEntriesBounded(directory, maxFilesPerDirectory, options.signal);
      entries = result.entries;
      if (result.truncated) {
        truncated = true;
        directoryResult.truncated = true;
        warnings.push(`PATH directory entry limit reached for ${directory} (${maxFilesPerDirectory}).`);
      }
    } catch (error) {
      if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      directoryResult.status = pathErrorStatus(error);
      directoryResult.error = pathErrorMessage(error);
      warnings.push(`PATH directory ${directory} is ${directoryResult.status}: ${directoryResult.error}`);
      continue;
    }

    for (const item of entries) {
      throwIfAborted(options.signal, "PATH discovery cancelled.");
      if (item.isDirectory()) continue;
      directoryResult.scannedFiles += 1;
      scannedFiles += 1;
      if (observations.length >= maxExecutables) {
        truncated = true;
        directoryResult.truncated = true;
        break;
      }

      const fullPath = pathApi.join(directory, item.name);
      let isFile = item.isFile();
      if (!isFile && item.isSymbolicLink()) {
        try {
          isFile = (await stat(fullPath)).isFile();
        } catch {
          directoryResult.brokenSymlinks += 1;
          continue;
        }
      }
      if (!isFile) continue;

      const extension = pathApi.extname(item.name).toLowerCase();
      const candidateExtensionOrder = platform === "win32" ? extensionOrder.get(extension) : 0;
      // Windows command lookup follows PATHEXT. On POSIX, execute permission,
      // not the filename suffix, determines whether a file is a command.
      if (candidateExtensionOrder === undefined) continue;
      if (platform !== "win32") {
        try {
          await access(fullPath, constants.X_OK);
        } catch {
          continue;
        }
      }

      // Preserve POSIX command names exactly (e.g. python3.12 or tool.py).
      const name = platform === "win32" && extension
        ? item.name.slice(0, -extension.length)
        : item.name;
      const resolvedPath = pathApi.resolve(fullPath);
      const identityName = platform === "win32" ? name.toLowerCase() : name;
      const identityPath = platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
      const identity = `${identityName}\\0${identityPath}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      directoryResult.executablesFound += 1;
      observations.push({
        name,
        source: "executable",
        location: resolvedPath,
        pathOrder,
        extensionOrder: candidateExtensionOrder,
        installationScope: scope
      });
    }

    if (directoryResult.brokenSymlinks > 0) {
      warnings.push(
        `PATH directory ${directory} contains ${directoryResult.brokenSymlinks} broken or inaccessible symbolic-link target(s).`
      );
    }
    if (observations.length >= maxExecutables && pathOrder < directories.length - 1) {
      truncated = true;
      break;
    }
  }

  // Report duplicate command names instead of silently hiding shadowed
  // installations. The first candidate follows PATH then PATHEXT precedence.
  const groupedCandidates = new Map<string, EnvironmentObservation[]>();
  for (const observation of observations) {
    const key = platform === "win32" ? observation.name.toLowerCase() : observation.name;
    const group = groupedCandidates.get(key) ?? [];
    group.push(observation);
    groupedCandidates.set(key, group);
  }
  const conflicts: PathExecutableConflict[] = [];
  for (const candidates of groupedCandidates.values()) {
    const uniquePaths = new Map<string, EnvironmentObservation>();
    for (const candidate of candidates) {
      if (!candidate.location) continue;
      const key = platform === "win32" ? candidate.location.toLowerCase() : candidate.location;
      uniquePaths.set(key, candidate);
    }
    if (uniquePaths.size < 2) continue;
    const ordered = [...uniquePaths.values()].sort((left, right) =>
      (left.pathOrder ?? Number.MAX_SAFE_INTEGER) - (right.pathOrder ?? Number.MAX_SAFE_INTEGER) ||
      (left.extensionOrder ?? Number.MAX_SAFE_INTEGER) - (right.extensionOrder ?? Number.MAX_SAFE_INTEGER) ||
      (platform === "win32"
        ? (left.location ?? "").toLowerCase().localeCompare((right.location ?? "").toLowerCase())
        : (left.location ?? "").localeCompare(right.location ?? ""))
    );
    const effective = ordered[0]!;
    const candidateRecords = ordered.map((item) => ({
      path: item.location!,
      pathOrder: item.pathOrder ?? Number.MAX_SAFE_INTEGER,
      extensionOrder: item.extensionOrder ?? 0,
      installationScope: item.installationScope ?? "unknown" as const
    }));
    conflicts.push({
      name: effective.name,
      effectivePath: effective.location!,
      shadowedPaths: candidateRecords.slice(1).map((candidate) => candidate.path),
      candidates: candidateRecords
    });
  }
  conflicts.sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
  );
  for (const conflict of conflicts) {
    warnings.push(
      `PATH shadowing for ${conflict.name}: ${conflict.effectivePath} takes precedence over ${conflict.shadowedPaths.length} other candidate(s).`
    );
  }

  return {
    scannedDirectories,
    scannedFiles,
    truncated,
    observations,
    environmentVariables: Object.keys(environment).map((name) => ({
      name,
      source: "environment-variable" as const
    })),
    pathDirectories,
    conflicts,
    warnings
  };
}

export function createProjectEnvironmentObservations(
  scanReport: ScanReport,
  dependencyAnalysis?: DependencyAnalysisReport
): EnvironmentObservation[] {
  const observations: EnvironmentObservation[] = [];
  for (const project of scanReport.projects) {
    for (const manifest of project.manifests) {
      observations.push({
        name: path.basename(manifest.path),
        source: "project-file",
        location: manifest.path
      });
    }
    for (const language of [...project.languages, ...(project.inferredLanguages ?? [])]) {
      observations.push({ name: language, source: "language", location: project.root });
    }
    for (const framework of project.frameworks) {
      observations.push({ name: framework, source: "framework", location: project.root });
    }
    for (const packageManager of project.packageManagers) {
      observations.push({ name: packageManager, source: "package-manager", location: project.root });
    }
  }
  for (const markerPath of scanReport.metadata?.environmentMarkers ?? []) {
    observations.push({ name: path.basename(markerPath), source: "project-file", location: markerPath });
  }
  for (const name of scanReport.metadata?.environmentVariableNames ?? []) {
    observations.push({
      name,
      source: "environment-variable",
      location: scanReport.workspaceRoot
    });
  }
  for (const reference of scanReport.metadata?.environmentVariableReferences ?? []) {
    observations.push({
      name: reference.name,
      source: "environment-variable",
      location: reference.location
    });
  }
  for (const project of dependencyAnalysis?.projects ?? []) {
    if (project.packageManager !== "unknown" && project.packageManager !== "multiple") {
      observations.push({
        name: project.packageManager,
        source: "package-manager",
        location: project.root
      });
    }
    for (const framework of project.frameworks) {
      observations.push({ name: framework, source: "framework", location: project.root });
    }
    for (const dependency of project.dependencies) {
      observations.push({
        name: dependency.name,
        source: "dependency",
        location: dependency.sourceManifests[0] ?? project.root,
        ...(dependency.installedVersion ? { version: dependency.installedVersion } : {})
      });
    }
  }
  const unique = new Map<string, EnvironmentObservation>();
  for (const observation of observations) {
    const key = [observation.source, observation.name.toLowerCase(), observation.location ?? "", observation.version ?? ""].join("\\0");
    unique.set(key, observation);
  }
  return [...unique.values()];
}

export function buildEnvironmentInventory(
  scanReport: ScanReport,
  dependencyAnalysis?: DependencyAnalysisReport,
  pathInventory?: PathExecutableInventory,
  library: EnvironmentLibrary = new EnvironmentLibrary()
): EnvironmentInventoryReport {
  const projectObservations = createProjectEnvironmentObservations(scanReport, dependencyAnalysis);
  const observations = [
    ...projectObservations,
    ...(pathInventory?.observations ?? []),
    ...(pathInventory?.environmentVariables ?? [])
  ];
  const result = library.match(observations);
  const names = new Set(observations.map((observation) =>
    `${observation.source}: ${normalizeEnvironmentName(observation.name)}`
  ));
  return {
    generatedAt: new Date().toISOString(),
    workspaceRoot: scanReport.workspaceRoot,
    observations,
    probes: [],
    hostPlatform: resolveEnvironmentPlatform(),
    runtimeArchitecture: process.arch,
    pathDirectories: pathInventory?.pathDirectories ?? [],
    pathConflicts: pathInventory?.conflicts ?? [],
    matches: result.matches.map((match) => ({
      ...match,
      guide: library.resolveGuide(match.entryId, resolveEnvironmentPlatform())!
    })),
    unmatched: result.unmatched,
    ambiguous: result.ambiguous,
    warnings: [...scanReport.warnings.map((warning) => warning.message), ...(pathInventory?.warnings ?? [])],
    truncated: scanReport.truncated || (pathInventory?.truncated ?? false),
    summary: {
      observedNames: names.size,
      recognizedObservations: result.matches.reduce((total, item) => total + item.observations.length, 0),
      unrecognizedObservations: result.unmatched.length,
      ambiguousObservations: result.ambiguous.length,
      matchedEntries: result.matches.length
    }
  };
}


export function resolveEnvironmentPlatform(platform: NodeJS.Platform = process.platform): EnvironmentPlatform {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return "linux";
}

export async function probeEnvironmentInventory(
  inventory: EnvironmentInventoryReport,
  library: EnvironmentLibrary = new EnvironmentLibrary(),
  probe: ToolchainProbe = new ToolchainProbe(),
  platform: EnvironmentPlatform = resolveEnvironmentPlatform(),
  signal?: AbortSignal,
  maxProbes?: number,
  concurrency?: number,
  profile: PerformanceProfile = "balanced"
): Promise<EnvironmentInventoryReport> {
  const budget = getPerformanceBudget(profile);
  const selected = new Map<string, EnvironmentCatalogEntry[]>();
  for (const match of inventory.matches) {
    const entry = library.find(match.entryId);
    if (!entry) continue;
    const guide = library.resolveGuide(entry.id, platform);
    if (!guide) continue;
    for (const item of guide.steps) {
      if (item.step.kind !== "probe" || !item.executableProbeAvailable) continue;
      const related = selected.get(item.step.probeId) ?? [];
      if (!related.some((candidate) => candidate.id === entry.id)) related.push(entry);
      selected.set(item.step.probeId, related);
    }
  }

  const limit = Number.isFinite(maxProbes) ? Math.max(0, Math.floor(maxProbes!)) : budget.maxEnvironmentProbes;
  const possibleShadowCandidates: Array<{
    probeId: string;
    path: string;
    pathOrder: number;
    entries: EnvironmentCatalogEntry[];
    isShadowed: boolean;
  }> = [];
  const seenCandidatePaths = new Set<string>();
  const addCandidate = (candidate: {
    probeId: string;
    path: string;
    pathOrder: number;
    entries: EnvironmentCatalogEntry[];
    isShadowed: boolean;
  }): void => {
    const identity = `${candidate.probeId}\\0${process.platform === "win32" ? candidate.path.toLowerCase() : candidate.path}`;
    if (seenCandidatePaths.has(identity)) return;
    seenCandidatePaths.add(identity);
    possibleShadowCandidates.push(candidate);
  };
  for (const conflict of inventory.pathConflicts ?? []) {
    const matchingProbeIds = Object.entries(TOOLCHAIN_DEFINITIONS)
      .filter(([, definition]) =>
        normalizeEnvironmentName(definition.executable) === normalizeEnvironmentName(conflict.name)
      )
      .map(([probeId]) => probeId)
      .filter((probeId) => selected.has(probeId));
    for (const probeId of matchingProbeIds) {
      for (const candidate of conflict.candidates.slice(1)) {
        addCandidate({
          probeId,
          path: candidate.path,
          pathOrder: candidate.pathOrder,
          entries: selected.get(probeId)!,
          isShadowed: true
        });
      }
    }
  }

  // Version-suffixed names such as python3.12, gcc-14 and clang-18 are
  // separate command names, not PATH conflicts. Match them to a known probe
  // family and inspect the exact binary path without invoking the basename.
  const versionedObservations = inventory.observations.filter((observation) =>
    observation.source === "executable" &&
    Boolean(observation.location) &&
    Number.isInteger(observation.pathOrder)
  );
  for (const observation of versionedObservations) {
    const observedName = normalizeEnvironmentName(observation.name);
    const conflict = (inventory.pathConflicts ?? []).find((item) =>
      normalizeEnvironmentName(item.name) === observedName
    );
    for (const [probeId, definition] of Object.entries(TOOLCHAIN_DEFINITIONS)) {
      if (!selected.has(probeId)) continue;
      const knownExecutable = normalizeEnvironmentName(definition.executable);
      if (!isVersionedExecutableName(observedName, knownExecutable)) continue;
      addCandidate({
        probeId,
        path: observation.location!,
        pathOrder: observation.pathOrder!,
        entries: selected.get(probeId)!,
        isShadowed: Boolean(conflict && observation.location !== conflict.effectivePath)
      });
    }
  }

  // Reserve at most a quarter of the profile's probe budget (and at most 8)
  // for additional versions. The normal PATH-selected probes retain priority.
  const maxShadowCandidates = Math.min(8, Math.floor(limit / 4));
  const shadowCandidates = possibleShadowCandidates.slice(0, maxShadowCandidates);
  const primaryProbeLimit = Math.max(0, limit - shadowCandidates.length);
  const selectedProbes = [...selected.entries()].slice(0, primaryProbeLimit);
  const results = await mapWithConcurrency(
    selectedProbes,
    concurrency ?? budget.probeConcurrency,
    async ([probeId, entries]) => {
      const result = await probe.probeTool(probeId, inventory.workspaceRoot, undefined, signal);
      return entries.map((entry) => ({
        entryId: entry.id,
        entryName: entry.name,
        probeId,
        status: result.status,
        ...(result.version ? { version: result.version } : {}),
        ...(result.resolvedExecutable ? {
          resolvedExecutable: result.resolvedExecutable,
          candidatePath: result.resolvedExecutable
        } : {}),
        ...(result.error ? { error: result.error } : {})
      }));
    },
    signal
  );
  const shadowResults = await mapWithConcurrency(
    shadowCandidates,
    concurrency ?? budget.probeConcurrency,
    async (candidate) => {
      const result = await probe.probeToolAtPath(
        candidate.probeId,
        candidate.path,
        inventory.workspaceRoot,
        undefined,
        signal
      );
      return candidate.entries.map((entry) => ({
        entryId: entry.id,
        entryName: entry.name,
        probeId: candidate.probeId,
        status: result.status,
        ...(result.version ? { version: result.version } : {}),
        ...(result.resolvedExecutable ? { resolvedExecutable: result.resolvedExecutable } : {}),
        candidatePath: candidate.path,
        pathOrder: candidate.pathOrder,
        isShadowed: candidate.isShadowed,
        ...(result.error ? { error: result.error } : {})
      }));
    },
    signal
  );

  const warnings = [...inventory.warnings];
  if (selectedProbes.length < selected.size) warnings.push(
    `The read-only probe limit (${limit}) was reached; ${selected.size - selectedProbes.length} distinct effective PATH probes were not run.`
  );
  if (shadowCandidates.length < possibleShadowCandidates.length) warnings.push(
    `The additional PATH-candidate probe limit (${maxShadowCandidates}) was reached; ${possibleShadowCandidates.length - shadowCandidates.length} shadowed candidate(s) remain unverified.`
  );
  const workspaceNativeEntryIds = new Set(inventory.matches
    .filter((match) => match.category === "library" || match.category === "sdk")
    .map((match) => match.entryId));
  const nativeEvidence: NativeDevelopmentEvidence[] = workspaceNativeEntryIds.size > 0
    ? await probeNativeDevelopmentEvidence({
        platform,
        ...(inventory.runtimeArchitecture ? { architecture: inventory.runtimeArchitecture } : {}),
        entryIds: [...workspaceNativeEntryIds],
        maxRoots: budget.nativeEvidenceMaxRoots,
        ...(signal ? { signal } : {})
      })
    : [];
  for (const item of nativeEvidence.filter((candidate) =>
    workspaceNativeEntryIds.has(candidate.entryId) &&
    (candidate.status === "headers-only" ||
      candidate.status === "link-metadata-only" ||
      candidate.status === "version-marker-only" ||
      candidate.status === "search-incomplete")
  )) {
    warnings.push(`${item.entryName}: ${item.summary}`);
  }
  return {
    ...inventory,
    probes: [...results.flat(), ...shadowResults.flat()],
    nativeEvidence,
    versionManagers: await inspectVersionManagers(
      inventory,
      inventory.workspaceRoot,
      probe,
      platform,
      signal,
      budget.probeConcurrency
    ),
    warnings
  };
}

export async function runReadOnlyGuideProbes(
  library: EnvironmentLibrary,
  entryId: string,
  workspaceRoot: string,
  platform: EnvironmentPlatform,
  probe = new ToolchainProbe(),
  signal?: AbortSignal
) {
  const guide = library.resolveGuide(entryId, platform);
  if (!guide) return [];
  const probeSteps = guide.steps.filter((item): item is ResolvedGuideStep & {
    step: Extract<EnvironmentGuideStep, { kind: "probe" }>;
  } => item.step.kind === "probe" && item.executableProbeAvailable);
  return Promise.all(probeSteps.map(async (item) => ({
    stepId: item.step.id,
    probeId: item.step.probeId,
    result: await probe.probeTool(
      item.step.probeId,
      workspaceRoot,
      item.step.minimumVersion,
      signal
    )
  })));
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
