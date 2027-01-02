import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { findCatalogEntry } from "../environment-library/catalog.js";
import type {
  ProposedOperation,
  SetupPlanAction
} from "../planner/types.js";
import { buildPackageCommand, normalizePinnedVersion, PROVISIONING_CATALOG } from "./provisioning.js";
import { parseManagedToolVersions } from "../environment-library/versionManagers.js";
import {
  buildManagedRuntimeInstallCommand,
  buildManagedRuntimeVerificationCommand,
  isExactManagedRuntimeVersion
} from "./managedRuntime.js";
import { ProcessRunner, redactSecrets } from "./processRunner.js";
import { writeFileSafely } from "./safeFile.js";
import { ValidationEngine } from "./validation.js";
import type { RecoverySnapshotManager } from "./recovery.js";
import type { ToolchainProbe } from "./toolchainProbe.js";
import type {
  ProcessResult,
  ToolchainStatus,
  ValidationReport,
  VerificationStatus
} from "./types.js";

export type OperationPermission =
  | "read-only"
  | "project-files"
  | "network"
  | "host-process"
  | "process-execution";

type JavaScriptManager = "npm" | "pnpm" | "yarn" | "bun";
type PythonManager = "pip" | "uv" | "poetry";
type JavaScriptInstallOperation =
  Extract<ProposedOperation, { kind: "dependency-install" }> & {
    packageManager: JavaScriptManager;
  };
type PythonInstallOperation =
  Extract<ProposedOperation, { kind: "dependency-install" }> & {
    packageManager: PythonManager;
  };

export interface OperationExecutionContext {
  workspaceRoot: string;
  action: SetupPlanAction;
  processRunner: ProcessRunner;
  toolchainProbe: ToolchainProbe;
  recoveryManager: RecoverySnapshotManager;
  signal?: AbortSignal;
  elevatedHostConfirmed?: boolean;
  now?: () => Date;
}

export interface OperationExecutionResult {
  status: "succeeded" | "failed" | "cancelled" | "blocked";
  commandCompleted: boolean;
  setupOperationCompleted: boolean;
  verificationStatus: VerificationStatus;
  verificationDetails?: string;
  exitCode?: number;
  durationMs?: number;
  stdout: string;
  stderr: string;
  error?: string;
  probeStatus?: ToolchainStatus;
  affectedFiles: string[];
  recoveryStatus?: "none" | "restored" | "partial" | "blocked" | "unavailable";
  recoveryDetails?: string;
}

export interface OperationDefinition {
  identifier: string;
  inputSchema: string;
  validate(input: ProposedOperation): boolean;
  requiredPermissions: readonly OperationPermission[];
  riskClassification: SetupPlanAction["risk"];
  preconditions: readonly string[];
  execute(context: OperationExecutionContext): Promise<OperationExecutionResult>;
  expectedOutcomes: readonly string[];
  postconditions: readonly string[];
  timeoutMs: number;
  cancellationBehavior: string;
  recoveryStrategy: string;
  resultSchema: string;
}

export class OperationRegistry {
  private readonly definitions = new Map<string, OperationDefinition>();

  constructor() {
    this.register(readOnlyDefinition);
    this.register(dependencyInstallDefinition);
    this.register(pythonVirtualEnvironmentDefinition);
    this.register(fileChangeDefinition);
    this.register(cmakeConfigureDefinition);
    this.register(buildValidationDefinition);
    this.register(workspaceBootstrapDefinition);
    this.register(scriptRunDefinition);
    this.register(compilerDetectionDefinition);
    this.register(pythonValidationDefinition);
    this.register(environmentProvisionDefinition);
    this.register(managedRuntimeInstallDefinition);
  }

  register(definition: OperationDefinition): void {
    if (this.definitions.has(definition.identifier)) {
      throw new Error(`Operation ${definition.identifier} is already registered.`);
    }
    this.definitions.set(definition.identifier, definition);
  }

  get(identifier: string): OperationDefinition | undefined {
    return this.definitions.get(identifier);
  }

  async execute(
    operation: ProposedOperation,
    context: OperationExecutionContext
  ): Promise<OperationExecutionResult> {
    const definition = this.definitions.get(operation.kind);
    if (!definition) {
      return blockedResult(`Operation ${operation.kind} is not registered.`);
    }
    if (!definition.validate(operation)) {
      return blockedResult(`Operation ${operation.kind} failed input validation.`);
    }
    return definition.execute(context);
  }
}

const readOnlyDefinition: OperationDefinition = {
  identifier: "read-only-check",
  inputSchema: "executable, args[], cwd",
  validate: (operation) =>
    operation.kind === "read-only-check" &&
    typeof operation.executable === "string" &&
    Array.isArray(operation.args) &&
    operation.args.every((arg) => typeof arg === "string") &&
    typeof operation.cwd === "string",
  requiredPermissions: ["read-only", "process-execution"],
  riskClassification: "informational",
  preconditions: ["workspace containment", "allowlisted executable"],
  execute: async ({ action, workspaceRoot, toolchainProbe, signal }) => {
    const operation = action.operation;
    if (operation.kind !== "read-only-check") {
      return blockedResult("Read-only operation input was invalid.");
    }
    const probe = await toolchainProbe.probeOperation(
      operation,
      workspaceRoot,
      undefined,
      signal
    );
    const succeeded = probe.status === "available";
    const blockedByPolicy = probe.status === "blocked-by-policy";
    return {
      status: probe.status === "cancelled"
        ? "cancelled"
        : blockedByPolicy
          ? "blocked"
          : succeeded
            ? "succeeded"
            : "failed",
      commandCompleted: !blockedByPolicy &&
        probe.status !== "cancelled" &&
        probe.status !== "timed-out",
      setupOperationCompleted: succeeded,
      verificationStatus: succeeded
        ? "verified"
        : blockedByPolicy
          ? "unavailable"
          : "failed",
      verificationDetails: succeeded
        ? `Tool ${probe.tool} was available at ${probe.resolvedExecutable ?? "the resolved path"}.`
        : blockedByPolicy
          ? `Blocked by security policy: ${probe.tool} was found at ${probe.resolvedExecutable ?? "a path outside trusted roots"}, but cannot run because its directory is outside trusted executable roots.`
          : `Tool probe status: ${probe.status}.`,
      ...(probe.exitCode !== undefined ? { exitCode: probe.exitCode } : {}),
      durationMs: probe.durationMs,
      stdout: probe.stdout,
      stderr: probe.stderr,
      ...(probe.error ? { error: probe.error } : {}),
      probeStatus: probe.status,
      affectedFiles: []
    };
  },
  expectedOutcomes: ["The requested tool is available and parseable."],
  postconditions: ["Probe output was captured.", "Tool version was parsed."],
  timeoutMs: 10_000,
  cancellationBehavior: "Terminate the probe process.",
  recoveryStrategy: "No recovery is necessary.",
  resultSchema: "status, commandCompleted, verificationStatus, probeStatus"
};

