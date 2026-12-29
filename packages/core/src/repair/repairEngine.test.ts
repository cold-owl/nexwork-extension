import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DependencyAnalysisReport } from "../dependencies/types.js";
import type { EnvironmentInventoryReport } from "../environment-library/types.js";
import { ApprovalManager } from "../execution/approval.js";
import { ExecutionCoordinator, createWorkspaceIdentity } from "../execution/coordinator.js";
import { FileOperationJournal } from "../execution/journal.js";
import { OperationRegistry } from "../execution/operationRegistry.js";
import { ExecutionPolicy } from "../execution/policy.js";
import { ProcessRunner } from "../execution/processRunner.js";
import { buildPackageCommand, PROVISIONING_CATALOG } from "../execution/provisioning.js";
import { RecoverySnapshotManager } from "../execution/recovery.js";
import { ToolchainProbe } from "../execution/toolchainProbe.js";
import type { ProcessRequest, ProcessResult } from "../execution/types.js";
import { SetupPlanner, createPlanStateFingerprint } from "../planner/setupPlanner.js";
import type { ScanReport } from "../scanner/types.js";
import {
  assertRepairStateTransition,
  canTransitionRepairState,
  extractEnvironmentRequirements,
  mergeVersionConstraints,
  resolveRepairDependencies,
  versionSatisfiesConstraint
} from "./index.js";
import type { ExtractedEnvironmentRequirement } from "./types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nexwork-repair-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function makeScanReport(workspaceRoot: string, overrides: Partial<ScanReport> = {}): ScanReport {
  return {
    workspaceRoot,
    workspaceRoots: [workspaceRoot],
    scannedAt: "2026-01-01T00:00:00.000Z",
    workspaceStateFingerprint: "scan-fp-1",
    projects: [],
    languages: [],
    warnings: [],
    filesScanned: 1,
    directoriesScanned: 1,
    truncated: false,
    ...overrides
  };
}

function makeDeps(overrides: Partial<DependencyAnalysisReport> = {}): DependencyAnalysisReport {
  return {
    analyzedAt: "2026-01-01T00:00:00.000Z",
    sourceScanFingerprint: "scan-fp-1",
    stateFingerprint: "deps-fp-1",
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
    },
    ...overrides
  };
}

function makeInventory(
  workspaceRoot: string,
  probes: EnvironmentInventoryReport["probes"],
  matches: EnvironmentInventoryReport["matches"] = []
): EnvironmentInventoryReport {
  return {
    generatedAt: "2026-01-01T00:00:00.000Z",
    workspaceRoot,
    observations: [],
    probes,
    matches,
    unmatched: [],
    ambiguous: [],
    warnings: [],
    truncated: false,
    summary: {
      observedNames: 0,
      recognizedObservations: 0,
      unrecognizedObservations: 0,
      ambiguousObservations: 0,
      matchedEntries: matches.length
    }
  };
}

function makeReq(
  entryId: string,
  displayName: string,
  overrides: Partial<ExtractedEnvironmentRequirement> = {}
): ExtractedEnvironmentRequirement {
  return {
    entryId,
    displayName,
    category: "runtime",
    optional: false,
    provenance: [{
      source: "manifest",
      location: "C:\\workspace\\manifest",
      detail: `Required ${displayName}.`
    }],
    ...overrides
  };
}

function makeFakeProcessRunner(
  handler: (request: ProcessRequest) => ProcessResult | Promise<ProcessResult>
): ProcessRunner {
  const runner = new ProcessRunner();
  vi.spyOn(runner, "run").mockImplementation(async (request) => handler(request));
  return runner;
}

describe("repair state machine", () => {
  it("allows valid lifecycle transitions and rejects invalid terminal regressions", () => {
    expect(canTransitionRepairState("planned", "approved")).toBe(true);
    expect(canTransitionRepairState("approved", "running")).toBe(true);
    expect(canTransitionRepairState("running", "verification_failed")).toBe(true);
    expect(canTransitionRepairState("running", "succeeded")).toBe(true);
    expect(canTransitionRepairState("succeeded", "running")).toBe(false);
    expect(canTransitionRepairState("already_satisfied", "failed")).toBe(false);
    expect(() => assertRepairStateTransition("succeeded", "planned", "a1")).toThrow(/Invalid repair action state transition/);
  });
});

