import path from "node:path";
import { findCatalogEntry } from "../environment-library/catalog.js";
import type { EnvironmentInventoryReport } from "../environment-library/types.js";
import { readUtf8FileBounded } from "../readUtf8FileBounded.js";
import { throwIfAborted } from "../performance.js";
import type { ScanReport } from "../scanner/types.js";
import type {
  ExtractedEnvironmentRequirement,
  RequirementProvenance
} from "./types.js";

export interface RequirementExtractionOptions {
  /** Optional custom file reader (for tests or VS Code workspace.fs). Defaults to bounded fs read. */
  readFile?: (filePath: string) => Promise<string | undefined>;
  signal?: AbortSignal;
}

const RUNTIME_MANIFEST_KINDS: Readonly<Record<string, readonly string[]>> = {
  "runtime.node": ["node-version", "package-json", "tool-versions", "mise-config"],
  "runtime.python": ["python-version", "pyproject", "tool-versions", "mise-config"],
  "runtime.rust": ["rust-toolchain", "cargo", "tool-versions", "mise-config"],
  "runtime.go": ["go-mod", "go-work", "go-version", "tool-versions", "mise-config"],
  "runtime.erlang": ["tool-versions", "mise-config", "erlang-rebar", "mix"],
  "runtime.elixir": ["tool-versions", "mise-config", "mix"],
  "runtime.dotnet": ["global-json", "dotnet-project", "mise-config"],
  "runtime.java": [
    "maven", "gradle", "java-version", "tool-versions", "mise-config",
    "sbt", "clojure-deps", "leiningen"
  ],
  "runtime.ruby": ["ruby-version", "gemfile", "tool-versions", "mise-config"],
  "runtime.php": ["php-version", "composer", "mise-config"],
  "runtime.dart": ["dart-version", "pubspec", "tool-versions", "mise-config"],
  "runtime.swift": ["swift-version", "swift-package", "tool-versions", "mise-config"],
  "runtime.deno": ["deno-version", "tool-versions", "mise-config"],
  "runtime.bun": ["tool-versions", "mise-config"],
  "build.bazel": ["bazel-version"]
};

const BUILD_TOOL_MANIFESTS: Readonly<Record<string, string>> = {
  cmake: "build.cmake",
  "cmake-presets": "build.cmake",
  makefile: "build.make",
  "zig-build": "build.zig",
  "ocaml-dune": "build.dune",
  mix: "build.mix",
  bazel: "build.bazel",
  "bazel-version": "build.bazel"
};

const PACKAGE_MANAGER_MANIFEST_ENTRIES: Readonly<Record<string, string>> = {
  nimble: "package-manager.nimble",
  "ocaml-opam": "package-manager.opam",
  "clojure-deps": "package-manager.clojure-cli",
  leiningen: "package-manager.leiningen",
  "erlang-rebar": "package-manager.rebar3",
  "julia-project": "package-manager.julia",
  "julia-manifest": "package-manager.julia"
};

const MANIFEST_REQUIREMENT_PREREQUISITES: Readonly<Record<string, readonly string[]>> = {
  "build.zig": ["language.zig"],
  "build.dune": ["language.ocaml"],
  "build.mix": ["runtime.elixir", "runtime.erlang"],
  "package-manager.nimble": ["language.nim"],
  "package-manager.opam": ["language.ocaml"],
  "package-manager.clojure-cli": ["runtime.java"],
  "package-manager.leiningen": ["runtime.java"],
  "package-manager.rebar3": ["runtime.erlang"],
  "package-manager.julia": ["language.julia"]
};


const LANGUAGE_RUNTIME_REQUIREMENTS: Readonly<Record<string, readonly string[]>> = {
  javascript: ["runtime.node"],
  typescript: ["runtime.node"],
  python: ["runtime.python"],
  java: ["runtime.java"],
  rust: ["runtime.rust"],
  go: ["runtime.go"],
  csharp: ["runtime.dotnet"],
  fsharp: ["runtime.dotnet"],
  php: ["runtime.php"],
  ruby: ["runtime.ruby"],
  dart: ["runtime.dart"],
  swift: ["runtime.swift"],
  scala: ["runtime.java"],
  kotlin: ["runtime.java"],
  clojure: ["runtime.java"],
  elixir: ["runtime.elixir", "runtime.erlang"],
  erlang: ["runtime.erlang"]
};

