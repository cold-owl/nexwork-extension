import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import semver from "semver";
import type { PackageManager } from "../dependencies/types.js";
import { parseTomlRecord } from "../dependencies/parsers.js";
import { ProcessRunner } from "./processRunner.js";
import type {
  ValidationCheck,
  ValidationReport,
  ValidationStatus
} from "./types.js";

export type ValidationRequest =
  | {
      kind: "javascript";
      workspaceRoot: string;
      projectRoot: string;
      packageManager: Extract<PackageManager, "npm" | "pnpm" | "yarn" | "bun">;
      allowHostProcessExecution?: boolean;
      signal?: AbortSignal;
    }
  | {
      kind: "python";
      workspaceRoot: string;
      projectRoot: string;
      packageManager: Extract<PackageManager, "pip" | "uv" | "poetry">;
      allowHostProcessExecution?: boolean;
      signal?: AbortSignal;
    }
  | {
      kind: "cmake-configure";
      workspaceRoot: string;
      projectRoot: string;
      buildDirectory: string;
      args: readonly string[];
      signal?: AbortSignal;
    }
  | {
      kind: "cmake-build";
      workspaceRoot: string;
      projectRoot: string;
      buildDirectory: string;
      args: readonly string[];
      signal?: AbortSignal;
    }
  | {
      kind: "script";
      workspaceRoot: string;
      projectRoot: string;
      packageManager: Extract<PackageManager, "npm" | "pnpm" | "yarn" | "bun">;
      script: string;
      allowHostProcessExecution: boolean;
      signal?: AbortSignal;
    }
  | {
      kind: "compiler-detection";
      workspaceRoot: string;
      projectRoot: string;
      signal?: AbortSignal;
    }
  | {
      kind: "python-command";
      workspaceRoot: string;
      projectRoot: string;
      executable: string;
      args: readonly string[];
      allowHostProcessExecution: boolean;
      signal?: AbortSignal;
    };

export class ValidationEngine {
  constructor(private readonly processRunner: ProcessRunner) {}

  async validate(request: ValidationRequest): Promise<ValidationReport> {
    switch (request.kind) {
      case "javascript":
        return this.validateJavaScript(request);
      case "python":
        return this.validatePython(request);
      case "cmake-configure":
        return this.validateCMakeConfigure(request);
      case "cmake-build":
        return this.validateCMakeBuild(request);
      case "script":
        return this.validateScript(request);
      case "compiler-detection":
        return this.validateCompilers(request);
      case "python-command":
        return this.validatePythonCommand(request);
    }
  }