const dependencyInstallDefinition: OperationDefinition = {
  identifier: "dependency-install",
  inputSchema: "packageManager, args[], cwd",
  validate: (operation) =>
    operation.kind === "dependency-install" &&
    typeof operation.packageManager === "string" &&
    Array.isArray(operation.args) &&
    operation.args.every((arg) => typeof arg === "string") &&
    typeof operation.cwd === "string",
  requiredPermissions: ["project-files", "network", "process-execution"],
  riskClassification: "high",
  preconditions: [
    "workspace containment",
    "recognized package manager",
    "compatible manifest and lockfile"
  ],
  execute: async (context) => {
    const operation = context.action.operation;
    if (operation.kind !== "dependency-install") {
      return blockedResult("Dependency install input was invalid.");
    }
    const manager = operation.packageManager;
    if (isJavaScriptManager(manager)) {
      return executeJavaScriptInstall({
        ...operation,
        packageManager: manager
      }, context);
    }
    if (isPythonManager(manager)) {
      return executePythonInstall({
        ...operation,
        packageManager: manager
      }, context);
    }
    return blockedResult(
      `Package manager ${operation.packageManager} is not supported by the operation registry.`
    );
  },
  expectedOutcomes: ["Declared dependencies are installed in the project-local environment."],
  postconditions: ["Installation command completed.", "Installation state was verified."],
  timeoutMs: 300_000,
  cancellationBehavior: "Terminate the package-manager process.",
  recoveryStrategy: "Restore only snapshots whose current hash is known and unchanged.",
  resultSchema: "status, commandCompleted, setupOperationCompleted, verificationStatus"
};

const pythonVirtualEnvironmentDefinition: OperationDefinition = {
  identifier: "python-virtual-environment",
  inputSchema: "executable, path, cwd",
  validate: (operation) =>
    operation.kind === "python-virtual-environment" &&
    typeof operation.executable === "string" &&
    typeof operation.path === "string" &&
    typeof operation.cwd === "string",
  requiredPermissions: ["project-files", "process-execution"],
  riskClassification: "medium",
  preconditions: ["workspace containment", "target environment does not exist"],
  execute: async ({ action, workspaceRoot, processRunner, signal }) => {
    const operation = action.operation;
    if (operation.kind !== "python-virtual-environment") {
      return blockedResult("Python virtual-environment input was invalid.");
    }
    const target = await resolveContainedPath(workspaceRoot, operation.path);
    if (await pathExists(target)) {
      return blockedResult("The project-local virtual environment already exists.");
    }
    const result = await processRunner.run({
      executable: operation.executable,
      args: ["-m", "venv", target],
      cwd: operation.cwd,
      workspaceRoot,
      timeoutMs: 120_000,
      ...(signal ? { signal } : {})
    });
    const targetExists = await pathExists(target);
    const affectedFiles = targetExists ? await listFiles(target) : [];
    const python = targetExists ? await findVenvPython(target) : undefined;
    const valid = result.status === "succeeded" && python !== undefined;
    const verificationStatus = valid
      ? "verified"
      : result.status === "cancelled" ? "unavailable" : "failed";
    const operationResult = processResult(result, {
      affectedFiles,
      setupOperationCompleted: valid,
      verificationStatus,
      verificationDetails: valid
        ? "The project-local virtual environment contains a regular Python executable file with executable permissions."
        : "The virtual environment does not contain a regular executable Python file."
    });
    if (!valid) {
      try {
        await fs.rm(target, { recursive: true, force: true });
        return {
          ...operationResult,
          status: result.status === "cancelled" ? "cancelled" : "failed",
          ...(!operationResult.error && result.status !== "cancelled"
            ? { error: "The project-local Python executable was missing or was not executable." }
            : {}),
          recoveryStatus: "restored",
          recoveryDetails: "The newly created virtual environment was removed."
        };
      } catch {
        return {
          ...operationResult,
          status: result.status === "cancelled" ? "cancelled" : "failed",
          ...(!operationResult.error && result.status !== "cancelled"
            ? { error: "The project-local Python executable was missing or was not executable." }
            : {}),
          recoveryStatus: "partial",
          recoveryDetails: "Partial virtual-environment output could not be removed."
        };
      }
    }
    return operationResult;
  },
  expectedOutcomes: ["A project-local virtual environment is created."],
  postconditions: ["The environment directory exists.", "The Python executable is a regular file with executable permissions."],
  timeoutMs: 120_000,
  cancellationBehavior: "Terminate venv creation.",
  recoveryStrategy: "Remove only a newly created environment after a failed verification.",
  resultSchema: "status, commandCompleted, setupOperationCompleted, verificationStatus"
};

const fileChangeDefinition: OperationDefinition = {
  identifier: "file-change",
  inputSchema: "operation create|update, path, content",
  validate: (operation) =>
    operation.kind === "file-change" &&
    (operation.operation === "create" || operation.operation === "update") &&
    typeof operation.path === "string" &&
    typeof operation.content === "string",
  requiredPermissions: ["project-files"],
  riskClassification: "medium",
  preconditions: ["workspace containment", "target state matches operation"],
  execute: async ({ action, workspaceRoot, recoveryManager, signal, now }) => {
    const operation = action.operation;
    if (operation.kind !== "file-change") {
      return blockedResult("File-change input was invalid.");
    }
    if (signal?.aborted) {
      return {
        status: "cancelled",
        commandCompleted: false,
        setupOperationCompleted: false,
        verificationStatus: "unavailable",
        verificationDetails: "File change was cancelled before starting.",
        stdout: "",
        stderr: "",
        error: "Operation cancelled.",
        affectedFiles: []
      };
    }
    const target = await resolveContainedPath(workspaceRoot, operation.path);
    if (action.type === "create-environment-template") {
      const expectedTemplatePath = path.resolve(workspaceRoot, ".env.example");
      if (operation.operation !== "create" ||
          path.resolve(target) !== expectedTemplatePath ||
          typeof operation.content !== "string" ||
          !isBlankEnvironmentTemplateContent(operation.content)) {
        return blockedResult(
          "Environment-template actions may only create the root .env.example file with unique variable names and blank values."
        );
      }
    }
    if (isRealEnvironmentFile(target)) {
      return blockedResult("Creating or updating a real environment file is blocked.");
    }
    const existed = await pathExists(target);
    if (operation.operation === "create" && existed) {
      return blockedResult("The target file already exists.");
    }
    if (operation.operation === "update" && !existed) {
      return blockedResult("The target file does not exist.");
    }
    const snapshot = existed
      ? await recoveryManager.createSnapshot(workspaceRoot, target, createWorkspaceIdentity(workspaceRoot))
      : undefined;
    if (snapshot &&
        !(await recoveryManager.verifyUnchanged(snapshot, workspaceRoot))) {
      return blockedResult("The target changed before the file operation.");
    }
    const content = operation.content;
    if (typeof content !== "string") {
      return blockedResult("The file content was invalid.");
    }
    await writeFileSafely(
      workspaceRoot,
      target,
      content,
      operation.operation === "create",
      snapshot?.originalHash
    );
    const written = await fs.readFile(target);
    const expected = Buffer.from(content, "utf8");
    const verified = written.equals(expected);
    if (!verified) {
      if (snapshot) {
        const currentHash = hash(written);
        try {
          await recoveryManager.restore(snapshot, currentHash, workspaceRoot);
          return {
            ...blockedResult("The file write could not be verified; the snapshot was restored."),
            affectedFiles: [target],
            setupOperationCompleted: false,
            recoveryStatus: "restored",
            recoveryDetails: "The original file state was restored."
          };
        } catch {
          return {
            ...blockedResult("The file write could not be verified and recovery was blocked."),
            affectedFiles: [target],
            setupOperationCompleted: false,
            recoveryStatus: "blocked",
            recoveryDetails: "The target changed during recovery."
          };
        }
      }
      if (!snapshot) {
        await fs.rm(target, { force: true });
      }
      return {
        ...blockedResult("The file write could not be verified."),
        affectedFiles: [target],
        setupOperationCompleted: false,
        recoveryStatus: snapshot ? "unavailable" : "restored",
        recoveryDetails: snapshot
          ? "No safe recovery was available."
          : "The newly created file was removed."
      };
    }
    return {
      status: "succeeded",
      commandCompleted: true,
      setupOperationCompleted: true,
      verificationStatus: "verified",
      verificationDetails: "The file content was read back and matched the approved content.",
      durationMs: 0,
      stdout: "",
      stderr: "",
      affectedFiles: [target],
      recoveryStatus: "none",
      ...(now ? { stdout: "" } : {})
    };
  },
  expectedOutcomes: ["An approved project-local file is created or updated."],
  postconditions: ["The file content was read back.", "Concurrent changes were rejected."],
  timeoutMs: 30_000,
  cancellationBehavior: "The file operation is synchronous and cannot be interrupted.",
  recoveryStrategy: "Restore a captured snapshot only when the current hash matches the post-write state.",
  resultSchema: "status, commandCompleted, setupOperationCompleted, verificationStatus"
};