describe("dependency resolution", () => {
  it("deduplicates equivalent requirements and merges provenance and optionality", () => {
    const result = resolveRepairDependencies({
      platform: "windows",
      requirements: [
        makeReq("runtime.node", "Node.js", {
          optional: true,
          versionConstraint: ">=20",
          provenance: [{ source: "manifest", location: "a/package.json", detail: "a" }]
        }),
        makeReq("runtime.node", "Node.js", {
          optional: false,
          versionConstraint: ">=22",
          provenance: [{ source: "version-file", location: ".nvmrc", detail: "b" }]
        })
      ],
      inventory: makeInventory("C:\\workspace", [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "available", version: "22.14.0" }
      ])
    });

    expect(result.requirements).toHaveLength(1);
    const node = result.requirements[0]!;
    expect(node.optional).toBe(false);
    expect(node.provenance).toHaveLength(2);
    expect(node.mergedConstraint).toBe(">=20 >=22");
    expect(node.status).toBe("satisfied");
  });

  it("detects conflicting semver constraints and non-semver pins", () => {
    expect(mergeVersionConstraints(["^18", "^22"]).conflict).toBe(true);
    expect(mergeVersionConstraints(["stable", "nightly-2025-01-01"]).conflict).toBe(true);
    expect(mergeVersionConstraints([">=20", "<24"]).conflict).toBe(false);
    expect(versionSatisfiesConstraint("22.14.0", ">=20 <24")).toBe(true);
    expect(versionSatisfiesConstraint("18.19.0", ">=20 <24")).toBe(false);
  });

  it("resolves multi-level transitive dependencies in deterministic topological order", () => {
    const result = resolveRepairDependencies({
      platform: "windows",
      requirements: [
        makeReq("build.ninja", "Ninja", { category: "build-system", dependsOn: ["build.cmake"] }),
        makeReq("build.cmake", "CMake", { category: "build-system", dependsOn: ["compiler.clang"] }),
        makeReq("compiler.clang", "Clang", { category: "compiler" })
      ],
      inventory: makeInventory("C:\\workspace", [
        { entryId: "build.ninja", entryName: "Ninja", probeId: "ninja", status: "unavailable" },
        { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" },
        { entryId: "compiler.clang", entryName: "Clang", probeId: "clang", status: "unavailable" }
      ])
    });

    expect(result.dependencyGraph.valid).toBe(true);
    expect(result.dependencyGraph.executionOrder).toEqual([
      "compiler.clang",
      "build.cmake",
      "build.ninja"
    ]);
  });

  it("detects dependency cycles and reports missing dependencies", () => {
    const result = resolveRepairDependencies({
      platform: "windows",
      requirements: [
        makeReq("runtime.node", "Node.js", { dependsOn: ["runtime.python", "build.cmake"] }),
        makeReq("runtime.python", "Python", { dependsOn: ["runtime.node"] })
      ]
    });

    expect(result.dependencyGraph.valid).toBe(false);
    expect(result.dependencyGraph.cycles.length).toBe(1);
    expect(result.conflicts.some((c) => c.kind === "cycle")).toBe(true);
    expect(result.conflicts.some((c) => c.kind === "missing-dependency")).toBe(true);
  });

  it("handles alternative providers and preserves blocked-by-policy honestly", () => {
    const satisfiedByAlt = resolveRepairDependencies({
      platform: "windows",
      requirements: [
        makeReq("compiler.gcc", "GCC", {
          category: "compiler",
          alternatives: ["compiler.gcc", "compiler.clang", "compiler.msvc"]
        })
      ],
      inventory: makeInventory("C:\\workspace", [
        { entryId: "compiler.gcc", entryName: "GCC", probeId: "gcc", status: "unavailable" },
        { entryId: "compiler.clang", entryName: "Clang", probeId: "clang", status: "available", version: "18.1.0" }
      ])
    });
    expect(satisfiedByAlt.requirements[0]?.status).toBe("satisfied");
    expect(satisfiedByAlt.requirements[0]?.reason).toContain("compiler.clang");

    const blocked = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.python", "Python")],
      inventory: makeInventory("C:\\workspace", [
        {
          entryId: "runtime.python",
          entryName: "Python",
          probeId: "python",
          status: "blocked-by-policy",
          resolvedExecutable: "C:\\Users\\demo\\AppData\\Local\\Python\\python.exe",
          error: "Blocked by trusted-root policy."
        }
      ])
    });
    expect(blocked.requirements[0]?.status).toBe("blocked-by-policy");
    expect(blocked.conflicts.some((c) => c.kind === "policy-blocked")).toBe(true);
  });

  it("refuses unpinned installs when a version constraint is declared and marks missing providers unsupported", () => {
    const pinned = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.node", "Node.js", { versionConstraint: "20.11.0" })],
      inventory: makeInventory("C:\\workspace", [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "unavailable" }
      ])
    });
    expect(pinned.requirements[0]?.status).toBe("unsupported");
    expect(pinned.unsupportedEntryIds).toContain("runtime.node");

    const noPlatformProvider = resolveRepairDependencies({
      platform: "linux",
      requirements: [makeReq("runtime.rust", "Rust")],
      inventory: makeInventory("/workspace", [
        { entryId: "runtime.rust", entryName: "Rust", probeId: "rustc", status: "unavailable" }
      ])
    });
    expect(noPlatformProvider.requirements[0]?.status).toBe("unsupported");
  });

  it("forces manual status when evidenceCaveat exists even if one probe succeeded", () => {
    const result = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("compiler.msvc", "MSVC", {
        category: "compiler",
        evidenceCaveat: "cl.exe on PATH does not prove Windows SDK headers or linker libraries are complete."
      })],
      inventory: makeInventory("C:\\workspace", [
        { entryId: "compiler.msvc", entryName: "MSVC", probeId: "cl", status: "available", version: "19.38" }
      ])
    });
    expect(result.requirements[0]?.status).toBe("manual");
    expect(result.manualEntryIds).toContain("compiler.msvc");
  });
});