  private async validateJavaScript(
    request: Extract<ValidationRequest, { kind: "javascript" }>
  ): Promise<ValidationReport> {
    const checks: ValidationCheck[] = [];
    const packageJsonPath = path.join(request.projectRoot, "package.json");
    let packageJson: Record<string, unknown> | undefined;
    try {
      packageJson = JSON.parse(await fs.readFile(packageJsonPath, "utf8")) as Record<string, unknown>;
    } catch (error) {
      checks.push(check("manifest", "failed", errorMessage(error)));
    }
    if (packageJson) {
      const declaredManager = typeof packageJson.packageManager === "string"
        ? packageJson.packageManager
        : undefined;
      checks.push(check(
        "package-manager-consistency",
        declaredManager && !declaredManager.startsWith(`${request.packageManager}@`)
          ? "failed"
          : "passed",
        declaredManager
          ? `packageManager declares ${declaredManager}.`
          : "packageManager field is absent."
      ));
      const engines = isRecord(packageJson.engines) &&
        typeof packageJson.engines.node === "string"
        ? packageJson.engines.node
        : undefined;
      if (engines) {
        const node = await this.processRunner.run({
          executable: "node",
          args: ["--version"],
          cwd: request.projectRoot,
          workspaceRoot: request.workspaceRoot,
          ...(request.signal ? { signal: request.signal } : {})
        });
        const version = parseVersion(node.stdout);
        let compatible = false;
        try {
          compatible = version !== undefined && semver.satisfies(version, engines);
        } catch {
          compatible = false;
        }
        checks.push(check(
          "runtime-compatibility",
          compatible ? "passed" : "failed",
          version
            ? `Node.js ${version} checked against ${engines}.`
            : "Node.js version could not be parsed."
        ));
      } else {
        checks.push(check(
          "runtime-compatibility",
          "not-applicable",
          "No Node.js engine range was declared."
        ));
      }
    }
    const lockfiles: Record<"npm" | "pnpm" | "yarn" | "bun", string> = {
      npm: "package-lock.json",
      pnpm: "pnpm-lock.yaml",
      yarn: "yarn.lock",
      bun: "bun.lock"
    };
    const expectedLock = javascriptLockfile(request.packageManager);
    const lockfile = path.join(request.projectRoot, expectedLock);
    const workspaceLockfile = path.resolve(request.projectRoot) !== path.resolve(request.workspaceRoot)
      ? path.join(request.workspaceRoot, expectedLock)
      : undefined;
    const conflictingLocks: string[] = [];
    for (const [managerKey, lockName] of Object.entries(lockfiles)) {
      if (managerKey !== request.packageManager &&
          await pathExists(path.join(request.projectRoot, lockName))) {
        conflictingLocks.push(lockName);
      }
    }
    const lockfileExists = await pathExists(lockfile);
    const workspaceLockfileExists = !lockfileExists && workspaceLockfile !== undefined &&
      await pathExists(workspaceLockfile);
    checks.push(check(
      "lockfile-consistency",
      !lockfileExists && !workspaceLockfileExists
        ? "failed"
        : conflictingLocks.length > 0
          ? "failed"
          : "passed",
      !lockfileExists && !workspaceLockfileExists
        ? `${expectedLock} is missing.`
        : conflictingLocks.length > 0
          ? `${expectedLock} exists, but conflicting lockfile(s) detected: ${conflictingLocks.join(", ")}.`
          : workspaceLockfileExists
            ? `${expectedLock} exists at workspace root.`
            : `${expectedLock} exists.`
    ));
    const manager = await this.processRunner.run({
      executable: request.packageManager,
      args: ["--version"],
      cwd: request.projectRoot,
      workspaceRoot: request.workspaceRoot,
      ...(request.signal ? { signal: request.signal } : {})
    });
    checks.push(processCheck("package-manager-availability", manager));
    const installState = await this.processRunner.run({
      executable: request.packageManager,
      args: javascriptListArgs(request.packageManager),
      cwd: request.projectRoot,
      workspaceRoot: request.workspaceRoot,
      ...(request.signal ? { signal: request.signal } : {})
    });
    checks.push(processCheck("dependency-installation", installState));

    if (packageJson && isRecord(packageJson.scripts)) {
      const scripts = packageJson.scripts;
      for (const [checkId, scriptCandidates] of [
        ["typescript-check", ["typecheck", "type-check"]],
        ["build-validation", ["build"]],
        ["test-validation", ["test"]],
        ["lint-validation", ["lint"]]
      ] as const) {
        const matched = scriptCandidates.find((name) =>
          typeof scripts[name] === "string"
        );
        if (!matched) {
          checks.push(check(
            checkId,
            "not-applicable",
            `No ${scriptCandidates[0]} script is configured in package.json.`
          ));
        } else if (!request.allowHostProcessExecution) {
          checks.push(check(
            checkId,
            "skipped",
            `Script "${matched}" requires explicit host-process approval before execution.`
          ));
        } else {
          const scriptResult = await this.processRunner.run({
            executable: request.packageManager,
            args: ["run", matched],
            cwd: request.projectRoot,
            workspaceRoot: request.workspaceRoot,
            timeoutMs: 300_000,
            ...(request.signal ? { signal: request.signal } : {})
          });
          checks.push(processCheck(checkId, scriptResult));
        }
      }
    }

    return report(checks, "JavaScript validation completed.");
  }