const cmakeConfigureDefinition: OperationDefinition = {
  identifier: "cmake-configure",
  inputSchema: "executable, args[], cwd, buildDirectory",
  validate: (operation) =>
    operation.kind === "cmake-configure" &&
    operation.executable === "cmake" &&
    Array.isArray(operation.args) &&
    operation.args.every((arg) => typeof arg === "string") &&
    typeof operation.cwd === "string" &&
    typeof operation.buildDirectory === "string",
  requiredPermissions: ["project-files", "host-process", "process-execution"],
  riskClassification: "critical",
  preconditions: ["CMakeLists.txt exists", "workspace containment"],
  execute: async ({ action, workspaceRoot, processRunner, signal }) => {
    const operation = action.operation;
    if (operation.kind !== "cmake-configure") {
      return blockedResult("CMake configure input was invalid.");
    }
    const source = await resolveContainedPath(workspaceRoot, operation.cwd);
    const build = await resolveContainedPath(workspaceRoot, operation.buildDirectory);
    if (!await pathExists(path.join(source, "CMakeLists.txt"))) {
      return blockedResult("CMakeLists.txt was not found.");
    }
    const validation = await new ValidationEngine(processRunner).validate({
      kind: "cmake-configure",
      workspaceRoot,
      projectRoot: operation.cwd,
      buildDirectory: operation.buildDirectory,
      args: operation.args,
      ...(signal ? { signal } : {})
    });
    return validationToOperationResult(
      validation,
      [build],
      validation.status === "passed"
        ? undefined
        : {
            recoveryStatus: "partial",
            recoveryDetails: "Partial CMake configuration output may remain."
          }
    );
  },
  expectedOutcomes: ["CMake configures a project-local build directory."],
  postconditions: ["CMakeCache.txt exists.", "Configuration output was captured."],
  timeoutMs: 300_000,
  cancellationBehavior: "Terminate CMake configuration.",
  recoveryStrategy: "Do not remove partial build output automatically.",
  resultSchema: "status, commandCompleted, setupOperationCompleted, verificationStatus"
};

const buildValidationDefinition: OperationDefinition = {
  identifier: "build-validation",
  inputSchema: "executable, args[], cwd",
  validate: (operation) =>
    operation.kind === "build-validation" &&
    operation.executable === "cmake" &&
    Array.isArray(operation.args) &&
    operation.args.every((arg) => typeof arg === "string") &&
    typeof operation.cwd === "string",
  requiredPermissions: ["project-files", "host-process", "process-execution"],
  riskClassification: "critical",
  preconditions: ["workspace containment", "CMake build directory exists"],
  execute: async ({ action, workspaceRoot, processRunner, signal }) => {
    const operation = action.operation;
    if (operation.kind !== "build-validation") {
      return blockedResult("Build-validation input was invalid.");
    }
    const buildArgIndex = operation.args.indexOf("--build");
    const rawBuildDir = buildArgIndex >= 0 && operation.args[buildArgIndex + 1]
      ? operation.args[buildArgIndex + 1] ?? path.join(operation.cwd, "build")
      : path.join(operation.cwd, "build");
    const resolvedBuildDir = await resolveContainedPath(
      workspaceRoot,
      path.resolve(operation.cwd, rawBuildDir)
    );
    const validation = await new ValidationEngine(processRunner).validate({
      kind: "cmake-build",
      workspaceRoot,
      projectRoot: operation.cwd,
      buildDirectory: resolvedBuildDir,
      args: operation.args,
      ...(signal ? { signal } : {})
    });
    return validationToOperationResult(
      validation,
      [resolvedBuildDir],
      validation.status === "passed"
        ? undefined
        : {
            recoveryStatus: "partial",
            recoveryDetails: "Partial CMake build output may remain."
          }
    );
  },
  expectedOutcomes: ["The project build command completes."],
  postconditions: ["Build output was captured.", "The command exit code was recorded."],
  timeoutMs: 300_000,
  cancellationBehavior: "Terminate the build process.",
  recoveryStrategy: "Do not remove partial build output automatically.",
  resultSchema: "status, commandCompleted, setupOperationCompleted, verificationStatus"
};

const workspaceBootstrapDefinition: OperationDefinition = {
  identifier: "workspace-bootstrap",
  inputSchema: "packageManager, cwd",
  validate: (operation) =>
    operation.kind === "workspace-bootstrap" &&
    (operation.packageManager === "npm" ||
      operation.packageManager === "pnpm" ||
      operation.packageManager === "yarn" ||
      operation.packageManager === "bun") &&
    typeof operation.cwd === "string",
  requiredPermissions: ["project-files", "network", "process-execution"],
  riskClassification: "high",
  preconditions: ["workspace root containment", "recognized package manager"],
  execute: async ({ action, workspaceRoot, processRunner, signal }) => {
    const operation = action.operation;
    if (operation.kind !== "workspace-bootstrap") {
      return blockedResult("Workspace bootstrap input was invalid.");
    }
    const manager = operation.packageManager;
    if (!isJavaScriptManager(manager)) {
      return blockedResult("Workspace bootstrap requires a JavaScript package manager.");
    }
    const lockfileName = javascriptLockfileName(manager);
    if (!await pathExists(path.join(operation.cwd, lockfileName))) {
      return blockedResult(
        `Workspace bootstrap requires an existing ${lockfileName} lockfile.`
      );
    }
    const args = javascriptInstallArgs(
      manager,
      manager === "yarn" ? await readYarnLock(operation.cwd) : undefined
    );
    const result = await processRunner.run({
      executable: manager,
      args,
      cwd: operation.cwd,
      workspaceRoot,
      timeoutMs: 300_000,
      ...(signal ? { signal } : {})
    });
    if (result.status !== "succeeded") {
      return processResult(result, {
        affectedFiles: action.affectedFiles,
        setupOperationCompleted: false,
        verificationStatus: "failed",
        verificationDetails: "Workspace bootstrap command failed."
      });
    }
    const verify = await processRunner.run({
      executable: manager,
      args: javascriptVerifyArgs(manager),
      cwd: operation.cwd,
      workspaceRoot,
      timeoutMs: 60_000,
      ...(signal ? { signal } : {})
    });
    const verified = verify.status === "succeeded";
    return {
      ...processResult(result, {
      affectedFiles: action.affectedFiles,
      setupOperationCompleted: true,
      verificationStatus: verified ? "verified" : "failed",
      verificationDetails: verified
        ? "Workspace bootstrap installation state was verified."
        : "Workspace bootstrap installation verification failed."
      }),
      stdout: `${result.stdout}${verify.stdout}`,
      stderr: `${result.stderr}${verify.stderr}`
    };
  },
  expectedOutcomes: ["Workspace dependencies are installed without lifecycle scripts."],
  postconditions: ["The package-manager command completed.", "Output was captured."],
  timeoutMs: 300_000,
  cancellationBehavior: "Terminate workspace bootstrap.",
  recoveryStrategy: "No automatic rollback is guaranteed.",
  resultSchema: "status, commandCompleted, setupOperationCompleted, verificationStatus"
};