const LANGUAGE_TOOL_REQUIREMENTS: Readonly<Record<string, string>> = {
  zig: "language.zig",
  nim: "language.nim",
  ocaml: "language.ocaml",
  clojure: "language.clojure",
  julia: "language.julia",
  scala: "language.scala",
  elixir: "language.elixir",
  haskell: "language.haskell"
};

const MAX_MANIFEST_READS = 500;
const MAX_MANIFEST_FILE_BYTES = 256 * 1024;
const MAX_REQUIREMENTS = 200;

/**
 * Extract typed, provenance-preserving environment requirements from a workspace scan
 * and optional environment inventory. Never executes project code or modifies files.
 */
export async function extractEnvironmentRequirements(
  scanReport: ScanReport,
  inventory?: EnvironmentInventoryReport,
  options: RequirementExtractionOptions = {}
): Promise<ExtractedEnvironmentRequirement[]> {
  const readFile = options.readFile ?? defaultSafeReadFile;
  const signal = options.signal;
  const cancellationMessage = "Environment requirement extraction cancelled.";
  throwIfAborted(signal, cancellationMessage);
  const byEntryId = new Map<string, ExtractedEnvironmentRequirement>();
  let manifestReads = 0;
  const boundedReadFile = async (filePath: string): Promise<string | undefined> => {
    throwIfAborted(signal, cancellationMessage);
    if (manifestReads >= MAX_MANIFEST_READS) {
      return undefined;
    }
    manifestReads += 1;
    const content = await readFile(filePath);
    // Custom readers (including VS Code's workspace.fs adapter) may not be
    // natively cancellable; apply the same size ceiling before parsing their result.
    throwIfAborted(signal, cancellationMessage);
    return content && Buffer.byteLength(content, "utf8") <= MAX_MANIFEST_FILE_BYTES
      ? content
      : undefined;
  };

  const add = (
    entryId: string,
    provenance: RequirementProvenance,
    extras: {
      optional?: boolean;
      versionConstraint?: string;
      dependsOn?: readonly string[];
      alternatives?: readonly string[];
    } = {}
  ): void => {
    const entry = findCatalogEntry(entryId);
    if (!entry) return;
    const existing = byEntryId.get(entryId);
    if (!existing && byEntryId.size >= MAX_REQUIREMENTS) {
      return;
    }
    const versionConstraint = extras.versionConstraint?.trim() || undefined;
    if (!existing) {
      byEntryId.set(entryId, {
        entryId,
        displayName: entry.name,
        category: entry.category,
        optional: extras.optional ?? false,
        ...(versionConstraint ? { versionConstraint } : {}),
        ...(extras.dependsOn ? { dependsOn: [...new Set(extras.dependsOn)] } : {}),
        ...(extras.alternatives ? { alternatives: [...new Set(extras.alternatives)] } : {}),
        provenance: [provenance],
        ...(entry.evidenceCaveat ? { evidenceCaveat: entry.evidenceCaveat } : {})
      });
      return;
    }
    const duplicateProv = existing.provenance.some((item) =>
      item.source === provenance.source &&
      item.location === provenance.location &&
      item.versionConstraint === provenance.versionConstraint &&
      item.detail === provenance.detail
    );
    if (!duplicateProv) {
      existing.provenance.push(provenance);
    }
    // Required wins over optional when any source demands the requirement.
    if (!extras.optional) {
      existing.optional = false;
    }
    if (versionConstraint && !existing.versionConstraint) {
      existing.versionConstraint = versionConstraint;
    }
    if (extras.dependsOn) {
      existing.dependsOn = [...new Set([...(existing.dependsOn ?? []), ...extras.dependsOn])];
    }
    if (extras.alternatives) {
      existing.alternatives = [...new Set([...(existing.alternatives ?? []), ...extras.alternatives])];
    }
  };

  const addManifestRequirement = (
    projectRoot: string,
    entryId: string,
    manifest: ScanReport["projects"][number]["manifests"][number],
    detail: string,
    source: "manifest" | "version-file" = "manifest",
    versionConstraint?: string
  ): void => {
    const prerequisites = MANIFEST_REQUIREMENT_PREREQUISITES[entryId] ?? [];
    add(entryId, {
      source,
      location: manifest.path,
      projectRoot,
      manifestKind: manifest.kind,
      ...(versionConstraint ? { versionConstraint } : {}),
      detail
    }, {
      ...(prerequisites.length > 0 ? { dependsOn: prerequisites } : {}),
      ...(versionConstraint ? { versionConstraint } : {})
    });
    for (const prerequisiteId of prerequisites) {
      const prerequisite = findCatalogEntry(prerequisiteId);
      if (!prerequisite) continue;
      add(prerequisiteId, {
        source: "manifest",
        location: manifest.path,
        projectRoot,
        manifestKind: manifest.kind,
        detail: `${path.basename(manifest.path)} requires the ${prerequisite.name} toolchain/runtime.`
      });
    }
  };

  for (const project of scanReport.projects) {
    throwIfAborted(signal, cancellationMessage);
    const allLanguages = new Set([...project.languages, ...(project.inferredLanguages ?? [])]);

    // Runtimes with version extraction
    for (const [entryId, manifestKinds] of Object.entries(RUNTIME_MANIFEST_KINDS)) {
      const matchedManifests = project.manifests.filter((m) => manifestKinds.includes(m.kind));
      for (const manifest of matchedManifests) {
        throwIfAborted(signal, cancellationMessage);
        const version = await extractVersionFromManifest(project.root, manifest.path, manifest.kind, entryId, boundedReadFile);
        const source = manifest.kind.endsWith("-version") || manifest.kind === "tool-versions" || manifest.kind === "mise-config" ? "version-file" : "manifest";
        add(
          entryId,
          {
            source,
            location: manifest.path,
            projectRoot: project.root,
            manifestKind: manifest.kind,
            ...(version ? { versionConstraint: version } : {}),
            detail: version
              ? `Declared ${version} in ${path.basename(manifest.path)}.`
              : `Required by ${path.basename(manifest.path)}.`
          },
          {
            ...(version ? { versionConstraint: version } : {}),
            ...(entryId === "runtime.elixir" ? { dependsOn: ["runtime.erlang"] } : {})
          }
        );
      }
    }

    // Build systems from manifests
    for (const manifest of project.manifests) {
      throwIfAborted(signal, cancellationMessage);
      const buildEntryId = BUILD_TOOL_MANIFESTS[manifest.kind];
      if (buildEntryId) {
        const buildVersion = manifest.kind === "bazel-version"
          ? (await readContainedFile(project.root, manifest.path, boundedReadFile))
            ?.split(/\r?\n/u)[0]?.trim() || undefined
          : undefined;
        addManifestRequirement(
          project.root,
          buildEntryId,
          manifest,
          buildVersion
            ? `Bazel ${buildVersion} is pinned in ${path.basename(manifest.path)}.`
            : `Detected ${path.basename(manifest.path)}.`,
          buildVersion ? "version-file" : "manifest",
          buildVersion
        );
      }
      if (manifest.kind === "cmake-presets") {
        const content = await readContainedFile(project.root, manifest.path, boundedReadFile);
        if (content && /"generator"\s*:\s*"Ninja/iu.test(content)) {
          add("build.ninja", {
            source: "manifest",
            location: manifest.path,
            projectRoot: project.root,
            manifestKind: manifest.kind,
            detail: `CMake preset selects the Ninja generator in ${path.basename(manifest.path)}.`
          });
        }
      }
      if (manifest.kind === "conan") {
        add("package-manager.conan", {
          source: "manifest",
          location: manifest.path,
          projectRoot: project.root,
          manifestKind: manifest.kind,
          detail: `Conan manifest detected at ${path.basename(manifest.path)}.`
        });
      }
      if (manifest.kind === "vcpkg" || manifest.kind === "vcpkg-config") {
        add("package-manager.vcpkg", {
          source: "manifest",
          location: manifest.path,
          projectRoot: project.root,
          manifestKind: manifest.kind,
          detail: `vcpkg manifest detected at ${path.basename(manifest.path)}.`
        });
      }
    }

    // Package managers/build frontends detected from explicit project manifests.
    // These requirements are inventory/probe inputs; unsupported installers remain manual.
    for (const manifest of project.manifests) {
      throwIfAborted(signal, cancellationMessage);
      const packageManagerEntryId = PACKAGE_MANAGER_MANIFEST_ENTRIES[manifest.kind];
      if (packageManagerEntryId) {
        addManifestRequirement(
          project.root,
          packageManagerEntryId,
          manifest,
          `Detected ${path.basename(manifest.path)} for the project toolchain.`
        );
      }
    }

    // Confirmed source languages imply a runtime requirement even when a version
    // manifest is absent. Manifest-derived constraints above merge into the same entry.
    for (const language of allLanguages) {
      const runtimeEntryIds = LANGUAGE_RUNTIME_REQUIREMENTS[language] ?? [];
      const confirmed = project.languages.includes(language);
      for (const runtimeEntryId of runtimeEntryIds) {
        add(runtimeEntryId, {
          source: "language",
          location: project.root,
          projectRoot: project.root,
          detail: confirmed
            ? `Detected ${language} source files; verify the required runtime or SDK.`
            : `Inferred ${language} from project metadata; verify whether its runtime or SDK is required.`
        }, {
          optional: !confirmed,
          ...(runtimeEntryId === "runtime.elixir" ? { dependsOn: ["runtime.erlang"] } : {})
        });
      }
    }

    // Languages with registered read-only probes but no existing runtime mapping.
    for (const language of allLanguages) {
      const languageEntryId = LANGUAGE_TOOL_REQUIREMENTS[language];
      if (!languageEntryId) continue;
      const confirmed = project.languages.includes(language);
      add(languageEntryId, {
        source: "language",
        location: project.root,
        projectRoot: project.root,
        detail: confirmed
          ? `Detected ${language} source files; verify the required compiler/runtime.`
          : `Inferred ${language} from project metadata; verify whether its compiler/runtime is required.`
      }, { optional: !confirmed });
    }

    // Native C/C++ compiler requirement (explicit alternatives, never silently guessed)
    if (allLanguages.has("c") || allLanguages.has("cpp") ||
        project.manifests.some((m) => m.kind === "cmake")) {
      const hasCMake = project.manifests.some((m) => m.kind === "cmake");
      const cmakeManifest = project.manifests.find((m) => m.kind === "cmake");
      const isCppProject = allLanguages.has("cpp");
      const compilerEntryId = isCppProject ? "compiler.gxx" : "compiler.gcc";
      const compilerAlternatives = findCatalogEntry(compilerEntryId)?.providerAlternatives ?? [compilerEntryId];
      add(
        compilerEntryId,
        {
          source: cmakeManifest ? "manifest" : "environment-inventory",
          location: cmakeManifest?.path ?? project.root,
          projectRoot: project.root,
          ...(cmakeManifest ? { manifestKind: cmakeManifest.kind } : {}),
          detail: isCppProject
            ? hasCMake
              ? "C++ CMake project requires a C++ compiler (G++, Clang++, or MSVC)."
              : "C++ source files require a C++-capable compiler (G++, Clang++, or MSVC)."
            : hasCMake
              ? "C CMake project requires a C compiler (GCC, Clang, or MSVC)."
              : "C source files require a compatible C compiler (GCC, Clang, or MSVC)."
        },
        { alternatives: compilerAlternatives }
      );
    }

    // Optional native/package manager links from package.json / Python
    if (project.packageManagers.includes("pnpm")) {
      add("package-manager.pnpm", {
        source: "manifest",
        location: project.root,
        projectRoot: project.root,
        detail: "Project uses pnpm."
      }, { dependsOn: ["runtime.node"] });
    } else if (project.packageManagers.includes("yarn")) {
      add("package-manager.yarn", {
        source: "manifest",
        location: project.root,
        projectRoot: project.root,
        detail: "Project uses Yarn."
      }, { dependsOn: ["runtime.node"] });
    } else if (project.packageManagers.includes("bun")) {
      add("package-manager.bun", {
        source: "manifest",
        location: project.root,
        projectRoot: project.root,
        detail: "Project uses Bun."
      });
    }
  }

  // Pull in inventory-matched native libraries & SDKs explicitly marked with caveats
  if (inventory) {
    for (const match of inventory.matches) {
      throwIfAborted(signal, cancellationMessage);
      if (match.category === "library" || match.category === "sdk") {
        const projectObs = match.observations.filter((o) => o.source !== "executable" && o.source !== "environment-variable");
        if (projectObs.length === 0) continue;
        const first = projectObs[0]!;
        add(match.entryId, {
          source: "environment-inventory",
          location: first.location ?? inventory.workspaceRoot,
          detail: `Referenced by ${first.source} "${first.name}".`
        }, { optional: false });
      }
    }
  }

  throwIfAborted(signal, cancellationMessage);
  return [...byEntryId.values()].sort((a, b) => a.entryId.localeCompare(b.entryId));
}

