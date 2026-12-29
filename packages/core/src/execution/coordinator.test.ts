import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalManager } from "./approval.js";
import { ExecutionCoordinator, createWorkspaceIdentity } from "./coordinator.js";
import { FileOperationJournal } from "./journal.js";
import { ExecutionPolicy } from "./policy.js";
import { ProcessRunner } from "./processRunner.js";
import { ToolchainProbe } from "./toolchainProbe.js";
import { OperationRegistry } from "./operationRegistry.js";
import type {
  SetupPlan,
  SetupPlanAction,
  SetupPlanSummary
} from "../planner/types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-coordinator-"));
  temporaryDirectories.push(directory);
  return directory;
}

function action(
  id: string,
  operation: SetupPlanAction["operation"],
  prerequisites: string[] = []
): SetupPlanAction {
  return {
    id,
    type: operation.kind === "read-only-check"
      ? "verify-runtime"
      : operation.kind === "dependency-install"
        ? "install-dependencies"
        : operation.kind === "script-run"
          ? "validate-build"
          : "review-malformed-config",
    title: id,
    explanation: "Test action",
    targetWorkspace: "C:\\workspace",
    targetProject: "C:\\workspace",
    ecosystem: "javascript",
    risk: operation.kind === "read-only-check" ? "informational" : "medium",
    approval: operation.kind === "read-only-check" ? "automatic" : "required",
    prerequisites,
    expectedOutcome: "Test outcome",
    operation,
    affectedFiles: [],
    reversibility: "fully-reversible",
    rollbackStrategy: "No change",
    diagnostic: {
      status: "informational",
      evidence: ["Test evidence"],
      source: "planner"
    },
    excludable: false,
    optional: false,
    excluded: false,
    blockedBy: []
  };
}

function plan(
  workspaceRoot: string,
  actions: SetupPlanAction[],
  parallelGroups: string[][],
  stateFingerprint = "state"
): SetupPlan {
  const summary: SetupPlanSummary = {
    readiness: "needs-attention",
    totalActions: actions.length,
    includedActions: actions.length,
    excludedActions: 0,
    requiredApprovals: 0,
    riskCounts: {
      informational: 0,
      low: 0,
      medium: 0,
      high: 0,
      critical: 0
    },
    confirmedProblems: 0,
    probableProblems: 0,
    unknownStates: 0,
    informationalRecommendations: 0
  };
  return {
    id: "plan-test",
    workspaceRoot,
    workspaceRoots: [workspaceRoot],
    generatedAt: "2026-01-01T00:00:00Z",
    stateFingerprint,
    sourceScanFingerprint: "scan",
    sourceDependencyFingerprint: "dependency",
    stale: false,
    actions,
    executionOrder: parallelGroups.flat(),
    parallelGroups,
    blockedActions: [],
    graphValidation: {
      valid: true,
      duplicateActionIds: [],
      cycles: [],
      impossiblePrerequisites: [],
      contradictoryActions: []
    },
    summary,
    warnings: []
  };
}