const scriptRunDefinition: OperationDefinition = {
  identifier: "script-run",
  inputSchema: "packageManager, script, cwd",
  validate: (operation) =>
    operation.kind === "script-run" &&
    isJavaScriptManager(operation.packageManager) &&
    typeof operation.script === "string" &&
    operation.script.length > 0 &&
    typeof operation.cwd === "string",
  requiredPermissions: ["host-process", "process-execution"],
  riskClassification: "critical",
  preconditions: ["explicit host-process approval", "workspace containment"],
  execute: async ({ action, workspaceRoot, processRunner, signal }) => {
    const operation = action.operation;
    if (operation.kind !== "script-run" ||
        !isJavaScriptManager(operation.packageManager)) {
      return blockedResult("Project script input was invalid.");
    }
    const validation = await new ValidationEngine(processRunner).validate({
      kind: "script",
      workspaceRoot,
      projectRoot: operation.cwd,
      packageManager: operation.packageManager,
      script: operation.script,
      allowHostProcessExecution: true,
      ...(signal ? { signal } : {})
    });
    return validationToOperationResult(
      validation,
      [path.join(operation.cwd, "package.json")]
    );
  },
  expectedOutcomes: ["The explicitly approved project script completes."],
  postconditions: ["Script output was captured.", "The script exit status was verified."],
  timeoutMs: 300_000,
  cancellationBehavior: "Terminate the project script process.",
  recoveryStrategy: "No automatic rollback is guaranteed.",
  resultSchema: "status, commandCompleted, setupOperationCompleted, verificationStatus"
};

const compilerDetectionDefinition: OperationDefinition = {
  identifier: "compiler-detection",
  inputSchema: "executables[], cwd",
  validate: (operation) =>
    operation.kind === "compiler-detection" &&
    Array.isArray(operation.executables) &&
    operation.executables.every((executable) => typeof executable === "string") &&
    typeof operation.cwd === "string",
  requiredPermissions: ["read-only", "process-execution"],
  riskClassification: "informational",
  preconditions: ["workspace containment", "allowlisted compiler executable", "generated smoke source only"],
  execute: async ({ action, workspaceRoot, processRunner, signal }) => {
    const operation = action.operation;
    if (operation.kind !== "compiler-detection") {
      return blockedResult("Compiler detection input was invalid.");
    }
    const validation = await new ValidationEngine(processRunner).validate({
      kind: "compiler-detection",
      workspaceRoot,
      projectRoot: operation.cwd,
      ...(signal ? { signal } : {})
    });
    return validationToOperationResult(validation, []);
  },
  expectedOutcomes: ["At least one supported C/C++ compiler and linker can build a generated smoke program."],
  postconditions: ["Compiler version output was captured.", "A generated smoke executable was linked and temporary files were removed."],
  timeoutMs: 120_000,
  cancellationBehavior: "Terminate compiler probes.",
  recoveryStrategy: "No recovery is necessary.",
  resultSchema: "status, commandCompleted, verificationStatus"
};

const pythonValidationDefinition: OperationDefinition = {
  identifier: "python-validation",
  inputSchema: "executable, args[], cwd",
  validate: (operation) =>
    operation.kind === "python-validation" &&
    (operation.executable === "python" || operation.executable === "python3") &&
    Array.isArray(operation.args) &&
    operation.args.every((arg) => typeof arg === "string") &&
    typeof operation.cwd === "string",
  requiredPermissions: ["host-process", "process-execution"],
  riskClassification: "critical",
  preconditions: ["explicit host-process approval", "workspace containment"],
  execute: async ({ action, workspaceRoot, processRunner, signal }) => {
    const operation = action.operation;
    if (operation.kind !== "python-validation") {
      return blockedResult("Python validation input was invalid.");
    }
    const validation = await new ValidationEngine(processRunner).validate({
      kind: "python-command",
      workspaceRoot,
      projectRoot: operation.cwd,
      executable: operation.executable,
      args: operation.args,
      allowHostProcessExecution: true,
      ...(signal ? { signal } : {})
    });
    return validationToOperationResult(validation, [operation.cwd]);
  },
  expectedOutcomes: ["The explicitly approved Python validation command completes."],
  postconditions: ["Validation output was captured.", "The command exit status was verified."],
  timeoutMs: 300_000,
  cancellationBehavior: "Terminate the Python validation process.",
  recoveryStrategy: "No automatic rollback is guaranteed.",
  resultSchema: "status, commandCompleted, setupOperationCompleted, verificationStatus"
};

