import { promises as fs } from "node:fs";
import type { Dirent } from "node:fs";
import { readDirectoryEntriesBounded } from "../readDirectoryEntriesBounded.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { readUtf8FileBounded } from "../readUtf8FileBounded.js";
import { matchesCatalogProjectFile } from "../environment-library/catalog.js";
import type { DetectedProject, Language, ProjectManifest, ScanReport, ScanWarning } from "./types.js";
import { getPerformanceBudget, throwIfAborted, type PerformanceProfile } from "../performance.js";

export interface ScannerOptions {
  exclude?: readonly string[];
  maxFiles?: number;
  maxDirectories?: number;
  maxDepth?: number;
  maxDirectoryEntries?: number;
  maxMetadataFileBytes?: number;
  maxEnvironmentSourceFiles?: number;
  maxEnvironmentSourceFileBytes?: number;
  maxEnvironmentSourceBytes?: number;
  maxNestedProjectProbeEntries?: number;
  maxNestedProjectProbeDirectories?: number;
  profile?: PerformanceProfile;
}

const DEFAULT_EXCLUDES = new Set([
  "node_modules",
  ".git",
  ".venv",
  "venv",
  ".vscode-test",
  "dist",
  "dist-test",
  "build",
  "target",
  "out",
  "vendor",
  "coverage",
  ".next",
  ".turbo",
  ".gradle",
  ".dart_tool",
  ".terraform",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "__pycache__",
  "deriveddata",
  "pods",
  "carthage",
  ".swiftpm",
  ".parcel-cache",
  ".svelte-kit",
  ".angular",
  ".nuxt",
  ".output",
  "bower_components",
  "jspm_packages"
]);

const NEVER_PRESERVE = new Set(["node_modules", ".git", ".venv", "venv", ".vscode-test"]);

const PROJECT_MANIFEST_NAMES = new Set([
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "pipfile",
  "cmakepresets.json",
  "cmakelists.txt",
  "makefile",
  "pnpm-workspace.yaml",
  ".python-version",
  "conanfile.txt",
  "conanfile.py",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "uv.lock",
  "poetry.lock",
  "conan.lock",
  "cargo.toml",
  "cargo.lock",
  "go.mod",
  "go.sum",
  "go.work",
  "composer.json",
  "composer.lock",
  "gemfile",
  "gemfile.lock",
  "directory.packages.props",
  ".ruby-version",
  ".php-version",
  ".java-version",
  ".go-version",
  ".dart-version",
  ".swift-version",
  ".deno-version",
  ".tool-versions",
  "mise.toml",
  ".mise.toml",
  "global.json",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "gradle-wrapper.properties",
  "pubspec.yaml",
  "pubspec.lock",
  "deno.json",
  "deno.jsonc",
  "deno.lock",
  "vcpkg.json",
  "vcpkg-configuration.json",
  "vcpkg-lock.json",
  "rust-toolchain",
  "rust-toolchain.toml",
  ".nvmrc",
  ".node-version",
  "cmakeuserpresets.json",
  "dockerfile",
  "compose.yaml",
  "compose.yml",
  "docker-compose.yml",
  "containerfile",
  "local.properties",
  "terraform.tf",
  "buf.yaml",
  "buf.gen.yaml",
  "build.sbt",
  "mix.exs",
  "stack.yaml",
  "build.zig",
  "build.zig.zon",
  "dune-project",
  "deps.edn",
  "project.clj",
  "rebar.config",
  "rebar.lock",
  "project.toml",
  "manifest.toml",
  "package.swift",
  "package.resolved",
  "packages.lock.json",
  "gradle.lockfile",
  "libs.versions.toml",
  "module.bazel",
  "module.bazel.lock",
  "workspace",
  "workspace.bazel",
  ".bazelversion",
  ".env.example",
  ".env.sample",
  ".env.template"
]);

const ENVIRONMENT_REFERENCE_EXTENSIONS = new Set([
  ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts",
  ".py", ".rs", ".go", ".rb", ".php", ".java", ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh",
  ".cs", ".dart", ".swift", ".kt", ".kts", ".scala", ".sc", ".ex", ".exs", ".lua", ".pl", ".pm",
  ".r", ".sh", ".bash", ".zsh", ".ps1", ".psm1", ".yaml", ".yml", ".toml", ".tf"
]);
const MAX_ENVIRONMENT_VARIABLE_REFERENCES = 2_048;

const LANGUAGE_EXTENSIONS: Readonly<Record<string, Language>> = {
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".py": "python",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".java": "java",
  ".rs": "rust",
  ".go": "go",
  ".cs": "csharp",
  ".php": "php",
  ".rb": "ruby",
  ".dart": "dart",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".swift": "swift",
  ".scala": "scala",
  ".sc": "scala",
  ".ex": "elixir",
  ".exs": "elixir",
  ".hs": "haskell",
  ".lua": "lua",
  ".pl": "perl",
  ".pm": "perl",
  ".r": "r",
  ".sql": "sql",
  ".sh": "shell",
  ".bash": "shell",
  ".ps1": "powershell",
  ".psm1": "powershell",
  ".zig": "zig",
  ".nim": "nim",
  ".nims": "nim",
  ".ml": "ocaml",
  ".mli": "ocaml",
  ".mll": "ocaml",
  ".mly": "ocaml",
  ".clj": "clojure",
  ".cljs": "clojure",
  ".cljc": "clojure",
  ".erl": "erlang",
  ".hrl": "erlang",
  ".fs": "fsharp",
  ".fsi": "fsharp",
  ".fsx": "fsharp",
  ".jl": "julia"
};