describe("ExecutionCoordinator", () => {
  it("completes read-only checks before starting changes in the same dependency layer", async () => {
    const root = await fixture();
    const readOnly = action("read-only", {
      kind: "read-only-check",
      executable: "node",
      args: ["--version"],
      cwd: root
    });
    const mutation = action("mutation", {
      kind: "dependency-install",
      packageManager: "npm",
      args: ["install"],
      cwd: root
    });
    const setupPlan = plan(root, [readOnly, mutation], [["read-only", "mutation"]]);
    const policy = new ExecutionPolicy();
    const approvalManager = new ApprovalManager();
    const workspaceId = createWorkspaceIdentity(root);
    const approval = approvalManager.createApproval({
      workspaceId,
      planId: setupPlan.id,
      planFingerprint: setupPlan.stateFingerprint,
      actionId: mutation.id,
      operation: mutation.operation,
      risk: mutation.risk,
      scope: policy.approvalScope(mutation.operation)
    });
    const operationRegistry = new OperationRegistry();
    const startOrder: string[] = [];
    vi.spyOn(operationRegistry, "execute").mockImplementation(async (operation) => {
      if (operation.kind === "read-only-check") {
        startOrder.push("read-only-start");
        await new Promise((resolve) => setTimeout(resolve, 10));
        startOrder.push("read-only-complete");
      } else {
        startOrder.push("mutation-start");
      }
      return {
        status: "succeeded",
        commandCompleted: true,
        setupOperationCompleted: true,
        verificationStatus: "verified",
        stdout: "",
        stderr: "",
        affectedFiles: []
      };
    });
    const coordinator = new ExecutionCoordinator({
      operationRegistry,
      approvalManager,
      policy,
      now: () => new Date("2026-01-01T00:00:00Z")
    });
    const run = await coordinator.executePlan({
      plan: setupPlan,
      workspaceId,
      preflightOnly: false,
      approvals: [approval]
    });

    expect(run.status).toBe("succeeded");
    expect(startOrder).toEqual(["read-only-start", "read-only-complete", "mutation-start"]);
  });

  it("runs read-only preflight checks and persists journal records", async () => {
    const root = await fixture();
    const nodeAction = action("node", {
      kind: "read-only-check",
      executable: "node",
      args: ["--version"],
      cwd: root
    });
    const npmAction = action("npm", {
      kind: "read-only-check",
      executable: "npm",
      args: ["--version"],
      cwd: root
    });
    const setupPlan = plan(root, [nodeAction, npmAction], [["node", "npm"]]);
    const journal = new FileOperationJournal(path.join(root, "journal.jsonl"));
    const processRunner = new ProcessRunner({
      trustedExecutableRoots: [path.dirname(path.dirname(realpathSync(process.execPath)))]
    });
    const coordinator = new ExecutionCoordinator({
      journal,
      processRunner,
      toolchainProbe: new ToolchainProbe({ processRunner }),
      now: () => new Date("2026-01-01T00:00:00Z")
    });
    const run = await coordinator.executePlan({
      plan: setupPlan,
      workspaceId: createWorkspaceIdentity(root),
      preflightOnly: true
    });

    expect(run.status).toBe("succeeded");
    expect(run.operations).toHaveLength(2);
    expect(run.operations.every((operation) => operation.status === "succeeded")).toBe(true);
    expect(run.operations.every((operation) => operation.probeStatus === "available")).toBe(true);
    expect(await journal.list()).toHaveLength(2);
  });

  it("continues independent actions and blocks dependents after failure", async () => {
    const root = await fixture();
    const missing = action("missing", {
      kind: "read-only-check",
      executable: "missing",
      args: [],
      cwd: root
    });
    const independent = action("independent", {
      kind: "read-only-check",
      executable: process.execPath,
      args: ["--version"],
      cwd: root
    });
    const dependent = action("dependent", {
      kind: "read-only-check",
      executable: "node",
      args: ["--version"],
      cwd: root
    }, ["missing"]);
    const setupPlan = plan(
      root,
      [missing, independent, dependent],
      [["missing", "independent"], ["dependent"]]
    );
    const processRunner = new ProcessRunner({
      allowedExecutableNames: ["missing", "node"],
      allowedExecutablePaths: [process.execPath],
      pathEnv: process.env.PATH
    });
    const coordinator = new ExecutionCoordinator({
      processRunner,
      toolchainProbe: new ToolchainProbe({ processRunner }),
      now: () => new Date("2026-01-01T00:00:00Z")
    });
    const run = await coordinator.executePlan({
      plan: setupPlan,
      workspaceId: createWorkspaceIdentity(root),
      preflightOnly: true
    });

    expect(run.status).toBe("failed");
    expect(run.operations.find((operation) => operation.actionId === "missing")?.status)
      .toBe("failed");
    expect(run.operations.find((operation) => operation.actionId === "independent")?.status)
      .toBe("succeeded");
    expect(run.operations.find((operation) => operation.actionId === "dependent")?.status)
      .toBe("blocked");
  });

  it("cancels active probes", async () => {
    const root = await fixture();
    const scriptPath = path.join(root, "slow.cjs");
    await writeFile(scriptPath, "setTimeout(() => {}, 1000)");
    const slow = action("slow", {
      kind: "read-only-check",
      executable: process.execPath,
      args: [scriptPath],
      cwd: root
    });
    const setupPlan = plan(root, [slow], [["slow"]]);
    const processRunner = new ProcessRunner({
      allowedExecutablePaths: [process.execPath],
      pathEnv: ""
    });
    const coordinator = new ExecutionCoordinator({
      processRunner,
      toolchainProbe: new ToolchainProbe({ processRunner })
    });
    const controller = new AbortController();
    const promise = coordinator.executePlan({
      plan: setupPlan,
      workspaceId: createWorkspaceIdentity(root),
      preflightOnly: true,
      signal: controller.signal
    });
    setTimeout(() => controller.abort(), 25);

    const run = await promise;
    expect(run.status).toBe("cancelled");
    expect(run.cancelled).toBe(true);
    expect(run.operations[0]?.status).toBe("cancelled");
  });

  it("prevents duplicate execution", async () => {
    const root = await fixture();
    const setupPlan = plan(root, [action("node", {
      kind: "read-only-check",
      executable: "node",
      args: ["--version"],
      cwd: root
    })], [["node"]]);
    const coordinator = new ExecutionCoordinator();
    const request = {
      plan: setupPlan,
      workspaceId: createWorkspaceIdentity(root),
      preflightOnly: true
    };

    await coordinator.executePlan(request);
    const duplicate = await coordinator.executePlan(request);
    expect(duplicate.operations[0]?.status).toBe("skipped");
  });

  it("blocks stale plans, invalid graphs and mismatched workspace identities", async () => {
    const root = await fixture();
    const setupPlan = plan(root, [action("node", {
      kind: "read-only-check",
      executable: "node",
      args: ["--version"],
      cwd: root
    })], [["node"]]);
    const coordinator = new ExecutionCoordinator();

    const stale = await coordinator.executePlan({
      plan: { ...setupPlan, stale: true },
      workspaceId: createWorkspaceIdentity(root),
      preflightOnly: true
    });
    const invalidGraph = await coordinator.executePlan({
      plan: {
        ...setupPlan,
        graphValidation: { ...setupPlan.graphValidation, valid: false }
      },
      workspaceId: createWorkspaceIdentity(root),
      preflightOnly: true
    });
    const wrongWorkspace = await coordinator.executePlan({
      plan: setupPlan,
      workspaceId: "workspace-wrong",
      preflightOnly: true
    });

    expect(stale.status).toBe("blocked");
    expect(invalidGraph.status).toBe("blocked");
    expect(wrongWorkspace.status).toBe("blocked");
  });

  it("rejects a plan when current workspace state validation fails", async () => {
    const root = await fixture();
    const setupPlan = plan(root, [action("node", {
      kind: "read-only-check",
      executable: "node",
      args: ["--version"],
      cwd: root
    })], [["node"]]);
    const coordinator = new ExecutionCoordinator({
      planStateValidator: async () => false
    });

    const run = await coordinator.executePlan({
      plan: setupPlan,
      workspaceId: createWorkspaceIdentity(root),
      preflightOnly: true
    });

    expect(run.status).toBe("blocked");
    expect(run.error).toContain("workspace changed");
  });

  it("requires exact approval and blocks unimplemented approved operations", async () => {
    const root = await fixture();
    const install = action("install", {
      kind: "dependency-install",
      packageManager: "npm",
      args: ["install"],
      cwd: root
    });
    const setupPlan = plan(root, [install], [["install"]]);
    const approvalManager = new ApprovalManager({
      now: () => new Date("2026-01-01T00:00:00Z")
    });
    const coordinator = new ExecutionCoordinator({
      approvalManager,
      policy: new ExecutionPolicy()
    });
    const request = {
      plan: setupPlan,
      workspaceId: createWorkspaceIdentity(root),
      preflightOnly: false
    };

    const awaiting = await coordinator.executePlan(request);
    expect(awaiting.operations[0]?.status).toBe("awaiting-approval");

    const approval = approvalManager.createApproval({
      workspaceId: createWorkspaceIdentity(root),
      planId: setupPlan.id,
      planFingerprint: setupPlan.stateFingerprint,
      actionId: install.id,
      operation: install.operation,
      risk: install.risk,
      scope: "network"
    });
    const approvedCoordinator = new ExecutionCoordinator({
      approvalManager,
      policy: new ExecutionPolicy()
    });
    const approved = await approvedCoordinator.executePlan({
      ...request,
      approvals: [approval]
    });
    expect(approved.operations[0]?.status).toBe("blocked");
    expect(approved.operations[0]?.error).toContain("package.json");

    const changedApproval = approvalManager.createApproval({
      workspaceId: createWorkspaceIdentity(root),
      planId: setupPlan.id,
      planFingerprint: setupPlan.stateFingerprint,
      actionId: install.id,
      operation: {
        ...install.operation,
        args: ["install", "malicious"]
      },
      risk: install.risk,
      scope: "network"
    });
    const invalidCoordinator = new ExecutionCoordinator({
      approvalManager,
      policy: new ExecutionPolicy()
    });
    const invalid = await invalidCoordinator.executePlan({
      ...request,
      approvals: [changedApproval]
    });
    expect(invalid.operations[0]?.status).toBe("awaiting-approval");
  });

  it("executes an approved action after a prior preflight skipped it", async () => {
    const root = await fixture();
    const target = path.join(root, ".env.example");
    const fileAction = action("env-example", {
      kind: "file-change",
      operation: "create",
      path: target,
      content: "API_URL=\n"
    });
    const setupPlan = plan(root, [fileAction], [["env-example"]]);
    const approvalManager = new ApprovalManager({
      now: () => new Date("2026-01-01T00:00:00Z")
    });
    const coordinator = new ExecutionCoordinator({
      approvalManager,
      policy: new ExecutionPolicy()
    });
    const workspaceId = createWorkspaceIdentity(root);

    const preflight = await coordinator.executePlan({
      plan: setupPlan,
      workspaceId,
      preflightOnly: true
    });
    expect(preflight.operations[0]?.status).toBe("skipped");

    const approval = approvalManager.createApproval({
      workspaceId,
      planId: setupPlan.id,
      planFingerprint: setupPlan.stateFingerprint,
      actionId: fileAction.id,
      operation: fileAction.operation,
      risk: fileAction.risk,
      scope: "project"
    });
    const executed = await coordinator.executePlan({
      plan: setupPlan,
      workspaceId,
      preflightOnly: false,
      approvals: [approval]
    });
    expect(executed.status).toBe("succeeded");
    expect(executed.operations[0]?.status).toBe("succeeded");
  });

  it("cancels plan revalidation when the execution signal aborts", async () => {
    const root = await fixture();
    const setupPlan = plan(root, [], []);
    const controller = new AbortController();
    let releaseValidation!: () => void;
    let markValidationStarted!: () => void;
    const validationStarted = new Promise<void>((resolve) => {
      markValidationStarted = resolve;
    });
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = resolve;
    });
    const coordinator = new ExecutionCoordinator({
      planStateValidator: async (_plan, signal) => {
        markValidationStarted();
        await validationGate;
        if (signal?.aborted) {
          const error = new Error("Execution cancelled.");
          error.name = "AbortError";
          throw error;
        }
        return true;
      }
    });

    const execution = coordinator.executePlan({
      plan: setupPlan,
      workspaceId: createWorkspaceIdentity(root),
      preflightOnly: true,
      signal: controller.signal
    });

    try {
      await validationStarted;
      controller.abort();
      releaseValidation();
      const run = await execution;
      expect(run.status).toBe("cancelled");
      expect(run.cancelled).toBe(true);
      expect(run.error).toBe("Execution cancelled.");
    } finally {
      releaseValidation();
    }
  });

  it("removes the external abort listener when plan revalidation throws", async () => {
    const root = await fixture();
    const setupPlan = plan(root, [action("node", {
      kind: "read-only-check",
      executable: "node",
      args: ["--version"],
      cwd: root
    })], [["node"]]);
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    const signal = {
      aborted: false,
      addEventListener,
      removeEventListener
    } as unknown as AbortSignal;
    const coordinator = new ExecutionCoordinator({
      planStateValidator: async () => {
        throw new Error("revalidation failed");
      }
    });

    const run = await coordinator.executePlan({
      plan: setupPlan,
      workspaceId: createWorkspaceIdentity(root),
      preflightOnly: true,
      signal
    });

    expect(run.status).toBe("blocked");
    expect(run.error).toBe("revalidation failed");
    expect(addEventListener).toHaveBeenCalledTimes(1);
    expect(removeEventListener).toHaveBeenCalledTimes(1);
    expect(removeEventListener.mock.calls[0]?.[1]).toBe(addEventListener.mock.calls[0]?.[1]);
  });

  it("aborts parallel sibling operations when one action throws", async () => {
    const root = await fixture();
    const slowScript = path.join(root, "slow.cjs");
    await writeFile(slowScript, "setTimeout(() => {}, 5000)");
    const broken = action("broken", {
      kind: "read-only-check",
      executable: process.execPath,
      args: ["--version"],
      cwd: root
    });
    const slow = action("slow", {
      kind: "read-only-check",
      executable: process.execPath,
      args: [slowScript],
      cwd: root
    });
    const setupPlan = plan(root, [broken, slow], [["broken", "slow"]]);
    const journal = new FileOperationJournal(path.join(root, "parallel-journal.jsonl"));
    const append = journal.append.bind(journal);
    journal.append = async (record) => {
      if (record.actionId === "broken") {
        throw new Error("journal unavailable");
      }
      await append(record);
    };
    const processRunner = new ProcessRunner({
      allowedExecutablePaths: [process.execPath],
      pathEnv: ""
    });
    const coordinator = new ExecutionCoordinator({
      journal,
      processRunner,
      toolchainProbe: new ToolchainProbe({ processRunner })
    });

    const run = await coordinator.executePlan({
      plan: setupPlan,
      workspaceId: createWorkspaceIdentity(root),
      preflightOnly: true
    });

    expect(run.status).toBe("blocked");
    expect(run.error).toContain("journal unavailable");
    const records = await journal.list();
    expect(records.find((record) => record.actionId === "slow")?.status).toBe("cancelled");
  });

});
