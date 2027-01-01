import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { ApprovalManager } from "./approval.js";
import type { OperationJournal } from "./journal.js";
import { ExecutionPolicy } from "./policy.js";
import { ProcessRunner } from "./processRunner.js";
import { OperationRegistry } from "./operationRegistry.js";
import { RecoverySnapshotManager } from "./recovery.js";
import { ToolchainProbe } from "./toolchainProbe.js";
import type {
  ApprovalRecord,
  ExecutionOperationResult,
  ExecutionProgress,
  ExecutionRequest,
  ExecutionRun,
  ExecutionRunStatus,
  JournalStatus,
  OperationJournalRecord
} from "./types.js";
import type {
  SetupPlan,
  SetupPlanAction
} from "../planner/types.js";
import { throwIfAborted } from "../performance.js";
import { randomBytes } from "node:crypto";
import { buildPackageCommand, PROVISIONING_CATALOG } from "./provisioning.js";
import { buildManagedRuntimeInstallCommand } from "./managedRuntime.js";
import { assertRepairStateTransition } from "../repair/stateMachine.js";
import type { RepairActionState } from "../repair/types.js";

export interface ExecutionCoordinatorOptions {
  processRunner?: ProcessRunner;
  toolchainProbe?: ToolchainProbe;
  policy?: ExecutionPolicy;
  approvalManager?: ApprovalManager;
  journal?: OperationJournal;
  operationRegistry?: OperationRegistry;
  recoverySnapshotManager?: RecoverySnapshotManager;
  planStateValidator?: (plan: SetupPlan, signal?: AbortSignal) => Promise<boolean>;
  provisionActionStateValidator?: (
    plan: SetupPlan,
    action: SetupPlanAction,
    signal?: AbortSignal
  ) => Promise<boolean>;
  /** Optional host-elevation check (defaults to POSIX getuid() === 0, false on Windows). */
  isHostElevated?: () => boolean;
  now?: () => Date;
}

export class ExecutionCoordinator {
  private readonly options: ExecutionCoordinatorOptions;
  private readonly processRunner: ProcessRunner;
  private readonly toolchainProbe: ToolchainProbe;
  private readonly policy: ExecutionPolicy;
  private readonly approvalManager: ApprovalManager;
  private readonly journal: OperationJournal;
  private readonly operationRegistry: OperationRegistry;
  private readonly recoverySnapshotManager: RecoverySnapshotManager;
  private readonly planStateValidator:
    | ((plan: SetupPlan, signal?: AbortSignal) => Promise<boolean>)
    | undefined;
  private readonly provisionActionStateValidator:
    | ((plan: SetupPlan, action: SetupPlanAction, signal?: AbortSignal) => Promise<boolean>)
    | undefined;
  private readonly completedActionKeys = new Set<string>();
  private activeAbortController: AbortController | undefined;
  private executionInProgress = false;

  constructor(options: ExecutionCoordinatorOptions = {}) {
    this.options = options;
    this.processRunner = options.processRunner ?? new ProcessRunner();
    this.toolchainProbe = options.toolchainProbe ??
      new ToolchainProbe({ processRunner: this.processRunner });
    this.policy = options.policy ?? new ExecutionPolicy();
    this.approvalManager = options.approvalManager ??
      new ApprovalManager();
    this.journal = options.journal ??
      new InMemoryOperationJournal();
    this.operationRegistry = options.operationRegistry ?? new OperationRegistry();
    this.recoverySnapshotManager = options.recoverySnapshotManager ??
      new RecoverySnapshotManager(path.join(tmpdir(), "nexwork-recovery"));
    this.planStateValidator = options.planStateValidator;
    this.provisionActionStateValidator = options.provisionActionStateValidator;
  }

