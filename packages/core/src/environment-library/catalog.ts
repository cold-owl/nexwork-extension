import type {
  EnvironmentCatalogEntry,
  EnvironmentCategory,
  EnvironmentGuide,
  EnvironmentGuideStep,
  EnvironmentLifecycle,
  EnvironmentPlatform,
  ExistingOperationKind
} from "./types.js";

interface CatalogSeed {
  id: string;
  name: string;
  category: EnvironmentCategory;
  description?: string;
  aliases?: readonly string[];
  executables?: readonly string[];
  projectFiles?: readonly string[];
  dependencyNames?: readonly string[];
  languageNames?: readonly string[];
  frameworkNames?: readonly string[];
  environmentVariables?: readonly string[];
  probeIds?: readonly string[];
  providerAlternatives?: readonly string[];
  lifecycle?: EnvironmentLifecycle;
  evidenceCaveat?: string;
  setupScope?: EnvironmentGuide["setupScope"];
  probePlatforms?: Readonly<Record<string, readonly EnvironmentPlatform[]>>;
  guide?: string;
  existingOperations?: readonly ExistingOperationKind[];
}

const platforms: readonly EnvironmentPlatform[] = ["windows", "linux", "macos"];

function makeEntry(seed: CatalogSeed): EnvironmentCatalogEntry {
  const steps: EnvironmentGuideStep[] = [
    ...(seed.probeIds ?? []).map((probeId) => ({
      id: `probe-${probeId}`,
      kind: "probe" as const,
      probeId,
      description: `Run Nexwork's read-only ${probeId} version probe.`,
      ...(seed.probePlatforms?.[probeId] ? { platforms: seed.probePlatforms[probeId] } : {})
    })),
    ...(seed.existingOperations ?? []).map((operation) => ({
      id: `operation-${operation}`,
      kind: "existing-operation" as const,
      operation,
      description: `Use the existing, separately approved Nexwork ${operation} workflow when its prerequisites are satisfied.`
    })),
    {
      id: "review-requirements",
      kind: "manual" as const,
      instruction: seed.guide ??
        "Confirm the version and installation source required by the project before changing this environment."
    }
  ];

  const guides = Object.fromEntries(platforms.map((platform) => {
    const platformNote = platform === "windows"
      ? "Prefer a per-user installation or a trusted Windows package manager. Do not silently change PATH, replace an existing toolchain, or elevate privileges."
      : platform === "macos"
        ? "Prefer a user-managed installation or a trusted package manager. Do not replace Apple-provided tools or modify shell startup files without approval."
        : "Prefer the distribution package manager or a trusted upstream source. Do not run privileged commands or change system alternatives without explicit approval.";
    const guide: EnvironmentGuide = {
      title: `Set up ${seed.name} on ${platform}`,
      summary: seed.guide ?? `Check the project's ${seed.name} requirements and use a compatible installation for ${platform}.`,
      setupScope: seed.setupScope ?? "manual",
      platformNote,
      steps
    };
    return [platform, guide];
  })) as Record<EnvironmentPlatform, EnvironmentGuide>;

  return {
    id: seed.id,
    name: seed.name,
    category: seed.category,
    description: seed.description ?? `${seed.name} detection and setup metadata.`,
    aliases: seed.aliases ?? [],
    executables: seed.executables ?? [],
    projectFiles: seed.projectFiles ?? [],
    dependencyNames: seed.dependencyNames ?? [],
    languageNames: seed.languageNames ?? [],
    frameworkNames: seed.frameworkNames ?? [],
    environmentVariables: seed.environmentVariables ?? [],
    probeIds: seed.probeIds ?? [],
    ...(seed.providerAlternatives ? { providerAlternatives: seed.providerAlternatives } : {}),
    lifecycle: seed.lifecycle ?? "catalog-only",
    ...(seed.evidenceCaveat ? { evidenceCaveat: seed.evidenceCaveat } : {}),
    guides
  };
}

/**
 * Bundled, deterministic environment knowledge.
 *
 * Additions to this list teach Nexwork new names and detection signals without
 * adding AI prompts or executable command strings. Setup is still constrained
 * by the typed guide steps and execution policy.
 */