const FRAMEWORK_PACKAGES: Readonly<Record<string, string>> = {
  react: "React",
  next: "Next.js",
  vite: "Vite",
  vue: "Vue",
  "@angular/core": "Angular",
  express: "Express"
};

export class WorkspaceScanner {
  constructor(private readonly options: ScannerOptions = {}) {}

  async scan(
    workspaceRoot: string,
    scanOptions: { signal?: AbortSignal; profile?: PerformanceProfile } = {}
  ): Promise<ScanReport> {
    const root = path.resolve(workspaceRoot);
    const profile = scanOptions.profile ?? this.options.profile ?? "balanced";
    const budget = getPerformanceBudget(profile);
    const maxFiles = this.options.maxFiles ?? budget.maxScanFiles;
    const maxDirectories = this.options.maxDirectories ?? budget.maxScanDirectories;
    const maxDepth = this.options.maxDepth ?? budget.maxScanDepth;
    const maxDirectoryEntries = this.options.maxDirectoryEntries ?? budget.maxDirectoryEntries;
    const maxMetadataFileBytes = this.options.maxMetadataFileBytes ?? budget.maxMetadataFileBytes;
    const maxEnvironmentSourceFiles = Number.isSafeInteger(this.options.maxEnvironmentSourceFiles) &&
      (this.options.maxEnvironmentSourceFiles ?? 0) > 0
      ? this.options.maxEnvironmentSourceFiles!
      : budget.maxEnvironmentSourceFiles;
    const maxEnvironmentSourceFileBytes = Number.isSafeInteger(this.options.maxEnvironmentSourceFileBytes) &&
      (this.options.maxEnvironmentSourceFileBytes ?? 0) > 0
      ? this.options.maxEnvironmentSourceFileBytes!
      : budget.maxEnvironmentSourceFileBytes;
    const maxEnvironmentSourceBytes = Number.isSafeInteger(this.options.maxEnvironmentSourceBytes) &&
      (this.options.maxEnvironmentSourceBytes ?? 0) > 0
      ? this.options.maxEnvironmentSourceBytes!
      : budget.maxEnvironmentSourceBytes;
    const maxNestedProjectProbeEntries = Number.isSafeInteger(this.options.maxNestedProjectProbeEntries) &&
      (this.options.maxNestedProjectProbeEntries ?? 0) > 0
      ? this.options.maxNestedProjectProbeEntries!
      : budget.maxNestedProjectProbeEntries;
    const signal = scanOptions.signal;
    const customExcludes = new Set(this.options.exclude ?? []);
    const warnings: ScanWarning[] = [];
    const projects = new Map<string, DetectedProject>();
    const languages = new Set<Language>();
    const typescriptConfigs = new Set<string>();
    const ciWorkflows = new Set<string>();
    const documentationDirs = new Set<string>();
    const environmentVariableNames = new Set<string>();
    const environmentTemplatePaths = new Set<string>();
    const environmentVariableReferences = new Map<string, { name: string; location: string }>();
    const environmentMarkers = new Set<string>();
    let environmentSourceFilesScanned = 0;
    let environmentSourceBytesRead = 0;
    let environmentReferenceScanTruncated = false;
    let filesScanned = 0;
    let directoriesScanned = 0;
    let directoryLimitReached = false;
    const maxNestedProjectProbeDirectories = Number.isSafeInteger(this.options.maxNestedProjectProbeDirectories) &&
      (this.options.maxNestedProjectProbeDirectories ?? 0) > 0
      ? this.options.maxNestedProjectProbeDirectories!
      : budget.maxNestedProjectProbeDirectories;
    let nestedProjectProbeEntriesRemaining = maxNestedProjectProbeEntries;
    let nestedProjectProbeDirectoriesRemaining = maxNestedProjectProbeDirectories;
    let nestedProjectProbeLimitWarningEmitted = false;
    let truncated = false;
    const markEnvironmentReferenceScanTruncated = (location: string): void => {
      if (!environmentReferenceScanTruncated) {
        warnings.push({
          path: location,
          message: "Static environment-variable reference inspection reached a resource limit; some source/configuration files may not have been inspected."
        });
      }
      environmentReferenceScanTruncated = true;
      truncated = true;
    };

    const visit = async (directory: string, depth: number): Promise<void> => {
      throwIfAborted(signal, "Workspace scan cancelled.");
      if (filesScanned >= maxFiles) {
        truncated = true;
        return;
      }
      if (depth > maxDepth) {
        truncated = true;
        return;
      }
      if (directoriesScanned >= maxDirectories) {
        truncated = true;
        directoryLimitReached = true;
        warnings.push({
          path: directory,
          message: `Workspace directory limit reached (${maxDirectories}); some directories were not inspected.`
        });
        return;
      }
      directoriesScanned += 1;
      let entries: Dirent[];
      try {
        const result = await readDirectoryEntriesBounded(directory, maxDirectoryEntries, signal);
        entries = result.entries;
        if (result.truncated) {
          truncated = true;
          warnings.push({
            path: directory,
            message: `Directory entry limit reached (${maxDirectoryEntries}); some entries were not inspected.`
          });
        }
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
        warnings.push({ path: directory, message: error instanceof Error ? error.message : "Unable to read directory" });
        return;
      }
      for (const entry of entries) {
        throwIfAborted(signal, "Workspace scan cancelled.");
        if (directoryLimitReached) return;
        if (filesScanned >= maxFiles) {
          truncated = true;
          break;
        }
        if (entry.isSymbolicLink()) {
          continue;
        }
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (customExcludes.has(entry.name) || NEVER_PRESERVE.has(entry.name)) {
            continue;
          }
          if (DEFAULT_EXCLUDES.has(entry.name)) {
            if (nestedProjectProbeEntriesRemaining <= 0 || nestedProjectProbeDirectoriesRemaining <= 0) {
              truncated = true;
              if (!nestedProjectProbeLimitWarningEmitted) {
                nestedProjectProbeLimitWarningEmitted = true;
                warnings.push({
                  path: entryPath,
                  message: `The scan-wide nested-project inspection budget was exhausted; remaining generated folders were skipped.`
                });
              }
              continue;
            }
            const nestedProject = await containsNestedProjectBounded(
              entryPath,
              signal,
              nestedProjectProbeEntriesRemaining,
              nestedProjectProbeDirectoriesRemaining
            );
            nestedProjectProbeEntriesRemaining -= nestedProject.entriesInspected;
            nestedProjectProbeDirectoriesRemaining -= nestedProject.directoriesInspected;
            if (!nestedProject.found) {
              if (nestedProject.truncated) {
                truncated = true;
                if (!nestedProjectProbeLimitWarningEmitted) {
                  nestedProjectProbeLimitWarningEmitted = true;
                  warnings.push({
                    path: entryPath,
                    message: `Nested-project inspection was truncated by its safety limits; this generated folder was skipped.`
                  });
                }
              }
              continue;
            }
          }
          const lowerDirName = entry.name.toLowerCase();
          if (lowerDirName === "docs" || lowerDirName === "doc") {
            documentationDirs.add(entryPath);
          }
          await visit(entryPath, depth + 1);
          if (directoryLimitReached) return;
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }
        if (filesScanned >= maxFiles) {
          truncated = true;
          return;
        }
        filesScanned += 1;
        const lowerFileName = entry.name.toLowerCase();
        if (isEnvironmentTemplateName(lowerFileName)) {
          environmentTemplatePaths.add(entryPath);
          try {
            const templateContent = await readUtf8FileBounded(entryPath, maxMetadataFileBytes);
            for (const variableName of extractEnvironmentVariableNames(templateContent)) {
              environmentVariableNames.add(variableName);
            }
          } catch (error) {
            warnings.push({
              path: entryPath,
              message: error instanceof Error ? error.message : "Unable to read environment template"
            });
          }
        }
        if (/^tsconfig(?:\.[^.]+)?\.json$/u.test(lowerFileName)) {
          typescriptConfigs.add(entryPath);
        }
        const relativePosix = path.relative(root, entryPath).replace(/\\/gu, "/");
        if (/^\.github\/workflows\/.+\.(?:yml|yaml)$/iu.test(relativePosix)) {
          ciWorkflows.add(entryPath);
        }
        const extension = path.extname(entry.name).toLowerCase();
        if (ENVIRONMENT_REFERENCE_EXTENSIONS.has(extension)) {
          const remainingBytes = maxEnvironmentSourceBytes - environmentSourceBytesRead;
          if (environmentSourceFilesScanned >= maxEnvironmentSourceFiles ||
              remainingBytes <= 0 ||
              environmentVariableReferences.size >= MAX_ENVIRONMENT_VARIABLE_REFERENCES) {
            markEnvironmentReferenceScanTruncated(entryPath);
          } else {
            environmentSourceFilesScanned += 1;
            try {
              const sourceContent = await readUtf8FileBounded(
                entryPath,
                Math.min(maxEnvironmentSourceFileBytes, remainingBytes)
              );
              environmentSourceBytesRead += Buffer.byteLength(sourceContent, "utf8");
              for (const name of extractEnvironmentVariableReferences(sourceContent, extension)) {
                const key = `${entryPath}\\0${name.toLowerCase()}`;
                if (!environmentVariableReferences.has(key)) {
                  if (environmentVariableReferences.size >= MAX_ENVIRONMENT_VARIABLE_REFERENCES) {
                    markEnvironmentReferenceScanTruncated(entryPath);
                    break;
                  }
                  environmentVariableReferences.set(key, { name, location: entryPath });
                }
              }
            } catch {
              markEnvironmentReferenceScanTruncated(entryPath);
            }
          }
        }
        const language = LANGUAGE_EXTENSIONS[extension];
        if (!language && matchesCatalogProjectFile(lowerFileName)) environmentMarkers.add(entryPath);
        if (language) {
          languages.add(language);
          addLanguage(projects, directory, language);
        }

        await inspectManifest(entryPath, entry.name, directory, projects, warnings, maxMetadataFileBytes);
      }
    };