  private async recordOperationResult(
    action: SetupPlanAction,
    request: ExecutionRequest,
    result: ExecutionOperationResult,
    status: JournalStatus
  ): Promise<ExecutionOperationResult> {
    const record = createJournalRecord(
      result.operationId,
      request.plan.id,
      action.id,
      request.workspaceId,
      action,
      result.startedAt
    );
    await this.journal.append(record);
    const approval = result.approvalId
      ? request.approvals?.find((candidate) =>
          candidate.approvalId === result.approvalId
        )
      : undefined;
    await this.journal.update(result.operationId, {
      status,
      finishedAt: result.finishedAt,
      ...(result.error ? { error: result.error } : {}),
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.probeStatus ? { probeStatus: result.probeStatus } : {}),
      ...(approval ? { approval } : {})
    });
    const journalRecord = await this.journal.get(result.operationId);
    return {
      ...result,
      ...(journalRecord ? { journalRecord } : {})
    };
  }

  async executePlan(request: ExecutionRequest): Promise<ExecutionRun> {
    const startedAt = (this.options.now?.() ?? new Date()).toISOString();
    const runId = createRunId(request.plan.id, request.workspaceId, startedAt);
    const run: ExecutionRun = {
      runId,
      planId: request.plan.id,
      workspaceId: request.workspaceId,
      status: "running",
      startedAt,
      operations: [],
      progress: {
        completed: 0,
        total: request.plan.executionOrder.length
      },
      cancelled: false,
      actionStates: { ...(request.plan.repair?.actionStates ?? {}) }
    };
    const setActionState = (actionId: string, next: RepairActionState): void => {
      if (!run.actionStates) run.actionStates = {};
      const current = run.actionStates[actionId];
      if (!current) {
        run.actionStates[actionId] = next;
        return;
      }
      try {
        run.actionStates[actionId] = assertRepairStateTransition(current, next, actionId);
      } catch {
        // Keep the existing terminal state rather than masking a completed action.
      }
    };
    if (this.executionInProgress) {
      run.status = "blocked";
      run.error = "Another execution is already in progress.";
      run.finishedAt = (this.options.now?.() ?? new Date()).toISOString();
      return run;
    }
    this.executionInProgress = true;
    let abortListener: (() => void) | undefined;
    try {
      await this.journal.recoverInterrupted?.(
        (this.options.now?.() ?? new Date()).toISOString()
      );
    const controller = new AbortController();
    this.activeAbortController = controller;
    abortListener = (): void => controller.abort();
    request.signal?.addEventListener("abort", abortListener, { once: true });
    if (request.signal?.aborted) {
      controller.abort();
    }

    const validationError = validateExecutionRequest(request);
    if (validationError) {
      run.cancelled = controller.signal.aborted;
      run.status = controller.signal.aborted ? "cancelled" : "blocked";
      run.error = validationError;
      run.finishedAt = (this.options.now?.() ?? new Date()).toISOString();
      this.activeAbortController = undefined;
      this.executionInProgress = false;
      return run;
    }
    throwIfAborted(controller.signal, "Execution cancelled.");
    if (this.planStateValidator) {
      const planIsCurrent = await this.planStateValidator(request.plan, controller.signal);
      throwIfAborted(controller.signal, "Execution cancelled.");
      if (!planIsCurrent) {
        run.status = "blocked";
        run.error = "The workspace changed after the plan was generated.";
        run.finishedAt = (this.options.now?.() ?? new Date()).toISOString();
        this.activeAbortController = undefined;
        this.executionInProgress = false;
        return run;
      }
    }

    const failedActionIds = new Set<string>();
    const blockedActionIds = new Set<string>();
    const planBlockedIds = new Set(
      request.plan.blockedActions.map((blocked) => blocked.actionId)
    );
    const actionMap = new Map(request.plan.actions.map((action) => [action.id, action]));
    const preflightOnly = request.preflightOnly ?? true;

    for (const layer of request.plan.parallelGroups) {
      const preflightActions: string[] = [];
      const serialActions: string[] = [];
      const parallelActions: string[] = [];
      for (const actionId of layer) {
        const candidate = actionMap.get(actionId);
        if (candidate?.operation.kind === "read-only-check" ||
            candidate?.operation.kind === "compiler-detection") {
          preflightActions.push(actionId);
        } else if (candidate?.operation.kind === "environment-provision" ||
            candidate?.operation.kind === "managed-runtime-install") {
          serialActions.push(actionId);
        } else {
          parallelActions.push(actionId);
        }
      }
      const runSingle = async (actionId: string): Promise<ExecutionOperationResult> => {
        const action = actionMap.get(actionId);
        if (!action) {
          return createBlockedResult(
            actionId,
            request.plan.id,
            request.workspaceId,
            "Action was absent from the validated plan.",
            startedAt
          );
        }
        const prerequisiteFailure = action.prerequisites.some((prerequisite) =>
          failedActionIds.has(prerequisite) || blockedActionIds.has(prerequisite)
        );
        if (prerequisiteFailure) {
          const blocked = createBlockedResult(
            action.id,
            request.plan.id,
            request.workspaceId,
            "A prerequisite action failed or was blocked.",
            startedAt
          );
          blockedActionIds.add(action.id);
          setActionState(action.id, "blocked");
          return this.recordOperationResult(
            action,
            request,
            blocked,
            "blocked"
          );
        }
        return this.executeAction(
          action,
          request,
          controller.signal,
          planBlockedIds.has(action.id),
          preflightOnly,
          setActionState
        );
      };

      const settleActions = async (actionIds: readonly string[]): Promise<ExecutionOperationResult[]> => {
        const settled = await Promise.allSettled(actionIds.map(async (actionId) => {
          try {
            return await runSingle(actionId);
          } catch (error) {
            // A failed sibling must stop other in-flight operations before this
            // layer can unwind; the all-settled wait below prevents orphan work.
            controller.abort();
            throw error;
          }
        }));
        const rejected = settled.find((result) => result.status === "rejected");
        if (rejected?.status === "rejected") throw rejected.reason;
        return settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      };

      // Read-only checks form the layer's automatic preflight stage. Await them
      // before launching any mutating action in the same dependency layer.
      const preflightResults = await settleActions(preflightActions);
      const parallelResults = controller.signal.aborted
        ? []
        : await settleActions(parallelActions);
      // Package managers commonly share global locks; serialize provisioning actions inside each layer.
      const serialResults: ExecutionOperationResult[] = [];
      if (!controller.signal.aborted) {
        for (const actionId of serialActions) {
          serialResults.push(await runSingle(actionId));
          if (controller.signal.aborted) break;
        }
      }
      const results = [...preflightResults, ...parallelResults, ...serialResults];

      for (const result of results) {
        run.operations.push(result);
        run.progress.completed += 1;
        run.currentActionId = result.actionId;
        if (result.status === "failed" || result.status === "cancelled") {
          failedActionIds.add(result.actionId);
          setActionState(
            result.actionId,
            result.status === "cancelled"
              ? "cancelled"
              : result.commandCompleted && result.verificationStatus === "failed"
                ? "verification_failed"
                : "failed"
          );
        } else if (result.status === "blocked" || result.status === "awaiting-approval") {
          blockedActionIds.add(result.actionId);
          setActionState(
            result.actionId,
            result.status === "awaiting-approval" ? "awaiting_approval" : "blocked"
          );
        } else if (result.status === "succeeded") {
          setActionState(result.actionId, "succeeded");
        }
        await request.onProgress?.({
          runId,
          planId: request.plan.id,
          currentActionId: result.actionId,
          completed: run.progress.completed,
          total: run.progress.total,
          status: run.status
        });
      }
      if (controller.signal.aborted) {
        run.cancelled = true;
        run.status = "cancelled";
        break;
      }
    }

    request.signal?.removeEventListener("abort", abortListener);
    this.activeAbortController = undefined;
    this.executionInProgress = false;
    run.finishedAt = (this.options.now?.() ?? new Date()).toISOString();
    if (run.status !== "cancelled") {
      run.status = determineRunStatus(run.operations);
    }
    return run;
    } catch (error) {
      const cancelled = request.signal?.aborted === true ||
        (error instanceof Error && error.name === "AbortError");
      run.cancelled = cancelled;
      run.status = cancelled ? "cancelled" : "blocked";
      run.error = error instanceof Error
        ? error.message
        : "Execution failed.";
      run.finishedAt = (this.options.now?.() ?? new Date()).toISOString();
      return run;
    } finally {
      if (abortListener) request.signal?.removeEventListener("abort", abortListener);
      this.executionInProgress = false;
      this.activeAbortController = undefined;
    }
  }

  cancel(): void {
    this.activeAbortController?.abort();
  }

  private async executeAction(
    action: SetupPlanAction,
    request: ExecutionRequest,
    signal: AbortSignal,
    planBlocked: boolean,
    preflightOnly: boolean,
    setActionState?: (actionId: string, next: RepairActionState) => void
  ): Promise<ExecutionOperationResult> {
    const startedAt = (this.options.now?.() ?? new Date()).toISOString();
    const operationId = createOperationId(request.plan.id, action.id, startedAt);
    const operationKey = `${request.plan.id}:${action.id}`;
    if (action.excluded) {
      return this.recordOperationResult(
        action,
        request,
        createSkippedResult(action.id, operationId, startedAt, "Action was excluded."),
        "skipped"
      );
    }
    if (planBlocked || action.blockedBy.length > 0) {
      return this.recordOperationResult(
        action,
        request,
        createBlockedResult(
        action.id,
        request.plan.id,
        request.workspaceId,
        action.blockedReason ?? "Action is blocked by the plan graph.",
        startedAt
        ),
        "blocked"
      );
    }
    if (this.completedActionKeys.has(operationKey)) {
      return this.recordOperationResult(
        action,
        request,
        createSkippedResult(action.id, operationId, startedAt, "Action was already executed."),
        "skipped"
      );
    }
    const priorSucceeded = (await this.journal.list()).some((record) =>
      record.planId === request.plan.id &&
      record.actionId === action.id &&
      record.status === "succeeded"
    );
    if (priorSucceeded) {
      return this.recordOperationResult(
        action,
        request,
        createSkippedResult(
          action.id,
          operationId,
          startedAt,
          "A successful operation for this plan action already exists."
        ),
        "skipped"
      );
    }

    const policyDecision = this.policy.evaluate(action.operation);
    const journalRecord = createJournalRecord(
      operationId,
      request.plan.id,
      action.id,
      request.workspaceId,
      action,
      startedAt
    );
    await this.journal.append(journalRecord);

    if (!policyDecision.allowed) {
      const result = createBlockedResult(
        action.id,
        request.plan.id,
        request.workspaceId,
        policyDecision.reason,
        startedAt
      );
      await this.journal.update(operationId, {
        status: "blocked",
        finishedAt: result.finishedAt,
        ...(result.error ? { error: result.error } : {})
      });
      return result;
    }

    if (action.operation.kind === "read-only-check" ||
        action.operation.kind === "compiler-detection") {
      await this.journal.update(operationId, { status: "running" });
      setActionState?.(action.id, "running");
      return this.executeRegisteredAction(
        action,
        request,
        operationId,
        startedAt,
        signal,
        undefined
      );
    }

    if (preflightOnly) {
      const result = createSkippedResult(
        action.id,
        operationId,
        startedAt,
        "Preflight mode only executes read-only checks."
      );
      await this.journal.update(operationId, {
        status: "skipped",
        finishedAt: result.finishedAt,
        ...(result.error ? { error: result.error } : {})
      });
      return result;
    }

    const approvalRequest = {
      workspaceId: request.workspaceId,
      planId: request.plan.id,
      planFingerprint: request.plan.stateFingerprint,
      actionId: action.id,
      operation: action.operation,
      risk: action.risk,
      scope: this.policy.approvalScope(action.operation)
    };
    const approval = request.approvals?.find((candidate) =>
      candidate.actionId === action.id
    );
    if (!approval || !this.approvalManager.validateApproval(approval, approvalRequest)) {
      const result = createAwaitingApprovalResult(
        action.id,
        operationId,
        startedAt,
        "A valid approval bound to this plan and operation is required."
      );
      await this.journal.update(operationId, {
        status: "awaiting-approval",
        finishedAt: result.finishedAt,
        ...(result.error ? { error: result.error } : {})
      });
      return result;
    }

    // Revalidate only this installer and its provider immediately before execution.
    // The complete workspace and dependency graph were already checked once at run entry.
    if (action.operation.kind === "environment-provision" ||
        action.operation.kind === "managed-runtime-install") {
      const provisionStateIsCurrent = this.provisionActionStateValidator
        ? await this.provisionActionStateValidator(request.plan, action, signal)
        : this.planStateValidator
          ? await this.planStateValidator(request.plan, signal)
          : true;
      throwIfAborted(signal, "Execution cancelled.");
      if (!provisionStateIsCurrent) {
        const result = createBlockedResult(
          action.id,
          request.plan.id,
          request.workspaceId,
          "Environment or workspace state changed before provisioning began.",
          startedAt
        );
        await this.journal.update(operationId, {
          status: "blocked",
          finishedAt: result.finishedAt,
          ...(result.error ? { error: result.error } : {})
        });
        return result;
      }
      if (action.operation.kind === "environment-provision" && action.operation.requiresElevation) {
        const hostElevated = this.options.isHostElevated
          ? this.options.isHostElevated()
          : (typeof process.getuid === "function" && process.getuid() === 0);
        if (!request.elevatedHostConfirmed || !hostElevated) {
          const result = createBlockedResult(
            action.id,
            request.plan.id,
            request.workspaceId,
            "Elevated installation requires both explicit host confirmation and an already-elevated process.",
            startedAt
          );
          await this.journal.update(operationId, {
            status: "blocked",
            finishedAt: result.finishedAt,
            ...(result.error ? { error: result.error } : {})
          });
          return result;
        }
      }
    }

    await this.journal.update(operationId, { status: "running" });
    setActionState?.(action.id, "approved");
    setActionState?.(action.id, "running");
    return this.executeRegisteredAction(
      action,
      request,
      operationId,
      startedAt,
      signal,
      approval
    );
  }

  private async executeRegisteredAction(
    action: SetupPlanAction,
    request: ExecutionRequest,
    operationId: string,
    startedAt: string,
    signal: AbortSignal,
    approval: ApprovalRecord | undefined
  ): Promise<ExecutionOperationResult> {
    let registryResult;
    try {
      registryResult = await this.operationRegistry.execute(action.operation, {
        workspaceRoot: request.plan.workspaceRoot,
        action,
        processRunner: this.processRunner,
        toolchainProbe: this.toolchainProbe,
        recoveryManager: this.recoverySnapshotManager,
        ...(signal ? { signal } : {}),
        ...(request.elevatedHostConfirmed !== undefined
          ? { elevatedHostConfirmed: request.elevatedHostConfirmed }
          : {}),
        ...(this.options.now ? { now: this.options.now } : {})
      });
    } catch (error) {
      registryResult = {
        status: "failed" as const,
        commandCompleted: false,
        setupOperationCompleted: false,
        verificationStatus: "unavailable" as const,
        verificationDetails: "The operation failed before a result could be verified.",
        stdout: "",
        stderr: "",
        error: error instanceof Error ? error.message : "Operation execution failed.",
        affectedFiles: []
      };
    }
    const finishedAt = (this.options.now?.() ?? new Date()).toISOString();
    const result: ExecutionOperationResult = {
      operationId,
      actionId: action.id,
      status: registryResult.status,
      startedAt,
      finishedAt,
      commandCompleted: registryResult.commandCompleted,
      setupOperationCompleted: registryResult.setupOperationCompleted,
      verificationStatus: registryResult.verificationStatus,
      ...(registryResult.exitCode !== undefined
        ? { exitCode: registryResult.exitCode }
        : {}),
      ...(registryResult.durationMs !== undefined
        ? { durationMs: registryResult.durationMs }
        : {}),
      stdout: registryResult.stdout,
      stderr: registryResult.stderr,
      ...(registryResult.error ? { error: registryResult.error } : {}),
      ...(registryResult.probeStatus ? { probeStatus: registryResult.probeStatus } : {}),
      ...(approval ? { approvalId: approval.approvalId } : {}),
      affectedFiles: registryResult.affectedFiles,
      ...(registryResult.verificationDetails
        ? { verificationDetails: registryResult.verificationDetails }
        : {}),
      ...(registryResult.recoveryStatus
        ? { recoveryStatus: registryResult.recoveryStatus }
        : {}),
      ...(registryResult.recoveryDetails
        ? { recoveryDetails: registryResult.recoveryDetails }
        : {})
    };
    await this.journal.update(operationId, {
      status: registryResult.status,
      finishedAt,
      ...(result.error ? { error: result.error } : {}),
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
      commandCompleted: result.commandCompleted ?? false,
      setupOperationCompleted: result.setupOperationCompleted ?? false,
      verificationStatus: result.verificationStatus ?? "unavailable",
      ...(result.verificationDetails
        ? { verificationDetails: result.verificationDetails }
        : {}),
      affectedFiles: result.affectedFiles ?? [],
      ...(approval ? { approval } : {}),
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.probeStatus ? { probeStatus: result.probeStatus } : {}),
      ...(result.recoveryStatus
        ? {
            recovery: {
              restored: result.recoveryStatus === "restored",
              ...(result.recoveryDetails ? { reason: result.recoveryDetails } : {})
            }
          }
        : {})
    });
    const journalRecord = await this.journal.get(operationId);
    if (result.status === "succeeded") {
      this.completedActionKeys.add(`${request.plan.id}:${action.id}`);
    }
    return { ...result, ...(journalRecord ? { journalRecord } : {}) };
  }
}