export const ENVIRONMENT_CATALOG: readonly EnvironmentCatalogEntry[] = [
  makeEntry({ id: "language.javascript", name: "JavaScript", category: "language", description: "JavaScript source and project metadata.", aliases: ["js", "ecmascript"], projectFiles: ["package.json"], languageNames: ["javascript"], lifecycle: "supported", guide: "Inspect package.json, its engines.node requirement, lockfile and scripts." }),
  makeEntry({ id: "language.typescript", name: "TypeScript", category: "language", description: "TypeScript source and compiler configuration.", aliases: ["ts"], projectFiles: ["tsconfig.json"], languageNames: ["typescript"], dependencyNames: ["typescript"], lifecycle: "supported", guide: "Check tsconfig files and the project's declared TypeScript compiler version." }),
  makeEntry({ id: "language.python", name: "Python", category: "language", description: "Python source and packaging metadata.", aliases: ["py"], projectFiles: ["pyproject.toml", "requirements.txt", "pipfile", ".python-version"], languageNames: ["python"], lifecycle: "supported", guide: "Inspect Python version pins, pyproject metadata, lockfiles and the project-local virtual environment." }),
  makeEntry({ id: "language.c", name: "C", category: "language", description: "C source files and native build metadata.", languageNames: ["c"], lifecycle: "partial", guide: "Inspect compiler requirements, CMake or Make configuration, platform headers and linked system libraries." }),
  makeEntry({ id: "language.cpp", name: "C++", category: "language", description: "C++ source files and native build metadata.", aliases: ["cxx"], languageNames: ["cpp", "c++"], projectFiles: ["cmakelists.txt", "conanfile.txt", "conanfile.py", "vcpkg.json"], lifecycle: "partial", guide: "Inspect the compiler standard, CMake presets, package manifests, SDKs and native library requirements." }),
  makeEntry({ id: "language.java", name: "Java", category: "language", description: "Java source projects.", aliases: ["jvm"], languageNames: ["java"], projectFiles: ["pom.xml", "build.gradle", "build.gradle.kts"], lifecycle: "catalog-only", guide: "Check the project's Java toolchain declaration and Maven or Gradle configuration." }),
  makeEntry({ id: "language.rust", name: "Rust", category: "language", description: "Rust source and Cargo projects.", languageNames: ["rust"], projectFiles: ["cargo.toml", "cargo.lock", "rust-toolchain.toml", "rust-toolchain"], lifecycle: "partial", guide: "Check rust-toolchain.toml, Cargo.toml, target triples and required native linkers." }),
  makeEntry({ id: "language.go", name: "Go", category: "language", description: "Go source and module projects.", languageNames: ["go"], projectFiles: ["go.mod", "go.sum"], lifecycle: "catalog-only", guide: "Check the Go toolchain version declared in go.mod and any CGO/native compiler requirements." }),
  makeEntry({ id: "language.csharp", name: "C#", category: "language", description: "C# and .NET projects.", aliases: ["csharp", "dotnet"], languageNames: ["csharp", "c#"], projectFiles: ["global.json", ".csproj", ".sln"], lifecycle: "partial", guide: "Check global.json, target frameworks, installed SDKs and required workloads." }),
  makeEntry({ id: "language.php", name: "PHP", category: "language", description: "PHP source and Composer projects.", languageNames: ["php"], projectFiles: ["composer.json", "composer.lock"], lifecycle: "catalog-only", guide: "Check composer platform requirements, PHP extensions and the required PHP version." }),
  makeEntry({ id: "language.ruby", name: "Ruby", category: "language", description: "Ruby source and Bundler projects.", languageNames: ["ruby"], projectFiles: ["gemfile", "gemfile.lock", ".ruby-version"], lifecycle: "catalog-only", guide: "Check the Ruby version pin, Gemfile and native extension build prerequisites." }),
  makeEntry({ id: "language.dart", name: "Dart", category: "language", description: "Dart and Flutter source projects.", languageNames: ["dart"], projectFiles: ["pubspec.yaml", "pubspec.lock"], lifecycle: "catalog-only", guide: "Check the Dart SDK constraint and whether the project also requires Flutter." }),
  makeEntry({ id: "runtime.node", name: "Node.js", category: "runtime", aliases: ["node", "nodejs"], executables: ["node", "nodejs"], projectFiles: [".nvmrc", ".node-version", "package.json"], probeIds: ["node"], lifecycle: "partial", setupScope: "user", guide: "Read engines.node and version-manager pins. Prefer a project-compatible user-scoped Node.js version; retain other installed versions." }),
  makeEntry({ id: "runtime.python", name: "Python runtime", category: "runtime", aliases: ["python", "python3", "cpython"], executables: ["python", "python3", "py"], projectFiles: [".python-version", "pyproject.toml", "requirements.txt"], probeIds: ["python", "python3"], probePlatforms: { python3: ["linux", "macos"] }, lifecycle: "partial", setupScope: "user", guide: "Resolve the project's Python version first. Prefer a user-managed interpreter and a project-local .venv." }),
  makeEntry({ id: "runtime.java", name: "Java JDK", category: "runtime", aliases: ["jdk", "jre", "openjdk"], executables: ["java", "javac", "jshell"], environmentVariables: ["JAVA_HOME"], projectFiles: ["pom.xml", "build.gradle", "build.gradle.kts"], probeIds: ["java", "javac"], lifecycle: "partial", setupScope: "user", guide: "Check both the Java runtime and compiler versions, JAVA_HOME and project toolchain settings." }),
  makeEntry({ id: "runtime.rust", name: "Rust toolchain", category: "runtime", aliases: ["rustup", "rustc", "cargo"], executables: ["rustc", "cargo", "rustup"], environmentVariables: ["CARGO_HOME", "RUSTUP_HOME"], projectFiles: ["cargo.toml", "rust-toolchain.toml", "rust-toolchain"], probeIds: ["rustc", "cargo"], lifecycle: "partial", setupScope: "user", guide: "Check rustc, Cargo, rustup toolchain selection and the target required by the project." }),
  makeEntry({ id: "runtime.go", name: "Go toolchain", category: "runtime", aliases: ["golang"], executables: ["go"], environmentVariables: ["GOROOT", "GOPATH"], projectFiles: ["go.mod", "go.work"], probeIds: ["go"], lifecycle: "partial", setupScope: "user", guide: "Compare go version with the go directive in go.mod and inspect GOTOOLCHAIN and CGO requirements." }),
  makeEntry({ id: "runtime.dotnet", name: ".NET SDK", category: "runtime", aliases: ["dotnet", "dotnet-sdk", ".net"], executables: ["dotnet"], environmentVariables: ["DOTNET_ROOT"], projectFiles: ["global.json", ".csproj", ".sln"], probeIds: ["dotnet"], lifecycle: "partial", setupScope: "user", guide: "Check global.json SDK selection, installed SDKs and target framework packs." }),
  makeEntry({ id: "runtime.php", name: "PHP runtime", category: "runtime", executables: ["php"], projectFiles: ["composer.json", ".php-version"], probeIds: ["php"], lifecycle: "partial", setupScope: "machine", guide: "Check the required PHP version, enabled extensions and Composer platform configuration." }),
  makeEntry({ id: "runtime.ruby", name: "Ruby runtime", category: "runtime", executables: ["ruby", "gem"], projectFiles: [".ruby-version", "gemfile"], probeIds: ["ruby"], lifecycle: "partial", setupScope: "user", guide: "Check the Ruby version pin and Bundler compatibility." }),
  makeEntry({ id: "runtime.dart", name: "Dart SDK", category: "runtime", aliases: ["dart"], executables: ["dart"], projectFiles: [".dart-version", "pubspec.yaml"], probeIds: ["dart"], lifecycle: "partial", setupScope: "user", guide: "Check the Dart SDK constraint in pubspec.yaml and any Flutter SDK dependency before changing the selected toolchain." }),
  makeEntry({ id: "runtime.erlang", name: "Erlang/OTP runtime", category: "runtime", aliases: ["erlang otp", "beam", "erts"], executables: ["erl"], languageNames: ["erlang", "elixir"], projectFiles: ["rebar.config", "rebar.lock", "mix.exs", "mix.lock"], probeIds: ["erl"], lifecycle: "catalog-only", setupScope: "user", guide: "Checks the BEAM emulator/ERTS version with erl -version. OTP release compatibility and exact OTP patch selection remain a separate project-specific check; no code or project tasks are evaluated." }),
  makeEntry({ id: "runtime.swift", name: "Swift toolchain", category: "runtime", aliases: ["swift"], executables: ["swift"], projectFiles: [".swift-version", "package.swift"], probeIds: ["swift"], lifecycle: "catalog-only", setupScope: "user", guide: "Check the Swift tools-version declared by Package.swift and the platform toolchain supplied by Xcode or Swift." }),
  makeEntry({ id: "runtime.bun", name: "Bun runtime", category: "runtime", aliases: ["bun"], executables: ["bun"], projectFiles: ["bun.lock", "bun.lockb"], probeIds: ["bun"], lifecycle: "partial", setupScope: "user", guide: "Check bun.lock and packageManager metadata before using Bun for the project." }),
  makeEntry({ id: "runtime.deno", name: "Deno runtime", category: "runtime", aliases: ["deno"], executables: ["deno"], projectFiles: ["deno.json", "deno.jsonc", "deno.lock", ".deno-version"], probeIds: ["deno"], lifecycle: "partial", setupScope: "user", guide: "Check deno.json imports, lockfile and required Deno version." }),
  makeEntry({ id: "package-manager.npm", name: "npm", category: "package-manager", aliases: ["npm"], executables: ["npm"], projectFiles: ["package-lock.json"], probeIds: ["npm"], lifecycle: "partial", setupScope: "project", existingOperations: ["dependency-install"], guide: "Use npm only when package.json and package-lock.json select npm; immutable installation is preferred." }),
  makeEntry({ id: "package-manager.pnpm", name: "pnpm", category: "package-manager", aliases: ["pnpm"], executables: ["pnpm"], projectFiles: ["pnpm-lock.yaml", "pnpm-workspace.yaml"], probeIds: ["pnpm"], lifecycle: "partial", setupScope: "project", existingOperations: ["dependency-install", "workspace-bootstrap"], guide: "Use the pnpm version declared by packageManager and respect the existing frozen lockfile." }),
  makeEntry({ id: "package-manager.yarn", name: "Yarn", category: "package-manager", aliases: ["yarn", "yarn classic", "yarn berry"], executables: ["yarn"], projectFiles: ["yarn.lock", ".yarnrc.yml"], probeIds: ["yarn"], lifecycle: "partial", setupScope: "project", existingOperations: ["dependency-install"], guide: "Respect the Yarn release declared by the project and its immutable lockfile mode." }),
  makeEntry({ id: "package-manager.bun", name: "Bun package manager", category: "package-manager", aliases: ["bun"], executables: ["bun"], projectFiles: ["bun.lock", "bun.lockb"], probeIds: ["bun"], lifecycle: "partial", setupScope: "project", existingOperations: ["dependency-install"], guide: "Use Bun only when project metadata or lockfiles select it." }),
  makeEntry({ id: "package-manager.pip", name: "pip", category: "package-manager", aliases: ["pip", "pip3"], executables: ["pip", "pip3"], projectFiles: ["requirements.txt"], probeIds: ["pip"], lifecycle: "partial", setupScope: "project", existingOperations: ["dependency-install", "python-virtual-environment"], guide: "Install Python dependencies into the project-local virtual environment, not the global interpreter." }),
  makeEntry({ id: "package-manager.uv", name: "uv", category: "package-manager", aliases: ["uv"], executables: ["uv"], projectFiles: ["uv.lock"], probeIds: ["uv"], lifecycle: "partial", setupScope: "project", existingOperations: ["dependency-install", "python-virtual-environment"], guide: "Respect uv.lock and the project's Python version constraint." }),
  makeEntry({ id: "package-manager.poetry", name: "Poetry", category: "package-manager", aliases: ["poetry"], executables: ["poetry"], projectFiles: ["poetry.lock"], probeIds: ["poetry"], lifecycle: "partial", setupScope: "project", existingOperations: ["dependency-install", "python-virtual-environment"], guide: "Respect poetry.lock and configured Python constraints." }),
  makeEntry({ id: "package-manager.pipenv", name: "Pipenv", category: "package-manager", aliases: ["pipenv"], executables: ["pipenv"], projectFiles: ["pipfile", "pipfile.lock"], lifecycle: "catalog-only", setupScope: "project", guide: "Check Pipfile and Pipfile.lock and avoid installing into a global interpreter." }),
  makeEntry({ id: "package-manager.cargo", name: "Cargo", category: "package-manager", aliases: ["cargo"], executables: ["cargo"], projectFiles: ["cargo.toml", "cargo.lock"], probeIds: ["cargo"], lifecycle: "catalog-only", setupScope: "project", guide: "Use the toolchain selected by rust-toolchain.toml and preserve Cargo.lock." }),
  makeEntry({ id: "package-manager.conan", name: "Conan", category: "package-manager", aliases: ["conan"], executables: ["conan"], projectFiles: ["conanfile.txt", "conanfile.py", "conan.lock"], probeIds: ["conan"], lifecycle: "partial", setupScope: "project", guide: "Check the Conan profile, recipe and lockfile before resolving native dependencies." }),
  makeEntry({ id: "package-manager.vcpkg", name: "vcpkg", category: "package-manager", aliases: ["vcpkg"], executables: ["vcpkg"], projectFiles: ["vcpkg.json", "vcpkg-configuration.json"], lifecycle: "catalog-only", setupScope: "project", guide: "Check the vcpkg manifest, baseline, triplet and toolchain integration." }),
  makeEntry({ id: "package-manager.maven", name: "Maven", category: "package-manager", aliases: ["mvn"], executables: ["mvn"], projectFiles: ["pom.xml"], probeIds: ["mvn"], lifecycle: "catalog-only", setupScope: "project", guide: "Check the Maven wrapper and pom.xml plugin and JDK requirements." }),
  makeEntry({ id: "package-manager.gradle", name: "Gradle", category: "package-manager", aliases: ["gradle"], executables: ["gradle"], projectFiles: ["build.gradle", "build.gradle.kts", "gradle-wrapper.properties"], probeIds: ["gradle"], lifecycle: "catalog-only", setupScope: "project", guide: "Prefer the Gradle wrapper and verify its required JDK version." }),
  makeEntry({ id: "package-manager.homebrew", name: "Homebrew", category: "package-manager", aliases: ["brew", "homebrew"], executables: ["brew"], probeIds: ["brew"], probePlatforms: { brew: ["macos"] }, lifecycle: "catalog-only", setupScope: "user", guide: "Use existing Homebrew configuration and review package formula changes before installation." }),
  makeEntry({ id: "package-manager.winget", name: "WinGet", category: "package-manager", aliases: ["winget", "windows package manager"], executables: ["winget"], probeIds: ["winget"], probePlatforms: { winget: ["windows"] }, lifecycle: "catalog-only", setupScope: "user", guide: "Inspect the exact WinGet package identifier, source and installer scope before approval." }),
  makeEntry({ id: "package-manager.chocolatey", name: "Chocolatey", category: "package-manager", aliases: ["choco", "chocolatey"], executables: ["choco"], probeIds: ["choco"], probePlatforms: { choco: ["windows"] }, lifecycle: "catalog-only", setupScope: "machine", guide: "Review package source, package scripts and elevation requirements before using Chocolatey." }),
  makeEntry({ id: "package-manager.scoop", name: "Scoop", category: "package-manager", aliases: ["scoop"], executables: ["scoop"], probeIds: ["scoop"], probePlatforms: { scoop: ["windows"] }, lifecycle: "catalog-only", setupScope: "user", guide: "Review the bucket and manifest before installing a Scoop package." }),
  makeEntry({ id: "package-manager.apt", name: "APT", category: "package-manager", aliases: ["apt", "apt-get"], executables: ["apt", "apt-get"], probeIds: ["apt", "apt-get"], probePlatforms: { apt: ["linux"], "apt-get": ["linux"] }, lifecycle: "catalog-only", setupScope: "machine", guide: "Check distribution and repository provenance; any privileged package change requires explicit approval." }),
  makeEntry({ id: "package-manager.dnf", name: "DNF", category: "package-manager", aliases: ["dnf"], executables: ["dnf"], probeIds: ["dnf"], probePlatforms: { dnf: ["linux"] }, lifecycle: "catalog-only", setupScope: "machine", guide: "Check repository provenance and transaction impact before a privileged package change." }),
  makeEntry({ id: "package-manager.pacman", name: "Pacman", category: "package-manager", aliases: ["pacman"], executables: ["pacman"], probeIds: ["pacman"], probePlatforms: { pacman: ["linux"] }, lifecycle: "catalog-only", setupScope: "machine", guide: "Review the package and transaction summary before system package changes." }),
  makeEntry({ id: "package-manager.zypper", name: "Zypper", category: "package-manager", aliases: ["zypper", "libzypp"], executables: ["zypper"], probeIds: ["zypper"], probePlatforms: { zypper: ["linux"] }, lifecycle: "catalog-only", setupScope: "machine", guide: "Check enabled openSUSE repositories and transaction effects before a privileged package change." }),
  makeEntry({ id: "package-manager.apk", name: "Alpine apk", category: "package-manager", aliases: ["apk", "alpine package manager"], executables: ["apk"], probeIds: ["apk"], probePlatforms: { apk: ["linux"] }, lifecycle: "catalog-only", setupScope: "machine", guide: "Check Alpine repositories and package availability before a privileged package change." }),
  makeEntry({ id: "compiler.gcc", name: "GCC", category: "compiler", aliases: ["gcc"], executables: ["gcc"], languageNames: ["c", "cpp"], probeIds: ["gcc"], providerAlternatives: ["compiler.gcc", "compiler.clang", "compiler.msvc"], lifecycle: "partial", setupScope: "machine", guide: "Check compiler version, target architecture, C++ support and selected toolchain before building." }),
  makeEntry({ id: "compiler.gxx", name: "G++", category: "compiler", aliases: ["g++", "gxx"], executables: ["g++"], languageNames: ["cpp"], probeIds: ["g++"], providerAlternatives: ["compiler.gxx", "compiler.clang", "compiler.msvc"], lifecycle: "partial", setupScope: "machine", guide: "Check the C++ compiler version and whether the project requires a specific standard or ABI." }),
  makeEntry({ id: "compiler.clang", name: "Clang/LLVM", category: "compiler", aliases: ["clang", "llvm"], executables: ["clang", "clang++", "clang-cl"], languageNames: ["c", "cpp"], probeIds: ["clang", "clang++"], lifecycle: "partial", setupScope: "machine", guide: "Check compiler and linker availability, target triple and compatibility with the selected SDK." }),
  makeEntry({ id: "compiler.msvc", name: "Microsoft C++ Build Tools", category: "compiler", aliases: ["msvc", "visual c++", "visual studio build tools"], executables: ["cl", "link"], languageNames: ["c", "cpp"], probeIds: ["cl"], probePlatforms: { cl: ["windows"] }, lifecycle: "partial", setupScope: "machine", guide: "Check Visual Studio installation, C++ workload, MSVC toolset and Windows SDK selection." }),
  makeEntry({ id: "compiler.rustc", name: "rustc", category: "compiler", aliases: ["rustc"], executables: ["rustc"], probeIds: ["rustc"], lifecycle: "catalog-only", setupScope: "user", guide: "Check rustc against the toolchain selected by rustup and the project." }),
  makeEntry({ id: "compiler.javac", name: "javac", category: "compiler", aliases: ["java compiler"], executables: ["javac"], probeIds: ["javac"], lifecycle: "catalog-only", setupScope: "user", guide: "Check that javac belongs to the intended JDK and matches the project's Java toolchain." }),
  makeEntry({ id: "build.cmake", name: "CMake", category: "build-system", aliases: ["cmake"], executables: ["cmake"], projectFiles: ["cmakelists.txt", "cmakepresets.json", "cmakeuserpresets.json"], probeIds: ["cmake"], lifecycle: "partial", setupScope: "project", existingOperations: ["cmake-configure", "build-validation"], guide: "Use the project's presets and configure into a project-local build directory." }),
  makeEntry({ id: "build.ninja", name: "Ninja", category: "build-system", aliases: ["ninja"], executables: ["ninja"], probeIds: ["ninja"], lifecycle: "partial", setupScope: "machine", guide: "Check Ninja availability and ensure the selected CMake generator matches the build directory." }),
  makeEntry({ id: "build.make", name: "Make", category: "build-system", aliases: ["make", "gmake"], executables: ["make", "gmake"], projectFiles: ["makefile", "gnumakefile"], probeIds: ["make"], lifecycle: "partial", setupScope: "machine", guide: "Check whether the project expects GNU Make, BSD Make or another implementation." }),
  makeEntry({ id: "build.msbuild", name: "MSBuild", category: "build-system", aliases: ["msbuild"], executables: ["msbuild"], projectFiles: ["*.csproj", "*.fsproj", "*.vbproj", "*.sln"], languageNames: ["csharp"], probeIds: ["msbuild"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check MSBuild version and installed Visual Studio workloads and SDKs." }),
  makeEntry({ id: "build.bazel", name: "Bazel", category: "build-system", aliases: ["bazel", "bazelisk"], executables: ["bazel", "bazelisk"], projectFiles: ["workspace", "workspace.bazel", "module.bazel", "module.bazel.lock", ".bazelversion", ".bazelrc", "build", "build.bazel"],  lifecycle: "catalog-only", setupScope: "project", guide: "Check Bazel or Bazelisk version, MODULE.bazel dependencies and platform toolchains." }),
  makeEntry({ id: "sdk.windows", name: "Windows SDK", category: "sdk", aliases: ["windows sdk", "windows kits"], executables: ["rc", "mt"], projectFiles: ["windowskits"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check the SDK version selected by the compiler environment and whether headers, libraries and resource tools are present.", evidenceCaveat: "Finding rc.exe or mt.exe alone does not prove that all required Windows SDK components are installed." }),
  makeEntry({ id: "sdk.android", name: "Android SDK", category: "sdk", aliases: ["android sdk", "android tools"], executables: ["adb", "sdkmanager", "avdmanager"], environmentVariables: ["ANDROID_HOME", "ANDROID_SDK_ROOT"], projectFiles: ["local.properties"], probeIds: ["adb"], lifecycle: "catalog-only", setupScope: "user", guide: "Check ANDROID_HOME, installed platforms, build-tools, command-line tools and project compileSdk." }),
  makeEntry({ id: "sdk.cuda", name: "NVIDIA CUDA Toolkit", category: "sdk", aliases: ["cuda", "nvcc"], executables: ["nvcc", "nvidia-smi"], environmentVariables: ["CUDA_PATH"], projectFiles: ["cudatoolkit"], probeIds: ["nvcc", "nvidia-smi"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check GPU driver compatibility, CUDA compiler version and the toolkit expected by the project.", evidenceCaveat: "nvidia-smi reports driver/runtime compatibility and does not prove that the CUDA compiler toolkit is installed." }),
  makeEntry({ id: "library.openssl", name: "OpenSSL", category: "library", aliases: ["openssl", "libssl"], executables: ["openssl"], dependencyNames: ["openssl", "libssl", "libssl-dev", "openssl-devel"], probeIds: ["openssl"], lifecycle: "partial", setupScope: "machine", guide: "Verify development headers and linker libraries separately from the openssl command-line utility.", evidenceCaveat: "The openssl executable does not prove that development headers or linker libraries are installed." }),
  makeEntry({ id: "library.boost", name: "Boost C++ Libraries", category: "library", aliases: ["boost"], dependencyNames: ["boost", "boost-devel", "libboost-all-dev"], lifecycle: "catalog-only", setupScope: "project", guide: "Check the required Boost components, version, architecture and CMake package configuration." }),
  makeEntry({ id: "library.eigen", name: "Eigen", category: "library", aliases: ["eigen3"], dependencyNames: ["eigen", "eigen3"], lifecycle: "catalog-only", setupScope: "project", guide: "Check Eigen headers and the package configuration visible to CMake." }),
  makeEntry({ id: "library.qt", name: "Qt", category: "library", aliases: ["qt5", "qt6"], executables: ["qmake", "qtpaths"], dependencyNames: ["qt", "qt5", "qt6", "qtbase5-dev", "qt6-base-dev"], projectFiles: ["*.pro"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check the Qt major version, modules, compiler ABI and CMake package path." }),
  makeEntry({ id: "library.sdl", name: "SDL", category: "library", aliases: ["sdl2", "sdl3"], dependencyNames: ["sdl2", "sdl3", "libsdl2-dev"], lifecycle: "catalog-only", setupScope: "project", guide: "Check SDL development headers, libraries and CMake or pkg-config metadata." }),
  makeEntry({ id: "framework.react", name: "React", category: "framework", aliases: ["react"], dependencyNames: ["react", "react-dom"], frameworkNames: ["react"], lifecycle: "supported", setupScope: "project", existingOperations: ["dependency-install"], guide: "Check declared React and React DOM versions, peer requirements and the project's package manager." }),
  makeEntry({ id: "framework.next", name: "Next.js", category: "framework", aliases: ["next.js", "next"], dependencyNames: ["next"], frameworkNames: ["next.js"], lifecycle: "supported", setupScope: "project", existingOperations: ["dependency-install"], guide: "Check Next.js, React, Node.js compatibility and project scripts." }),
  makeEntry({ id: "framework.vue", name: "Vue", category: "framework", aliases: ["vue.js"], dependencyNames: ["vue"], frameworkNames: ["vue"], lifecycle: "supported", setupScope: "project", existingOperations: ["dependency-install"], guide: "Check Vue and its build tool versions in the project dependency graph." }),
  makeEntry({ id: "framework.angular", name: "Angular", category: "framework", aliases: ["angular"], dependencyNames: ["@angular/core", "@angular/cli"], frameworkNames: ["angular"], lifecycle: "supported", setupScope: "project", existingOperations: ["dependency-install"], guide: "Check Angular framework, CLI, TypeScript and Node.js compatibility." }),
  makeEntry({ id: "framework.express", name: "Express", category: "framework", aliases: ["express.js"], dependencyNames: ["express"], frameworkNames: ["express"], lifecycle: "supported", setupScope: "project", existingOperations: ["dependency-install"], guide: "Check Express and Node.js requirements in the project manifest." }),
  makeEntry({ id: "framework.django", name: "Django", category: "framework", aliases: ["django"], dependencyNames: ["django"], frameworkNames: ["django"], lifecycle: "partial", setupScope: "project", existingOperations: ["dependency-install"], guide: "Check the Django version, Python compatibility and project-local Python environment." }),
  makeEntry({ id: "framework.flask", name: "Flask", category: "framework", aliases: ["flask"], dependencyNames: ["flask"], frameworkNames: ["flask"], lifecycle: "partial", setupScope: "project", existingOperations: ["dependency-install"], guide: "Check Flask and its Python dependencies inside the project environment." }),
  makeEntry({ id: "framework.fastapi", name: "FastAPI", category: "framework", aliases: ["fastapi"], dependencyNames: ["fastapi"], frameworkNames: ["fastapi"], lifecycle: "partial", setupScope: "project", existingOperations: ["dependency-install"], guide: "Check FastAPI, Pydantic, ASGI server and Python requirements." }),
  makeEntry({ id: "framework.flutter", name: "Flutter", category: "framework", aliases: ["flutter"], executables: ["flutter", "dart"], projectFiles: ["pubspec.yaml"], probeIds: ["dart"], lifecycle: "catalog-only", setupScope: "user", guide: "Check Flutter and Dart versions, platform SDKs, accepted licences and enabled target platforms." }),
  makeEntry({ id: "framework.spring", name: "Spring Boot", category: "framework", aliases: ["spring", "spring boot"], dependencyNames: ["spring-boot", "org.springframework.boot"], projectFiles: ["pom.xml", "build.gradle", "build.gradle.kts"], lifecycle: "catalog-only", setupScope: "project", guide: "Check the Spring Boot plugin or parent, Java toolchain and dependency management." }),
  makeEntry({ id: "framework.dotnet", name: ".NET", category: "framework", aliases: ["asp.net", "aspnet core"], dependencyNames: ["microsoft.aspnetcore.app"], frameworkNames: [".net"], projectFiles: [".csproj"], lifecycle: "partial", setupScope: "project", guide: "Check the target framework, installed runtime packs and SDK/workload requirements." }),
  makeEntry({ id: "database.postgresql", name: "PostgreSQL", category: "database", aliases: ["postgres", "postgresql"], executables: ["psql", "postgres", "pg_ctl"], probeIds: ["psql"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check whether the project needs a local server, client, headers or only a remote connection." }),
  makeEntry({ id: "database.mysql", name: "MySQL", category: "database", aliases: ["mysql", "mariadb"], executables: ["mysql", "mysqld"], probeIds: ["mysql"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check whether the project requires a local database server, client or native connector." }),
  makeEntry({ id: "database.mongodb", name: "MongoDB", category: "database", aliases: ["mongodb", "mongo"], executables: ["mongosh", "mongod"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check whether MongoDB is a local service, container dependency or externally managed database." }),
  makeEntry({ id: "database.redis", name: "Redis", category: "database", aliases: ["redis"], executables: ["redis-server", "redis-cli"], probeIds: ["redis-server"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check whether the application expects a local Redis service, container or remote endpoint." }),
  makeEntry({ id: "developer-tool.git", name: "Git", category: "developer-tool", aliases: ["git"], executables: ["git"], probeIds: ["git"], lifecycle: "partial", setupScope: "machine", guide: "Check Git availability, version and repository configuration; do not rewrite global Git settings automatically." }),
  makeEntry({ id: "developer-tool.mise", name: "mise", category: "developer-tool", aliases: ["mise"], executables: ["mise"], projectFiles: ["mise.toml", ".mise.toml"], lifecycle: "partial", setupScope: "user", guide: "Inspect installed runtimes and literal [tools] pins in mise.toml. Nexwork never runs mise tasks or installs versions automatically." }),
  makeEntry({ id: "developer-tool.asdf", name: "asdf", category: "developer-tool", aliases: ["asdf"], executables: ["asdf"], projectFiles: [".tool-versions"], lifecycle: "partial", setupScope: "user", guide: "Inspect selected .tool-versions entries with asdf current; selected versions are not assumed to be installed." }),
  makeEntry({ id: "developer-tool.fnm", name: "Fast Node Manager", category: "developer-tool", aliases: ["fnm"], executables: ["fnm"], projectFiles: [".nvmrc", ".node-version"], lifecycle: "partial", setupScope: "user", guide: "List installed Node.js versions with fnm; selecting or installing a version remains separate." }),
  makeEntry({ id: "developer-tool.pyenv", name: "pyenv", category: "developer-tool", aliases: ["pyenv"], executables: ["pyenv"], projectFiles: [".python-version"], lifecycle: "partial", setupScope: "user", guide: "List installed Python versions with pyenv; the active .python-version selection is not installation proof." }),
  makeEntry({ id: "developer-tool.volta", name: "Volta", category: "developer-tool", aliases: ["volta"], executables: ["volta"], lifecycle: "partial", setupScope: "user", guide: "Inspect Volta-managed Node.js and JavaScript package versions without changing pins or installing tools." }),
  makeEntry({ id: "developer-tool.rustup", name: "rustup", category: "developer-tool", aliases: ["rustup"], executables: ["rustup"], projectFiles: ["rust-toolchain", "rust-toolchain.toml"], lifecycle: "partial", setupScope: "user", guide: "List installed Rust toolchains and compare them with the project rust-toolchain pin." }),
  makeEntry({ id: "developer-tool.docker", name: "Docker", category: "developer-tool", aliases: ["docker", "docker engine"], executables: ["docker", "dockerd"], projectFiles: ["dockerfile", "compose.yaml", "docker-compose.yml"], probeIds: ["docker"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check the CLI and daemon separately, context, permissions and whether the project uses Compose." }),
  makeEntry({ id: "developer-tool.podman", name: "Podman", category: "developer-tool", aliases: ["podman"], executables: ["podman"], projectFiles: ["containerfile"], probeIds: ["podman"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check Podman version, machine/service state and Docker-compatible socket requirements." }),
  makeEntry({ id: "developer-tool.kubernetes", name: "Kubernetes CLI", category: "developer-tool", aliases: ["kubectl", "kubernetes"], executables: ["kubectl"], projectFiles: ["kustomization.yaml"], probeIds: ["kubectl"], lifecycle: "partial", setupScope: "user", guide: "Check kubectl version and configured context; never apply manifests as an environment repair step." }),
  makeEntry({ id: "developer-tool.terraform", name: "Terraform", category: "developer-tool", aliases: ["terraform", "opentofu"], executables: ["terraform", "tofu"], projectFiles: ["*.tf", "*.tfvars"], probeIds: ["terraform"], lifecycle: "partial", setupScope: "user", guide: "Check required_version and provider lockfiles; do not run apply or change infrastructure." }),
  makeEntry({ id: "developer-tool.openssh", name: "OpenSSH", category: "developer-tool", aliases: ["ssh", "openssh"], executables: ["ssh", "scp", "sftp"], probeIds: ["ssh"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check client availability and configuration without reading or exposing private keys." }),
  makeEntry({ id: "developer-tool.protobuf", name: "Protocol Buffers", category: "developer-tool", aliases: ["protobuf", "protoc"], executables: ["protoc"], projectFiles: ["buf.yaml", "buf.gen.yaml"], probeIds: ["protoc"], lifecycle: "partial", setupScope: "user", guide: "Check protoc/compiler plugins and the versions required by generated source." }),

  makeEntry({ id: "language.kotlin", name: "Kotlin", category: "language", aliases: ["kotlin"], languageNames: ["kotlin"], projectFiles: ["*.kt", "*.kts"], lifecycle: "catalog-only", guide: "Check the Kotlin compiler plugin, Gradle wrapper and compatible JDK." }),
  makeEntry({ id: "language.swift", name: "Swift", category: "language", aliases: ["swift"], languageNames: ["swift"], projectFiles: ["package.swift", "package.resolved"], probeIds: ["swift"], lifecycle: "catalog-only", guide: "Check the Swift toolchain, target platform, Xcode or SDK requirement and Package.swift." }),
  makeEntry({ id: "language.scala", name: "Scala", category: "language", aliases: ["scala"], languageNames: ["scala"], projectFiles: ["build.sbt"], probeIds: ["scala"], lifecycle: "catalog-only", guide: "Check the Scala and sbt versions and the required JDK." }),
  makeEntry({ id: "language.elixir", name: "Elixir", category: "language", aliases: ["elixir"], languageNames: ["elixir"], projectFiles: ["mix.exs", "mix.lock"], probeIds: ["elixir"], lifecycle: "catalog-only", guide: "Check Elixir and Erlang/OTP compatibility from the project's Mix configuration." }),
  makeEntry({ id: "language.haskell", name: "Haskell", category: "language", aliases: ["haskell"], languageNames: ["haskell"], projectFiles: ["stack.yaml", "*.cabal"], probeIds: ["ghc"], lifecycle: "catalog-only", guide: "Check GHC, Cabal or Stack resolver and native library prerequisites." }),
  makeEntry({ id: "language.lua", name: "Lua", category: "language", aliases: ["lua"], languageNames: ["lua"], lifecycle: "catalog-only", guide: "Check the required Lua interpreter version and any native modules." }),
  makeEntry({ id: "language.perl", name: "Perl", category: "language", aliases: ["perl"], languageNames: ["perl"], lifecycle: "catalog-only", guide: "Check the Perl version and required CPAN modules." }),
  makeEntry({ id: "language.r", name: "R", category: "language", aliases: ["r-language"], languageNames: ["r"], lifecycle: "catalog-only", guide: "Check the R version, required packages and native system libraries." }),
  makeEntry({ id: "language.sql", name: "SQL", category: "language", aliases: ["sql"], languageNames: ["sql"], lifecycle: "catalog-only", guide: "Identify the target SQL dialect and required database engine or remote service." }),
  makeEntry({ id: "language.shell", name: "Shell", category: "language", aliases: ["bash", "sh", "zsh"], languageNames: ["shell"], executables: ["bash", "sh", "zsh"], probeIds: ["bash"], lifecycle: "catalog-only", guide: "Check the intended shell and compatible script syntax without executing project scripts." }),
  makeEntry({ id: "language.powershell", name: "PowerShell", category: "language", aliases: ["pwsh", "powershell"], languageNames: ["powershell"], executables: ["pwsh", "powershell"], probeIds: ["pwsh"], lifecycle: "catalog-only", guide: "Check PowerShell edition and version; do not change execution policy automatically." }),
  makeEntry({ id: "language.zig", name: "Zig", category: "language", aliases: ["zig"], languageNames: ["zig"], projectFiles: ["build.zig", "build.zig.zon"], probeIds: ["zig"], lifecycle: "catalog-only", guide: "Check the Zig compiler version and build.zig target/optimization settings." }),
  makeEntry({ id: "language.nim", name: "Nim", category: "language", aliases: ["nim"], languageNames: ["nim"], projectFiles: ["*.nimble"], probeIds: ["nim"], lifecycle: "catalog-only", guide: "Check the Nim compiler version, Nimble manifest and native C toolchain requirements." }),
  makeEntry({ id: "language.ocaml", name: "OCaml", category: "language", aliases: ["ocaml", "camel"], languageNames: ["ocaml"], projectFiles: ["dune-project", "*.opam"], probeIds: ["ocamlc", "opam", "dune"], lifecycle: "catalog-only", guide: "Check the OCaml compiler, opam switch, Dune version and native library prerequisites." }),
  makeEntry({ id: "language.clojure", name: "Clojure", category: "language", aliases: ["clojure", "clj"], languageNames: ["clojure"], projectFiles: ["deps.edn", "project.clj"], probeIds: ["clojure"], lifecycle: "catalog-only", guide: "Check the JVM, Clojure CLI dependency aliases and Leiningen project configuration." }),
  makeEntry({ id: "language.erlang", name: "Erlang", category: "language", aliases: ["erlang", "otp"], languageNames: ["erlang"], projectFiles: ["rebar.config", "rebar.lock", "mix.exs", "mix.lock"], lifecycle: "catalog-only", guide: "Check the Erlang/OTP release and Rebar3 requirements; Elixir projects may share this runtime." }),
  makeEntry({ id: "language.fsharp", name: "F#", category: "language", aliases: ["fsharp", "f#"], languageNames: ["fsharp"], projectFiles: ["*.fs", "*.fsi", "*.fsx", "*.fsproj"], probeIds: ["dotnet"], lifecycle: "catalog-only", guide: "Check the .NET SDK, F# compiler and project target framework." }),
  makeEntry({ id: "language.julia", name: "Julia", category: "language", aliases: ["julia", "jl"], languageNames: ["julia"], projectFiles: ["project.toml", "manifest.toml"], probeIds: ["julia"], lifecycle: "catalog-only", guide: "Check the Julia version and the project environment captured by Project.toml and Manifest.toml." }),
  makeEntry({ id: "package-manager.nimble", name: "Nimble", category: "package-manager", aliases: ["nimble"], executables: ["nimble"], projectFiles: ["*.nimble"], probeIds: ["nimble"], lifecycle: "catalog-only", setupScope: "project", guide: "Respect the project's Nimble manifest and use the compiler version it supports." }),
  makeEntry({ id: "package-manager.opam", name: "opam", category: "package-manager", aliases: ["opam"], executables: ["opam"], projectFiles: ["*.opam", "dune-project"], probeIds: ["opam"], lifecycle: "catalog-only", setupScope: "project", guide: "Check the selected opam switch and avoid changing the global switch without approval." }),
  makeEntry({ id: "package-manager.clojure-cli", name: "Clojure CLI", category: "package-manager", aliases: ["clojure cli", "clj"], executables: ["clojure", "clj"], projectFiles: ["deps.edn"], probeIds: ["clojure"], lifecycle: "catalog-only", setupScope: "project", guide: "Check deps.edn aliases and dependency coordinates without running project tasks." }),
  makeEntry({ id: "package-manager.leiningen", name: "Leiningen", category: "package-manager", aliases: ["leiningen", "lein"], executables: ["lein"], projectFiles: ["project.clj"], probeIds: ["lein"], lifecycle: "catalog-only", setupScope: "project", guide: "Check the Leiningen launcher, project.clj and the required JDK." }),
  makeEntry({ id: "package-manager.rebar3", name: "Rebar3", category: "package-manager", aliases: ["rebar3", "rebar"], executables: ["rebar3"], projectFiles: ["rebar.config", "rebar.lock"], probeIds: ["rebar3"], lifecycle: "catalog-only", setupScope: "project", guide: "Check Rebar3 and the Erlang/OTP version required by the project." }),
  makeEntry({ id: "package-manager.julia", name: "Julia Pkg", category: "package-manager", aliases: ["julia pkg", "pkg.jl"], executables: ["julia"], projectFiles: ["project.toml", "manifest.toml"], probeIds: ["julia"], lifecycle: "catalog-only", setupScope: "project", guide: "Use the project's Project.toml and Manifest.toml environment; do not update dependencies implicitly." }),
  makeEntry({ id: "build.dune", name: "Dune", category: "build-system", aliases: ["dune"], executables: ["dune"], projectFiles: ["dune-project"], probeIds: ["dune"], lifecycle: "catalog-only", setupScope: "project", guide: "Check the Dune language version and OCaml toolchain selected by opam." }),
  makeEntry({ id: "build.zig", name: "Zig build system", category: "build-system", aliases: ["zig build"], executables: ["zig"], projectFiles: ["build.zig", "build.zig.zon"], probeIds: ["zig"], lifecycle: "catalog-only", setupScope: "project", guide: "Check the Zig compiler version expected by build.zig and the target architecture." }),
  makeEntry({ id: "package-manager.composer", name: "Composer", category: "package-manager", aliases: ["composer"], executables: ["composer"], projectFiles: ["composer.json", "composer.lock"], probeIds: ["composer"], lifecycle: "catalog-only", setupScope: "project", guide: "Check PHP platform requirements, Composer lockfile and required PHP extensions." }),
  makeEntry({ id: "package-manager.bundler", name: "Bundler", category: "package-manager", aliases: ["bundler"], executables: ["bundle"], projectFiles: ["gemfile", "gemfile.lock"], probeIds: ["bundle"], lifecycle: "catalog-only", setupScope: "project", guide: "Check Gemfile.lock and the selected Ruby version before installing gems." }),
  makeEntry({ id: "package-manager.pub", name: "Dart Pub", category: "package-manager", aliases: ["pub"], executables: ["dart"], projectFiles: ["pubspec.yaml", "pubspec.lock"], probeIds: ["dart"], lifecycle: "catalog-only", setupScope: "project", guide: "Respect the pubspec SDK constraint and lockfile." }),
  makeEntry({ id: "package-manager.deno", name: "Deno", category: "package-manager", aliases: ["deno"], executables: ["deno"], projectFiles: ["deno.json", "deno.jsonc", "deno.lock"], probeIds: ["deno"], lifecycle: "catalog-only", setupScope: "project", guide: "Check deno.json imports, permissions and lockfile before dependency resolution." }),
  makeEntry({ id: "package-manager.nuget", name: "NuGet", category: "package-manager", aliases: ["nuget"], executables: ["nuget"], projectFiles: ["packages.config", "nuget.config"], lifecycle: "catalog-only", setupScope: "project", guide: "Check NuGet sources, package version constraints and target framework." }),
  makeEntry({ id: "build.sbt", name: "sbt", category: "build-system", aliases: ["sbt"], executables: ["sbt"], projectFiles: ["build.sbt"], lifecycle: "catalog-only", setupScope: "project", guide: "Check the sbt launcher, Scala version and JDK compatibility." }),
  makeEntry({ id: "build.mix", name: "Mix", category: "build-system", aliases: ["mix"], executables: ["mix"], projectFiles: ["mix.exs"], probeIds: ["mix"], lifecycle: "catalog-only", setupScope: "project", guide: "Check Mix and the Erlang/OTP version required by the application." }),
  makeEntry({ id: "build.stack", name: "Stack", category: "build-system", aliases: ["stack"], executables: ["stack"], projectFiles: ["stack.yaml"], probeIds: ["stack"], lifecycle: "catalog-only", setupScope: "project", guide: "Check the Stack resolver and expected GHC version." }),
  makeEntry({ id: "sdk.swift", name: "Apple Developer Tools", category: "sdk", aliases: ["xcode", "xcode-select"], executables: ["xcodebuild", "xcrun"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check the selected Xcode installation, SDK availability and licence state; do not switch developer directories automatically." }),
  makeEntry({ id: "service.wsl", name: "Windows Subsystem for Linux", category: "service", aliases: ["wsl", "wsl2"], executables: ["wsl"], probeIds: ["wsl"], probePlatforms: { wsl: ["windows"] }, lifecycle: "catalog-only", setupScope: "machine", guide: "Check WSL feature state, installed distributions and integration requirements without enabling Windows features automatically." }),
  makeEntry({ id: "service.openssh", name: "SSH Client", category: "service", aliases: ["ssh-agent", "ssh service"], executables: ["ssh-agent"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check whether the SSH agent service is available; never inspect or expose private-key contents." }),
  makeEntry({ id: "database.sqlite", name: "SQLite", category: "database", aliases: ["sqlite", "sqlite3"], executables: ["sqlite3"], probeIds: ["sqlite3"], lifecycle: "partial", setupScope: "project", guide: "Check whether the project requires the SQLite CLI, native development headers or an embedded library." }),
  makeEntry({ id: "infrastructure.environment-variables", name: "Environment Variables", category: "infrastructure", aliases: ["environment variable", "env var"], environmentVariables: ["PATH", "Path", "PATHEXT", "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "CUDA_PATH", "CARGO_HOME", "RUSTUP_HOME", "DOTNET_ROOT", "GOPATH", "GOROOT", "PYTHONPATH", "VIRTUAL_ENV", "VCPKG_ROOT", "OPENSSL_DIR"], lifecycle: "partial", guide: "Compare required variable names with the current process environment and example templates. Never display, copy or log secret values." }),
  makeEntry({ id: "infrastructure.certificates", name: "Certificate Stores", category: "infrastructure", aliases: ["ca certificates", "root certificates", "trust store"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check trust-store availability and certificate expiry without exporting private keys or modifying system trust." }),
  makeEntry({ id: "infrastructure.gpu-driver", name: "GPU Driver", category: "infrastructure", aliases: ["gpu driver", "nvidia driver", "amd driver"], executables: ["nvidia-smi"], probeIds: ["nvidia-smi"], lifecycle: "catalog-only", setupScope: "machine", guide: "Check hardware and driver compatibility separately from SDK/compiler presence. Never replace a display driver automatically." })
];

export function matchesProjectFileMarker(fileName: string, marker: string): boolean {
  const file = fileName.replaceAll("\\", "/").split("/").pop()?.toLowerCase() ?? "";
  const pattern = marker.trim().replaceAll("\\", "/").toLowerCase();
  return Boolean(file && pattern && (
    pattern === file ||
    (pattern.startsWith("*.") && file.endsWith(pattern.slice(1))) ||
    (pattern.startsWith(".") && file.endsWith(pattern)) ||
    (pattern.endsWith("*") && file.startsWith(pattern.slice(0, -1)))
  ));
}

export function matchesCatalogProjectFile(fileName: string): boolean {
  return ENVIRONMENT_CATALOG.some((entry) =>
    entry.projectFiles.some((marker) => matchesProjectFileMarker(fileName, marker))
  );
}

export function findCatalogEntry(id: string): EnvironmentCatalogEntry | undefined {
  return ENVIRONMENT_CATALOG.find((entry) => entry.id === id);
}