export async function detectRuntimeVersionConstraint(
  scanReport: ScanReport,
  entryId: string,
  options: RequirementExtractionOptions = {}
): Promise<string | undefined> {
  const manifestKinds = RUNTIME_MANIFEST_KINDS[entryId];
  if (!manifestKinds) return undefined;
  const readFile = options.readFile ?? defaultSafeReadFile;
  const signal = options.signal;
  const cancellationMessage = "Environment requirement extraction cancelled.";
  throwIfAborted(signal, cancellationMessage);
  let manifestReads = 0;
  const cancellableReadFile = async (filePath: string): Promise<string | undefined> => {
    throwIfAborted(signal, cancellationMessage);
    if (manifestReads >= MAX_MANIFEST_READS) {
      return undefined;
    }
    manifestReads += 1;
    const content = await readFile(filePath);
    // Keep custom filesystem adapters under the same byte ceiling as the default reader.
    throwIfAborted(signal, cancellationMessage);
    return content && Buffer.byteLength(content, "utf8") <= MAX_MANIFEST_FILE_BYTES ? content : undefined;
  };
  for (const project of scanReport.projects) {
    throwIfAborted(signal, cancellationMessage);
    for (const manifest of project.manifests) {
      throwIfAborted(signal, cancellationMessage);
      if (!manifestKinds.includes(manifest.kind)) continue;
      const version = await extractVersionFromManifest(project.root, manifest.path, manifest.kind, entryId, cancellableReadFile);
      if (version) return version;
    }
  }
  return undefined;
}