async function executeJavaScriptInstall(
  operation: JavaScriptInstallOperation,
  context: OperationExecutionContext
): Promise<OperationExecutionResult> {
  const projectRoot = operation.cwd;
  const manager = operation.packageManager;
  const manifest = path.join(projectRoot, "package.json");
  if (!await pathExists(manifest)) {
    return blockedResult("package.json was not found.");
  }
  let packageJson: Record<string, unknown>;
  try {
    packageJson = JSON.parse(await fs.readFile(manifest, "utf8")) as Record<string, unknown>;
  } catch (error) {
    return blockedResult(
      `package.json could not be parsed: ${error instanceof Error ? error.message : "invalid JSON"}`
    );
  }
  const packageManagerField = typeof packageJson.packageManager === "string"
    ? packageJson.packageManager
    : undefined;
  if (packageManagerField && !packageManagerField.startsWith(`${manager}@`)) {
    return blockedResult(
      `packageManager declares ${packageManagerField}, not ${manager}.`
    );
  }
  const lockfiles = {
    npm: "package-lock.json",
    pnpm: "pnpm-lock.yaml",
    yarn: "yarn.lock",
    bun: "bun.lock"
  } as const;
  const expectedLock = lockfiles[manager];
  const conflicting = await Promise.all(
    Object.entries(lockfiles)
      .filter(([key]) => key !== manager)
      .map(async ([, file]) => ({
        file,
        exists: await pathExists(path.join(projectRoot, file))
      }))
  );
  if (conflicting.some((candidate) => candidate.exists)) {
    return blockedResult("A conflicting package-manager lockfile was detected.");
  }
  const lockfile = path.join(projectRoot, expectedLock);
  const lockfileExisted = await pathExists(lockfile);
  if (!lockfileExisted) {
    return blockedResult(
      `${manager} installation requires an existing ${expectedLock} lockfile.`
    );
  }
  const manifestSnapshot = await context.recoveryManager.createSnapshot(
    context.workspaceRoot,
    manifest,
    createWorkspaceIdentity(context.workspaceRoot)
  );
  const lockSnapshot = lockfileExisted
    ? await context.recoveryManager.createSnapshot(
        context.workspaceRoot,
        lockfile,
        createWorkspaceIdentity(context.workspaceRoot)
      )
    : undefined;
  const args = javascriptInstallArgs(manager, await readYarnLock(projectRoot));
  const result = await context.processRunner.run({
    executable: manager,
    args,
    cwd: projectRoot,
    workspaceRoot: context.workspaceRoot,
    timeoutMs: 300_000,
    ...(context.signal ? { signal: context.signal } : {})
  });
  const manifestUnchanged = await context.recoveryManager.verifyUnchanged(
    manifestSnapshot,
    context.workspaceRoot
  );
  const affectedFiles = [manifest];
  if (lockfileExisted || await pathExists(lockfile)) {
    affectedFiles.push(lockfile);
  }
  if (!manifestUnchanged) {
    return {
      ...processResult(result, {
        affectedFiles,
        setupOperationCompleted: false,
        verificationStatus: "failed",
        verificationDetails: "package.json changed unexpectedly."
      }),
      recoveryStatus: "unavailable",
      recoveryDetails: "The manifest change was not automatically reconciled."
    };
  }
  if (result.status !== "succeeded") {
    if (lockSnapshot) {
      let lockExistsNow = false;
      let currentContent: Buffer | undefined;
      try {
        currentContent = await fs.readFile(lockfile);
        lockExistsNow = true;
      } catch (error) {
        if (!isErrorCode(error, "ENOENT")) {
          return {
            ...processResult(result, {
              affectedFiles,
              setupOperationCompleted: false,
              verificationStatus: "failed",
              verificationDetails: "The install command failed and lockfile state could not be inspected."
            }),
            recoveryStatus: "unavailable",
            recoveryDetails: "Lockfile could not be read for recovery; node_modules and external side effects were not rolled back."
          };
        }
      }
      if (!lockExistsNow) {
        try {
          const original = Buffer.from(lockSnapshot.contentBase64, "base64");
          await writeFileSafely(context.workspaceRoot, lockfile, original, true);
          return {
            ...processResult(result, {
              affectedFiles,
              setupOperationCompleted: false,
              verificationStatus: "failed",
              verificationDetails: "The install command failed; the missing lockfile was restored from snapshot."
            }),
            recoveryStatus: "partial",
            recoveryDetails: "The deleted lockfile was restored; node_modules and external side effects were not rolled back."
          };
        } catch {
          return {
            ...processResult(result, {
              affectedFiles,
              setupOperationCompleted: false,
              verificationStatus: "failed",
              verificationDetails: "The install command failed and the deleted lockfile could not be restored."
            }),
            recoveryStatus: "blocked",
            recoveryDetails: "Lockfile restoration failed; node_modules and external side effects were not rolled back."
          };
        }
      }
      if (currentContent && hash(currentContent) === lockSnapshot.originalHash) {
        return {
          ...processResult(result, {
            affectedFiles,
            setupOperationCompleted: false,
            verificationStatus: "failed",
            verificationDetails: "The package-manager install command failed."
          }),
          recoveryStatus: "partial",
          recoveryDetails: "The lockfile was unchanged; node_modules and external side effects were not rolled back."
        };
      }
      try {
        await context.recoveryManager.restore(
          lockSnapshot,
          hash(currentContent!),
          context.workspaceRoot
        );
      } catch {
        return {
          ...processResult(result, {
            affectedFiles,
            setupOperationCompleted: false,
            verificationStatus: "failed",
            verificationDetails: "The install command failed and lockfile recovery was blocked."
          }),
          recoveryStatus: "blocked",
          recoveryDetails: "The lockfile changed concurrently."
        };
      }
    } else if (await pathExists(lockfile)) {
      await fs.rm(lockfile, { force: true });
    }
    return {
      ...processResult(result, {
        affectedFiles,
        setupOperationCompleted: false,
        verificationStatus: "failed",
        verificationDetails: "The package-manager install command failed."
      }),
      recoveryStatus: "partial",
      recoveryDetails: lockSnapshot
        ? "The lockfile was restored; node_modules and external side effects were not rolled back."
        : "The new lockfile was removed; node_modules and external side effects were not rolled back."
    };
  }
  const validation = await new ValidationEngine(context.processRunner).validate({
    kind: "javascript",
    workspaceRoot: context.workspaceRoot,
    projectRoot,
    packageManager: manager,
    ...(context.signal ? { signal: context.signal } : {})
  });
  const verified = validation.status === "passed";
  return {
    ...processResult(result, {
      affectedFiles,
      setupOperationCompleted: true,
      verificationStatus: verified ? "verified" : "failed",
      verificationDetails: verified
        ? "The package-manager installation state was verified."
        : `Installation verification failed: ${validation.details}`
    }),
    stdout: `${result.stdout}${validation.checks.map((check) => check.stdout ?? "").join("\n")}`,
    stderr: `${result.stderr}${validation.checks.map((check) => check.stderr ?? "").join("\n")}`,
    recoveryStatus: "none"
  };
}

async function executePythonInstall(
  operation: PythonInstallOperation,
  context: OperationExecutionContext
): Promise<OperationExecutionResult> {
  const projectRoot = operation.cwd;
  const venv = path.join(projectRoot, ".venv");
  const python = await findVenvPython(venv);
  if (!python) {
    return blockedResult("The project-local virtual environment was not found.");
  }
  let args: string[];
  let executable: string;
  let envOverrides: Record<string, string> | undefined;
  if (operation.packageManager === "pip") {
    const requirements = path.join(projectRoot, "requirements.txt");
    if (!await pathExists(requirements)) {
      return blockedResult("pip setup requires a requirements.txt file.");
    }
    const requirementsText = await fs.readFile(requirements, "utf8");
    if (!arePipRequirementsSafe(requirementsText)) {
      return blockedResult(
        "pip requirements contain pip options, continuations, editable/include directives, or direct-source entries. These are blocked so the file cannot override Nexwork's binary-only install policy."
      );
    }
    executable = python;
    args = [
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      "--no-input",
      "--only-binary=:all:",
      "-r",
      requirements
    ];
    envOverrides = { PIP_NO_INPUT: "1", PIP_DISABLE_PIP_VERSION_CHECK: "1" };
  } else if (operation.packageManager === "uv") {
    const lock = path.join(projectRoot, "uv.lock");
    if (!await pathExists(lock)) {
      return blockedResult("uv setup requires an existing uv.lock file.");
    }
    executable = "uv";
    args = ["sync", "--frozen", "--no-install-project", "--no-build"];
    envOverrides = { UV_PROJECT_ENVIRONMENT: venv };
  } else {
    const lock = path.join(projectRoot, "poetry.lock");
    if (!await pathExists(lock)) {
      return blockedResult("Poetry setup requires an existing poetry.lock file.");
    }
    executable = "poetry";
    args = ["install", "--only", "main", "--no-root", "--no-interaction", "--no-ansi"];
    envOverrides = {
      POETRY_VIRTUALENVS_IN_PROJECT: "true",
      POETRY_VIRTUALENVS_CREATE: "false"
    };
  }
  const result = await context.processRunner.run({
    executable,
    args,
    cwd: projectRoot,
    workspaceRoot: context.workspaceRoot,
    timeoutMs: 300_000,
    ...(envOverrides ? { envOverrides } : {}),
    ...(context.signal ? { signal: context.signal } : {})
  });
  if (result.status !== "succeeded") {
    return {
      ...processResult(result, {
      affectedFiles: [venv],
      setupOperationCompleted: false,
      verificationStatus: "failed",
      verificationDetails: "The Python dependency command failed."
      }),
      recoveryStatus: "unavailable",
      recoveryDetails: "Python environment and external side effects were not rolled back."
    };
  }
  const validation = await new ValidationEngine(context.processRunner).validate({
    kind: "python",
    workspaceRoot: context.workspaceRoot,
    projectRoot,
    packageManager: operation.packageManager,
    allowHostProcessExecution: false,
    ...(context.signal ? { signal: context.signal } : {})
  });
  const verified = validation.status === "passed";
  return {
    ...processResult(result, {
      affectedFiles: [venv],
      setupOperationCompleted: true,
      verificationStatus: verified ? "verified" : "failed",
      verificationDetails: verified
        ? "The project-local Python environment passed dependency consistency checks."
        : `Python dependency verification failed: ${validation.details}`
    }),
    stdout: `${result.stdout}${validation.checks.map((check) => check.stdout ?? "").join("\n")}`,
    stderr: `${result.stderr}${validation.checks.map((check) => check.stderr ?? "").join("\n")}`,
    recoveryStatus: "none"
  };
}