  private async validatePython(
    request: Extract<ValidationRequest, { kind: "python" }>
  ): Promise<ValidationReport> {
    const checks: ValidationCheck[] = [];
    const python = await findVenvPython(request.projectRoot);
    const venvExists = await pathExists(path.join(request.projectRoot, ".venv"));
    const interpreter = python ?? "python";
    const version = await this.processRunner.run({
      executable: interpreter,
      args: ["--version"],
      cwd: request.projectRoot,
      workspaceRoot: request.workspaceRoot,
      ...(request.signal ? { signal: request.signal } : {})
    });
    const pyprojectPath = path.join(request.projectRoot, "pyproject.toml");
    let requiresPython: string | undefined;
    if (await pathExists(pyprojectPath)) {
      const toml = parseTomlRecord(await fs.readFile(pyprojectPath, "utf8"));
      const project = isRecord(toml.project) ? toml.project : undefined;
      requiresPython = project && typeof project["requires-python"] === "string"
        ? project["requires-python"]
        : undefined;
    }
    if (requiresPython) {
      const parsed = parseVersion(`${version.stdout}\n${version.stderr}`);
      const coerced = parsed ? semver.coerce(parsed) : null;
      let compatible = false;
      try {
        compatible = coerced !== null &&
          semver.satisfies(coerced.version, requiresPython);
      } catch {
        compatible = false;
      }
      checks.push(check(
        "interpreter-compatibility",
        version.status === "missing-executable"
          ? "blocked"
          : compatible
            ? "passed"
            : "failed",
        version.status === "missing-executable"
          ? "No Python interpreter was available to verify requires-python."
          : compatible
            ? `Python ${coerced?.version} satisfies ${requiresPython}.`
            : `Python ${parsed ?? "version unknown"} does not satisfy ${requiresPython}.`
      ));
    } else {
      checks.push(processCheck("interpreter-compatibility", version));
    }
    checks.push(check(
      "virtual-environment-integrity",
      python ? "passed" : "failed",
      python
        ? `Project-local Python executable exists at ${python}.`
        : venvExists
          ? ".venv exists, but its Python executable was not found."
          : ".venv directory is missing."
    ));
    if (!python) {
      checks.push(check(
        "dependency-consistency",
        "blocked",
        "Skipped pip consistency check because no project-local .venv Python executable was found."
      ));
    } else {
      const pipCheck = await this.processRunner.run({
        executable: python,
        args: ["-m", "pip", "check"],
        cwd: request.projectRoot,
        workspaceRoot: request.workspaceRoot,
        ...(request.signal ? { signal: request.signal } : {})
      });
      checks.push(processCheck("dependency-consistency", pipCheck));
    }
    if (request.allowHostProcessExecution) {
      const imports = await this.validatePythonImports(request, python ?? "python");
      checks.push(...imports);
    } else {
      checks.push(check(
        "import-check",
        "skipped",
        "Import checks require separate explicit host-process approval."
      ));
    }
    return report(checks, "Python validation completed.");
  }