async function readContainedFile(
  projectRoot: string,
  manifestPath: string,
  readFile: (filePath: string) => Promise<string | undefined>
): Promise<string | undefined> {
  const target = path.resolve(projectRoot, manifestPath);
  const relative = path.relative(path.resolve(projectRoot), target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return undefined;
  }
  return readFile(target);
}

async function extractVersionFromManifest(
  projectRoot: string,
  manifestPath: string,
  manifestKind: string,
  entryId: string,
  readFile: (filePath: string) => Promise<string | undefined>
): Promise<string | undefined> {
  const content = await readContainedFile(projectRoot, manifestPath, readFile);
  if (!content) return undefined;

  if (
    manifestKind === "node-version" ||
    manifestKind === "python-version" ||
    manifestKind === "ruby-version" ||
    manifestKind === "php-version" ||
    manifestKind === "bazel-version" ||
    manifestKind === "java-version" ||
    manifestKind === "go-version" ||
    manifestKind === "dart-version" ||
    manifestKind === "swift-version" ||
    manifestKind === "deno-version"
  ) {
    return content.split(/\r?\n/u)[0]?.trim() || undefined;
  }
  if (manifestKind === "tool-versions") {
    const toolNames: Readonly<Record<string, readonly string[]>> = {
      "runtime.node": ["nodejs", "node"],
      "runtime.python": ["python"],
      "runtime.rust": ["rust"],
      "runtime.go": ["golang", "go"],
      "runtime.java": ["java"],
      "runtime.ruby": ["ruby"],
      "runtime.php": ["php"],
      "runtime.dart": ["dart"],
      "runtime.swift": ["swift"],
      "runtime.deno": ["deno"],
      "runtime.erlang": ["erlang"],
      "runtime.elixir": ["elixir"]
    };
    const acceptedNames = new Set(toolNames[entryId] ?? []);
    for (const line of content.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const [name, version] = trimmed.split(/\s+/u);
      if (name && version && acceptedNames.has(name.toLowerCase())) {
        return version.trim();
      }
    }
    return undefined;
  }
  if (manifestKind === "mise-config") {
    const acceptedTools: Readonly<Record<string, readonly string[]>> = {
      "runtime.node": ["node", "nodejs"], "runtime.python": ["python"],
      "runtime.rust": ["rust"], "runtime.go": ["go", "golang"], "runtime.dotnet": ["dotnet"],
      "runtime.java": ["java"], "runtime.ruby": ["ruby"], "runtime.php": ["php"],
      "runtime.dart": ["dart"], "runtime.swift": ["swift"], "runtime.deno": ["deno"], "runtime.bun": ["bun"],
      "runtime.erlang": ["erlang"],
      "runtime.elixir": ["elixir"]
    };
    const accepted = new Set(acceptedTools[entryId] ?? []);
    let inTools = false;
    for (const line of content.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const section = /^\[([^\]]+)\]$/u.exec(trimmed);
      if (section) { inTools = section[1]?.trim() === "tools"; continue; }
      if (!inTools) continue;
      const assignment = /^([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*(?:#.*)?$/u.exec(trimmed);
      if (!assignment || !accepted.has(assignment[1]!.toLowerCase())) continue;
      const raw = assignment[2]!.trim();
      const direct = /^["']([^"']+)["']$/u.exec(raw)?.[1];
      const inline = /^\{\s*version\s*=\s*["']([^"']+)["'][^}]*\}$/u.exec(raw)?.[1];
      const version = (direct ?? inline)?.trim();
      if (version && /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/u.test(version)) return version;
    }
    return undefined;
  }
  if (manifestKind === "package-json") {
    try {
      const parsed: unknown = JSON.parse(content);
      if (typeof parsed === "object" && parsed !== null &&
          "engines" in parsed && typeof parsed.engines === "object" &&
          parsed.engines !== null && "node" in parsed.engines &&
          typeof parsed.engines.node === "string" && parsed.engines.node.trim()) {
        return parsed.engines.node.trim();
      }
    } catch {
      return undefined;
    }
  }
  if (manifestKind === "pyproject") {
    const match = /requires-python\s*=\s*["']([^"']+)["']/u.exec(content);
    return match?.[1] ? normalizePythonVersionConstraint(match[1]) : undefined;
  }
  if (manifestKind === "rust-toolchain") {
    const match = /channel\s*=\s*["']([^"']+)["']/u.exec(content);
    if (match?.[1]?.trim()) return match[1].trim();
    const plain = content.trim();
    if (plain && !plain.startsWith("[")) {
      return plain.split(/\r?\n/u)[0]?.trim() || undefined;
    }
  }
  if (manifestKind === "go-mod" || manifestKind === "go-work") {
    const match = /^\s*go\s+([0-9]+(?:\.[0-9]+){0,2})/mu.exec(content);
    if (!match?.[1]) return undefined;
    const parts = match[1].split(".");
    const minimum = parts.length === 2 ? `${match[1]}.0` : match[1];
    return `>=${minimum}`;
  }
  if (manifestKind === "pubspec") {
    const environmentBlock = /^environment:\s*\r?\n((?:[ \t]+.*\r?\n?)*)/mu.exec(content)?.[1] ?? "";
    const sdk = /^\s+sdk:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/mu.exec(environmentBlock);
    return sdk?.[1]?.trim() || undefined;
  }
  if (manifestKind === "swift-package") {
    const toolsVersion = /^\s*\/\/\s*swift-tools-version:\s*([0-9]+(?:\.[0-9]+){1,2}(?:-[0-9A-Za-z.-]+)?)\s*$/mu.exec(content)?.[1];
    return toolsVersion ? `>=${toolsVersion}` : undefined;
  }
  if (manifestKind === "composer") {
    try {
      const parsed: unknown = JSON.parse(content);
      if (typeof parsed !== "object" || parsed === null) return undefined;
      const root = parsed as Record<string, unknown>;
      const require = typeof root.require === "object" && root.require !== null
        ? root.require as Record<string, unknown>
        : {};
      const config = typeof root.config === "object" && root.config !== null
        ? root.config as Record<string, unknown>
        : {};
      const platform = typeof config.platform === "object" && config.platform !== null
        ? config.platform as Record<string, unknown>
        : {};
      const required = typeof require.php === "string" ? require.php.trim() : "";
      const platformVersion = typeof platform.php === "string" ? platform.php.trim() : "";
      return required || platformVersion || undefined;
    } catch {
      return undefined;
    }
  }
  if (manifestKind === "gemfile") {
    const match = /^\s*ruby\s+["']([^"']+)["']/mu.exec(content);
    return match?.[1] ? normalizeRubyVersionConstraint(match[1]) : undefined;
  }
  if (manifestKind === "global-json") {
    try {
      const parsed: unknown = JSON.parse(content);
      if (typeof parsed === "object" && parsed !== null &&
          "sdk" in parsed && typeof parsed.sdk === "object" &&
          parsed.sdk !== null && "version" in parsed.sdk &&
          typeof parsed.sdk.version === "string" && parsed.sdk.version.trim()) {
        return parsed.sdk.version.trim();
      }
    } catch {
      return undefined;
    }
  }
  if (manifestKind === "maven" || manifestKind === "gradle") {
    const match = /(?:JavaLanguageVersion\.of|<maven\.compiler\.(?:release|source|target)>)[(>\s]*["']?([0-9.]+)/u.exec(content);
    return match?.[1] || undefined;
  }
  return undefined;
}


/** Convert common PEP 440 specifier lists into semver-compatible ranges. */
function normalizePythonVersionConstraint(value: string): string {
  const constraints = value.split(",").map((item) => item.trim()).filter(Boolean);
  const normalized: string[] = [];
  for (const constraint of constraints) {
    const compatible = /^~=\s*([0-9]+(?:\.[0-9]+){1,2})$/u.exec(constraint);
    if (compatible) {
      const version = compatible[1]!;
      const parts = version.split(".").map(Number);
      const upper = parts.length === 2
        ? `${parts[0]! + 1}.0.0`
        : `${parts[0]}.${parts[1]! + 1}.0`;
      normalized.push(`>=${version}`, `<${upper}`);
      continue;
    }
    normalized.push(constraint.replace(/^==(?=\d)/u, "="));
  }
  return normalized.join(" ");
}

/** Ruby's ~> is a pessimistic range, not an exact version or npm tilde range. */
function normalizeRubyVersionConstraint(value: string): string {
  const pessimistic = /^~>\s*([0-9]+(?:\.[0-9]+){1,2})$/u.exec(value.trim());
  if (!pessimistic) return value.trim();
  const version = pessimistic[1]!;
  const parts = version.split(".").map(Number);
  const upper = parts.length === 2
    ? `${parts[0]! + 1}.0.0`
    : `${parts[0]}.${parts[1]! + 1}.0`;
  return `>=${version} <${upper}`;
}

async function defaultSafeReadFile(filePath: string): Promise<string | undefined> {
  try {
    return await readUtf8FileBounded(filePath, MAX_MANIFEST_FILE_BYTES);
  } catch {
    return undefined;
  }
}