    await visit(root, 0);
    throwIfAborted(signal, "Workspace scan cancelled.");
    const projectList = mergeNestedProjects(projects);
    const manifestPaths = new Set(projectList.flatMap((project) => project.manifests.map((manifest) => manifest.path)));
    const discoveredEnvironmentMarkers = [...environmentMarkers].filter((markerPath) => !manifestPaths.has(markerPath)).sort();
    const discoveredEnvironmentVariableReferences = [...environmentVariableReferences.values()]
      .sort((left, right) => left.location.localeCompare(right.location) || left.name.localeCompare(right.name));
    const confirmedLanguages = [...languages].sort();
    const inferredLanguages = [...new Set(
      projectList.flatMap((project) => project.inferredLanguages ?? [])
    )]
      .filter((language) => !languages.has(language))
      .sort();
    const workspaceStateFingerprint = createWorkspaceStateFingerprint(
      projectList,
      confirmedLanguages,
      warnings,
      [...environmentVariableNames].sort(),
      discoveredEnvironmentMarkers,
      discoveredEnvironmentVariableReferences,
      [...environmentTemplatePaths].sort()
    );

    return {
      workspaceRoot: root,
      workspaceRoots: [root],
      scannedAt: new Date().toISOString(),
      projects: projectList,
      languages: confirmedLanguages,
      inferredLanguages,
      warnings,
      filesScanned,
      directoriesScanned,
      truncated,
      workspaceStateFingerprint,
      metadata: {
        typescriptConfigs: [...typescriptConfigs].sort(),
        ciWorkflows: [...ciWorkflows].sort(),
        documentationDirs: [...documentationDirs].sort(),
        environmentVariableNames: [...environmentVariableNames].sort(),
        ...(discoveredEnvironmentVariableReferences.length > 0
          ? { environmentVariableReferences: discoveredEnvironmentVariableReferences }
          : {}),
        ...(environmentTemplatePaths.size > 0
          ? { environmentTemplatePaths: [...environmentTemplatePaths].sort() }
          : {}),
        environmentMarkers: discoveredEnvironmentMarkers
      }
    };
  }
}