describe("requirement extraction", () => {
  it("extracts version constraints and CMake/Ninja/compiler provenance without executing code", async () => {
    const root = "C:\\workspace";
    const files: Record<string, string> = {
      [path.join(root, "package.json")]: JSON.stringify({ engines: { node: ">=20.0.0" } }),
      [path.join(root, "CMakePresets.json")]: JSON.stringify({ configurePresets: [{ name: "default", generator: "Ninja" }] })
    };
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: ["cpp", "typescript"],
        manifests: [
          { kind: "package-json", path: path.join(root, "package.json") },
          { kind: "cmake", path: path.join(root, "CMakeLists.txt") },
          { kind: "cmake-presets", path: path.join(root, "CMakePresets.json") }
        ],
        frameworks: [],
        packageManagers: ["pnpm"]
      }]
    });
    const reqs = await extractEnvironmentRequirements(scan, undefined, {
      readFile: async (filePath) => files[filePath]
    });
    const byId = new Map(reqs.map((r) => [r.entryId, r]));
    expect(byId.get("runtime.node")?.versionConstraint).toBe(">=20.0.0");
    expect(byId.get("build.cmake")).toBeDefined();
    expect(byId.get("build.ninja")).toBeDefined();
    expect(byId.get("compiler.gcc")?.alternatives).toEqual(["compiler.gcc", "compiler.clang", "compiler.msvc"]);
    expect(byId.get("package-manager.pnpm")?.dependsOn).toEqual(["runtime.node"]);
  });
});

