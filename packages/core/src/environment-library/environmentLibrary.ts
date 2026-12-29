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
      return executables.includes(observed) || aliases.includes(observed);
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

export async function discoverPathExecutables(
  options: PathInventoryOptions = {}
): Promise<PathExecutableInventory> {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathValue = environment.PATH ?? environment.Path ?? "";
  const directories = [...new Set(pathValue.split(platform === "win32" ? ";" : ":")
    .map((directory) => directory.trim().replace(/^"(.*)"$/u, "$1"))
    .filter(Boolean))];
  const budget = getPerformanceBudget(options.profile ?? "balanced");
  const maxDirectories = options.maxDirectories ?? budget.maxPathDirectories;
  const maxFilesPerDirectory = options.maxFilesPerDirectory ?? budget.maxPathFilesPerDirectory;
  const maxExecutables = options.maxExecutables ?? budget.maxExecutables;
  const windowsExtensions = (environment.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";").map((extension) => extension.toLowerCase());
  const observations: EnvironmentObservation[] = [];
  const warnings: string[] = [];
  let scannedDirectories = 0;
  let scannedFiles = 0;
  let truncated = directories.length > maxDirectories;
  const seen = new Set<string>();

  for (const directory of directories.slice(0, maxDirectories)) {
    throwIfAborted(options.signal, "PATH discovery cancelled.");
    scannedDirectories += 1;
    let entries;
    try {
      const result = await readDirectoryEntriesBounded(directory, maxFilesPerDirectory, options.signal);
      entries = result.entries;
      if (result.truncated) {
        truncated = true;
        warnings.push(`PATH directory entry limit reached for ${directory} (${maxFilesPerDirectory}).`);
      }
    } catch (error) {
      if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      warnings.push(`Unable to inspect PATH directory ${directory}: ${error instanceof Error ? error.message : "access failed"}`);
      continue;
    }
    let directoryFiles = 0;
    for (const item of entries) {
      throwIfAborted(options.signal, "PATH discovery cancelled.");
      if (item.isDirectory()) continue;
      directoryFiles += 1;
      scannedFiles += 1;
      if (directoryFiles > maxFilesPerDirectory || observations.length >= maxExecutables) {
        truncated = true;
        break;
      }
      const fullPath = path.join(directory, item.name);
      let isFile = item.isFile();
      if (!isFile && item.isSymbolicLink()) {
        try {
          isFile = (await stat(fullPath)).isFile();
        } catch {
          continue;
        }
      }
      if (!isFile) continue;
      const extension = path.extname(item.name).toLowerCase();
      const executable = platform === "win32"
        ? windowsExtensions.includes(extension)
        : extension === "" || extension === ".sh";
      if (!executable) continue;
      if (platform !== "win32") {
        try {
          await access(fullPath, constants.X_OK);
        } catch {
          continue;
        }
      }
      const name = platform === "win32" && extension
        ? item.name.slice(0, -extension.length)
        : path.basename(item.name, extension);
      const resolvedPath = path.resolve(fullPath);
      const identityPath = platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
      const identity = `${name.toLowerCase()}\0${identityPath}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      observations.push({ name, source: "executable", location: fullPath });
    }
    if (truncated && observations.length >= maxExecutables) break;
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
  const selectedProbes = [...selected.entries()].slice(0, limit);
  const results = await mapWithConcurrency(
    selectedProbes,
    concurrency ?? budget.probeConcurrency,
    async ([probeId, entries]) => {
      const result = await probe.probeTool(probeId, inventory.workspaceRoot, undefined, signal);
      return entries.map((entry) => ({
        entryId: entry.id, entryName: entry.name, probeId, status: result.status,
        ...(result.version ? { version: result.version } : {}),
        ...(result.resolvedExecutable ? { resolvedExecutable: result.resolvedExecutable } : {}),
        ...(result.error ? { error: result.error } : {})
      }));
    },
    signal
  );
  const warnings = [...inventory.warnings];
  if (selectedProbes.length < selected.size) warnings.push(
    `The read-only probe limit (${limit}) was reached; ${selected.size - selectedProbes.length} distinct probes were not run.`
  );
  const workspaceNativeEntryIds = new Set(inventory.matches
    .filter((match) => match.category === "library" || match.category === "sdk")
    .map((match) => match.entryId));
  const nativeEvidence: NativeDevelopmentEvidence[] = workspaceNativeEntryIds.size > 0
    ? await probeNativeDevelopmentEvidence({
        platform,
        entryIds: [...workspaceNativeEntryIds],
        maxRoots: budget.nativeEvidenceMaxRoots,
        ...(signal ? { signal } : {})
      })
    : [];
  for (const item of nativeEvidence.filter((candidate) =>
    workspaceNativeEntryIds.has(candidate.entryId) &&
    (candidate.status === "headers-only" || candidate.status === "link-metadata-only")
  )) {
    warnings.push(`${item.entryName}: ${item.summary}`);
  }
  return { ...inventory, probes: results.flat(), nativeEvidence, warnings };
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