export function arePipRequirementsSafe(text: string): boolean {
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("-") || /(?:^|\s)-{1,2}[A-Za-z]/u.test(line)) return false;
    if (line.endsWith("\\")) return false;
    if (/^(?:git\+|hg\+|svn\+|bzr\+|https?:\/\/|file:)/iu.test(line) ||
        line.includes(" @ ")) return false;
  }
  return true;
}

function javascriptInstallArgs(
  manager: "npm" | "pnpm" | "yarn" | "bun",
  yarnLock: string | undefined
): string[] {
  if (manager === "npm") {
    return ["ci", "--ignore-scripts", "--no-audit", "--no-fund"];
  }

  if (manager === "pnpm") {
    return ["install", "--ignore-scripts", "--frozen-lockfile"];
  }

  if (manager === "bun") {
    return ["install", "--ignore-scripts", "--frozen-lockfile"];
  }
  const berry = yarnLock?.includes("__metadata:");
  return berry
    ? ["install", "--immutable", "--mode=skip-builds"]
    : ["install", "--ignore-scripts", "--frozen-lockfile"];
}

function javascriptLockfileName(manager: JavaScriptManager): string {
  const names: Record<JavaScriptManager, string> = {
    npm: "package-lock.json",
    pnpm: "pnpm-lock.yaml",
    yarn: "yarn.lock",
    bun: "bun.lock"
  };
  return names[manager];
}

function isJavaScriptManager(manager: string): manager is JavaScriptManager {
  return manager === "npm" ||
    manager === "pnpm" ||
    manager === "yarn" ||
    manager === "bun";
}

function isPythonManager(manager: string): manager is PythonManager {
  return manager === "pip" || manager === "uv" || manager === "poetry";
}

