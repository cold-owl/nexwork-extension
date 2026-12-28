import { constants } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { DependencyAnalysisReport } from "../dependencies/types.js";
import type { ScanReport } from "../scanner/types.js";
import { TOOLCHAIN_DEFINITIONS, ToolchainProbe } from "../execution/toolchainProbe.js";
import { ENVIRONMENT_CATALOG } from "./catalog.js";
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
  if (!Array.isArray(value)) {
    return { valid: false, errors: ["The environment catalogue must be an array."] };
  }
  const ids = new Set<string>();
  for (const [index, candidate] of value.entries()) {
    if (!isRecord(candidate)) {
      errors.push(`Entry ${index} must be an object.`);
      continue;
    }
    const id = candidate.id;
    const name = candidate.name;
    if (typeof id !== "string" || !id.trim()) {
      errors.push(`Entry ${index} has no valid id.`);
    } else if (ids.has(id)) {
      errors.push(`Duplicate catalogue id: ${id}.`);
    } else {
      ids.add(id);
    }
    if (typeof name !== "string" || !name.trim()) {
      errors.push(`Entry ${index} has no valid name.`);
    }
    if (typeof candidate.category !== "string" ||
        !VALID_CATEGORIES.has(candidate.category as EnvironmentCategory)) {
      errors.push(`Entry ${String(id)} has an unsupported category.`);
    }
    if (!Array.isArray(candidate.aliases) ||
        !Array.isArray(candidate.executables) ||
        !Array.isArray(candidate.projectFiles) ||
        !Array.isArray(candidate.dependencyNames) ||
        !Array.isArray(candidate.languageNames) ||
        !Array.isArray(candidate.frameworkNames) ||
        !Array.isArray(candidate.environmentVariables) ||
        !Array.isArray(candidate.probeIds)) {
      errors.push(`Entry ${String(id)} is missing a detection list.`);
    }
    if (!isRecord(candidate.guides)) {
      errors.push(`Entry ${String(id)} is missing platform guides.`);
      continue;
    }
    for (const probeId of Array.isArray(candidate.probeIds) ? candidate.probeIds : []) {
      if (typeof probeId !== "string" ||
          !Object.prototype.hasOwnProperty.call(TOOLCHAIN_DEFINITIONS, probeId)) {
        errors.push(`Entry ${String(id)} references an unregistered read-only probe: ${String(probeId)}.`);
      }
    }
    for (const platform of ["windows", "linux", "macos"] as const) {
      const guide = candidate.guides[platform];
      if (!isRecord(guide) || typeof guide.title !== "string" ||
          typeof guide.summary !== "string" ||
          typeof guide.platformNote !== "string" ||
          !Array.isArray(guide.steps)) {
        errors.push(`Entry ${String(id)} has no valid ${platform} guide.`);
        continue;
      }
      for (const [stepIndex, step] of guide.steps.entries()) {
        if (!isRecord(step) || typeof step.id !== "string" ||
            typeof step.description !== "string" && step.kind !== "manual") {
          errors.push(`Entry ${String(id)} has an invalid ${platform} guide step at index ${stepIndex}.`);
          continue;
        }
        if (step.kind === "probe" &&
            (typeof step.probeId !== "string" ||
             !Object.prototype.hasOwnProperty.call(TOOLCHAIN_DEFINITIONS, step.probeId))) {
          errors.push(`Entry ${String(id)} has an unregistered probe step in its ${platform} guide.`);
        } else if (step.kind === "manual" && typeof step.instruction !== "string") {
          errors.push(`Entry ${String(id)} has an invalid manual step in its ${platform} guide.`);
        } else if (step.kind === "existing-operation" &&
            !["dependency-install", "python-virtual-environment", "cmake-configure", "build-validation", "workspace-bootstrap"].includes(String(step.operation))) {
          errors.push(`Entry ${String(id)} has an unsupported operation step in its ${platform} guide.`);
        } else if (step.kind !== "probe" && step.kind !== "manual" && step.kind !== "existing-operation") {
          errors.push(`Entry ${String(id)} has an unknown guide step kind in its ${platform} guide.`);
        }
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
      const ambiguousEntries = candidateEntries.filter((entry) =>
        (categoryCounts.get(entry.category) ?? 0) > 1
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
      const supported = Object.prototype.hasOwnProperty.call(TOOLCHAIN_DEFINITIONS, step.probeId);
      return {
        step,
        executableProbeAvailable: supported,
        ...(!supported ? { note: "No read-only probe is registered for this tool yet; this step remains informational." } : {})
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
      const normalizedPath = observation.name.replaceAll("\\", "/");
      const fileName = (normalizedPath.split("/").pop() ?? normalizedPath).toLowerCase();
      return entry.projectFiles.some((candidate) => {
        const marker = candidate.toLowerCase();
        return marker === fileName ||
          (marker.startsWith("*.") && fileName.endsWith(marker.slice(1))) ||
          (marker.startsWith(".") && fileName.endsWith(marker)) ||
          (marker.endsWith("*") && fileName.startsWith(marker.slice(0, -1)));
      });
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
  const maxDirectories = options.maxDirectories ?? 256;
  const maxFilesPerDirectory = options.maxFilesPerDirectory ?? 5_000;
  const maxExecutables = options.maxExecutables ?? 20_000;
  const windowsExtensions = (environment.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";").map((extension) => extension.toLowerCase());
  const observations: EnvironmentObservation[] = [];
  const warnings: string[] = [];
  let scannedDirectories = 0;
  let scannedFiles = 0;
  let truncated = directories.length > maxDirectories;
  const seen = new Set<string>();

  for (const directory of directories.slice(0, maxDirectories)) {
    scannedDirectories += 1;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      warnings.push(`Unable to inspect PATH directory ${directory}: ${error instanceof Error ? error.message : "access failed"}`);
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    let directoryFiles = 0;
    for (const item of entries) {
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
  return observations;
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
  maxProbes = 64
): Promise<EnvironmentInventoryReport> {
  const selected = new Map<string, EnvironmentCatalogEntry>();
  for (const match of inventory.matches) {
    const entry = library.find(match.entryId);
    if (!entry) continue;
    const guide = library.resolveGuide(entry.id, platform);
    if (!guide) continue;
    for (const item of guide.steps) {
      if (item.step.kind === "probe" && item.executableProbeAvailable) {
        selected.set(item.step.probeId, entry);
      }
    }
  }
  const selectedProbes = [...selected.entries()].slice(0, Math.max(0, maxProbes));
  const probes: EnvironmentProbeResult[] = await Promise.all(selectedProbes.map(async ([probeId, entry]) => {
    const result = await probe.probeTool(probeId, inventory.workspaceRoot, undefined, signal);
    return {
      entryId: entry.id,
      entryName: entry.name,
      probeId,
      status: result.status,
      ...(result.version ? { version: result.version } : {}),
      ...(result.resolvedExecutable ? { resolvedExecutable: result.resolvedExecutable } : {}),
      ...(result.error ? { error: result.error } : {})
    };
  }));
  return { ...inventory, probes };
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
