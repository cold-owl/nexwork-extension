import { describe, expect, it } from "vitest";
import { isIncomingMessage } from "./protocol.js";

const report = {
  workspaceRoot: "C:\\workspace",
  workspaceRoots: ["C:\\workspace"],
  scannedAt: "2026-01-01T00:00:00Z",
  workspaceStateFingerprint: "scan-state",
  projects: [],
  languages: [],
  warnings: [],
  filesScanned: 0,
  directoriesScanned: 1,
  truncated: false
};

const plan = {
  id: "plan-test",
  workspaceRoot: "C:\\workspace",
  workspaceRoots: ["C:\\workspace"],
  generatedAt: "2026-01-01T00:00:00Z",
  stateFingerprint: "plan-state",
  sourceScanFingerprint: "scan-state",
  sourceDependencyFingerprint: "dependency-state",
  stale: false,
  actions: [],
  executionOrder: [],
  parallelGroups: [],
  blockedActions: [],
  graphValidation: {
    valid: true,
    duplicateActionIds: [],
    cycles: [],
    impossiblePrerequisites: [],
    contradictoryActions: []
  },
  summary: {
    readiness: "unknown",
    totalActions: 0,
    includedActions: 0,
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
  },
  warnings: []
};

const dependencies = {
  analyzedAt: "2026-01-01T00:00:00Z",
  sourceScanFingerprint: "scan-state",
  stateFingerprint: "dependency-state",
  projects: [],
  warnings: [],
  summary: {
    total: 0,
    production: 0,
    development: 0,
    missing: 0,
    mismatches: 0,
    conflicts: 0,
    invalidRanges: 0,
    unknown: 0
  }
};

