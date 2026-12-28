export type Language = "javascript" | "typescript" | "python" | "c" | "cpp";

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
    | "conan-lock";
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