/**
 * Checks excluded generated directories for shallow nested projects without
 * materializing their complete directory listings. This is intentionally
 * limited to direct files and one level of child directories.
 */
async function containsNestedProjectBounded(
  directory: string,
  signal?: AbortSignal,
  maxEntries = 1_000,
  maxDirectories = 100
): Promise<{ found: boolean; truncated: boolean; entriesInspected: number; directoriesInspected: number }> {
  const childDirectories: string[] = [];
  const maxChildDirectories = 100;
  let inspectedEntries = 0;
  let directoriesInspected = 0;
  let truncated = false;

  const inspectDirectory = async (
    target: string,
    inspectEntry: (entry: Dirent) => boolean
  ): Promise<boolean> => {
    let handle;
    try {
      if (directoriesInspected >= maxDirectories) {
        truncated = true;
        return false;
      }
      directoriesInspected += 1;
      handle = await fs.opendir(target);
      while (true) {
        throwIfAborted(signal, "Workspace scan cancelled.");
        const entry = await handle.read();
        if (!entry) return false;
        // Read one sentinel past the budget so an exactly-full directory can
        // still be distinguished from a directory that was actually truncated.
        if (inspectedEntries >= maxEntries) {
          truncated = true;
          return false;
        }
        inspectedEntries += 1;
        if (inspectEntry(entry)) return true;
      }
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      truncated = true;
      return false;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  };

  const foundInRoot = await inspectDirectory(directory, (entry) => {
    if (entry.isSymbolicLink()) return false;
    if (entry.isFile() && isProjectManifestName(entry.name)) return true;
    if (entry.isDirectory()) {
      if (childDirectories.length < maxChildDirectories) {
        childDirectories.push(entry.name);
      } else {
        truncated = true;
      }
    }
    return false;
  });
  if (foundInRoot) return { found: true, truncated: false, entriesInspected: inspectedEntries, directoriesInspected };

  for (const childDirectory of childDirectories) {
    throwIfAborted(signal, "Workspace scan cancelled.");
    const found = await inspectDirectory(path.join(directory, childDirectory), (entry) =>
      !entry.isSymbolicLink() && entry.isFile() && isProjectManifestName(entry.name)
    );
    if (found) return { found: true, truncated: false, entriesInspected: inspectedEntries, directoriesInspected };
    if (truncated) break;
  }

  return { found: false, truncated, entriesInspected: inspectedEntries, directoriesInspected };
}

function isEnvironmentTemplateName(name: string): boolean {
  return /^\.env(?:\.[a-z0-9_-]+)*\.(?:example|sample|template)$/iu.test(name) ||
    /^\.env\.(?:dist|defaults?)$/iu.test(name) ||
    /^env\.example$/iu.test(name) ||
    /^(?:env|example|sample|template)\.env$/iu.test(name);
}
function extractEnvironmentVariableNames(content: string): string[] {
  const names = new Set<string>();
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/u.exec(trimmed);
    if (match?.[1]) names.add(match[1]);
  }
  return [...names].sort();
}