describe("unified planning, security, and execution", () => {
  it("generates deterministic plans and invalidates fingerprints when inventory changes", () => {
    const root = "C:\\workspace";
    const scan = makeScanReport(root);
    const deps = makeDeps();
    const plannerA = new SetupPlanner({ now: () => new Date("2026-01-01T00:00:00.000Z") });
    const plannerB = new SetupPlanner({ now: () => new Date("2026-01-01T00:00:00.000Z") });
    const invMissing = makeInventory(root, [
      { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" }
    ]);
    const invPresent = makeInventory(root, [
      { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "available", version: "3.30.0" }
    ]);
    const reqs = [makeReq("build.cmake", "CMake", { category: "build-system" })];

    const plan1 = plannerA.generateUnifiedPlan({ scanReport: scan, dependencyAnalysis: deps, environmentInventory: invMissing, requirements: reqs, platform: "windows", architecture: "x64" });
    const plan2 = plannerB.generateUnifiedPlan({ scanReport: scan, dependencyAnalysis: deps, environmentInventory: invMissing, requirements: reqs, platform: "windows", architecture: "x64" });
    const plan3 = plannerA.generateUnifiedPlan({ scanReport: scan, dependencyAnalysis: deps, environmentInventory: invPresent, requirements: reqs, platform: "windows", architecture: "x64" });

    expect(plan1.id).toBe(plan2.id);
    expect(plan1.actions.map((a) => a.id)).toEqual(plan2.actions.map((a) => a.id));
    expect(plan1.stateFingerprint).not.toBe(plan3.stateFingerprint);
    expect(plan1.stale).toBe(true);
    expect(plan3.actions.filter((a) => a.type === "provision-environment")).toHaveLength(0);
    expect(createPlanStateFingerprint(scan, deps, plan1.repair?.inventoryFingerprint)).toBe(plan1.stateFingerprint);
  });

  it("rejects tampered package IDs and un-elevated Linux privileged installs", () => {
    const registry = new OperationRegistry();
    const definition = registry.get("environment-provision");
    expect(definition).toBeDefined();
    expect(definition!.validate({
      kind: "environment-provision",
      entryId: "runtime.node",
      displayName: "Node.js LTS",
      platform: "windows",
      manager: "winget",
      packageId: "Malicious.Package;whoami",
      requiresElevation: false,
      probeIds: ["node"],
      cwd: "C:\\workspace"
    })).toBe(false);

    expect(() => buildPackageCommand({
      id: "x",
      entryId: "runtime.node",
      displayName: "Node.js LTS",
      platform: "linux",
      manager: "apt-get",
      packageId: "nodejs",
      requiresElevation: false,
      prerequisites: [],
      risk: "critical",
      networkAccess: "required",
      executesThirdPartyCode: true,
      securityDisclosure: ""
    }, PROVISIONING_CATALOG)).toThrow();
  });

  it("requires explicit approval, verifies after exit 0, and marks verification_failed when probe still fails", async () => {
    const root = await makeTempDir();
    const journalPath = path.join(root, "journal.jsonl");
    const snapshotsPath = path.join(root, "snapshots");
    const scan = makeScanReport(root);
    const deps = makeDeps();
    const inv = makeInventory(root, [
      { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" }
    ]);
    const planner = new SetupPlanner();
    const plan = planner.generateUnifiedPlan({
      scanReport: scan,
      dependencyAnalysis: deps,
      environmentInventory: inv,
      requirements: [makeReq("build.cmake", "CMake", { category: "build-system" })],
      platform: "windows",
      architecture: "x64"
    });
    const action = plan.actions.find((a) => a.type === "provision-environment")!;
    const workspaceId = createWorkspaceIdentity(root);

    // Fake runner: winget install exits 0, cmake --version fails (simulating missing PATH update).
    let installCalls = 0;
    const processRunner = makeFakeProcessRunner((req) => {
      if (req.executable === "winget") {
        installCalls += 1;
        return {
          status: "succeeded",
          exitCode: 0,
          stdout: "Installed Kitware.CMake",
          stderr: "",
          durationMs: 10
        };
      }
      return {
        status: "missing-executable",
        stdout: "",
        stderr: "",
        error: "cmake not found",
        durationMs: 2
      };
    });
    const policy = new ExecutionPolicy();
    const approvalManager = new ApprovalManager();
    const journal = new FileOperationJournal(journalPath);
    const coordinator = new ExecutionCoordinator({
      processRunner,
      toolchainProbe: new ToolchainProbe({ processRunner }),
      policy,
      approvalManager,
      journal,
      recoverySnapshotManager: new RecoverySnapshotManager(snapshotsPath)
    });

    // Unapproved execution must not invoke winget.
    const unapproved = await coordinator.executePlan({ plan, workspaceId, preflightOnly: false });
    expect(installCalls).toBe(0);
    expect(unapproved.status).toBe("blocked");
    expect(unapproved.operations[0]?.status).toBe("awaiting-approval");
    expect(unapproved.actionStates?.[action.id]).toBe("awaiting_approval");

    // Approved execution runs winget once, probe fails -> verification_failed (NOT succeeded).
    const approval = approvalManager.createApproval({
      workspaceId,
      planId: plan.id,
      planFingerprint: plan.stateFingerprint,
      actionId: action.id,
      operation: action.operation,
      risk: action.risk,
      scope: policy.approvalScope(action.operation)
    });
    const run = await coordinator.executePlan({
      plan,
      workspaceId,
      preflightOnly: false,
      approvals: [approval]
    });
    expect(installCalls).toBe(1);
    expect(run.status).toBe("failed");
    expect(run.actionStates?.[action.id]).toBe("verification_failed");
    expect(run.operations[0]?.commandCompleted).toBe(true);
    expect(run.operations[0]?.verificationStatus).toBe("failed");

    const records = await journal.list();
    expect(records.some((r) => r.actionId === action.id && r.verificationStatus === "failed")).toBe(true);
  });

  it("serializes provisioning actions per layer, respects dependency failure, and reports partial success", async () => {
    const root = await makeTempDir();
    const scan = makeScanReport(root);
    const deps = makeDeps();
    const inv = makeInventory(root, [
      { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" },
      { entryId: "build.ninja", entryName: "Ninja", probeId: "ninja", status: "unavailable" },
      { entryId: "database.sqlite", entryName: "SQLite", probeId: "sqlite3", status: "unavailable" }
    ]);
    const planner = new SetupPlanner();
    const plan = planner.generateUnifiedPlan({
      scanReport: scan,
      dependencyAnalysis: deps,
      environmentInventory: inv,
      requirements: [
        makeReq("build.cmake", "CMake", { category: "build-system" }),
        makeReq("build.ninja", "Ninja", { category: "build-system", dependsOn: ["build.cmake"] }),
        makeReq("database.sqlite", "SQLite", { category: "database" })
      ],
      platform: "windows",
      architecture: "x64"
    });
    const workspaceId = createWorkspaceIdentity(root);
    let inFlight = 0;
    let maxInFlight = 0;
    const processRunner = makeFakeProcessRunner(async (req) => {
      if (req.executable === "winget") {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        if (req.args.includes("Kitware.CMake")) {
          return { status: "failed", exitCode: 1, stdout: "", stderr: "network error", durationMs: 15 };
        }
        return { status: "succeeded", exitCode: 0, stdout: "ok", stderr: "", durationMs: 15 };
      }
      if (req.executable === "sqlite3") {
        return { status: "succeeded", exitCode: 0, stdout: "3.46.0", stderr: "", durationMs: 2 };
      }
      return { status: "missing-executable", stdout: "", stderr: "", durationMs: 2 };
    });

    const policy = new ExecutionPolicy();
    const approvalManager = new ApprovalManager();
    const coordinator = new ExecutionCoordinator({
      processRunner,
      toolchainProbe: new ToolchainProbe({ processRunner }),
      policy,
      approvalManager,
      journal: new FileOperationJournal(path.join(root, "journal.jsonl")),
      recoverySnapshotManager: new RecoverySnapshotManager(path.join(root, "snapshots"))
    });
    const approvals = plan.actions.map((action) => approvalManager.createApproval({
      workspaceId,
      planId: plan.id,
      planFingerprint: plan.stateFingerprint,
      actionId: action.id,
      operation: action.operation,
      risk: action.risk,
      scope: policy.approvalScope(action.operation)
    }));

    const run = await coordinator.executePlan({
      plan,
      workspaceId,
      preflightOnly: false,
      approvals
    });

    expect(maxInFlight).toBe(1);
    const cmakeAction = plan.actions.find((a) => a.operation.kind === "environment-provision" && a.operation.entryId === "build.cmake")!;
    const ninjaAction = plan.actions.find((a) => a.operation.kind === "environment-provision" && a.operation.entryId === "build.ninja")!;
    const sqliteAction = plan.actions.find((a) => a.operation.kind === "environment-provision" && a.operation.entryId === "database.sqlite")!;
    expect(run.actionStates?.[cmakeAction.id]).toBe("failed");
    expect(run.actionStates?.[ninjaAction.id]).toBe("blocked");
    expect(run.actionStates?.[sqliteAction.id]).toBe("succeeded");

    // Duplicate execution prevention on the same coordinator skips already-succeeded SQLite.
    const secondRun = await coordinator.executePlan({
      plan,
      workspaceId,
      preflightOnly: false,
      approvals
    });
    expect(secondRun.operations.find((op) => op.actionId === sqliteAction.id)?.status).toBe("skipped");
  });

  it("blocks un-elevated Linux provisioning through OperationRegistry and ExecutionCoordinator", async () => {
    const root = await makeTempDir();
    const planner = new SetupPlanner();
    const plan = planner.generateUnifiedPlan({
      scanReport: makeScanReport(root),
      dependencyAnalysis: makeDeps(),
      environmentInventory: makeInventory(root, [
        { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" }
      ]),
      requirements: [makeReq("build.cmake", "CMake", { category: "build-system" })],
      platform: "linux",
      architecture: "x64"
    });
    const action = plan.actions.find((a) => a.type === "provision-environment")!;
    const workspaceId = createWorkspaceIdentity(root);
    const processRunner = makeFakeProcessRunner(() => {
      throw new Error("Should never execute apt-get without elevatedHostConfirmed.");
    });
    const policy = new ExecutionPolicy();
    const approvalManager = new ApprovalManager();
    const approval = approvalManager.createApproval({
      workspaceId,
      planId: plan.id,
      planFingerprint: plan.stateFingerprint,
      actionId: action.id,
      operation: action.operation,
      risk: action.risk,
      scope: policy.approvalScope(action.operation)
    });
    const coordinator = new ExecutionCoordinator({
      processRunner,
      toolchainProbe: new ToolchainProbe({ processRunner }),
      policy,
      approvalManager,
      journal: new FileOperationJournal(path.join(root, "journal.jsonl")),
      recoverySnapshotManager: new RecoverySnapshotManager(path.join(root, "snapshots"))
    });
    const run = await coordinator.executePlan({
      plan,
      workspaceId,
      preflightOnly: false,
      approvals: [approval],
      elevatedHostConfirmed: false
    });
    expect(run.status).toBe("blocked");
    expect(run.actionStates?.[action.id]).toBe("blocked");
  });

  it("rejects stale approvals and modified actions after approval", async () => {
    const root = await makeTempDir();
    const scan = makeScanReport(root);
    const deps = makeDeps();
    const inv = makeInventory(root, [
      { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" }
    ]);
    const planner = new SetupPlanner();
    const plan = planner.generateUnifiedPlan({
      scanReport: scan,
      dependencyAnalysis: deps,
      environmentInventory: inv,
      requirements: [makeReq("build.cmake", "CMake", { category: "build-system" })],
      platform: "windows",
      architecture: "x64"
    });
    const action = plan.actions.find((a) => a.type === "provision-environment")!;
    const workspaceId = createWorkspaceIdentity(root);
    const policy = new ExecutionPolicy();
    const approvalManager = new ApprovalManager();
    const approval = approvalManager.createApproval({
      workspaceId,
      planId: plan.id,
      planFingerprint: plan.stateFingerprint,
      actionId: action.id,
      operation: action.operation,
      risk: action.risk,
      scope: policy.approvalScope(action.operation)
    });

    // Tampered operation after approval must fail validation.
    const tamperedAction = {
      ...action,
      operation: action.operation.kind === "environment-provision"
        ? { ...action.operation, packageId: "Other.Package" }
        : action.operation
    };
    const processRunner = makeFakeProcessRunner(() => {
      throw new Error("Should never run with tampered or stale approval.");
    });
    const coordinator = new ExecutionCoordinator({
      processRunner,
      toolchainProbe: new ToolchainProbe({ processRunner }),
      policy,
      approvalManager,
      journal: new FileOperationJournal(path.join(root, "journal.jsonl")),
      recoverySnapshotManager: new RecoverySnapshotManager(path.join(root, "snapshots"))
    });
    const tamperedRun = await coordinator.executePlan({
      plan: { ...plan, actions: [tamperedAction] },
      workspaceId,
      preflightOnly: false,
      approvals: [approval]
    });
    expect(tamperedRun.status).toBe("blocked");
    expect(tamperedRun.operations[0]?.status).toBe("awaiting-approval");
    expect(tamperedRun.actionStates?.[action.id]).toBe("awaiting_approval");

    // Stale plan rejected by planStateValidator.
    const staleCoordinator = new ExecutionCoordinator({
      processRunner,
      toolchainProbe: new ToolchainProbe({ processRunner }),
      policy,
      approvalManager,
      journal: new FileOperationJournal(path.join(root, "journal-stale.jsonl")),
      recoverySnapshotManager: new RecoverySnapshotManager(path.join(root, "snapshots-stale")),
      planStateValidator: async () => false
    });
    const staleRun = await staleCoordinator.executePlan({
      plan,
      workspaceId,
      preflightOnly: false,
      approvals: [approval]
    });
    expect(staleRun.status).toBe("blocked");
  });

  it("propagates cancellation and timeout states for environment-provision", async () => {
    const root = await makeTempDir();
    const planner = new SetupPlanner();
    const plan = planner.generateUnifiedPlan({
      scanReport: makeScanReport(root),
      dependencyAnalysis: makeDeps(),
      environmentInventory: makeInventory(root, [
        { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" }
      ]),
      requirements: [makeReq("build.cmake", "CMake", { category: "build-system" })],
      platform: "windows",
      architecture: "x64"
    });
    const action = plan.actions.find((a) => a.type === "provision-environment")!;
    const workspaceId = createWorkspaceIdentity(root);
    const policy = new ExecutionPolicy();
    const approvalManager = new ApprovalManager();
    const approval = approvalManager.createApproval({
      workspaceId,
      planId: plan.id,
      planFingerprint: plan.stateFingerprint,
      actionId: action.id,
      operation: action.operation,
      risk: action.risk,
      scope: policy.approvalScope(action.operation)
    });

    // Timeout
    const timeoutRunner = makeFakeProcessRunner(() => ({
      status: "timed-out",
      stdout: "",
      stderr: "",
      error: "Timed out after 900000ms",
      durationMs: 900000
    }));
    const timeoutCoord = new ExecutionCoordinator({
      processRunner: timeoutRunner,
      toolchainProbe: new ToolchainProbe({ processRunner: timeoutRunner }),
      policy,
      approvalManager,
      journal: new FileOperationJournal(path.join(root, "journal-to.jsonl")),
      recoverySnapshotManager: new RecoverySnapshotManager(path.join(root, "snapshots-to"))
    });
    const timeoutRun = await timeoutCoord.executePlan({
      plan,
      workspaceId,
      preflightOnly: false,
      approvals: [approval]
    });
    expect(timeoutRun.status).toBe("failed");
    expect(timeoutRun.actionStates?.[action.id]).toBe("failed");

    // Cancellation
    const cancelRunner = makeFakeProcessRunner(() => ({
      status: "cancelled",
      stdout: "",
      stderr: "",
      error: "Cancelled by user",
      durationMs: 25
    }));
    const cancelCoord = new ExecutionCoordinator({
      processRunner: cancelRunner,
      toolchainProbe: new ToolchainProbe({ processRunner: cancelRunner }),
      policy,
      approvalManager,
      journal: new FileOperationJournal(path.join(root, "journal-cancel.jsonl")),
      recoverySnapshotManager: new RecoverySnapshotManager(path.join(root, "snapshots-cancel"))
    });
    const cancelRun = await cancelCoord.executePlan({
      plan,
      workspaceId,
      preflightOnly: false,
      approvals: [approval]
    });
    expect(cancelRun.status).toBe("cancelled");
    expect(cancelRun.actionStates?.[action.id]).toBe("cancelled");
  });
});
