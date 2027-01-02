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
  it("accepts a valid scan result with dependency analysis and bounded environment references", () => {
    expect(isIncomingMessage({ type: "scan-result", report, dependencies, plan })).toBe(true);
    expect(isIncomingMessage({
      type: "scan-result",
      report: { ...report, inferredLanguages: ["javascript", "python"] },
      dependencies,
      plan
    })).toBe(true);
    expect(isIncomingMessage({
      type: "scan-result",
      report: {
        ...report,
        metadata: {
          typescriptConfigs: [], ciWorkflows: [], documentationDirs: [],
          environmentVariableReferences: [{ name: "DATABASE_URL", location: "/workspace/src/server.ts" }]
        }
      },
      dependencies,
      plan
    })).toBe(true);
    expect(isIncomingMessage({
      type: "scan-result",
      report: {
        ...report,
        metadata: {
          typescriptConfigs: [], ciWorkflows: [], documentationDirs: [],
          environmentVariableReferences: [{ name: "DATABASE_URL" }]
        }
      },
      dependencies,
      plan
    })).toBe(false);
  });

  it("accepts version-manager inventory and distinguishes selected from installed versions", () => {
    const environmentInventory = {
      generatedAt: "2027-01-01T00:00:00Z",
      workspaceRoot: "C:\\workspace",
      observations: [],
      probes: [],
      versionManagers: [{
        id: "asdf",
        name: "asdf",
        probeId: "asdf",
        status: "available",
        version: "0.16.5",
        managedVersions: [
          { tool: "node", version: "22.14.0", state: "selected" },
          { tool: "python", version: "3.13.1", state: "installed" },
          { tool: "node", version: "20.19.1", state: "cached" }
        ],
        summary: "asdf reports two managed versions."
      }],
      matches: [],
      unmatched: [],
      ambiguous: [],
      warnings: [],
      truncated: false,
      summary: {
        observedNames: 0,
        recognizedObservations: 0,
        unrecognizedObservations: 0,
        ambiguousObservations: 0,
        matchedEntries: 0
      }
    };
    expect(isIncomingMessage({
      type: "scan-result",
      report,
      dependencies,
      plan,
      environmentInventory
    })).toBe(true);
    expect(isIncomingMessage({
      type: "scan-result",
      report,
      dependencies,
      plan,
      environmentInventory: {
        ...environmentInventory,
        versionManagers: [{
          ...environmentInventory.versionManagers[0],
          managedVersions: [{ tool: "node", version: "22.14.0", state: "unknown" }]
        }]
      }
    })).toBe(false);
  });

  it("accepts unverified native SDK evidence and rejects malformed or falsely verified evidence", () => {
    const environmentInventory = {
      generatedAt: "2027-01-02T00:00:00Z",
      workspaceRoot: "C:\\workspace",
      observations: [],
      probes: [],
      nativeEvidence: [{
        entryId: "sdk.windows",
        entryName: "Windows SDK",
        status: "headers-only",
        headers: ["C:\\Windows Kits\\Include\\10.0.26100.0\\um\\Windows.h"],
        libraries: [],
        packageConfigs: [],
        versionFiles: ["C:\\Windows Kits\\Include\\10.0.26100.0\\WindowsTargetPlatformVersion.txt"],
        packageConfigSearchTruncated: false,
        summary: "Header files and an SDK version marker were found, but no matching library or package metadata was found.",
        verified: false
      }],
      matches: [],
      unmatched: [],
      ambiguous: [],
      warnings: [],
      truncated: false,
      summary: {
        observedNames: 0,
        recognizedObservations: 0,
        unrecognizedObservations: 0,
        ambiguousObservations: 0,
        matchedEntries: 0
      }
    };

    expect(isIncomingMessage({
      type: "scan-result",
      report,
      dependencies,
      plan,
      environmentInventory
    })).toBe(true);
    expect(isIncomingMessage({
      type: "scan-result",
      report,
      dependencies,
      plan,
      environmentInventory: {
        ...environmentInventory,
        nativeEvidence: [{ ...environmentInventory.nativeEvidence[0], verified: true }]
      }
    })).toBe(false);
    expect(isIncomingMessage({
      type: "scan-result",
      report,
      dependencies,
      plan,
      environmentInventory: {
        ...environmentInventory,
        nativeEvidence: [{ ...environmentInventory.nativeEvidence[0], status: "verified" }]
      }
    })).toBe(false);
    expect(isIncomingMessage({
      type: "scan-result",
      report,
      dependencies,
      plan,
      environmentInventory: {
        ...environmentInventory,
        nativeEvidence: [{ ...environmentInventory.nativeEvidence[0], packageConfigSearchTruncated: "yes" }]
      }
    })).toBe(false);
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

  it("accepts execution progress, results and history", () => {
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
    expect(isIncomingMessage({ type: "scan-started" })).toBe(true);
    expect(isIncomingMessage({ type: "execution-finalizing" })).toBe(true);
    expect(isIncomingMessage({ type: "scan-cancelled" })).toBe(true);
    expect(isIncomingMessage({ type: "execution-cancelled" })).toBe(false);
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

  it("accepts environment-provision action, plan repair metadata, and run actionStates", () => {
    const provisionAction = {
      id: "action-provision-node",
      type: "provision-environment",
      title: "Install Node.js LTS via winget",
      explanation: "Node.js was confirmed missing.",
      targetWorkspace: "C:\\workspace",
      targetProject: "C:\\workspace",
      ecosystem: "workspace",
      risk: "high",
      approval: "explicit",
      prerequisites: [],
      expectedOutcome: "Node.js will be installed in user scope.",
      securityDisclosure: "Installs via winget.",
      operation: {
        kind: "environment-provision",
        entryId: "runtime.node",
        displayName: "Node.js LTS",
        platform: "windows",
        manager: "winget",
        packageId: "OpenJS.NodeJS.LTS",
        requiresElevation: false,
        probeIds: ["node"],
        cwd: "C:\\workspace"
      },
      affectedFiles: [],
      reversibility: "irreversible",
      rollbackStrategy: "Remove manually.",
      diagnostic: {
        status: "confirmed",
        evidence: ["package.json requires node"],
        source: "scan"
      },
      excludable: true,
      optional: false,
      excluded: false,
      blockedBy: []
    };
    const unifiedPlan = {
      ...plan,
      actions: [provisionAction],
      executionOrder: [provisionAction.id],
      parallelGroups: [[provisionAction.id]],
      repair: {
        version: 2,
        platform: "windows",
        architecture: "x64",
        inventoryFingerprint: "inv-fp",
        requirements: [{
          id: "req-node",
          entryId: "runtime.node",
          displayName: "Node.js",
          category: "runtime",
          status: "missing",
          optional: false,
          versionConstraints: [],
          resolvedProvider: {
            manager: "winget",
            packageId: "OpenJS.NodeJS.LTS",
            platform: "windows",
            scope: "user",
            requiresElevation: false,
            risk: "high",
            supportsVersionPin: false
          },
          alternatives: [],
          dependsOn: [],
          provenance: [{
            source: "manifest",
            location: "C:\\workspace\\package.json",
            detail: "Required by package.json."
          }],
          reason: "Confirmed missing."
        }],
        dependencyGraph: {
          nodes: ["runtime.node"],
          edges: [],
          executionOrder: ["runtime.node"],
          parallelGroups: [["runtime.node"]],
          cycles: [],
          valid: true
        },
        actionStates: { [provisionAction.id]: "planned" },
        conflicts: [],
        manualEntryIds: [],
        unsupportedEntryIds: [],
        summary: {
          totalRequirements: 1,
          satisfied: 0,
          missing: 1,
          incompatible: 0,
          blockedByPolicy: 0,
          manual: 0,
          unsupported: 0,
          conflicts: 0,
          unknown: 0
        }
      }
    };
    expect(isIncomingMessage({ type: "plan-updated", plan: unifiedPlan })).toBe(true);
    expect(isIncomingMessage({
      type: "execution-result",
      run: {
        runId: "run-1",
        planId: unifiedPlan.id,
        workspaceId: "ws-1",
        status: "failed",
        startedAt: "2026-01-01T00:00:00Z",
        operations: [],
        progress: { completed: 0, total: 1 },
        cancelled: false,
        actionStates: { [provisionAction.id]: "verification_failed" }
      }
    })).toBe(true);
  });

  it("rejects malformed environment-provision operation or repair metadata", () => {
    expect(isIncomingMessage({
      type: "plan-updated",
      plan: {
        ...plan,
        repair: { version: 1 }
      }
    })).toBe(false);
    expect(isIncomingMessage({
      type: "plan-updated",
      plan: {
        ...plan,
        actions: [{
          id: "bad-prov",
          type: "provision-environment",
          title: "Bad",
          explanation: "Bad",
          targetWorkspace: "C:\\workspace",
          targetProject: "C:\\workspace",
          ecosystem: "workspace",
          risk: "high",
          approval: "explicit",
          prerequisites: [],
          expectedOutcome: "Bad",
          securityDisclosure: "Bad",
          operation: { kind: "environment-provision", entryId: "runtime.node" },
          affectedFiles: [],
          reversibility: "irreversible",
          rollbackStrategy: "None",
          diagnostic: { status: "confirmed", evidence: [], source: "scan" },
          excludable: true,
          optional: false,
          excluded: false,
          blockedBy: []
        }]
      }
    })).toBe(false);
    // Invalid platform or manager enum rejected.
    expect(isIncomingMessage({
      type: "plan-updated",
      plan: {
        ...plan,
        actions: [{
          id: "bad-mgr",
          type: "provision-environment",
          title: "Bad",
          explanation: "Bad",
          targetWorkspace: "C:\\workspace",
          targetProject: "C:\\workspace",
          ecosystem: "workspace",
          risk: "high",
          approval: "explicit",
          prerequisites: [],
          expectedOutcome: "Bad",
          securityDisclosure: "Bad",
          operation: {
            kind: "environment-provision",
            entryId: "runtime.node",
            displayName: "Node.js",
            platform: "windows",
            manager: "powershell",
            packageId: "OpenJS.NodeJS.LTS",
            requiresElevation: false,
            probeIds: ["node"],
            cwd: "C:\\workspace"
          },
          affectedFiles: [],
          reversibility: "irreversible",
          rollbackStrategy: "None",
          diagnostic: { status: "confirmed", evidence: [], source: "scan" },
          excludable: true,
          optional: false,
          excluded: false,
          blockedBy: []
        }]
      }
    })).toBe(false);
    // Prototype-polluting key rejected in actionStates.
    const badStates = JSON.parse('{"__proto__":"succeeded"}') as Record<string, string>;
    expect(isIncomingMessage({
      type: "execution-result",
      run: {
        runId: "run-bad",
        planId: plan.id,
        workspaceId: "ws-1",
        status: "failed",
        startedAt: "2026-01-01T00:00:00Z",
        operations: [],
        progress: { completed: 0, total: 1 },
        cancelled: false,
        actionStates: badStates
      }
    })).toBe(false);
    // Array where record expected is rejected.
    expect(isIncomingMessage([])).toBe(false);
  });
  it("accepts a fixed fnm Node.js runtime operation and rejects non-exact tags", () => {
    const action = {
      id: "managed-node-toolchain",
      type: "provision-environment",
      title: "Install Node.js 22.14.0 with fnm",
      explanation: "The pinned runtime is missing.",
      targetWorkspace: "C:\\workspace",
      targetProject: "C:\\workspace",
      ecosystem: "javascript",
      risk: "high",
      approval: "explicit",
      prerequisites: [],
      expectedOutcome: "Node.js 22.14.0 will be installed and verified without activating it.",
      securityDisclosure: "Uses the existing fnm manager and network after approval.",
      operation: {
        kind: "managed-runtime-install",
        entryId: "runtime.node",
        manager: "fnm",
        tool: "node",
        version: "22.14.0",
        cwd: "C:\\workspace"
      },
      affectedFiles: [],
      reversibility: "partially-reversible",
      rollbackStrategy: "Manual fnm uninstall.",
      diagnostic: { status: "confirmed", evidence: [".nvmrc pins 22.14.0"], source: "scan" },
      excludable: true,
      optional: false,
      excluded: false,
      blockedBy: []
    };
    expect(isIncomingMessage({ type: "plan-updated", plan: { ...plan, actions: [action] } })).toBe(true);
    expect(isIncomingMessage({ type: "plan-updated", plan: {
      ...plan,
      actions: [{ ...action, operation: { ...action.operation, version: "lts/*" } }]
    } })).toBe(false);
  });

  it("accepts a fixed uv Python runtime operation and rejects mismatched manager mappings", () => {
    const action = {
      id: "managed-python-runtime",
      type: "provision-environment",
      title: "Install Python 3.12.8 with uv",
      explanation: "The pinned runtime is missing.",
      targetWorkspace: "C:\\workspace",
      targetProject: "C:\\workspace",
      ecosystem: "python",
      risk: "high",
      approval: "explicit",
      prerequisites: [],
      expectedOutcome: "Python 3.12.8 will be installed without creating PATH shims or syncing dependencies.",
      securityDisclosure: "Uses the existing uv manager and network after approval.",
      operation: {
        kind: "managed-runtime-install",
        entryId: "runtime.python",
        manager: "uv",
        tool: "python",
        version: "3.12.8",
        cwd: "C:\\workspace"
      },
      affectedFiles: [],
      reversibility: "partially-reversible",
      rollbackStrategy: "Manual uv python uninstall.",
      diagnostic: { status: "confirmed", evidence: [".python-version pins 3.12.8"], source: "scan" },
      excludable: true,
      optional: false,
      excluded: false,
      blockedBy: []
    };
    expect(isIncomingMessage({ type: "plan-updated", plan: { ...plan, actions: [action] } })).toBe(true);
    expect(isIncomingMessage({ type: "plan-updated", plan: {
      ...plan,
      actions: [{ ...action, operation: { ...action.operation, manager: "fnm" } }]
    } })).toBe(false);
    expect(isIncomingMessage({ type: "plan-updated", plan: {
      ...plan,
      actions: [{ ...action, operation: { ...action.operation, version: "3.12" } }]
    } })).toBe(false);
  });

  it("accepts an approval plan containing a fixed rustup exact-version operation", () => {
    const action = {
      id: "managed-rust-toolchain",
      type: "provision-environment",
      title: "Install Rust 1.88.0 with rustup",
      explanation: "The pinned toolchain is missing.",
      targetWorkspace: "C:\\workspace",
      targetProject: "C:\\workspace",
      ecosystem: "rust",
      risk: "high",
      approval: "explicit",
      prerequisites: [],
      expectedOutcome: "Rust 1.88.0 will be installed and verified.",
      securityDisclosure: "Uses the existing rustup manager and network after approval.",
      operation: {
        kind: "managed-runtime-install",
        entryId: "runtime.rust",
        manager: "rustup",
        tool: "rust",
        version: "1.88.0",
        cwd: "C:\\workspace"
      },
      affectedFiles: [],
      reversibility: "partially-reversible",
      rollbackStrategy: "Manual rustup toolchain uninstall.",
      diagnostic: { status: "confirmed", evidence: ["rust-toolchain.toml pins 1.88.0"], source: "scan" },
      excludable: true,
      optional: false,
      excluded: false,
      blockedBy: []
    };
    expect(isIncomingMessage({ type: "plan-updated", plan: { ...plan, actions: [action] } })).toBe(true);
    expect(isIncomingMessage({ type: "plan-updated", plan: {
      ...plan,
      actions: [{ ...action, operation: { ...action.operation, version: "stable" } }]
    } })).toBe(false);
  });

});