function extractEnvironmentVariableReferences(content: string, extension: string): string[] {
  const names = new Set<string>();
  const collect = (pattern: RegExp): void => {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const name = match[1];
      if (name && name.length <= 128) names.add(name);
    }
  };

  const isJavaScript = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"].includes(extension);
  if (isJavaScript) {
    collect(/\bprocess\s*\.\s*env\s*(?:\?\.|\.)\s*([A-Za-z_][A-Za-z0-9_]*)\b/gu);
    collect(/\bprocess\s*\.\s*env\s*\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/gu);
    collect(/\bimport\s*\.\s*meta\s*\.\s*env\s*(?:\?\.|\.)\s*([A-Za-z_][A-Za-z0-9_]*)\b/gu);
    collect(/\bimport\s*\.\s*meta\s*\.\s*env\s*\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/gu);
  }
  if (extension === ".py") {
    collect(/\bos\s*\.\s*getenv\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
    collect(/\bos\s*\.\s*environ\s*(?:\.\s*get\s*\()?\s*\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
    collect(/\bos\s*\.\s*environ\s*\.\s*get\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
  }
  if (extension === ".go") collect(/\bos\s*\.\s*Getenv\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
  if (extension === ".rs") {
    collect(/\b(?:std\s*::\s*)?env\s*::\s*var\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
    collect(/\b(?:option_)?env!\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
  }
  if (extension === ".rb") collect(/\bENV\s*\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
  if (extension === ".php" || [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".lua"].includes(extension)) {
    collect(/\bgetenv\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
  }
  if (extension === ".java" || extension === ".kt" || extension === ".kts") {
    collect(/\bSystem\s*\.\s*getenv\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
  }
  if (extension === ".cs") {
    collect(/\bEnvironment\s*\.\s*GetEnvironmentVariable\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
  }
  if (extension === ".dart") {
    collect(/\bPlatform\s*\.\s*environment\s*\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
  }
  if (extension === ".swift") {
    collect(/\bProcessInfo\s*\.\s*processInfo\s*\.\s*environment\s*\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
  }
  if (extension === ".pl" || extension === ".pm") collect(/\$ENV\s*\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}/gu);
  if (extension === ".r") collect(/\bSys\s*\.\s*getenv\s*\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gu);
  if ([".sh", ".bash", ".zsh"].includes(extension)) {
    collect(/\$([A-Za-z_][A-Za-z0-9_]*)\b/gu);
    collect(/\$\{\s*([A-Za-z_][A-Za-z0-9_]*)(?:[^}]*)\}/gu);
  }
  if (extension === ".ps1" || extension === ".psm1") {
    collect(/\$env:([A-Za-z_][A-Za-z0-9_]*)\b/giu);
  }
  if ([".yaml", ".yml", ".toml", ".tf"].includes(extension)) {
    collect(/\$\{\s*([A-Za-z_][A-Za-z0-9_]*)(?:[^}]*)\}/gu);
    collect(/\$\{\{\s*(?:secrets|vars|env)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/giu);
  }
  return [...names].sort();
}

function isProjectManifestName(name: string): boolean {
  const lower = name.toLowerCase();
  return PROJECT_MANIFEST_NAMES.has(lower) ||
    matchesCatalogProjectFile(lower) ||
    /\.(?:csproj|fsproj|vbproj|sln|tf|cabal|nimble|opam)$/u.test(lower) ||
    /^dockerfile(?:\..+)?$/u.test(lower);
}

function addLanguage(projects: Map<string, DetectedProject>, root: string, language: Language): void {
  const project = getProject(projects, root);
  if (!project.languages.includes(language)) {
    project.languages.push(language);
  }
}

function getProject(projects: Map<string, DetectedProject>, root: string): DetectedProject {
  const existing = projects.get(root);
  if (existing) {
    return existing;
  }
  const project: DetectedProject = {
    root,
    languages: [],
    manifests: [],
    frameworks: [],
    packageManagers: []
  };
  projects.set(root, project);
  return project;
}

async function inspectManifest(
  filePath: string,
  name: string,
  directory: string,
  projects: Map<string, DetectedProject>,
  warnings: ScanWarning[],
  maxMetadataFileBytes?: number
): Promise<void> {
  const lowerName = name.toLowerCase();
  if (lowerName === "package.json") {
    const project = getProject(projects, directory);
    const manifest: ProjectManifest = {
      kind: "package-json",
      path: filePath,
      confidence: "high"
    };
    project.manifests.push(manifest);
    try {
      const text = await readUtf8FileBounded(filePath, maxMetadataFileBytes);
      manifest.contentFingerprint = fingerprint(text);
      const parsed = JSON.parse(text) as {
        name?: unknown;
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
        packageManager?: unknown;
      };
      if (typeof parsed.name === "string") {
        project.manifests.find((manifest) => manifest.path === filePath)!.name = parsed.name;
      }
      const dependencies = { ...parsed.dependencies, ...parsed.devDependencies };
      for (const dependency of Object.keys(dependencies)) {
        const framework = FRAMEWORK_PACKAGES[dependency];
        if (framework && !project.frameworks.includes(framework)) {
          project.frameworks.push(framework);
        }
      }
      if (typeof parsed.packageManager === "string") {
        const managerName = parsed.packageManager.split("@")[0]?.trim();
        if (managerName) {
          project.packageManagers.push(managerName);
        }
      }
    } catch (error) {
      warnings.push({ path: filePath, message: error instanceof Error ? error.message : "Malformed package.json" });
    }
    return;
  }

  const manifestKinds: Readonly<Record<string, ProjectManifest["kind"]>> = {
    "pyproject.toml": "pyproject",
    "requirements.txt": "requirements",
    "pipfile": "pipfile",
    "cmakelists.txt": "cmake",
    "cmakepresets.json": "cmake-presets",
    "makefile": "makefile",
    "pnpm-workspace.yaml": "pnpm-workspace",
    ".python-version": "python-version",
    "conanfile.txt": "conan",
    "conanfile.py": "conan",
    "cargo.toml": "cargo",
    "cargo.lock": "cargo",
    "go.mod": "go-mod",
    "go.sum": "go-mod",
    "go.work": "go-work",
    "composer.json": "composer",
    "composer.lock": "composer-lock",
    "gemfile": "gemfile",
    "gemfile.lock": "gemfile-lock",
    ".ruby-version": "ruby-version",
    ".php-version": "php-version",
    ".java-version": "java-version",
    ".go-version": "go-version",
    ".dart-version": "dart-version",
    ".swift-version": "swift-version",
    ".deno-version": "deno-version",
    ".tool-versions": "tool-versions",
    "mise.toml": "mise-config",
    ".mise.toml": "mise-config",
    "global.json": "global-json",
    "directory.packages.props": "dotnet-central-packages",
    "pom.xml": "maven",
    "build.gradle": "gradle",
    "build.gradle.kts": "gradle",
    "settings.gradle": "gradle",
    "settings.gradle.kts": "gradle",
    "gradle-wrapper.properties": "gradle",
    "libs.versions.toml": "gradle-version-catalog",
    "pubspec.yaml": "pubspec",
    "pubspec.lock": "pubspec-lock",
    "deno.json": "deno",
    "deno.jsonc": "deno",
    "deno.lock": "deno-lock",
    "vcpkg.json": "vcpkg",
    "vcpkg-configuration.json": "vcpkg-config",
    "vcpkg-lock.json": "vcpkg-lock",
    "rust-toolchain": "rust-toolchain",
    "rust-toolchain.toml": "rust-toolchain",
    ".nvmrc": "node-version",
    ".node-version": "node-version",
    "cmakeuserpresets.json": "cmake-user-presets",
    "dockerfile": "dockerfile",
    "compose.yaml": "compose",
    "compose.yml": "compose",
    "docker-compose.yml": "compose",
    "containerfile": "containerfile",
    "local.properties": "local-properties",
    "terraform.tf": "terraform",
    "buf.yaml": "protobuf",
    "buf.gen.yaml": "protobuf",
    "build.sbt": "sbt",
    "mix.exs": "mix",
    "stack.yaml": "stack",
    "module.bazel": "bazel",
    "workspace": "bazel",
    "workspace.bazel": "bazel",
    ".bazelversion": "bazel-version",
    "package.swift": "swift-package",
    "package.resolved": "swift-package",
    "build.zig": "zig-build",
    "build.zig.zon": "zig-build",
    "dune-project": "ocaml-dune",
    "deps.edn": "clojure-deps",
    "project.clj": "leiningen",
    "rebar.config": "erlang-rebar",
    "rebar.lock": "erlang-rebar",
    "project.toml": "julia-project",
    "manifest.toml": "julia-manifest"
  };
  const dynamicKind: ProjectManifest["kind"] | undefined =
    lowerName.endsWith(".csproj") || lowerName.endsWith(".fsproj") || lowerName.endsWith(".vbproj")
      ? "dotnet-project"
      : lowerName.endsWith(".sln")
        ? "dotnet-solution"
        : lowerName.endsWith(".tf")
          ? "terraform"
          : lowerName.endsWith(".cabal")
            ? "stack"
            : lowerName.endsWith(".nimble")
              ? "nimble"
              : lowerName.endsWith(".opam")
                ? "ocaml-opam"
                : /^dockerfile(?:\..+)?$/u.test(lowerName)
                  ? "dockerfile"
                  : undefined;
  const kind = manifestKinds[lowerName] ?? dynamicKind;
  if (kind) {
    const manifest: ProjectManifest = {
      kind,
      path: filePath,
      confidence: "high"
    };
    const contentFingerprint = await readManifestFingerprint(filePath, warnings, maxMetadataFileBytes);
    if (contentFingerprint) {
      manifest.contentFingerprint = contentFingerprint;
    }
    const parentDirectory = path.dirname(directory);
    const owningDirectory = kind === "gradle-version-catalog" &&
      path.basename(directory).toLowerCase() === "gradle" &&
      projects.get(parentDirectory)?.manifests.some((item) => item.kind === "gradle")
      ? parentDirectory
      : directory;
    const project = getProject(projects, owningDirectory);
    project.manifests.push(manifest);
    const managerByManifest: Readonly<Record<string, string>> = {
      "cargo.toml": "cargo",
      "cargo.lock": "cargo",
      "go.mod": "go",
      "go.sum": "go",
      "go.work": "go",
      "composer.json": "composer",
      "composer.lock": "composer",
      "directory.packages.props": "nuget",
      "gemfile": "bundler",
      "gemfile.lock": "bundler",
      "pom.xml": "maven",
      "build.gradle": "gradle",
      "build.gradle.kts": "gradle",
      "libs.versions.toml": "gradle",
      "pubspec.yaml": "pub",
      "pubspec.lock": "pub",
      "deno.json": "deno",
      "deno.jsonc": "deno",
      "package.swift": "swift",
      "package.resolved": "swift",
      "build.sbt": "sbt",
      "mix.exs": "mix",
      "stack.yaml": "stack",
      "module.bazel": "bazel",
      "workspace": "bazel",
      "workspace.bazel": "bazel",
      ".bazelversion": "bazel",
      "vcpkg.json": "vcpkg",
      "vcpkg-lock.json": "vcpkg",
      "deps.edn": "clojure",
      "project.clj": "leiningen",
      "rebar.config": "rebar3",
      "rebar.lock": "rebar3",
      "project.toml": "julia",
      "manifest.toml": "julia"
    };
    const manager = managerByManifest[lowerName];
    if (manager) project.packageManagers.push(manager);
    else if (lowerName.endsWith(".cabal")) project.packageManagers.push("stack");
    else if (lowerName.endsWith(".nimble")) project.packageManagers.push("nimble");
    else if (lowerName.endsWith(".opam")) project.packageManagers.push("opam");
    return;
  }

  const lockfileKinds: Readonly<Record<string, { kind: ProjectManifest["kind"]; manager: string }>> = {
    "package-lock.json": { kind: "npm-lock", manager: "npm" },
    "pnpm-lock.yaml": { kind: "pnpm-lock", manager: "pnpm" },
    "yarn.lock": { kind: "yarn-lock", manager: "yarn" },
    "bun.lock": { kind: "bun-lock", manager: "bun" },
    "bun.lockb": { kind: "bun-lock", manager: "bun" },
    "uv.lock": { kind: "uv-lock", manager: "uv" },
    "poetry.lock": { kind: "poetry-lock", manager: "poetry" },
    "conan.lock": { kind: "conan-lock", manager: "conan" },
    "packages.lock.json": { kind: "nuget-lock", manager: "nuget" },
    "gradle.lockfile": { kind: "gradle-lock", manager: "gradle" },
    "module.bazel.lock": { kind: "bazel-lock", manager: "bazel" }
  };
  const lockfile = lockfileKinds[lowerName];
  if (lockfile) {
    const project = getProject(projects, directory);
    const manifest: ProjectManifest = {
      kind: lockfile.kind,
      path: filePath,
      confidence: "high"
    };
    const contentFingerprint = await readManifestFingerprint(filePath, warnings, maxMetadataFileBytes);
    if (contentFingerprint) {
      manifest.contentFingerprint = contentFingerprint;
    }
    project.manifests.push(manifest);
    project.packageManagers.push(lockfile.manager);
  }
}

async function readManifestFingerprint(
  filePath: string,
  warnings: ScanWarning[],
  maxMetadataFileBytes?: number
): Promise<string | undefined> {
    try {
      return fingerprint(await readUtf8FileBounded(filePath, maxMetadataFileBytes));
    } catch (error) {
      warnings.push({
        path: filePath,
        message: error instanceof Error ? error.message : "Unable to read manifest"
      });
      return undefined;
    }
}

function fingerprint(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

function createWorkspaceStateFingerprint(
    projects: readonly DetectedProject[],
    languages: readonly Language[],
    warnings: readonly ScanWarning[],
    environmentVariableNames: readonly string[] = [],
    environmentMarkers: readonly string[] = [],
    environmentVariableReferences: readonly { name: string; location: string }[] = [],
    environmentTemplatePaths: readonly string[] = []
  ): string {
    const state = {
      projects: projects.map((project) => ({
        root: project.root,
        languages: project.languages,
        manifests: project.manifests.map((manifest) => ({
          kind: manifest.kind,
          path: manifest.path,
          name: manifest.name,
          contentFingerprint: manifest.contentFingerprint
        })),
        frameworks: project.frameworks,
        packageManagers: project.packageManagers
      })),
      languages,
      warnings,
      environmentVariableNames,
      environmentMarkers,
      environmentVariableReferences,
      environmentTemplatePaths
    };
    return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

function mergeNestedProjects(projects: Map<string, DetectedProject>): DetectedProject[] {
  const centralPackageProjects = [...projects.values()]
    .filter((project) => project.manifests.some((manifest) => manifest.kind === "dotnet-central-packages"))
    .map((project) => ({
      root: project.root,
      manifests: project.manifests.filter((manifest) => manifest.kind === "dotnet-central-packages")
    }));
  const manifestRoots = [...projects.values()]
    .filter((project) => project.manifests.some((manifest) => manifest.kind !== "dotnet-central-packages"))
    .map((project) => project.root);
  const merged = new Map<string, DetectedProject>();

  for (const project of projects.values()) {
    const targetRoot = findNearestManifestRoot(project.root, manifestRoots) ?? project.root;
    const target = getProject(merged, targetRoot);
    target.languages.push(...project.languages);
    target.manifests.push(...project.manifests);
    target.frameworks.push(...project.frameworks);
    target.packageManagers.push(...project.packageManagers);
  }

  for (const project of merged.values()) {
    if (!project.manifests.some((manifest) => manifest.kind === "dotnet-project")) continue;
    const centralRoot = findNearestManifestRoot(
      project.root,
      centralPackageProjects.map((item) => item.root)
    );
    if (!centralRoot || centralRoot === project.root) continue;
    const central = centralPackageProjects.find((item) => item.root === centralRoot);
    if (central) project.manifests.push(...central.manifests);
  }

  return [...merged.values()]
    .filter((project) => !(
      project.languages.length === 0 &&
      project.manifests.length > 0 &&
      project.manifests.every((manifest) => manifest.kind === "dotnet-central-packages")
    ))
    .map((project) => {
      const confirmedLanguages = [...new Set(project.languages)].sort();
      const manifests = project.manifests
        .filter((manifest, index, all) => all.findIndex((candidate) => candidate.path === manifest.path) === index)
        .sort((a, b) => a.path.localeCompare(b.path));
      const inferredLanguages = inferLanguagesFromManifests(manifests, confirmedLanguages);
      return {
        ...project,
        languages: confirmedLanguages,
        inferredLanguages,
        manifests,
        frameworks: [...new Set(project.frameworks)].sort(),
        packageManagers: [...new Set(project.packageManagers)].sort()
      };
    });
}

function inferLanguagesFromManifests(
  manifests: readonly ProjectManifest[],
  confirmedLanguages: readonly Language[]
): Language[] {
  const confirmed = new Set(confirmedLanguages);
  const inferred = new Set<Language>();
  const hasNodeManifest = manifests.some((manifest) =>
    manifest.kind === "package-json" ||
    manifest.kind === "npm-lock" ||
    manifest.kind === "pnpm-lock" ||
    manifest.kind === "yarn-lock" ||
    manifest.kind === "bun-lock" ||
    manifest.kind === "pnpm-workspace" ||
    manifest.kind === "node-version" ||
    manifest.kind === "deno" ||
    manifest.kind === "deno-version"
  );
  if (hasNodeManifest && !confirmed.has("javascript") && !confirmed.has("typescript")) {
    inferred.add("javascript");
  }
  const hasPythonManifest = manifests.some((manifest) =>
    manifest.kind === "pyproject" ||
    manifest.kind === "requirements" ||
    manifest.kind === "pipfile" ||
    manifest.kind === "python-version" ||
    manifest.kind === "uv-lock" ||
    manifest.kind === "poetry-lock"
  );
  if (hasPythonManifest && !confirmed.has("python")) {
    inferred.add("python");
  }
  const manifestLanguageRules: ReadonlyArray<{
    kinds: readonly ProjectManifest["kind"][];
    language: Language;
  }> = [
    { kinds: ["maven", "gradle", "java-version"], language: "java" },
    { kinds: ["cargo", "rust-toolchain"], language: "rust" },
    { kinds: ["go-mod", "go-work", "go-version"], language: "go" },
    { kinds: ["dotnet-project", "dotnet-solution", "global-json"], language: "csharp" },
    { kinds: ["composer", "composer-lock"], language: "php" },
    { kinds: ["gemfile", "gemfile-lock", "ruby-version"], language: "ruby" },
    { kinds: ["pubspec", "pubspec-lock", "dart-version"], language: "dart" },
    { kinds: ["swift-package", "swift-version"], language: "swift" },
    { kinds: ["sbt"], language: "scala" },
    { kinds: ["mix"], language: "elixir" },
    { kinds: ["stack"], language: "haskell" },
    { kinds: ["vcpkg"], language: "cpp" }
  ];
  for (const rule of manifestLanguageRules) {
    if (manifests.some((manifest) => rule.kinds.includes(manifest.kind)) &&
        !confirmed.has(rule.language)) {
      inferred.add(rule.language);
    }
  }
  return [...inferred].sort();
}

function findNearestManifestRoot(directory: string, manifestRoots: readonly string[]): string | undefined {
  let candidate = directory;
  while (true) {
    if (manifestRoots.includes(candidate)) {
      return candidate;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      return undefined;
    }
    candidate = parent;
  }
}
