export type Language = "javascript" | "typescript" | "python" | "c" | "cpp" | "java" | "rust" | "go" | "csharp" | "php" | "ruby" | "dart" | "kotlin" | "swift" | "scala" | "elixir" | "haskell" | "lua" | "perl" | "r" | "sql" | "shell" | "powershell" | "zig" | "nim" | "ocaml" | "clojure" | "erlang" | "fsharp" | "julia";

export interface ProjectManifest {
  kind:
    | "package-json"
    | "pyproject"
    | "requirements"
    | "pipfile"
    | "cmake"
    | "cmake-presets"
    | "makefile"
    | "npm-lock"
    | "pnpm-lock"
    | "yarn-lock"
    | "bun-lock"
    | "uv-lock"
    | "poetry-lock"
    | "pnpm-workspace"
    | "python-version"
    | "conan"
    | "conan-lock"
    | "maven"
    | "gradle"
    | "cargo"
    | "go-mod"
    | "go-work"
    | "composer"
    | "composer-lock"
    | "gemfile"
    | "gemfile-lock"
    | "dotnet-project"
    | "dotnet-solution"
    | "dotnet-central-packages"
    | "global-json"
    | "pubspec"
    | "pubspec-lock"
    | "deno"
    | "deno-lock"
    | "vcpkg"
    | "vcpkg-config"
    | "vcpkg-lock"
    | "rust-toolchain"
    | "ruby-version"
    | "php-version"
    | "java-version"
    | "go-version"
    | "tool-versions"
    | "mise-config"
    | "node-version"
    | "cmake-user-presets"
    | "dockerfile"
    | "compose"
    | "containerfile"
    | "local-properties"
    | "terraform"
    | "protobuf"
    | "sbt"
    | "mix"
    | "stack"
    | "swift-package"
    | "nuget-lock"
    | "gradle-lock"
    | "gradle-version-catalog"
    | "bazel"
    | "bazel-lock"
    | "bazel-version"
    | "dart-version"
    | "swift-version"
    | "deno-version"
    | "zig-build"
    | "nimble"
    | "ocaml-dune"
    | "ocaml-opam"
    | "clojure-deps"
    | "leiningen"
    | "erlang-rebar"
    | "julia-project"
    | "julia-manifest";
  path: string;
  name?: string;
  confidence: "high" | "medium";
  contentFingerprint?: string;
}

export interface DetectedProject {
  root: string;
  languages: Language[];
  inferredLanguages?: Language[];
  manifests: ProjectManifest[];
  frameworks: string[];
  packageManagers: string[];
}

export interface ScanWarning {
  path: string;
  message: string;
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
  projects: DetectedProject[];
  languages: Language[];
  inferredLanguages?: Language[];
  warnings: ScanWarning[];
  filesScanned: number;
  directoriesScanned: number;
  truncated: boolean;
  workspaceStateFingerprint: string;
  metadata?: WorkspaceMetadata;
}