  private async validatePythonImports(
    request: Extract<ValidationRequest, { kind: "python" }>,
    python: string
  ): Promise<ValidationCheck[]> {
    const names = await declaredPythonImports(request.projectRoot);
    if (names.length === 0) {
      return [check("import-check", "not-applicable", "No import names were declared.")];
    }
    const directory = await fs.mkdtemp(path.join(tmpdir(), "nexwork-validation-"));
    const script = path.join(directory, "imports.py");
    const source = [
      "import importlib",
      `modules = ${JSON.stringify(names)}`,
      "for module in modules:",
      "    importlib.import_module(module)"
    ].join("\n");
    try {
      await fs.writeFile(script, source, "utf8");
      const result = await this.processRunner.run({
        executable: python,
        args: [script],
        cwd: request.projectRoot,
        workspaceRoot: request.workspaceRoot,
        ...(request.signal ? { signal: request.signal } : {})
      });
      return [processCheck("import-check", result)];
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  private async validateCMakeConfigure(
    request: Extract<ValidationRequest, { kind: "cmake-configure" }>
  ): Promise<ValidationReport> {
    const checks: ValidationCheck[] = [];
    const cmakeLists = path.join(request.projectRoot, "CMakeLists.txt");
    checks.push(check(
      "cmake-project",
      await pathExists(cmakeLists) ? "passed" : "failed",
      await pathExists(cmakeLists)
        ? "CMakeLists.txt exists."
        : "CMakeLists.txt is missing."
    ));
    const configure = await this.processRunner.run({
      executable: "cmake",
      args: request.args,
      cwd: request.projectRoot,
      workspaceRoot: request.workspaceRoot,
      timeoutMs: 300_000,
      ...(request.signal ? { signal: request.signal } : {})
    });
    checks.push(processCheck("cmake-configure", configure));
    const cache = path.join(request.buildDirectory, "CMakeCache.txt");
    checks.push(check(
      "cmake-cache",
      await pathExists(cache) ? "passed" : "failed",
      await pathExists(cache)
        ? "CMakeCache.txt exists."
        : "CMakeCache.txt was not produced."
    ));
    return report(checks, "CMake configuration validation completed.");
  }

  private async validateCMakeBuild(
    request: Extract<ValidationRequest, { kind: "cmake-build" }>
  ): Promise<ValidationReport> {
    const checks: ValidationCheck[] = [];
    const build = await this.processRunner.run({
      executable: "cmake",
      args: request.args,
      cwd: request.projectRoot,
      workspaceRoot: request.workspaceRoot,
      timeoutMs: 300_000,
      ...(request.signal ? { signal: request.signal } : {})
    });
    checks.push(processCheck("cmake-build", build));
    const buildDirExists = await pathExists(request.buildDirectory);
    checks.push(check(
      "build-directory",
      buildDirExists ? "passed" : "failed",
      buildDirExists
        ? "The build directory exists."
        : "The build directory is missing."
    ));
    if (build.status === "succeeded" && buildDirExists) {
      const artifacts = await findBuildArtifacts(request.buildDirectory);
      checks.push(check(
        "build-artifacts",
        artifacts.length > 0 ? "passed" : "unknown",
        artifacts.length > 0
          ? `Detected ${artifacts.length} build artifact(s): ${artifacts.slice(0, 5).join(", ")}.`
          : "Build exited cleanly, but no recognizable build artifacts were detected in the build directory."
      ));
    } else {
      checks.push(check(
        "build-artifacts",
        build.status === "cancelled" ? "skipped" : "failed",
        "Build artifacts could not be verified because the build did not succeed."
      ));
    }
    return report(checks, "CMake build validation completed.");
  }

  private async validateScript(
    request: Extract<ValidationRequest, { kind: "script" }>
  ): Promise<ValidationReport> {
    if (!request.allowHostProcessExecution) {
      return report([
        check("project-script", "blocked", "Project script execution requires explicit approval.")
      ], "Project script validation was blocked.");
    }
    const manifestPath = path.join(request.projectRoot, "package.json");
    try {
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as Record<string, unknown>;
      if (!isRecord(manifest.scripts) || typeof manifest.scripts[request.script] !== "string") {
        return report([
          check(
            "project-script",
            "not-applicable",
            `Script "${request.script}" is not defined in package.json.`
          )
        ], "Project script is not configured.");
      }
    } catch (error) {
      return report([
        check("project-script", "failed", errorMessage(error))
      ], "Could not read package.json before running script validation.");
    }
    const result = await this.processRunner.run({
      executable: request.packageManager,
      args: ["run", request.script],
      cwd: request.projectRoot,
      workspaceRoot: request.workspaceRoot,
      timeoutMs: 300_000,
      ...(request.signal ? { signal: request.signal } : {})
    });
    return report(
      [processCheck("project-script", result)],
      "Project script validation completed."
    );
  }

  private async validateCompilers(
    request: Extract<ValidationRequest, { kind: "compiler-detection" }>
  ): Promise<ValidationReport> {
    const candidates = [
      { executable: "gcc", versionArgs: ["--version"], language: "c" as const },
      { executable: "g++", versionArgs: ["--version"], language: "c++" as const },
      { executable: "clang", versionArgs: ["--version"], language: "c" as const },
      { executable: "cl", versionArgs: ["/Bv"], language: "c++" as const }
    ];
    const checks: ValidationCheck[] = [];
    let temporaryDirectory: string | undefined;
    let linkedAny = false;
    let detectedAny = false;
    let cleanupFailed = false;

    try {
      for (const candidate of candidates) {
        if (request.signal?.aborted) break;
        const versionResult = await this.processRunner.run({
          executable: candidate.executable,
          args: candidate.versionArgs,
          cwd: request.projectRoot,
          workspaceRoot: request.workspaceRoot,
          timeoutMs: 10_000,
          ...(request.signal ? { signal: request.signal } : {})
        });
        if (versionResult.status === "missing-executable") {
          checks.push(check(
            `compiler-${candidate.executable}`,
            "not-applicable",
            `${candidate.executable} was not found.`
          ));
          continue;
        }
        const versionCheck = processCheck(`compiler-${candidate.executable}`, versionResult);
        checks.push(versionCheck);
        if (versionCheck.status !== "passed") continue;
        detectedAny = true;

        try {
          temporaryDirectory ??= await fs.mkdtemp(path.join(tmpdir(), "nexwork-compiler-smoke-"));
          const stem = `smoke-${candidate.executable}`;
          const sourcePath = path.join(
            temporaryDirectory,
            `${stem}.${candidate.language === "c" ? "c" : "cpp"}`
          );
          const executablePath = path.join(
            temporaryDirectory,
            process.platform === "win32" ? `${stem}.exe` : stem
          );
          const objectPath = path.join(temporaryDirectory, `${stem}.obj`);
          const source = candidate.language === "c"
            ? "int main(void) { return 0; }\\n"
            : "int main() { return 0; }\\n";
          await fs.writeFile(sourcePath, source, { flag: "wx" });

          // Only a fixed, generated one-function program is compiled. No project source,
          // headers, build scripts, package files or compiler flags are read from the workspace.
          const compileArgs = candidate.executable === "cl"
            ? ["/nologo", sourcePath, `/Fe${executablePath}`, `/Fo${objectPath}`]
            : ["-x", candidate.language, sourcePath, "-o", executablePath];
          const compileResult = await this.processRunner.run({
            executable: candidate.executable,
            args: compileArgs,
            cwd: request.projectRoot,
            workspaceRoot: request.workspaceRoot,
            timeoutMs: 30_000,
            ...(request.signal ? { signal: request.signal } : {})
          });
          if (compileResult.status !== "succeeded") {
            checks.push(processCheck(`compiler-link-${candidate.executable}`, compileResult));
            continue;
          }
          const output = await fs.stat(executablePath).catch(() => undefined);
          if (output?.isFile() && output.size > 0) {
            linkedAny = true;
            checks.push(check(
              `compiler-link-${candidate.executable}`,
              "passed",
              `${candidate.executable} compiled and linked the generated ${candidate.language.toUpperCase()} smoke program.`
            ));
          } else {
            checks.push(check(
              `compiler-link-${candidate.executable}`,
              "failed",
              `${candidate.executable} returned success but did not produce a non-empty linked executable.`
            ));
          }
        } catch (error) {
          checks.push(check(
            `compiler-link-${candidate.executable}`,
            "failed",
            error instanceof Error ? error.message : "Compiler smoke-test setup failed."
          ));
        }
      }
    } finally {
      if (temporaryDirectory) {
        try {
          await fs.rm(temporaryDirectory, { recursive: true, force: true });
        } catch (error) {
          cleanupFailed = true;
          checks.push(check(
            "compiler-smoke-cleanup",
            "failed",
            error instanceof Error ? error.message : "Temporary compiler smoke-test files could not be removed."
          ));
        }
      }
    }

    const blockedByPolicy = checks.some((item) =>
      item.status === "blocked" && item.details.includes("Blocked by security policy")
    );
    const cancelled = request.signal?.aborted || checks.some((item) => item.status === "skipped");
    const failedLink = checks.some((item) =>
      item.id.startsWith("compiler-link-") && item.status === "failed"
    );
    const status: ValidationStatus = linkedAny && !cleanupFailed
      ? "passed"
      : cancelled
        ? "skipped"
        : failedLink || (detectedAny && !linkedAny)
          ? "failed"
          : "blocked";
    return {
      status,
      checks,
      details: linkedAny && !cleanupFailed
        ? "At least one supported C/C++ compiler and linker successfully built a generated smoke program; temporary files were removed."
        : cleanupFailed
          ? "Compiler smoke tests ran, but temporary files could not be fully removed."
          : cancelled
            ? "Compiler and linker smoke testing was cancelled."
            : detectedAny
              ? "A compiler was detected, but no compiler/linker pair successfully built the generated smoke program."
              : blockedByPolicy
                ? "One or more C/C++ compilers were found on PATH but blocked by security policy."
                : "No supported C/C++ compiler (gcc, g++, clang, cl) was detected."
    };
  }

  private async validatePythonCommand(
    request: Extract<ValidationRequest, { kind: "python-command" }>
  ): Promise<ValidationReport> {
    if (!request.allowHostProcessExecution) {
      return report([
        check("python-command", "blocked", "Python command execution requires explicit approval.")
      ], "Python command validation was blocked.");
    }
    const result = await this.processRunner.run({
      executable: request.executable,
      args: request.args,
      cwd: request.projectRoot,
      workspaceRoot: request.workspaceRoot,
      timeoutMs: 300_000,
      ...(request.signal ? { signal: request.signal } : {})
    });
    return report(
      [processCheck("python-command", result)],
      "Python command validation completed."
    );
  }
}

function processCheck(id: string, result: Awaited<ReturnType<ProcessRunner["run"]>>): ValidationCheck {
  const status: ValidationStatus = result.status === "succeeded"
    ? "passed"
    : result.status === "missing-executable" || result.status === "blocked-by-policy"
      ? "blocked"
      : result.status === "cancelled"
        ? "skipped"
        : "failed";
  return {
    id,
    status,
    details: result.error ?? `Process status: ${result.status}.`,
    ...(result.resolvedExecutable ? { resolvedExecutable: result.resolvedExecutable } : {}),
    commandCompleted: result.status !== "blocked-by-policy" &&
      (result.exitCode !== undefined ||
        result.status === "succeeded" ||
        result.status === "failed"),
    ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
    stdout: result.stdout,
    stderr: result.stderr
  };
}

function check(
  id: string,
  status: ValidationStatus,
  details: string
): ValidationCheck {
  return { id, status, details };
}

function report(checks: readonly ValidationCheck[], details: string): ValidationReport {
  const statuses = checks.map((item) => item.status);
  const status: ValidationStatus = statuses.includes("failed")
    ? "failed"
    : statuses.includes("blocked")
      ? "blocked"
      : statuses.includes("unknown")
        ? "unknown"
        : statuses.includes("passed")
          ? "passed"
          : statuses.includes("skipped")
            ? "skipped"
            : "not-applicable";
  return { status, checks: [...checks], details };
}

function javascriptLockfile(manager: "npm" | "pnpm" | "yarn" | "bun"): string {
  const names = {
    npm: "package-lock.json",
    pnpm: "pnpm-lock.yaml",
    yarn: "yarn.lock",
    bun: "bun.lock"
  } as const;
  return names[manager];
}

function javascriptListArgs(manager: "npm" | "pnpm" | "yarn" | "bun"): string[] {
  if (manager === "npm") {
    return ["ls", "--depth=0", "--json"];
  }
  if (manager === "pnpm") {
    return ["list", "--depth=0", "--json"];
  }
  if (manager === "yarn") {
    return ["list", "--depth=0", "--json"];
  }
  return ["pm", "ls"];
}

async function declaredPythonImports(projectRoot: string): Promise<string[]> {
  const names = new Set<string>();
  const requirements = path.join(projectRoot, "requirements.txt");
  if (await pathExists(requirements)) {
    const text = await fs.readFile(requirements, "utf8");
    for (const line of text.split(/\r?\n/u)) {
      const value = line.trim();
      if (!value || value.startsWith("#")) {
        continue;
      }
      const match = /^([A-Za-z0-9_.-]+)/u.exec(value);
      if (match?.[1]) {
        names.add(match[1].replace(/-/gu, "_"));
      }
    }
  }
  const pyproject = path.join(projectRoot, "pyproject.toml");
  if (await pathExists(pyproject)) {
    const text = await fs.readFile(pyproject, "utf8");
    for (const match of text.matchAll(/^\s*"?([A-Za-z0-9_.-]+)"?\s*(?:=|>=|<=)/gmu)) {
      if (match[1]) {
        names.add(match[1].replace(/-/gu, "_"));
      }
    }
  }
  return [...names].sort();
}

async function findVenvPython(projectRoot: string): Promise<string | undefined> {
  const candidates = [
    path.join(projectRoot, ".venv", "bin", "python"),
    path.join(projectRoot, ".venv", "Scripts", "python.exe")
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

const CMAKE_METADATA_ENTRIES = new Set([
  "cmakecache.txt",
  "cmakefiles",
  "cmake_install.cmake",
  "makefile",
  "build.ninja",
  ".ninja_deps",
  ".ninja_log",
  "compile_commands.json",
  "ctesttestfile.cmake",
  "dartconfiguration.tcl",
  "testing"
]);

async function findBuildArtifacts(buildDirectory: string): Promise<string[]> {
  const artifacts: string[] = [];
  const entries = await fs.readdir(buildDirectory, { withFileTypes: true });
  for (const entry of entries) {
    if (CMAKE_METADATA_ENTRIES.has(entry.name.toLowerCase())) {
      continue;
    }
    if (entry.isFile()) {
      artifacts.push(entry.name);
    } else if (entry.isDirectory()) {
      const nested = await fs.readdir(path.join(buildDirectory, entry.name), {
        withFileTypes: true
      }).catch(() => []);
      for (const child of nested) {
        if (child.isFile() && !CMAKE_METADATA_ENTRIES.has(child.name.toLowerCase())) {
          artifacts.push(path.join(entry.name, child.name));
        }
      }
    }
  }
  return artifacts.sort();
}

function parseVersion(output: string): string | undefined {
  return /(?:v|Python\s+)?([0-9]+(?:\.[0-9]+)+(?:-[0-9A-Za-z.-]+)?)/iu.exec(output)?.[1];
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Validation failed.";
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && error.code === code;
}