function validateExecutionRequest(request: ExecutionRequest): string | undefined {
  if (request.plan.stale) {
    return "A stale plan cannot be executed.";
  }
  if (!request.plan.graphValidation.valid) {
    return "The plan graph is invalid.";
  }
  if (request.workspaceId !== createWorkspaceIdentity(request.plan.workspaceRoot)) {
    return "Workspace identity does not match the plan.";
  }
  if (request.plan.parallelGroups.length === 0 &&
      request.plan.executionOrder.length > 0) {
    return "The plan execution layers are unavailable.";
  }
  return undefined;
}

function determineRunStatus(operations: readonly ExecutionOperationResult[]): ExecutionRunStatus {
  if (operations.some((operation) => operation.status === "cancelled")) {
    return "cancelled";
  }
  if (operations.some((operation) => operation.status === "failed")) {
    return "failed";
  }
  if (operations.some((operation) =>
    operation.status === "blocked" || operation.status === "awaiting-approval"
  )) {
    return "blocked";
  }
  return "succeeded";
}

function createJournalRecord(
  operationId: string,
  planId: string,
  actionId: string,
  workspaceId: string,
  action: SetupPlanAction,
  startedAt: string
): OperationJournalRecord {
  const operation = action.operation;
  let provisionCommand: { executable: string; args: string[] } | undefined;
  if (operation.kind === "environment-provision") {
    try {
      provisionCommand = buildPackageCommand({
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
    } catch {
      provisionCommand = undefined;
    }
  }
  const managedRuntimeCommand = operation.kind === "managed-runtime-install"
    ? buildManagedRuntimeInstallCommand(operation) : undefined;
  const executable = operation.kind === "script-run"
    ? operation.packageManager
    : operation.kind === "environment-provision"
      ? (provisionCommand?.executable ?? operation.manager)
      : operation.kind === "managed-runtime-install"
        ? managedRuntimeCommand?.executable
        : operation.kind === "read-only-check" ||
          operation.kind === "build-validation" ||
          operation.kind === "python-validation"
        ? operation.executable
        : undefined;
  const args = operation.kind === "script-run"
    ? ["run", operation.script]
    : operation.kind === "environment-provision"
      ? (provisionCommand?.args ?? [])
      : operation.kind === "managed-runtime-install"
        ? (managedRuntimeCommand?.args ?? [])
        : operation.kind === "read-only-check" ||
          operation.kind === "dependency-install" ||
          operation.kind === "build-validation" ||
          operation.kind === "python-validation"
        ? operation.args
        : [];
  const cwd = operation.kind === "read-only-check" ||
    operation.kind === "dependency-install" ||
    operation.kind === "workspace-bootstrap" ||
    operation.kind === "script-run" ||
    operation.kind === "build-validation" ||
    operation.kind === "python-validation" ||
    operation.kind === "environment-provision" ||
    operation.kind === "managed-runtime-install"
    ? operation.cwd
    : action.targetProject;
  return {
    schemaVersion: 1,
    operationId,
    planId,
    actionId,
    workspaceId,
    operationType: operation.kind,
    startedAt,
    ...(executable ? { executable } : {}),
    args: [...args],
    cwd,
    status: "pending",
    stdout: "",
    stderr: "",
    affectedFiles: action.affectedFiles,
    reversibility: action.reversibility
  };
}

function createBlockedResult(
  actionId: string,
  planId: string,
  workspaceId: string,
  reason: string,
  startedAt: string
): ExecutionOperationResult {
  const finishedAt = new Date().toISOString();
  return {
    operationId: createOperationId(planId, actionId, startedAt),
    actionId,
    status: "blocked",
    startedAt,
    finishedAt,
    stdout: "",
    stderr: "",
    error: reason
  };
}

function createAwaitingApprovalResult(
  actionId: string,
  operationId: string,
  startedAt: string,
  reason: string
): ExecutionOperationResult {
  return {
    operationId,
    actionId,
    status: "awaiting-approval",
    startedAt,
    finishedAt: new Date().toISOString(),
    stdout: "",
    stderr: "",
    error: reason
  };
}

function createSkippedResult(
  actionId: string,
  operationId: string,
  startedAt: string,
  reason: string
): ExecutionOperationResult {
  return {
    operationId,
    actionId,
    status: "skipped",
    startedAt,
    finishedAt: new Date().toISOString(),
    stdout: "",
    stderr: "",
    error: reason
  };
}

function createRunId(planId: string, workspaceId: string, startedAt: string): string {
  return `run-${createHash("sha256")
    .update(JSON.stringify({ planId, workspaceId, startedAt }))
    .digest("hex")
    .slice(0, 20)}`;
}

function createOperationId(planId: string, actionId: string, startedAt: string): string {
  return `operation-${createHash("sha256")
    .update(JSON.stringify({ planId, actionId, startedAt, nonce: randomBytes(6).toString("hex") }))
    .digest("hex")
    .slice(0, 20)}`;
}

export function createWorkspaceIdentity(workspaceRoot: string): string {
  return `workspace-${createHash("sha256")
    .update(path.resolve(workspaceRoot))
    .digest("hex")
    .slice(0, 20)}`;
}

class InMemoryOperationJournal implements OperationJournal {
  private readonly records = new Map<string, OperationJournalRecord>();

  async append(record: OperationJournalRecord): Promise<void> {
    this.records.set(record.operationId, record);
  }

  async update(
    operationId: string,
    update: Partial<OperationJournalRecord>
  ): Promise<OperationJournalRecord | undefined> {
    const existing = this.records.get(operationId);
    if (!existing) {
      return undefined;
    }
    const updated = { ...existing, ...update, operationId };
    this.records.set(operationId, updated);
    return updated;
  }

  async get(operationId: string): Promise<OperationJournalRecord | undefined> {
    return this.records.get(operationId);
  }

  async list(): Promise<OperationJournalRecord[]> {
    return [...this.records.values()];
  }

  async clear(): Promise<void> {
    this.records.clear();
  }

  async recoverInterrupted(now: string): Promise<void> {
    for (const record of this.records.values()) {
      if (record.status === "pending" ||
          record.status === "running" ||
          record.status === "awaiting-approval") {
        this.records.set(record.operationId, {
          ...record,
          status: "interrupted",
          finishedAt: now,
          error: "The operation was interrupted before a terminal result was recorded."
        });
      }
    }
  }
}