function javascriptVerifyArgs(manager: "npm" | "pnpm" | "yarn" | "bun"): string[] {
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

async function readYarnLock(projectRoot: string): Promise<string | undefined> {
  const lock = path.join(projectRoot, "yarn.lock");
  try {
    return await fs.readFile(lock, "utf8");
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

function processResult(
  result: ProcessResult,
  details: {
    affectedFiles: string[];
    setupOperationCompleted: boolean;
    verificationStatus: VerificationStatus;
    verificationDetails: string;
  }
): OperationExecutionResult {
  const completed = result.exitCode !== undefined ||
    result.status === "succeeded" ||
    result.status === "failed";
  return {
    status: result.status === "cancelled"
      ? "cancelled"
      : result.status === "succeeded" && details.verificationStatus !== "failed"
        ? "succeeded"
        : "failed",
    commandCompleted: completed,
    setupOperationCompleted: details.setupOperationCompleted,
    verificationStatus: details.verificationStatus,
    verificationDetails: details.verificationDetails,
    ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
    durationMs: result.durationMs,
    stdout: redactSecrets(result.stdout),
    stderr: redactSecrets(result.stderr),
    ...(result.error ? { error: redactSecrets(result.error) } : {}),
    affectedFiles: details.affectedFiles
  };
}

function validationToOperationResult(
  report: ValidationReport,
  affectedFiles: string[],
  recovery?: {
    recoveryStatus: "partial";
    recoveryDetails: string;
  }
): OperationExecutionResult {
  const checks = report.checks;
  const commandCompleted = checks.some((check) =>
    check.commandCompleted === true
  );
  const status = report.status === "passed"
    ? "succeeded"
    : report.status === "skipped"
      ? "cancelled"
      : report.status === "blocked"
        ? "blocked"
        : "failed";
  const verificationStatus = report.status === "passed"
    ? "verified"
    : report.status === "unknown" || report.status === "skipped"
      ? "unavailable"
      : "failed";
  const exitCode = [...checks].reverse().find((check) => check.exitCode !== undefined)?.exitCode;
  return {
    status,
    commandCompleted,
    setupOperationCompleted: report.status === "passed",
    verificationStatus,
    verificationDetails: report.details,
    ...(exitCode !== undefined ? { exitCode } : {}),
    stdout: checks.map((check) => check.stdout ?? "").join("\n"),
    stderr: checks.map((check) => check.stderr ?? "").join("\n"),
    ...(report.status !== "passed"
      ? { error: report.checks.map((check) => check.details).join(" ") }
      : {}),
    affectedFiles,
    ...(recovery ?? {})
  };
}

function blockedResult(reason: string): OperationExecutionResult {
  return {
    status: "blocked",
    commandCompleted: false,
    setupOperationCompleted: false,
    verificationStatus: "unavailable",
    verificationDetails: "The operation was blocked before execution.",
    stdout: "",
    stderr: "",
    error: reason,
    affectedFiles: []
  };
}

async function resolveContainedPath(workspaceRoot: string, target: string): Promise<string> {
  const workspace = await fs.realpath(workspaceRoot);
  const resolved = path.resolve(workspaceRoot, target);
  if (await pathExists(resolved)) {
    const targetStat = await fs.lstat(resolved);
    if (targetStat.isSymbolicLink()) {
      throw new Error("Symbolic-link targets are unsupported.");
    }
    const realTarget = await fs.realpath(resolved);
    if (!isWithinRoot(workspace, realTarget)) {
      throw new Error("Target path is outside the workspace.");
    }
    return realTarget;
  }
  let parent = path.dirname(resolved);
  while (!(await pathExists(parent))) {
    const next = path.dirname(parent);
    if (next === parent) {
      break;
    }
    parent = next;
  }
  const realParent = await fs.realpath(parent);
  if (!isWithinRoot(workspace, realParent)) {
    throw new Error("Target path is outside the workspace.");
  }
  return resolved;
}

async function listFiles(target: string): Promise<string[]> {
  if (!await pathExists(target)) {
    return [];
  }
  const entries = await fs.readdir(target, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listFiles(full));
    } else {
      files.push(full);
    }
  }
  return files;
}

async function findVenvPython(venv: string): Promise<string | undefined> {
  const candidates = [
    path.join(venv, "bin", "python"),
    path.join(venv, "Scripts", "python.exe")
  ];
  for (const candidate of candidates) {
    try {
      const info = await fs.stat(candidate);
      if (!info.isFile()) continue;
      if (process.platform !== "win32") {
        await fs.access(candidate, constants.X_OK);
      }
      return candidate;
    } catch (error) {
      if (isErrorCode(error, "ENOENT") || isErrorCode(error, "EACCES") || isErrorCode(error, "EPERM")) {
        continue;
      }
      throw error;
    }
  }
  return undefined;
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

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isBlankEnvironmentTemplateContent(content: string): boolean {
  const lines = content.split(/\r?\n/u).filter((line) => line.length > 0);
  const names = lines.map((line) => /^([A-Za-z_][A-Za-z0-9_]*)=$/u.exec(line)?.[1]);
  return names.length > 0 &&
    names.every((name): name is string => Boolean(name)) &&
    new Set(names.map((name) => name.toLowerCase())).size === names.length;
}

function isRealEnvironmentFile(target: string): boolean {
  const name = path.basename(target).toLowerCase();
  if (name === ".env.example" || name === ".env.sample" || name === ".env.template") {
    return false;
  }
  return name === ".env" || name.startsWith(".env.");
}

function createWorkspaceIdentity(workspaceRoot: string): string {
  return `workspace-${createHash("sha256")
    .update(path.resolve(workspaceRoot))
    .digest("hex")
    .slice(0, 20)}`;
}

function hash(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && error.code === code;
}

const managedRuntimeInstallDefinition: OperationDefinition = {
  identifier: "managed-runtime-install",
  inputSchema: "rustup/rust, fnm/node, uv/python, or mise exact stable runtime version, cwd",
  validate: (operation) => {
    if (operation.kind !== "managed-runtime-install" ||
        typeof operation.cwd !== "string" ||
        !isExactManagedRuntimeVersion(operation.version)) return false;
    switch (operation.entryId) {
      case "runtime.rust":
        return (operation.manager === "rustup" || operation.manager === "mise") && operation.tool === "rust";
      case "runtime.node":
        return (operation.manager === "fnm" || operation.manager === "mise") && operation.tool === "node";
      case "runtime.python":
        return (operation.manager === "uv" || operation.manager === "mise") && operation.tool === "python";
      default:
        return false;
    }
  },
  requiredPermissions: ["network", "process-execution"],
  riskClassification: "high",
  preconditions: [
    "the exact version manager executable is trusted",
    "an exact stable runtime version is pinned",
    "explicit approval is bound to this manager/tool/version tuple",
    "mise operations use --no-config and never run use, task, hook, or activation commands",
    "mise runtime verification sets MISE_AUTO_INSTALL=0 so a missing version cannot trigger a second unapproved install"
  ],
  execute: async ({ action, workspaceRoot, processRunner, signal }) => {
    const operation = action.operation;
    if (operation.kind !== "managed-runtime-install") {
      return blockedResult("Managed runtime input was invalid.");
    }
    let command: ReturnType<typeof buildManagedRuntimeInstallCommand>;
    let verificationCommand: ReturnType<typeof buildManagedRuntimeVerificationCommand>;
    try {
      command = buildManagedRuntimeInstallCommand(operation);
      verificationCommand = buildManagedRuntimeVerificationCommand(operation);
    } catch (error) {
      return blockedResult(error instanceof Error ? error.message : "Managed runtime target rejected.");
    }
    const runtimeName = operation.tool === "rust" ? "Rust" : operation.tool === "node" ? "Node.js" : "Python";
    const install = await processRunner.run({
      executable: command.executable,
      args: command.args,
      cwd: operation.cwd,
      workspaceRoot,
      timeoutMs: 15 * 60 * 1000,
      ...(signal ? { signal } : {})
    });
    const installStdout = redactSecrets(install.stdout);
    const installStderr = redactSecrets(install.stderr);
    if (install.status !== "succeeded") {
      return {
        status: install.status === "cancelled" ? "cancelled"
          : install.status === "blocked-by-policy" ? "blocked" : "failed",
        commandCompleted: false,
        setupOperationCompleted: false,
        verificationStatus: "unavailable",
        verificationDetails: `${operation.manager} did not complete the requested ${runtimeName} install; verification was not attempted.`,
        ...(install.exitCode !== undefined ? { exitCode: install.exitCode } : {}),
        durationMs: install.durationMs,
        stdout: installStdout,
        stderr: installStderr,
        error: install.error ?? installStderr ?? `${operation.manager} exited with status ${install.status}.`,
        affectedFiles: []
      };
    }

    const listingArgs = operation.manager === "rustup"
      ? ["toolchain", "list"]
      : operation.manager === "uv"
        ? ["python", "list", "--only-installed", "--managed-python", "--no-config", "--output-format", "json"]
        : operation.manager === "mise"
          ? ["--no-config", "ls", "--installed", "--json"]
          : ["list"];
    const listing = await processRunner.run({
      executable: operation.manager,
      args: listingArgs,
      cwd: operation.cwd,
      workspaceRoot,
      timeoutMs: 15_000,
      ...(signal ? { signal } : {})
    });
    const listed = listing.status === "succeeded"
      ? parseManagedToolVersions(operation.manager, listing.stdout + "\n" + listing.stderr)
      : [];
    const installed = listed.some((entry) =>
      entry.tool === operation.tool && entry.state === "installed" &&
      (entry.version === operation.version || entry.version.startsWith(`${operation.version}-`))
    );
    if (listing.status !== "succeeded" || !installed) {
      return {
        status: listing.status === "cancelled" ? "cancelled"
          : listing.status === "blocked-by-policy" ? "blocked" : "failed",
        commandCompleted: true,
        setupOperationCompleted: false,
        verificationStatus: "failed",
        verificationDetails: `${operation.manager} completed, but its installed-version inventory did not confirm ${runtimeName} ${operation.version}.`,
        ...(install.exitCode !== undefined ? { exitCode: install.exitCode } : {}),
        durationMs: install.durationMs + listing.durationMs,
        stdout: [installStdout, redactSecrets(listing.stdout)].filter(Boolean).join("\n"),
        stderr: [installStderr, redactSecrets(listing.stderr)].filter(Boolean).join("\n"),
        error: listing.error ?? `Installed ${runtimeName} version could not be confirmed.`,
        affectedFiles: []
      };
    }

    const verification = await processRunner.run({
      executable: verificationCommand.executable,
      args: verificationCommand.args,
      cwd: operation.cwd,
      workspaceRoot,
      timeoutMs: 30_000,
      ...(operation.manager === "mise" ? { envOverrides: { MISE_AUTO_INSTALL: "0" } } : {}),
      ...(signal ? { signal } : {})
    });
    const actualVersion = operation.tool === "rust"
      ? /rustc ([0-9]+[.][0-9]+[.][0-9]+)/u.exec(verification.stdout + "\n" + verification.stderr)?.[1]
      : operation.tool === "node"
        ? /^v?([0-9]+[.][0-9]+[.][0-9]+)$/u.exec(verification.stdout.trim())?.[1]
        : /Python\s+([0-9]+[.][0-9]+[.][0-9]+)/iu.exec(verification.stdout + "\n" + verification.stderr)?.[1];
    const verified = verification.status === "succeeded" && actualVersion === operation.version;
    return {
      status: verified ? "succeeded" : verification.status === "cancelled" ? "cancelled"
        : verification.status === "blocked-by-policy" ? "blocked" : "failed",
      commandCompleted: true,
      setupOperationCompleted: verified,
      verificationStatus: verified ? "verified" : "failed",
      verificationDetails: verified
        ? `${operation.manager} confirms ${runtimeName} ${operation.version}, and the manager executed its compiler/runtime at that exact version. ${operation.manager === "mise" ? "Mise was run with --no-config; project/global tool configuration, active shell selection and PATH were not changed." : operation.tool === "rust" ? "The global default toolchain was not changed." : operation.tool === "node" ? "The active shell version and PATH were not changed." : "No project dependencies were synced, and no global Python alias or PATH entry was created."}`
        : `${operation.manager} listed ${runtimeName} ${operation.version}, but exact runtime verification failed (reported ${actualVersion ?? "no parseable version"}).`,
      ...(install.exitCode !== undefined ? { exitCode: install.exitCode } : {}),
      durationMs: install.durationMs + listing.durationMs + verification.durationMs,
      stdout: [installStdout, redactSecrets(listing.stdout), redactSecrets(verification.stdout)].filter(Boolean).join("\n"),
      stderr: [installStderr, redactSecrets(listing.stderr), redactSecrets(verification.stderr)].filter(Boolean).join("\n"),
      ...(!verified ? { error: verification.error ?? `${runtimeName} verification did not match the requested exact version.` } : {}),
      affectedFiles: []
    };
  },
  expectedOutcomes: ["The exact managed runtime is installed and can be executed through its existing version manager."],
  postconditions: ["The manager's installed-version inventory includes the exact runtime.", "The manager executes the runtime at the exact requested version.", "The active shell version, default alias and PATH remain unchanged."],
  timeoutMs: 15 * 60 * 1000,
  cancellationBehavior: "Terminate the manager process tree and preserve truthful partial-install state.",
  recoveryStrategy: "No automatic rollback; remove the exact installed runtime manually through its version manager if required.",
  resultSchema: "status, commandCompleted, setupOperationCompleted, verificationStatus, verificationDetails"
};

const environmentProvisionDefinition: OperationDefinition = {
  identifier: "environment-provision",
  inputSchema: "entryId, displayName, platform, manager, packageId, requiresElevation, probeIds[], cwd, version?",
  validate: (operation) => {
    if (operation.kind !== "environment-provision") return false;
    try {
      buildPackageCommand({
        id: "validate",
        entryId: operation.catalogEntryId ?? operation.entryId,
        displayName: operation.displayName,
        platform: operation.platform,
        manager: operation.manager,
        packageId: operation.packageId,
        ...(operation.additionalPackageIds ? { additionalPackageIds: operation.additionalPackageIds } : {}),
        requiresElevation: operation.requiresElevation,
        ...(operation.version ? { version: operation.version } : {}),
        prerequisites: [],
        risk: operation.requiresElevation ? "critical" : "high",
        networkAccess: "required",
        executesThirdPartyCode: true,
        securityDisclosure: ""
      }, PROVISIONING_CATALOG);
      if (!Array.isArray(operation.probeIds) ||
          !operation.probeIds.every((id) => typeof id === "string")) {
        return false;
      }
      const logicalEntry = findCatalogEntry(operation.entryId);
      const providerEntryId = operation.catalogEntryId ?? operation.entryId;
      const providerEntry = findCatalogEntry(providerEntryId);
      if (!logicalEntry || !providerEntry) return false;
      const allowedProviders = logicalEntry.providerAlternatives ?? [logicalEntry.id];
      if (!allowedProviders.includes(providerEntryId)) return false;
      const expectedProbeIds = providerEntry.probeIds ?? [];
      const suppliedProbeIds = new Set(operation.probeIds);
      return expectedProbeIds.length > 0 &&
        suppliedProbeIds.size === operation.probeIds.length &&
        suppliedProbeIds.size === expectedProbeIds.length &&
        expectedProbeIds.every((probeId) => suppliedProbeIds.has(probeId));
    } catch {
      return false;
    }
  },
  requiredPermissions: ["network", "process-execution"],
  riskClassification: "high",
  preconditions: [
    "curated package catalogue match",
    "explicit user approval bound to exact package mapping",
    "elevated host confirmation when requiresElevation is true"
  ],
  execute: async ({ action, workspaceRoot, processRunner, toolchainProbe, signal, elevatedHostConfirmed }) => {
    const operation = action.operation;
    if (operation.kind !== "environment-provision") {
      return blockedResult("Environment provisioning operation input was invalid.");
    }
    if (operation.requiresElevation && !elevatedHostConfirmed) {
      return blockedResult(
        "This package requires administrator/root privileges. Nexwork will not invoke sudo, UAC, or an elevation prompt. Start the host with the required privileges only if you explicitly choose to do so."
      );
    }
    let command: { executable: string; args: string[] };
    try {
      command = buildPackageCommand({
        id: action.id,
        entryId: operation.catalogEntryId ?? operation.entryId,
        displayName: operation.displayName,
        platform: operation.platform,
        manager: operation.manager,
        packageId: operation.packageId,
        ...(operation.additionalPackageIds ? { additionalPackageIds: operation.additionalPackageIds } : {}),
        requiresElevation: operation.requiresElevation,
        ...(operation.version ? { version: operation.version } : {}),
        prerequisites: action.prerequisites,
        risk: operation.requiresElevation ? "critical" : "high",
        networkAccess: "required",
        executesThirdPartyCode: true,
        securityDisclosure: action.securityDisclosure
      }, PROVISIONING_CATALOG);
    } catch (error) {
      return blockedResult(error instanceof Error ? error.message : "Provisioning action failed catalogue validation.");
    }
    const result = await processRunner.run({
      executable: command.executable,
      args: command.args,
      cwd: operation.cwd,
      workspaceRoot,
      timeoutMs: 15 * 60 * 1000,
      ...(operation.manager === "brew"
        ? { envOverrides: { HOMEBREW_NO_INSTALL_UPGRADE: "1" } }
        : {}),
      ...(signal ? { signal } : {})
    });
    const stdout = redactSecrets(result.stdout);
    const stderr = redactSecrets(result.stderr);
    if (result.status !== "succeeded") {
      return {
        status: result.status === "cancelled" ? "cancelled" : result.status === "blocked-by-policy" ? "blocked" : "failed",
        commandCompleted: false,
        setupOperationCompleted: false,
        verificationStatus: "unavailable",
        verificationDetails: "Post-install verification skipped because the package manager did not complete cleanly.",
        ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
        durationMs: result.durationMs,
        stdout,
        stderr,
        error: result.error ?? (stderr || `Package manager exited with status ${result.status}.`),
        affectedFiles: []
      };
    }
    if (operation.probeIds.length === 0) {
      return {
        status: "failed",
        commandCompleted: true,
        setupOperationCompleted: false,
        verificationStatus: "unavailable",
        verificationDetails: "Package manager exited 0, but no registered read-only verification probe exists for this catalogue entry.",
        ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
        durationMs: result.durationMs,
        stdout,
        stderr,
        affectedFiles: []
      };
    }
    const checks = await Promise.all(operation.probeIds.map((probeId) =>
      toolchainProbe.probeTool(probeId, workspaceRoot, undefined, signal)
    ));
    const requestedVersion = operation.version ? normalizePinnedVersion(operation.version) : undefined;
    const hasVersionMismatch = Boolean(requestedVersion && checks.some((check) =>
      check.status !== "available" || normalizePinnedVersion(check.version ?? "") !== requestedVersion
    ));
    const verified = checks.every((check) => check.status === "available") && !hasVersionMismatch;
    const hasMissingAfterInstall = checks.some((check) => check.status === "unavailable");
    const summary = checks.map((check) => `${check.tool}: ${check.status}${check.version ? ` (${check.version})` : ""}`).join("; ");
    return {
      status: verified ? "succeeded" : "failed",
      commandCompleted: true,
      setupOperationCompleted: verified,
      verificationStatus: verified ? "verified" : "failed",
      verificationDetails: verified
        ? `Installed ${operation.packageId}${requestedVersion ? ` at exact version ${requestedVersion}` : ""}; post-install verification passed (${summary}).`
        : hasVersionMismatch
          ? `Package manager completed, but read-only probes did not confirm exact version ${requestedVersion} (${summary}).`
        : hasMissingAfterInstall
          ? `Package manager completed, but post-install verification failed (${summary}). If the installer updated PATH, reload VS Code and scan again.`
          : `Package manager completed, but post-install verification failed (${summary}).`,
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      durationMs: result.durationMs,
      stdout,
      stderr,
      ...(!verified ? { error: `Post-install verification failed (${summary}).` } : {}),
      affectedFiles: []
    };
  },
  expectedOutcomes: ["The curated package is installed and verified by registered read-only probes."],
  postconditions: ["Registered read-only probes confirm the tool is available."],
  timeoutMs: 15 * 60 * 1000,
  cancellationBehavior: "Terminate the package manager process tree.",
  recoveryStrategy: "No automatic rollback; remove the package manually via the package manager if needed.",
  resultSchema: "status, commandCompleted, setupOperationCompleted, verificationStatus, verificationDetails"
};