describe("dashboard messaging protocol", () => {
  it("accepts a valid scan result with dependency analysis", () => {
    expect(isIncomingMessage({ type: "scan-result", report, dependencies, plan })).toBe(true);
    expect(isIncomingMessage({
      type: "scan-result",
      report: { ...report, inferredLanguages: ["javascript", "python"] },
      dependencies,
      plan
    })).toBe(true);
  });

  it("accepts a plan update", () => {
    expect(isIncomingMessage({ type: "plan-updated", plan })).toBe(true);
  });

  it("accepts a setup action with a structured operation", () => {
    const action = {
      id: "action-test",
      type: "install-dependencies",
      title: "Install dependencies",
      explanation: "Missing dependencies were detected.",
      targetWorkspace: "C:\\workspace",
      targetProject: "C:\\workspace",
      ecosystem: "javascript",
      risk: "medium",
      approval: "required",
      prerequisites: [],
      expectedOutcome: "Dependencies will be installed after approval.",
      securityDisclosure: "Downloads packages; lifecycle scripts are disabled.",
      operation: {
        kind: "dependency-install",
        packageManager: "npm",
        args: ["install"],
        cwd: "C:\\workspace"
      },
      affectedFiles: ["C:\\workspace\\package.json"],
      reversibility: "unknown",
      rollbackStrategy: "Unavailable",
      diagnostic: {
        status: "confirmed",
        evidence: ["Dependency missing is missing."],
        source: "dependency"
      },
      excludable: false,
      optional: false,
      excluded: false,
      blockedBy: []
    };
    const planWithAction = {
      ...plan,
      actions: [action],
      executionOrder: [action.id],
      parallelGroups: [[action.id]],
      summary: {
        ...plan.summary,
        readiness: "needs-attention",
        totalActions: 1,
        includedActions: 1,
        requiredApprovals: 1,
        riskCounts: { ...plan.summary.riskCounts, medium: 1 },
        confirmedProblems: 1
      }
    };

    expect(isIncomingMessage({ type: "plan-updated", plan: planWithAction })).toBe(true);
  });

  it("accepts execution progress, results, approvals and history", () => {
    const approval = {
      approvalId: "approval",
      workspaceId: "workspace",
      planId: "plan",
      planFingerprint: "fingerprint",
      actionId: "action",
      operationFingerprint: "operation",
      risk: "medium",
      scope: "network",
      approvedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2026-01-01T00:05:00Z"
    };
    const record = {
      schemaVersion: 1,
      operationId: "operation",
      planId: "plan",
      actionId: "action",
      workspaceId: "workspace",
      operationType: "read-only-check",
      startedAt: "2026-01-01T00:00:00Z",
      args: ["--version"],
      cwd: "C:\\workspace",
      status: "succeeded",
      stdout: "v20.0.0",
      stderr: "",
      affectedFiles: [],
      reversibility: "fully-reversible",
      probeStatus: "available"
    };
    const run = {
      runId: "run",
      planId: "plan",
      workspaceId: "workspace",
      status: "succeeded",
      startedAt: "2026-01-01T00:00:00Z",
      operations: [{
        operationId: "operation",
        actionId: "action",
        status: "succeeded",
        startedAt: "2026-01-01T00:00:00Z",
        finishedAt: "2026-01-01T00:00:01Z",
        stdout: "v20.0.0",
        stderr: "",
        probeStatus: "available",
        journalRecord: record
      }],
      progress: { completed: 1, total: 1 },
      cancelled: false
    };

    expect(isIncomingMessage({ type: "execution-result", run })).toBe(true);
    expect(isIncomingMessage({
      type: "execution-progress",
      progress: {
        runId: "run",
        planId: "plan",
        completed: 1,
        total: 1,
        status: "running"
      }
    })).toBe(true);
    expect(isIncomingMessage({ type: "history-result", records: [record] })).toBe(true);
    expect(isIncomingMessage({ type: "approval-result", approval })).toBe(true);
    expect(isIncomingMessage({ type: "execution-cancelled" })).toBe(true);
  });

  it("accepts a normalized dependency project", () => {
    const dependency = {
      name: "react",
      declarations: [{
        type: "production",
        requestedRange: "^19",
        sourceKind: "package-json",
        sourceManifest: "C:\\workspace\\package.json"
      }],
      types: ["production"],
      requestedRanges: ["^19"],
      sourceKinds: ["package-json"],
      sourceManifests: ["C:\\workspace\\package.json"],
      packageManager: "npm",
      installedStatus: "installed",
      lockfileStatus: "matched",
      status: "installed",
      duplicate: false,
      conflict: false,
      invalidRange: false,
      workspace: false,
      updateStatus: "unknown",
      compatibility: {
        runtime: { status: "unknown", details: [] },
        framework: { status: "not-applicable", details: [] }
      },
      installedVersion: "19.1.0",
      lockfileVersion: "19.1.0"
    };
    const dependencyReport = {
      ...dependencies,
      projects: [{
        root: "C:\\workspace",
        packageManager: "npm",
        packageManagerSource: "field",
        packageManagerConfidence: "high",
        dependencies: [dependency],
        frameworks: ["React"],
        pythonEnvironmentStatus: "missing",
        workspaceMembers: [],
        scripts: ["build"],
        buildScript: "tsc",
        warnings: []
      }],
      summary: { ...dependencies.summary, total: 1, production: 1 }
    };

    expect(isIncomingMessage({
      type: "scan-result",
      report,
      dependencies: dependencyReport,
      plan
    })).toBe(true);
  });

  it("accepts a valid scan error", () => {
    expect(isIncomingMessage({ type: "scan-error", message: "Scan failed" })).toBe(true);
  });

  it("rejects malformed dependency analysis", () => {
    expect(isIncomingMessage({
      type: "scan-result",
      report,
      dependencies: { ...dependencies, summary: { ...dependencies.summary, total: "zero" } },
      plan
    })).toBe(false);
  });

  it("rejects unknown message shapes", () => {
    expect(isIncomingMessage({ type: "execute", approved: true })).toBe(false);
  });
});
