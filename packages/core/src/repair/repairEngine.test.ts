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
  computeActionInventoryFingerprint,
  computePathFingerprint,
  detectRuntimeVersionConstraint,
  extractEnvironmentRequirements,
  mergeVersionConstraints,
  resolveRepairDependencies,
  versionSatisfiesAllConstraints,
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
    observations: /^[A-Za-z]:\\/u.test(workspaceRoot)
      ? [{ name: "winget", source: "executable", location: "C:\\Program Files\\WindowsApps\\winget.exe" }]
      : [],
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

describe("managed runtime repair planning", () => {
  it("plans an explicit exact-version Rustup install for a pinned Rust workspace", () => {
    const root = "/workspace/rust-app";
    const inventory = {
      ...makeInventory(root, [
        { entryId: "runtime.rust", entryName: "Rust", probeId: "rustc", status: "unavailable" },
        { entryId: "runtime.rust", entryName: "Rust", probeId: "cargo", status: "unavailable" }
      ]),
      observations: [{ name: "rustup", source: "executable" as const, location: "/home/user/.cargo/bin/rustup" }],
      versionManagers: [{
        id: "rustup", name: "rustup", probeId: "rustup", status: "available" as const,
        version: "1.28.1", resolvedExecutable: "/home/user/.cargo/bin/rustup",
        managedVersions: [], summary: "No managed toolchains found."
      }]
    };
    const plan = new SetupPlanner().generateUnifiedPlan({
      scanReport: makeScanReport(root), dependencyAnalysis: makeDeps(), environmentInventory: inventory,
      requirements: [makeReq("runtime.rust", "Rust", {
        versionConstraint: "1.88.0",
        provenance: [{ source: "version-file", location: "rust-toolchain.toml",
          versionConstraint: "1.88.0", detail: "Project pins Rust 1.88.0." }]
      })],
      platform: "linux", architecture: "x64"
    });
    const action = plan.actions.find((candidate) => candidate.operation.kind === "managed-runtime-install");
    expect(action?.approval).toBe("explicit");
    expect(action?.risk).toBe("high");
    expect(action?.operation).toMatchObject({
      kind: "managed-runtime-install", manager: "rustup", tool: "rust", version: "1.88.0", cwd: root
    });
    expect(plan.actions.some((candidate) => candidate.operation.kind === "environment-provision")).toBe(false);
    expect(plan.repair?.requirements.find((candidate) => candidate.entryId === "runtime.rust")?.resolvedManagedRuntime)
      .toMatchObject({ manager: "rustup", tool: "rust", version: "1.88.0" });
  });

  it("falls back to an available mise manager for an exact runtime pin", () => {
    const root = "/workspace/node-app";
    const inventory = {
      ...makeInventory(root, [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "unavailable" }
      ]),
      observations: [{ name: "mise", source: "executable" as const, location: "/home/user/.local/bin/mise" }],
      versionManagers: [{
        id: "mise", name: "mise", probeId: "mise", status: "available" as const,
        version: "2026.1.0", resolvedExecutable: "/home/user/.local/bin/mise",
        managedVersions: [], summary: "No managed versions found."
      }]
    };
    const plan = new SetupPlanner().generateUnifiedPlan({
      scanReport: makeScanReport(root),
      dependencyAnalysis: makeDeps(),
      environmentInventory: inventory,
      requirements: [makeReq("runtime.node", "Node.js", {
        versionConstraint: "22.14.0",
        provenance: [{
          source: "version-file", location: ".nvmrc", versionConstraint: "22.14.0",
          detail: "Project pins Node.js 22.14.0."
        }]
      })],
      platform: "linux",
      architecture: "x64"
    });
    const action = plan.actions.find((candidate) => candidate.operation.kind === "managed-runtime-install");
    expect(action?.operation).toMatchObject({
      kind: "managed-runtime-install",
      entryId: "runtime.node",
      manager: "mise",
      tool: "node",
      version: "22.14.0",
      cwd: root
    });
    expect(action?.risk).toBe("high");
    expect(action?.approval).toBe("explicit");
  });

  it("recognizes a target-qualified Rustup toolchain as the exact requested stable version", () => {
    const root = "/workspace/rust-app";
    const inventory = {
      ...makeInventory(root, [
        { entryId: "runtime.rust", entryName: "Rust", probeId: "rustc", status: "unavailable" },
        { entryId: "runtime.rust", entryName: "Rust", probeId: "cargo", status: "unavailable" }
      ]),
      observations: [{ name: "rustup", source: "executable" as const, location: "/home/user/.cargo/bin/rustup" }],
      versionManagers: [{
        id: "rustup", name: "rustup", probeId: "rustup", status: "available" as const,
        version: "1.28.1", resolvedExecutable: "/home/user/.cargo/bin/rustup",
        managedVersions: [{
          tool: "rust", version: "1.88.0-x86_64-unknown-linux-gnu", state: "installed" as const
        }],
        summary: "The exact Rust toolchain is installed for the host target."
      }]
    };
    const result = resolveRepairDependencies({
      platform: "linux",
      inventory,
      requirements: [makeReq("runtime.rust", "Rust", {
        versionConstraint: "1.88.0",
        provenance: [{
          source: "version-file", location: "rust-toolchain.toml",
          versionConstraint: "1.88.0", detail: "Project pins Rust 1.88.0."
        }]
      })]
    });

    expect(result.requirements[0]?.status).toBe("manual");
    expect(result.requirements[0]?.resolvedManagedRuntime).toBeUndefined();
    expect(result.manualEntryIds).toContain("runtime.rust");
  });
});

describe("managed Node.js runtime repair planning", () => {
  it("plans an explicit exact-version Node.js install through an available fnm manager", () => {
    const root = "/workspace/node-app";
    const inventory = {
      ...makeInventory(root, [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "unavailable" }
      ]),
      observations: [{ name: "fnm", source: "executable" as const, location: "/home/user/.cargo/bin/fnm" }],
      versionManagers: [{
        id: "fnm", name: "Fast Node Manager", probeId: "fnm", status: "available" as const,
        version: "1.38.1", resolvedExecutable: "/home/user/.cargo/bin/fnm",
        managedVersions: [], summary: "No managed Node.js versions found."
      }]
    };
    const plan = new SetupPlanner().generateUnifiedPlan({
      scanReport: makeScanReport(root), dependencyAnalysis: makeDeps(), environmentInventory: inventory,
      requirements: [makeReq("runtime.node", "Node.js", {
        versionConstraint: "22.14.0",
        provenance: [{
          source: "version-file", location: ".nvmrc", versionConstraint: "22.14.0",
          detail: "Project pins Node.js 22.14.0."
        }]
      })],
      platform: "linux", architecture: "x64"
    });
    const action = plan.actions.find((candidate) => candidate.operation.kind === "managed-runtime-install");
    expect(action?.approval).toBe("explicit");
    expect(action?.risk).toBe("high");
    expect(action?.operation).toMatchObject({
      kind: "managed-runtime-install", entryId: "runtime.node",
      manager: "fnm", tool: "node", version: "22.14.0", cwd: root
    });
    expect(plan.actions.some((candidate) => candidate.operation.kind === "environment-provision")).toBe(false);
    expect(plan.repair?.requirements.find((candidate) => candidate.entryId === "runtime.node")?.resolvedManagedRuntime)
      .toMatchObject({ entryId: "runtime.node", manager: "fnm", tool: "node", version: "22.14.0" });
  });

  it("does not reinstall a Node.js version already managed by fnm when it is not active on PATH", () => {
    const root = "/workspace/node-app";
    const inventory = {
      ...makeInventory(root, [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "unavailable" }
      ]),
      observations: [{ name: "fnm", source: "executable" as const, location: "/home/user/.cargo/bin/fnm" }],
      versionManagers: [{
        id: "fnm", name: "Fast Node Manager", probeId: "fnm", status: "available" as const,
        version: "1.38.1", resolvedExecutable: "/home/user/.cargo/bin/fnm",
        managedVersions: [{ tool: "node", version: "22.14.0", state: "installed" as const }],
        summary: "One managed Node.js version."
      }]
    };
    const result = resolveRepairDependencies({
      platform: "linux",
      inventory,
      requirements: [makeReq("runtime.node", "Node.js", {
        versionConstraint: "22.14.0",
        provenance: [{
          source: "version-file", location: ".nvmrc", versionConstraint: "22.14.0",
          detail: "Project pins Node.js 22.14.0."
        }]
      })]
    });
    expect(result.requirements[0]?.status).toBe("manual");
    expect(result.requirements[0]?.resolvedManagedRuntime).toBeUndefined();
  });

  it("does not treat a prerelease Node.js build as satisfying an exact stable pin", () => {
    const root = "/workspace/node-app";
    const inventory = {
      ...makeInventory(root, [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "unavailable" }
      ]),
      observations: [{ name: "fnm", source: "executable" as const, location: "/home/user/.cargo/bin/fnm" }],
      versionManagers: [{
        id: "fnm", name: "Fast Node Manager", probeId: "fnm", status: "available" as const,
        version: "1.38.1", resolvedExecutable: "/home/user/.cargo/bin/fnm",
        managedVersions: [{ tool: "node", version: "22.14.0-beta.1", state: "installed" as const }],
        summary: "One prerelease Node.js version."
      }]
    };
    const result = resolveRepairDependencies({
      platform: "linux",
      inventory,
      requirements: [makeReq("runtime.node", "Node.js", {
        versionConstraint: "22.14.0",
        provenance: [{
          source: "version-file", location: ".nvmrc", versionConstraint: "22.14.0",
          detail: "Project pins stable Node.js 22.14.0."
        }]
      })]
    });

    expect(result.requirements[0]?.status).toBe("missing");
    expect(result.requirements[0]?.resolvedManagedRuntime).toMatchObject({
      entryId: "runtime.node", manager: "fnm", tool: "node", version: "22.14.0"
    });
  });
});

describe("managed Python runtime repair planning", () => {
  it("plans an explicitly approved exact Python install through an available uv manager", () => {
    const root = "/workspace/python-app";
    const inventory = {
      ...makeInventory(root, [
        { entryId: "runtime.python", entryName: "Python", probeId: "python", status: "unavailable" },
        { entryId: "runtime.python", entryName: "Python", probeId: "python3", status: "unavailable" }
      ]),
      observations: [{ name: "uv", source: "executable" as const, location: "/home/user/.local/bin/uv" }],
      versionManagers: [{
        id: "uv", name: "uv", probeId: "uv", status: "available" as const,
        version: "0.9.5", resolvedExecutable: "/home/user/.local/bin/uv",
        managedVersions: [], summary: "No uv-managed Python versions found."
      }]
    };
    const plan = new SetupPlanner().generateUnifiedPlan({
      scanReport: makeScanReport(root), dependencyAnalysis: makeDeps(), environmentInventory: inventory,
      requirements: [makeReq("runtime.python", "Python", {
        versionConstraint: "3.12.8",
        provenance: [{
          source: "version-file", location: ".python-version", versionConstraint: "3.12.8",
          detail: "Project pins Python 3.12.8."
        }]
      })],
      platform: "linux", architecture: "x64"
    });
    const action = plan.actions.find((candidate) => candidate.operation.kind === "managed-runtime-install");
    expect(action?.approval).toBe("explicit");
    expect(action?.risk).toBe("high");
    expect(action?.operation).toMatchObject({
      kind: "managed-runtime-install", entryId: "runtime.python",
      manager: "uv", tool: "python", version: "3.12.8", cwd: root
    });
    expect(plan.actions.some((candidate) => candidate.operation.kind === "environment-provision")).toBe(false);
    expect(plan.repair?.requirements.find((candidate) => candidate.entryId === "runtime.python")?.resolvedManagedRuntime)
      .toMatchObject({ entryId: "runtime.python", manager: "uv", tool: "python", version: "3.12.8" });
  });

  it("does not reinstall a Python version already managed by uv when it is not active on PATH", () => {
    const root = "/workspace/python-app";
    const inventory = {
      ...makeInventory(root, [
        { entryId: "runtime.python", entryName: "Python", probeId: "python", status: "unavailable" },
        { entryId: "runtime.python", entryName: "Python", probeId: "python3", status: "unavailable" }
      ]),
      observations: [{ name: "uv", source: "executable" as const, location: "/home/user/.local/bin/uv" }],
      versionManagers: [{
        id: "uv", name: "uv", probeId: "uv", status: "available" as const,
        version: "0.9.5", resolvedExecutable: "/home/user/.local/bin/uv",
        managedVersions: [{ tool: "python", version: "3.12.8", state: "installed" as const }],
        summary: "One uv-managed Python version."
      }]
    };
    const result = resolveRepairDependencies({
      platform: "linux",
      inventory,
      requirements: [makeReq("runtime.python", "Python", {
        versionConstraint: "3.12.8",
        provenance: [{
          source: "version-file", location: ".python-version", versionConstraint: "3.12.8",
          detail: "Project pins Python 3.12.8."
        }]
      })]
    });
    expect(result.requirements[0]?.status).toBe("manual");
    expect(result.requirements[0]?.resolvedManagedRuntime).toBeUndefined();
  });
});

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
    expect(node.mergedConstraint).toBeDefined();
    expect(versionSatisfiesConstraint("22.14.0", node.mergedConstraint!)).toBe(true);
    expect(versionSatisfiesConstraint("21.9.0", node.mergedConstraint!)).toBe(false);
    expect(node.status).toBe("satisfied");
  });

  it("detects conflicting semver constraints and non-semver pins", () => {
    expect(mergeVersionConstraints(["^18", "^22"]).conflict).toBe(true);
    expect(mergeVersionConstraints(["stable", "nightly-2025-01-01"]).conflict).toBe(true);
    expect(mergeVersionConstraints([">=20", "<24"]).conflict).toBe(false);
    expect(versionSatisfiesConstraint("22.14.0", ">=20 <24")).toBe(true);
    expect(versionSatisfiesConstraint("18.19.0", ">=20 <24")).toBe(false);
  });

  it("solves multi-constraint semver intersections accurately including OR branches, discrete gaps, prereleases, and malformed inputs", () => {
    // Classic pairwise-overlapping counterexample with EMPTY 3-way intersection.
    const pairwiseTrap = mergeVersionConstraints(["1.x || 2.x", "2.x || 3.x", "1.x || 3.x"]);
    expect(pairwiseTrap.conflict).toBe(true);
    expect(pairwiseTrap.merged).toBeUndefined();

    // Three OR ranges with a valid common intersection.
    const validThreeWay = mergeVersionConstraints(["1.x || 3.x", "2.x || 3.x", ">=3.2.0 <3.9.0"]);
    expect(validThreeWay.conflict).toBe(false);
    expect(validThreeWay.merged).toBeDefined();
    expect(versionSatisfiesConstraint("3.5.0", validThreeWay.merged!)).toBe(true);
    expect(versionSatisfiesConstraint("1.5.0", validThreeWay.merged!)).toBe(false);
    expect(versionSatisfiesConstraint("2.5.0", validThreeWay.merged!)).toBe(false);
    expect(versionSatisfiesConstraint("3.1.0", validThreeWay.merged!)).toBe(false);
    expect(versionSatisfiesAllConstraints("3.5.0", ["1.x || 3.x", "2.x || 3.x", ">=3.2.0 <3.9.0"])).toBe(true);
    expect(versionSatisfiesAllConstraints("2.5.0", ["1.x || 3.x", "2.x || 3.x", ">=3.2.0 <3.9.0"])).toBe(false);

    // Exact version vs range (caret, tilde, hyphen, wildcard).
    expect(mergeVersionConstraints(["2.4.1", "^2.4.0"]).merged).toBe("2.4.1");
    expect(mergeVersionConstraints(["2.4.1", "^2.5.0"]).conflict).toBe(true);
    expect(mergeVersionConstraints(["~1.2.3", "1.2.0 - 1.2.8"]).conflict).toBe(false);
    expect(mergeVersionConstraints(["~1.2.3", "1.3.x"]).conflict).toBe(true);

    // Inclusive/exclusive boundaries and discrete gaps.
    expect(mergeVersionConstraints([">1.0.0", "<1.0.1"]).conflict).toBe(true);
    const upperBoundary = mergeVersionConstraints([">1.0.0", "<=1.0.1"]);
    expect(upperBoundary.conflict).toBe(false);
    expect(upperBoundary.merged).toBeDefined();
    expect(versionSatisfiesConstraint("1.0.1", upperBoundary.merged!)).toBe(true);
    expect(versionSatisfiesConstraint("1.0.0", upperBoundary.merged!)).toBe(false);
    expect(mergeVersionConstraints([">=2.0.0", "<=2.0.0"]).merged).toBe("2.0.0");
    expect(mergeVersionConstraints([">2.0.0", "<=2.0.0"]).conflict).toBe(true);

    // Prerelease semantics.
    expect(mergeVersionConstraints([">=1.0.0-alpha.1 <1.0.0", ">=0.9.0 <2.0.0"]).conflict).toBe(true);
    expect(mergeVersionConstraints(
      [">=1.0.0-alpha.1 <1.0.0", ">=0.9.0 <2.0.0"],
      { includePrerelease: true }
    ).conflict).toBe(false);
    expect(mergeVersionConstraints([">1.0.0-alpha", "<1.0.0-alpha.0"], { includePrerelease: true }).conflict).toBe(true);
    expect(mergeVersionConstraints([">1.0.0-alpha", "<1.0.0-beta"], { includePrerelease: true }).conflict).toBe(false);

    // Malformed vs non-semver pins.
    const malformed = mergeVersionConstraints([">=not-a-version"]);
    expect(malformed.unresolved).toBe(true);
    expect(malformed.conflict).toBe(false);
    expect(mergeVersionConstraints(["^1..2"]).unresolved).toBe(true);
    expect(mergeVersionConstraints(["stable"]).merged).toBe("stable");
    expect(mergeVersionConstraints(["stable", ">=1.0.0"]).conflict).toBe(true);

    // Resolver marks malformed constraint as unresolved (never satisfied).
    const res = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.node", "Node.js", { versionConstraint: ">=not-a-version" })],
      inventory: makeInventory("C:\\workspace", [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "available", version: "22.0.0" }
      ])
    });
    expect(res.requirements[0]?.status).toBe("unresolved");
  });

  it("invalidates managed-runtime actions when the selected version-manager executable changes", () => {
    const inventory = {
      ...makeInventory("/workspace/rust-app", [
        { entryId: "runtime.rust", entryName: "Rust", probeId: "rustc", status: "unavailable" }
      ]),
      observations: [
        { name: "rustup", source: "executable" as const, location: "/home/user/.cargo/bin/rustup" },
        { name: "rustup", source: "executable" as const, location: "/usr/bin/rustup" }
      ],
      versionManagers: [{
        id: "rustup",
        name: "rustup",
        probeId: "rustup",
        status: "available" as const,
        version: "1.28.1",
        resolvedExecutable: "/home/user/.cargo/bin/rustup",
        managedVersions: [],
        summary: "No managed toolchains found."
      }]
    };
    const initial = computeActionInventoryFingerprint(
      "runtime.rust", "rustup", inventory, "linux", "x64", computePathFingerprint(inventory)
    );
    const changedSelection = {
      ...inventory,
      versionManagers: [{
        ...inventory.versionManagers[0]!,
        resolvedExecutable: "/usr/bin/rustup"
      }]
    };
    expect(computeActionInventoryFingerprint(
      "runtime.rust", "rustup", changedSelection, "linux", "x64", computePathFingerprint(changedSelection)
    )).not.toBe(initial);
  });

  it("tracks action-relevant inventory fingerprints separately from unrelated changes", () => {
    const baseInv = {
      ...makeInventory("C:\\workspace", [
        { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" },
        { entryId: "runtime.python", entryName: "Python", probeId: "python", status: "available", version: "3.12.0" }
      ]),
      observations: [{ name: "winget", source: "executable", location: "C:\\Windows\\System32\\winget.exe" }]
    };
    const pathFp = computePathFingerprint(baseInv);
    const cmakeBase = computeActionInventoryFingerprint("build.cmake", "winget", baseInv, "windows", "x64", pathFp);

    // Unrelated tool version change does NOT change cmake's action fingerprint.
    const unrelatedInv = {
      ...baseInv,
      probes: [
        { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" },
        { entryId: "runtime.python", entryName: "Python", probeId: "python", status: "available", version: "3.13.1" }
      ]
    };
    expect(computeActionInventoryFingerprint("build.cmake", "winget", unrelatedInv, "windows", "x64", pathFp)).toBe(cmakeBase);

    const unrelatedPathInv = {
      ...baseInv,
      observations: [
        ...baseInv.observations,
        { name: "unrelated-tool", source: "executable", location: "C:\\Tools\\unrelated.exe" }
      ]
    };
    expect(computeActionInventoryFingerprint(
      "build.cmake", "winget", unrelatedPathInv, "windows", "x64", computePathFingerprint(unrelatedPathInv)
    )).toBe(cmakeBase);

    const movedManagerInv = {
      ...baseInv,
      observations: [{ name: "winget", source: "executable", location: "D:\\PackageTools\\winget.exe" }]
    };
    expect(computeActionInventoryFingerprint(
      "build.cmake", "winget", movedManagerInv, "windows", "x64", computePathFingerprint(movedManagerInv)
    )).not.toBe(cmakeBase);

    // Relevant compiler, version, package-manager, platform or architecture changes invalidate.
    const installedInv = {
      ...baseInv,
      probes: [
        { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "available", version: "3.30.0" },
        { entryId: "runtime.python", entryName: "Python", probeId: "python", status: "available", version: "3.12.0" }
      ]
    };
    expect(computeActionInventoryFingerprint("build.cmake", "winget", installedInv, "windows", "x64", pathFp)).not.toBe(cmakeBase);

    const versionChangedInv = {
      ...installedInv,
      probes: [
        { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "available", version: "3.31.0" },
        { entryId: "runtime.python", entryName: "Python", probeId: "python", status: "available", version: "3.12.0" }
      ]
    };
    expect(computeActionInventoryFingerprint("build.cmake", "winget", versionChangedInv, "windows", "x64", pathFp))
      .not.toBe(computeActionInventoryFingerprint("build.cmake", "winget", installedInv, "windows", "x64", pathFp));

    const managerRemovedInv = { ...baseInv, observations: [] };
    expect(computeActionInventoryFingerprint("build.cmake", "winget", managerRemovedInv, "windows", "x64", computePathFingerprint(managerRemovedInv)))
      .not.toBe(cmakeBase);
    expect(computeActionInventoryFingerprint("build.cmake", "winget", baseInv, "windows", "arm64", pathFp))
      .not.toBe(cmakeBase);
    expect(computeActionInventoryFingerprint("build.cmake", "winget", baseInv, "linux", "x64", pathFp))
      .not.toBe(cmakeBase);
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

  it("blocks requirements whose declared prerequisite has no safe provider", () => {
    const requirements = [
      makeReq("runtime.node", "Node.js", { dependsOn: ["runtime.dotnet"] }),
      makeReq("runtime.dotnet", ".NET SDK")
    ];
    const inventory = {
      ...makeInventory("/workspace", [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "unavailable" },
        { entryId: "runtime.dotnet", entryName: ".NET SDK", probeId: "dotnet", status: "unavailable" }
      ]),
      observations: [{ name: "apt-get", source: "executable", location: "/usr/bin/apt-get" }]
    };
    const result = resolveRepairDependencies({ platform: "linux", requirements, inventory });

    expect(result.requirements.find((item) => item.entryId === "runtime.dotnet")?.status)
      .toBe("unsupported");
    expect(result.requirements.find((item) => item.entryId === "runtime.node")?.status)
      .toBe("unresolved");
    expect(result.requirements.find((item) => item.entryId === "runtime.node")?.reason)
      .toContain("runtime.dotnet");
  });

  it("blocks requirements whose prerequisite is absent from the requirement set", () => {
    const result = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.node", "Node.js", { dependsOn: ["runtime.python"] })],
      inventory: makeInventory("C:\\workspace", [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "unavailable" }
      ])
    });
    expect(result.requirements[0]?.status).toBe("unresolved");
    expect(result.dependencyGraph.valid).toBe(false);
  });

  it("selects the detected Linux distribution package manager for a provisionable runtime", () => {
    const base = makeInventory("/workspace", [
      { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "unavailable" }
    ]);
    const dnf = resolveRepairDependencies({
      platform: "linux",
      requirements: [makeReq("runtime.node", "Node.js")],
      inventory: {
        ...base,
        observations: [{ name: "dnf", source: "executable", location: "/usr/bin/dnf" }]
      }
    });
    expect(dnf.requirements[0]?.status).toBe("missing");
    expect(dnf.requirements[0]?.resolvedProvider?.manager).toBe("dnf");
    expect(dnf.requirements[0]?.resolvedProvider?.packageId).toBe("nodejs");

    const pacman = resolveRepairDependencies({
      platform: "linux",
      requirements: [makeReq("runtime.node", "Node.js")],
      inventory: {
        ...base,
        observations: [{ name: "pacman", source: "executable", location: "/usr/bin/pacman" }]
      }
    });
    expect(pacman.requirements[0]?.resolvedProvider?.manager).toBe("pacman");
  });

  it("resolves exact Node.js pins for WinGet and refuses ranges", () => {
    const probes = [
      { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "unavailable" }
    ];
    const exact = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.node", "Node.js", { versionConstraint: "22.14.0" })],
      inventory: makeInventory("C:\\workspace", probes)
    });
    expect(exact.requirements[0]?.status).toBe("missing");
    expect(exact.requirements[0]?.resolvedProvider?.version).toBe("22.14.0");
    expect(exact.requirements[0]?.resolvedProvider?.supportsVersionPin).toBe(true);

    const range = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.node", "Node.js", { versionConstraint: ">=22 <23" })],
      inventory: makeInventory("C:\\workspace", probes)
    });
    expect(range.requirements[0]?.status).toBe("unsupported");
    expect(range.requirements[0]?.reason).toContain("exact semantic-version pins");
  });


  it("does not resolve JDK or .NET major-version mismatches to fixed WinGet package families", () => {
    const makeWindowsInventory = (entryId: string, entryName: string, probeId: string) => ({
      ...makeInventory("C:\\workspace", [
        { entryId, entryName, probeId, status: "unavailable" },
        ...(entryId === "runtime.java"
          ? [{ entryId, entryName, probeId: "javac", status: "unavailable" as const }]
          : [])
      ]),
      observations: [{ name: "winget", source: "executable" as const, location: "C:\\Windows\\winget.exe" }]
    });

    const javaMismatch = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.java", "Java", { versionConstraint: "17.0.11" })],
      inventory: makeWindowsInventory("runtime.java", "Java", "java")
    });
    expect(javaMismatch.requirements[0]?.status).toBe("unsupported");
    expect(javaMismatch.requirements[0]?.reason).toContain("installs major 21");
    expect(javaMismatch.requirements[0]?.resolvedProvider?.version).toBeUndefined();

    const dotnetMismatch = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.dotnet", ".NET", { versionConstraint: "8.0.100" })],
      inventory: makeWindowsInventory("runtime.dotnet", ".NET", "dotnet")
    });
    expect(dotnetMismatch.requirements[0]?.status).toBe("unsupported");
    expect(dotnetMismatch.requirements[0]?.reason).toContain("installs major 10");

    const javaMatch = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.java", "Java", { versionConstraint: "21.0.5" })],
      inventory: makeWindowsInventory("runtime.java", "Java", "java")
    });
    expect(javaMatch.requirements[0]?.status).toBe("missing");
    expect(javaMatch.requirements[0]?.resolvedProvider?.version).toBe("21.0.5");
  });


  it("does not resolve Python 3.12 pins to the curated Python 3.14 package family", () => {
    const inventory = {
      ...makeInventory("C:\\workspace", [
        { entryId: "runtime.python", entryName: "Python", probeId: "python", status: "unavailable" }
      ]),
      observations: [{ name: "winget", source: "executable" as const, location: "C:\\Windows\\winget.exe" }]
    };
    const mismatch = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.python", "Python", { versionConstraint: "3.12.8" })],
      inventory
    });
    expect(mismatch.requirements[0]?.status).toBe("unsupported");
    expect(mismatch.requirements[0]?.reason).toContain("installs Python 3.14");
    expect(mismatch.requirements[0]?.resolvedProvider?.version).toBeUndefined();

    const exact = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.python", "Python", { versionConstraint: "3.14.2" })],
      inventory
    });
    expect(exact.requirements[0]?.status).toBe("missing");
    expect(exact.requirements[0]?.resolvedProvider?.version).toBe("3.14.2");
  });

  it("does not propose a Windows install when WinGet is absent from machine inventory", () => {
    const inventory = {
      ...makeInventory("C:\\workspace", [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "unavailable" }
      ]),
      observations: []
    };
    const result = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.node", "Node.js")],
      inventory
    });
    expect(result.requirements[0]?.status).toBe("unsupported");
    expect(result.requirements[0]?.resolvedProvider).toBeUndefined();
    expect(result.requirements[0]?.reason).toContain("package manager");
  });

  it("requires every Clang probe before accepting a multi-component C++ compiler", () => {
    const result = resolveRepairDependencies({
      platform: "windows",
      requirements: [
        makeReq("compiler.gxx", "G++", {
          category: "compiler",
          alternatives: ["compiler.gxx", "compiler.clang", "compiler.msvc"]
        })
      ],
      inventory: makeInventory("C:\\workspace", [
        { entryId: "compiler.gxx", entryName: "G++", probeId: "g++", status: "unavailable" },
        { entryId: "compiler.clang", entryName: "Clang", probeId: "clang", status: "available", version: "18.1.0" },
        { entryId: "compiler.clang", entryName: "Clang", probeId: "clang++", status: "unavailable" }
      ])
    });
    expect(result.requirements[0]?.status).toBe("unknown");
    expect(result.requirements[0]?.reason).toContain("Only part of the compiler.clang toolchain was detected");
  });

  it("does not guess a Linux package manager when multiple distro mappings exist but none is detected", () => {
    const result = resolveRepairDependencies({
      platform: "linux",
      requirements: [makeReq("runtime.node", "Node.js")],
      inventory: makeInventory("/workspace", [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "unavailable" }
      ])
    });
    expect(result.requirements[0]?.status).toBe("unsupported");
    expect(result.requirements[0]?.resolvedProvider).toBeUndefined();
    expect(result.requirements[0]?.reason).toContain("package manager");
  });

  it("honours an explicit alternative compiler selection even when the primary compiler is installed", () => {
    const result = resolveRepairDependencies({
      platform: "linux",
      requirements: [
        makeReq("compiler.gcc", "GCC", {
          category: "compiler",
          alternatives: ["compiler.gcc", "compiler.clang", "compiler.msvc"],
          preferredProviderEntryId: "compiler.clang"
        })
      ],
      inventory: {
        ...makeInventory("/workspace", [
          { entryId: "compiler.gcc", entryName: "GCC", probeId: "gcc", status: "available", version: "13.2.0" },
          { entryId: "compiler.clang", entryName: "Clang", probeId: "clang", status: "unavailable" },
          { entryId: "compiler.clang", entryName: "Clang", probeId: "clang++", status: "unavailable" }
        ]),
        observations: [{ name: "apt-get", source: "executable", location: "/usr/bin/apt-get" }]
      }
    });

    expect(result.requirements[0]?.status).toBe("missing");
    expect(result.requirements[0]?.resolvedProvider?.catalogEntryId).toBe("compiler.clang");
    expect(result.requirements[0]?.resolvedProvider?.packageId).toBe("clang");
  });

  it("rejects an explicit provider that is not a declared alternative", () => {
    const result = resolveRepairDependencies({
      platform: "windows",
      requirements: [
        makeReq("compiler.gcc", "GCC", {
          category: "compiler",
          alternatives: ["compiler.gcc", "compiler.clang"],
          preferredProviderEntryId: "runtime.node"
        })
      ]
    });
    expect(result.requirements).toHaveLength(0);
    expect(result.conflicts[0]?.message).toContain("not a declared provider alternative");
  });

  it("selects a provisionable alternative provider when the preferred compiler is missing", () => {
    const result = resolveRepairDependencies({
      platform: "windows",
      requirements: [
        makeReq("compiler.gcc", "GCC", {
          category: "compiler",
          alternatives: ["compiler.gcc", "compiler.clang", "compiler.msvc"]
        })
      ],
      inventory: makeInventory("C:\\workspace", [
        { entryId: "compiler.gcc", entryName: "GCC", probeId: "gcc", status: "unavailable" },
        { entryId: "compiler.clang", entryName: "Clang/LLVM", probeId: "clang", status: "unavailable" },
        { entryId: "compiler.clang", entryName: "Clang/LLVM", probeId: "clang++", status: "unavailable" }
      ])
    });

    expect(result.requirements[0]?.status).toBe("missing");
    expect(result.requirements[0]?.resolvedProvider?.catalogEntryId).toBe("compiler.clang");
    expect(result.requirements[0]?.resolvedProvider?.packageId).toBe("LLVM.LLVM");
  });

  it("passes every curated package ID for a multi-package Linux provider through the setup plan", () => {
    const root = "C:\\workspace";
    const planner = new SetupPlanner();
    const plan = planner.generateUnifiedPlan({
      scanReport: makeScanReport(root),
      dependencyAnalysis: makeDeps(),
      environmentInventory: {
        ...makeInventory(root, [
          { entryId: "runtime.rust", entryName: "Rust", probeId: "rustc", status: "unavailable" },
          { entryId: "runtime.rust", entryName: "Rust", probeId: "cargo", status: "unavailable" }
        ]),
        observations: [{ name: "dnf", source: "executable", location: "/usr/bin/dnf" }]
      },
      requirements: [makeReq("runtime.rust", "Rust")],
      platform: "linux",
      architecture: "x64"
    });
    const action = plan.actions.find((candidate) =>
      candidate.operation.kind === "environment-provision"
    );
    expect(action?.operation.kind).toBe("environment-provision");
    if (action?.operation.kind !== "environment-provision") return;
    expect(action.operation.packageId).toBe("rust");
    expect(action.operation.additionalPackageIds).toEqual(["cargo"]);
    expect(new OperationRegistry().get("environment-provision")?.validate(action.operation)).toBe(true);
  });

  it("builds an alternative-provider repair action with provider-specific verification", () => {
    const root = "C:\\workspace";
    const planner = new SetupPlanner();
    const plan = planner.generateUnifiedPlan({
      scanReport: makeScanReport(root),
      dependencyAnalysis: makeDeps(),
      environmentInventory: makeInventory(root, [
        { entryId: "compiler.gcc", entryName: "GCC", probeId: "gcc", status: "unavailable" },
        { entryId: "compiler.clang", entryName: "Clang/LLVM", probeId: "clang", status: "unavailable" },
        { entryId: "compiler.clang", entryName: "Clang/LLVM", probeId: "clang++", status: "unavailable" }
      ]),
      requirements: [
        makeReq("compiler.gcc", "GCC", {
          category: "compiler",
          alternatives: ["compiler.gcc", "compiler.clang", "compiler.msvc"]
        })
      ],
      platform: "windows",
      architecture: "x64"
    });
    const action = plan.actions.find((candidate) =>
      candidate.operation.kind === "environment-provision"
    );
    expect(action?.operation.kind).toBe("environment-provision");
    if (action?.operation.kind !== "environment-provision") return;
    expect(action.operation.entryId).toBe("compiler.gcc");
    expect(action.operation.catalogEntryId).toBe("compiler.clang");
    expect(action.operation.packageId).toBe("LLVM.LLVM");
    expect(action.operation.probeIds).toEqual(["clang", "clang++"]);
    expect(new OperationRegistry().get("environment-provision")?.validate(action.operation)).toBe(true);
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
        { entryId: "compiler.clang", entryName: "Clang", probeId: "clang", status: "available", version: "18.1.0" },
        { entryId: "compiler.clang", entryName: "Clang", probeId: "clang++", status: "available", version: "18.1.0" }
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

  it("refuses version ranges that no installer can guarantee and marks missing providers unsupported", () => {
    const pinned = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.node", "Node.js", { versionConstraint: ">=20.11.0 <21" })],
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
        { entryId: "runtime.rust", entryName: "Rust", probeId: "rustc", status: "unavailable" },
        { entryId: "runtime.rust", entryName: "Rust", probeId: "cargo", status: "unavailable" }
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
  it("uses native artifact evidence to explain manual library requirements without marking them verified", () => {
    const inventory = {
      ...makeInventory("/workspace", []),
      nativeEvidence: [{
        entryId: "library.openssl",
        entryName: "OpenSSL",
        status: "headers-only" as const,
        headers: ["/usr/include/openssl/ssl.h"],
        libraries: [],
        packageConfigs: [],
        versionFiles: [],
        packageConfigSearchTruncated: false,
        summary: "Header files were found, but no matching library or package metadata was found.",
        verified: false as const
      }]
    };
    const result = resolveRepairDependencies({
      platform: "linux",
      requirements: [makeReq("library.openssl", "OpenSSL", { category: "library" })],
      inventory
    });

    expect(result.requirements[0]?.status).toBe("manual");
    expect(result.requirements[0]?.reason).toContain("Native artifact scan");
    expect(result.requirements[0]?.reason).toContain("no matching library");
    expect(result.requirements[0]?.status).not.toBe("satisfied");
  });

  it("stops requirement extraction when cancellation arrives during a manifest read", async () => {
    const root = await makeTempDir();
    const controller = new AbortController();
    let releaseRead!: () => void;
    let markReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: [],
        manifests: [{ kind: "node-version", path: path.join(root, ".nvmrc") }],
        frameworks: [],
        packageManagers: []
      }]
    });

    const extraction = extractEnvironmentRequirements(scan, undefined, {
      signal: controller.signal,
      readFile: async () => {
        markReadStarted();
        await readGate;
        return "22.13.1";
      }
    });

    try {
      await readStarted;
      controller.abort();
      releaseRead();
      await expect(extraction).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      releaseRead();
    }
  });

  it("bounds targeted runtime pin re-checks to the shared manifest read budget", async () => {
    const root = await makeTempDir();
    let readCount = 0;
    const manifests = Array.from({ length: 600 }, (_, index) => ({
      kind: "node-version" as const,
      path: path.join(root, `.nvmrc-${index}`)
    }));
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: [],
        manifests,
        frameworks: [],
        packageManagers: []
      }]
    });

    const version = await detectRuntimeVersionConstraint(scan, "runtime.node", {
      readFile: async () => {
        readCount += 1;
        return undefined;
      }
    });

    expect(version).toBeUndefined();
    expect(readCount).toBe(500);
  });

  it("rejects oversized manifest text returned by custom filesystem adapters", async () => {
    const root = await makeTempDir();
    const manifest = path.join(root, "package.json");
    const oversized = JSON.stringify({ engines: { node: "22.14.0" } })
      .padEnd(256 * 1024 + 1, " ");
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: [],
        manifests: [{ kind: "package-json", path: manifest }],
        frameworks: [],
        packageManagers: []
      }]
    });

    const extracted = await extractEnvironmentRequirements(scan, undefined, {
      readFile: async () => oversized
    });
    const runtime = extracted.find((requirement) => requirement.entryId === "runtime.node");
    const targetedVersion = await detectRuntimeVersionConstraint(scan, "runtime.node", {
      readFile: async () => oversized
    });

    expect(runtime).toBeDefined();
    expect(runtime?.versionConstraint).toBeUndefined();
    expect(runtime?.provenance.every((item) => !item.versionConstraint)).toBe(true);
    expect(targetedVersion).toBeUndefined();
  });

  it("requires a C++ compiler rather than accepting a C-only GCC installation", async () => {
    const root = await makeTempDir();
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: ["cpp"],
        manifests: [],
        frameworks: [],
        packageManagers: []
      }]
    });
    const requirements = await extractEnvironmentRequirements(scan);
    expect(requirements.find((item) => item.entryId === "compiler.gxx")?.alternatives)
      .toEqual(["compiler.gxx", "compiler.clang", "compiler.msvc"]);
    expect(requirements.some((item) => item.entryId === "compiler.gcc")).toBe(false);
  });

  it("requires a C compiler for C-only projects", async () => {
    const root = await makeTempDir();
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: ["c"],
        manifests: [],
        frameworks: [],
        packageManagers: []
      }]
    });
    const requirements = await extractEnvironmentRequirements(scan);
    expect(requirements.find((item) => item.entryId === "compiler.gcc")?.alternatives)
      .toEqual(["compiler.gcc", "compiler.clang", "compiler.msvc"]);
    expect(requirements.some((item) => item.entryId === "compiler.gxx")).toBe(false);
  });

  it("extracts tool-version pins for Node, Python, Ruby, Java, Go and Rust", async () => {
    const root = await makeTempDir();
    const toolVersionsPath = path.join(root, ".tool-versions");
    const javaVersionPath = path.join(root, ".java-version");
    const goVersionPath = path.join(root, ".go-version");
    const rubyVersionPath = path.join(root, ".ruby-version");
    const contents = new Map<string, string>([
      [toolVersionsPath, [
        "nodejs 22.13.1",
        "python 3.12.3",
        "rust 1.81.0",
        "golang 1.23.4",
        "java 21.0.2",
        "ruby 3.3.6"
      ].join("\n")],
      [javaVersionPath, "21.0.2\n"],
      [goVersionPath, "1.23.4\n"],
      [rubyVersionPath, "3.3.6\n"]
    ]);
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: ["javascript", "python", "rust", "go", "java", "ruby"],
        manifests: [
          { kind: "tool-versions", path: toolVersionsPath },
          { kind: "java-version", path: javaVersionPath },
          { kind: "go-version", path: goVersionPath },
          { kind: "ruby-version", path: rubyVersionPath }
        ],
        frameworks: [],
        packageManagers: []
      }]
    });
    const extracted = await extractEnvironmentRequirements(scan, undefined, {
      readFile: async (filePath) => contents.get(filePath)
    });
    const byId = new Map(extracted.map((requirement) => [requirement.entryId, requirement]));
    expect(byId.get("runtime.node")?.versionConstraint).toBe("22.13.1");
    expect(byId.get("runtime.python")?.versionConstraint).toBe("3.12.3");
    expect(byId.get("runtime.rust")?.versionConstraint).toBe("1.81.0");
    expect(byId.get("runtime.go")?.versionConstraint).toBe("1.23.4");
    expect(byId.get("runtime.java")?.versionConstraint).toBe("21.0.2");
    expect(byId.get("runtime.ruby")?.versionConstraint).toBe("3.3.6");
    for (const entryId of [
      "runtime.node", "runtime.python", "runtime.rust", "runtime.go", "runtime.java", "runtime.ruby"
    ]) {
      expect(byId.get(entryId)?.provenance.some((item) =>
        item.manifestKind === "tool-versions"
      )).toBe(true);
    }
  });



  it("extracts the exact Bazel version from .bazelversion into the repair graph", async () => {
    const root = await makeTempDir();
    const bazelVersionPath = path.join(root, ".bazelversion");
    const modulePath = path.join(root, "MODULE.bazel");
    const contents = new Map<string, string>([
      [bazelVersionPath, "7.4.1\n"],
      [modulePath, 'module(name = "sample")\n']
    ]);
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: [],
        manifests: [
          { kind: "bazel-version", path: bazelVersionPath },
          { kind: "bazel", path: modulePath }
        ],
        frameworks: [],
        packageManagers: ["bazel"]
      }]
    });
    const extracted = await extractEnvironmentRequirements(scan, undefined, {
      readFile: async (filePath) => contents.get(filePath)
    });
    const bazel = extracted.find((item) => item.entryId === "build.bazel");
    expect(bazel?.versionConstraint).toBe("7.4.1");
    expect(bazel?.provenance).toEqual(expect.arrayContaining([
      expect.objectContaining({
        manifestKind: "bazel-version",
        source: "version-file",
        versionConstraint: "7.4.1"
      })
    ]));
  });

  it("extracts expanded language, build-system and package-manager requirements from manifests", async () => {
    const root = await makeTempDir();
    const manifestNames = [
      "build.zig",
      "dune-project",
      "project.opam",
      "sample.nimble",
      "deps.edn",
      "project.clj",
      "rebar.config",
      "rebar.lock",
      "Project.toml",
      "Manifest.toml"
    ];
    const kinds = [
      "zig-build",
      "ocaml-dune",
      "ocaml-opam",
      "nimble",
      "clojure-deps",
      "leiningen",
      "erlang-rebar",
      "erlang-rebar",
      "julia-project",
      "julia-manifest"
    ] as const;
    const manifests = manifestNames.map((name, index) => ({
      kind: kinds[index]!,
      path: path.join(root, name)
    }));
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: ["zig", "nim", "ocaml", "clojure", "erlang", "julia", "scala", "elixir", "haskell"],
        manifests,
        frameworks: [],
        packageManagers: []
      }]
    });

    const extracted = await extractEnvironmentRequirements(scan, undefined, {
      readFile: async () => undefined
    });
    const byId = new Map(extracted.map((requirement) => [requirement.entryId, requirement]));

    for (const entryId of [
      "runtime.java",
      "build.zig",
      "build.dune",
      "package-manager.nimble",
      "package-manager.opam",
      "package-manager.clojure-cli",
      "package-manager.leiningen",
      "package-manager.rebar3",
      "package-manager.julia",
      "language.zig",
      "language.nim",
      "language.ocaml",
      "language.clojure",
      "language.julia",
      "language.scala",
      "language.elixir",
      "language.haskell"
    ]) {
      expect(byId.has(entryId), entryId).toBe(true);
    }

    expect(byId.get("package-manager.nimble")?.provenance).toEqual([
      expect.objectContaining({ manifestKind: "nimble", location: path.join(root, "sample.nimble") })
    ]);
    expect(byId.get("package-manager.opam")?.provenance).toEqual([
      expect.objectContaining({ manifestKind: "ocaml-opam", location: path.join(root, "project.opam") })
    ]);
    expect(byId.get("package-manager.rebar3")?.provenance).toEqual(expect.arrayContaining([
      expect.objectContaining({ manifestKind: "erlang-rebar", location: path.join(root, "rebar.config") }),
      expect.objectContaining({ manifestKind: "erlang-rebar", location: path.join(root, "rebar.lock") })
    ]));
    expect(byId.get("runtime.java")?.optional).toBe(false);
    expect(byId.get("runtime.java")?.provenance).toEqual(expect.arrayContaining([
      expect.objectContaining({ manifestKind: "clojure-deps" }),
      expect.objectContaining({ manifestKind: "leiningen" })
    ]));
    expect(byId.get("build.zig")?.category).toBe("build-system");
    expect(byId.get("build.dune")?.category).toBe("build-system");
    for (const entryId of [
      "language.zig", "language.nim", "language.ocaml", "language.clojure",
      "language.julia", "language.scala", "language.elixir", "language.haskell"
    ]) {
      expect(byId.get(entryId)?.optional, entryId).toBe(false);
    }
  });

  it("infers required runtimes from source-only project languages", async () => {
    const root = await makeTempDir();
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: [
          "javascript", "typescript", "python", "java", "rust", "go",
          "csharp", "fsharp", "php", "ruby", "dart", "swift",
          "scala", "kotlin", "clojure"
        ],
        manifests: [],
        frameworks: [],
        packageManagers: []
      }]
    });

    const extracted = await extractEnvironmentRequirements(scan);
    const byId = new Map(extracted.map((requirement) => [requirement.entryId, requirement]));

    for (const entryId of [
      "runtime.node", "runtime.python", "runtime.java", "runtime.rust",
      "runtime.go", "runtime.dotnet", "runtime.php", "runtime.ruby",
      "runtime.dart", "runtime.swift"
    ]) {
      expect(byId.has(entryId), entryId).toBe(true);
      expect(byId.get(entryId)?.optional).toBe(false);
      expect(byId.get(entryId)?.provenance).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: "language", projectRoot: root })
      ]));
    }
    expect(extracted.filter((requirement) => requirement.entryId === "runtime.java")).toHaveLength(1);
    expect(extracted.filter((requirement) => requirement.entryId === "runtime.dotnet")).toHaveLength(1);
  });

  it("requires the Erlang runtime for confirmed Erlang and Elixir source projects", async () => {
    const root = await makeTempDir();
    const scan = makeScanReport(root, {
      projects: [
        { root: path.join(root, "erlang"), languages: ["erlang"], manifests: [], frameworks: [], packageManagers: [] },
        { root: path.join(root, "elixir"), languages: ["elixir"], manifests: [], frameworks: [], packageManagers: [] }
      ]
    });

    const extracted = await extractEnvironmentRequirements(scan);
    const runtime = extracted.find((requirement) => requirement.entryId === "runtime.erlang");

    expect(runtime?.optional).toBe(false);
    expect(runtime?.provenance.filter((item) => item.source === "language")).toHaveLength(2);
    const elixir = extracted.find((requirement) => requirement.entryId === "runtime.elixir");
    expect(elixir?.optional).toBe(false);
    expect(elixir?.dependsOn).toContain("runtime.erlang");
  });

  it("requires confirmed language toolchains and keeps metadata-only toolchains optional", async () => {
    const root = await makeTempDir();
    const scan = makeScanReport(root, {
      projects: [
        {
          root: path.join(root, "confirmed-zig"),
          languages: ["zig"],
          manifests: [],
          frameworks: [],
          packageManagers: []
        },
        {
          root: path.join(root, "inferred-nim"),
          languages: [],
          inferredLanguages: ["nim"],
          manifests: [],
          frameworks: [],
          packageManagers: []
        }
      ]
    });

    const extracted = await extractEnvironmentRequirements(scan);
    const byId = new Map(extracted.map((requirement) => [requirement.entryId, requirement]));

    expect(byId.get("language.zig")?.optional).toBe(false);
    expect(byId.get("language.zig")?.provenance).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "language", detail: expect.stringContaining("Detected zig source files") })
    ]));
    expect(byId.get("language.nim")?.optional).toBe(true);
    expect(byId.get("language.nim")?.provenance).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "language", detail: expect.stringContaining("Inferred nim") })
    ]));
  });

  it("adds manifest-backed build toolchain prerequisites to the repair graph", async () => {
    const root = await makeTempDir();
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: [],
        manifests: [
          { kind: "zig-build", path: path.join(root, "build.zig") },
          { kind: "ocaml-dune", path: path.join(root, "dune-project") },
          { kind: "ocaml-opam", path: path.join(root, "sample.opam") },
          { kind: "nimble", path: path.join(root, "sample.nimble") },
          { kind: "clojure-deps", path: path.join(root, "deps.edn") },
          { kind: "leiningen", path: path.join(root, "project.clj") },
          { kind: "erlang-rebar", path: path.join(root, "rebar.config") },
          { kind: "julia-project", path: path.join(root, "Project.toml") }
        ],
        frameworks: [],
        packageManagers: []
      }]
    });

    const extracted = await extractEnvironmentRequirements(scan);
    const byId = new Map(extracted.map((requirement) => [requirement.entryId, requirement]));

    expect(byId.get("build.zig")?.dependsOn).toContain("language.zig");
    expect(byId.get("build.dune")?.dependsOn).toContain("language.ocaml");
    expect(byId.get("package-manager.nimble")?.dependsOn).toContain("language.nim");
    expect(byId.get("package-manager.opam")?.dependsOn).toContain("language.ocaml");
    expect(byId.get("package-manager.clojure-cli")?.dependsOn).toContain("runtime.java");
    expect(byId.get("package-manager.leiningen")?.dependsOn).toContain("runtime.java");
    expect(byId.get("package-manager.rebar3")?.dependsOn).toContain("runtime.erlang");
    expect(byId.get("package-manager.julia")?.dependsOn).toContain("language.julia");
    expect(byId.has("runtime.erlang")).toBe(true);
    expect(byId.has("runtime.java")).toBe(true);
    expect(byId.has("package-manager.opam")).toBe(true);
    expect(byId.has("build.dune")).toBe(true);
    expect(byId.get("package-manager.opam")?.provenance.every((item) =>
      item.manifestKind !== "ocaml-dune"
    )).toBe(true);
  });

  it("keeps runtimes inferred only from project metadata optional", async () => {
    const root = await makeTempDir();
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: [],
        inferredLanguages: ["scala"],
        manifests: [],
        frameworks: [],
        packageManagers: []
      }]
    });

    const extracted = await extractEnvironmentRequirements(scan);
    const runtime = extracted.find((requirement) => requirement.entryId === "runtime.java");

    expect(runtime?.optional).toBe(true);
    expect(runtime?.provenance).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "language", detail: expect.stringContaining("Inferred scala") })
    ]));
  });

  it("extracts literal tool pins from mise.toml [tools] but ignores tasks and env sections", async () => {
    const root = await makeTempDir();
    const file = path.join(root, "mise.toml");
    const contents = new Map<string,string>([[file, [
      "[tools]", 'node = "22.14.0"', 'python = { version = "3.13.1" }', 'rust = "1.85.0"', 'erlang = "27.3.4"', 'elixir = "1.18.4"',
      "[env]", 'RUNTIME_VERSION = "99.0.0"', "[tasks]", 'build = "node --version"'
    ].join("\n")]]);
    const scan = makeScanReport(root, { projects: [{
      root, languages: ["javascript", "python", "rust", "elixir"],
      manifests: [{ kind: "mise-config", path: file }], frameworks: [], packageManagers: []
    }]});
    const extracted = await extractEnvironmentRequirements(scan, undefined, { readFile: async p => contents.get(p) });
    const byId = new Map(extracted.map(item => [item.entryId,item]));
    expect(byId.get("runtime.node")?.versionConstraint).toBe("22.14.0");
    expect(byId.get("runtime.python")?.versionConstraint).toBe("3.13.1");
    expect(byId.get("runtime.rust")?.versionConstraint).toBe("1.85.0");
    expect(byId.get("runtime.erlang")?.versionConstraint).toBe("27.3.4");
    expect(byId.get("runtime.elixir")?.versionConstraint).toBe("1.18.4");
    expect(JSON.stringify(extracted)).not.toContain("99.0.0");
    expect(JSON.stringify(extracted)).not.toContain("node --version");
  });

  it("extracts PHP runtime pins and Composer platform constraints", async () => {
    const root = await makeTempDir();
    const phpVersion = path.join(root, ".php-version");
    const composer = path.join(root, "composer.json");
    const contents = new Map<string, string>([
      [phpVersion, "8.3.6\n"],
      [composer, JSON.stringify({
        require: { php: "^8.2", "monolog/monolog": "^3.0" },
        config: { platform: { php: "8.2.10" } }
      })]
    ]);
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: ["php"],
        manifests: [
          { kind: "php-version", path: phpVersion },
          { kind: "composer", path: composer }
        ],
        frameworks: [],
        packageManagers: ["composer"]
      }]
    });
    const extracted = await extractEnvironmentRequirements(scan, undefined, {
      readFile: async (filePath) => contents.get(filePath)
    });
    const runtime = extracted.find((item) => item.entryId === "runtime.php");
    expect(runtime?.versionConstraint).toBe("8.3.6");
    expect(runtime?.provenance).toEqual(expect.arrayContaining([
      expect.objectContaining({ manifestKind: "php-version", versionConstraint: "8.3.6" }),
      expect.objectContaining({ manifestKind: "composer", versionConstraint: "^8.2" })
    ]));
  });

  it("extracts Ruby version constraints from Gemfiles", async () => {
    const root = await makeTempDir();
    const gemfile = path.join(root, "Gemfile");
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: ["ruby"],
        manifests: [{ kind: "gemfile", path: gemfile }],
        frameworks: [],
        packageManagers: []
      }]
    });
    const extracted = await extractEnvironmentRequirements(scan, undefined, {
      readFile: async (filePath) => filePath === gemfile ? 'source "https://rubygems.org"\nruby "3.3.6"\n' : undefined
    });
    expect(extracted.find((item) => item.entryId === "runtime.ruby")?.versionConstraint)
      .toBe("3.3.6");
  });


  it("extracts Deno, Dart and Swift runtime version requirements", async () => {
    const root = await makeTempDir();
    const denoVersion = path.join(root, ".deno-version");
    const dartVersion = path.join(root, ".dart-version");
    const swiftVersion = path.join(root, ".swift-version");
    const pubspec = path.join(root, "pubspec.yaml");
    const packageSwift = path.join(root, "Package.swift");
    const goMod = path.join(root, "go.mod");
    const goWork = path.join(root, "go.work");
    const contents = new Map<string, string>([
      [denoVersion, "2.1.4\n"],
      [dartVersion, "3.6.1\n"],
      [swiftVersion, "6.0.2\n"],
      [pubspec, "name: sample\nenvironment:\n  sdk: '>=3.4.0 <4.0.0'\n"],
      [packageSwift, "// swift-tools-version: 5.10\nimport PackageDescription\n"],
      [goMod, "module example.com/sample\ngo 1.22\n"],
      [goWork, "go 1.23\nuse ./module\n"]
    ]);
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: ["dart", "swift", "go"],
        manifests: [
          { kind: "deno-version", path: denoVersion },
          { kind: "dart-version", path: dartVersion },
          { kind: "swift-version", path: swiftVersion },
          { kind: "pubspec", path: pubspec },
          { kind: "swift-package", path: packageSwift },
          { kind: "go-mod", path: goMod },
          { kind: "go-work", path: goWork }
        ],
        frameworks: [],
        packageManagers: ["pub", "deno"]
      }]
    });
    const extracted = await extractEnvironmentRequirements(scan, undefined, {
      readFile: async (filePath) => contents.get(filePath)
    });
    const byId = new Map(extracted.map((requirement) => [requirement.entryId, requirement]));

    expect(byId.get("runtime.deno")?.versionConstraint).toBe("2.1.4");
    expect(byId.get("runtime.dart")?.versionConstraint).toBe("3.6.1");
    expect(byId.get("runtime.dart")?.provenance).toEqual(expect.arrayContaining([
      expect.objectContaining({ manifestKind: "pubspec", versionConstraint: ">=3.4.0 <4.0.0" })
    ]));
    expect(byId.get("runtime.swift")?.versionConstraint).toBe("6.0.2");
    expect(byId.get("runtime.swift")?.provenance).toEqual(expect.arrayContaining([
      expect.objectContaining({ manifestKind: "swift-package", versionConstraint: ">=5.10" })
    ]));
    expect(byId.get("runtime.go")?.provenance).toEqual(expect.arrayContaining([
      expect.objectContaining({ manifestKind: "go-mod", versionConstraint: ">=1.22.0" }),
      expect.objectContaining({ manifestKind: "go-work", versionConstraint: ">=1.23.0" })
    ]));
  });


  it("normalizes Python and Ruby ecosystem version syntax before repair planning", async () => {
    const root = await makeTempDir();
    const pyproject = path.join(root, "pyproject.toml");
    const gemfile = path.join(root, "Gemfile");
    const contents = new Map<string, string>([
      [pyproject, '[project]\nrequires-python = ">=3.9,<3.13"\n'],
      [gemfile, 'source "https://rubygems.org"\nruby "~> 3.2.1"\n']
    ]);
    const scan = makeScanReport(root, {
      projects: [{
        root,
        languages: ["python", "ruby"],
        manifests: [
          { kind: "pyproject", path: pyproject },
          { kind: "gemfile", path: gemfile }
        ],
        frameworks: [],
        packageManagers: ["pip", "bundler"]
      }]
    });
    const extracted = await extractEnvironmentRequirements(scan, undefined, {
      readFile: async (filePath) => contents.get(filePath)
    });
    const byId = new Map(extracted.map((requirement) => [requirement.entryId, requirement]));

    expect(byId.get("runtime.python")?.versionConstraint).toBe(">=3.9 <3.13");
    expect(byId.get("runtime.ruby")?.versionConstraint).toBe(">=3.2.1 <3.3.0");
  });

  it("preserves every runtime constraint declared by separate workspace projects", async () => {
    const root = await makeTempDir();
    const projectA = path.join(root, "packages", "a");
    const projectB = path.join(root, "packages", "b");
    const manifestA = path.join(projectA, "package.json");
    const manifestB = path.join(projectB, "package.json");
    const contents = new Map<string, string>([
      [manifestA, JSON.stringify({ engines: { node: "^20.0.0" } })],
      [manifestB, JSON.stringify({ engines: { node: "^22.0.0" } })]
    ]);
    const scan = makeScanReport(root, {
      projects: [projectA, projectB].map((projectRoot, index) => ({
        root: projectRoot,
        languages: ["typescript"],
        manifests: [{ kind: "package-json", path: index === 0 ? manifestA : manifestB }],
        frameworks: [],
        packageManagers: []
      }))
    });
    const extracted = await extractEnvironmentRequirements(scan, undefined, {
      readFile: async (filePath) => contents.get(filePath)
    });
    const nodeRequirement = extracted.find((item) => item.entryId === "runtime.node");
    expect(nodeRequirement).toBeDefined();
    expect(nodeRequirement?.provenance
      .map((item) => item.versionConstraint)
      .filter((version): version is string => Boolean(version))
      .sort()).toEqual(["^20.0.0", "^22.0.0"]);
    expect(nodeRequirement?.provenance.filter((item) => item.source === "language"))
      .toHaveLength(2);

    const resolved = resolveRepairDependencies({
      platform: "windows",
      requirements: extracted,
      inventory: makeInventory(root, [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "available", version: "22.14.0" }
      ])
    });
    expect(resolved.requirements.find((item) => item.entryId === "runtime.node")?.status)
      .toBe("conflict");
  });

  it("does not report a constrained runtime as satisfied when its probe omits the version", () => {
    const result = resolveRepairDependencies({
      platform: "windows",
      requirements: [makeReq("runtime.node", "Node.js", { versionConstraint: ">=22.0.0" })],
      inventory: makeInventory("C:\\workspace", [
        { entryId: "runtime.node", entryName: "Node.js", probeId: "node", status: "available" }
      ])
    });
    expect(result.requirements[0]?.status).toBe("unknown");
    expect(result.requirements[0]?.reason).toContain("did not report a version");
  });

  it("extracts version constraints and CMake/Ninja/compiler provenance without executing code", async () => {
    const root = await makeTempDir();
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
    expect(byId.get("compiler.gxx")?.alternatives).toEqual(["compiler.gxx", "compiler.clang", "compiler.msvc"]);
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

  it("creates an isolated execution subset with transitive prerequisites", () => {
    const root = "C:\\workspace";
    const planner = new SetupPlanner();
    const inventory = makeInventory(root, [
      { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" },
      { entryId: "build.ninja", entryName: "Ninja", probeId: "ninja", status: "unavailable" },
      { entryId: "database.sqlite", entryName: "SQLite", probeId: "sqlite3", status: "unavailable" }
    ]);
    const plan = planner.generateUnifiedPlan({
      scanReport: makeScanReport(root),
      dependencyAnalysis: makeDeps(),
      environmentInventory: inventory,
      requirements: [
        makeReq("build.cmake", "CMake", { category: "build-system" }),
        makeReq("build.ninja", "Ninja", { category: "build-system", dependsOn: ["build.cmake"] }),
        makeReq("database.sqlite", "SQLite", { category: "database" })
      ],
      platform: "windows",
      architecture: "x64"
    });
    const ninja = plan.actions.find((action) =>
      action.operation.kind === "environment-provision" && action.operation.entryId === "build.ninja"
    )!;
    const subset = planner.createExecutionSubset(plan.id, [ninja.id]);

    expect(subset).toBeDefined();
    expect(subset?.id).toBe(plan.id);
    expect(subset?.stateFingerprint).toBe(plan.stateFingerprint);
    expect(subset?.actions.map((action) =>
      action.operation.kind === "environment-provision" ? action.operation.entryId : action.id
    ).sort()).toEqual(["build.cmake", "build.ninja"]);
    expect(subset?.executionOrder).toEqual([
      plan.actions.find((action) => action.operation.kind === "environment-provision" &&
        action.operation.entryId === "build.cmake")!.id,
      ninja.id
    ]);
    expect(plan.actions).toHaveLength(3);
  });

  it("rejects unknown action identifiers when creating an execution subset", () => {
    const root = "C:\\workspace";
    const planner = new SetupPlanner();
    const plan = planner.generatePlan(makeScanReport(root), makeDeps());
    expect(() => planner.createExecutionSubset(plan.id, ["missing-action"]))
      .toThrow(/unknown action/);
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
    const inv = {
      ...makeInventory(root, [
        { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" }
      ]),
      observations: [{ name: "winget", source: "executable", location: "C:\\Program Files\\WindowsApps\\winget.exe" }]
    };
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
    const inv = {
      ...makeInventory(root, [
        { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" },
        { entryId: "build.ninja", entryName: "Ninja", probeId: "ninja", status: "unavailable" },
        { entryId: "database.sqlite", entryName: "SQLite", probeId: "sqlite3", status: "unavailable" }
      ]),
      observations: [{ name: "winget", source: "executable", location: "C:\\Program Files\\WindowsApps\\winget.exe" }]
    };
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
      environmentInventory: {
        ...makeInventory(root, [
          { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" }
        ]),
        observations: [{ name: "apt-get", source: "executable", location: "/usr/bin/apt-get" }]
      },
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

  it("blocks spoofed elevatedHostConfirmed when host process is not elevated, guards TOCTOU, records provisioning metadata, and avoids duplicate operation IDs", async () => {
    const root = await makeTempDir();
    const fixedNow = () => new Date("2026-01-01T00:00:00.000Z");
    const planner = new SetupPlanner({ now: fixedNow });
    const linuxPlan = planner.generateUnifiedPlan({
      scanReport: makeScanReport(root),
      dependencyAnalysis: makeDeps(),
      environmentInventory: {
        ...makeInventory(root, [
          { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" }
        ]),
        observations: [{ name: "apt-get", source: "executable", location: "/usr/bin/apt-get" }]
      },
      requirements: [makeReq("build.cmake", "CMake", { category: "build-system" })],
      platform: "linux",
      architecture: "x64"
    });
    const linuxAction = linuxPlan.actions.find((a) => a.type === "provision-environment")!;
    const workspaceId = createWorkspaceIdentity(root);
    const policy = new ExecutionPolicy();
    const approvalManager = new ApprovalManager({ now: fixedNow });
    const approval = approvalManager.createApproval({
      workspaceId,
      planId: linuxPlan.id,
      planFingerprint: linuxPlan.stateFingerprint,
      actionId: linuxAction.id,
      operation: linuxAction.operation,
      risk: linuxAction.risk,
      scope: policy.approvalScope(linuxAction.operation)
    });
    const neverRunner = makeFakeProcessRunner(() => {
      throw new Error("Installer must never execute.");
    });
    const journalPath = path.join(root, "journal-sec.jsonl");
    const journal = new FileOperationJournal(journalPath);

    // 1. Caller passes elevatedHostConfirmed: true, but host is NOT elevated -> blocked.
    const unElevatedCoord = new ExecutionCoordinator({
      processRunner: neverRunner,
      toolchainProbe: new ToolchainProbe({ processRunner: neverRunner }),
      policy,
      approvalManager,
      journal,
      recoverySnapshotManager: new RecoverySnapshotManager(path.join(root, "snap-sec")),
      isHostElevated: () => false,
      now: fixedNow
    });
    const spoofRun = await unElevatedCoord.executePlan({
      plan: linuxPlan,
      workspaceId,
      preflightOnly: false,
      approvals: [approval],
      elevatedHostConfirmed: true
    });
    expect(spoofRun.status).toBe("blocked");
    expect(spoofRun.operations[0]?.error).toContain("already-elevated process");

    // 2. TOCTOU: validate the full plan once, then recheck only the selected installer action.
    let checks = 0;
    let provisionChecks = 0;
    const provisionAction = linuxPlan.actions.find((candidate) =>
      candidate.operation.kind === "environment-provision"
    )!;
    const toctouCoord = new ExecutionCoordinator({
      processRunner: neverRunner,
      toolchainProbe: new ToolchainProbe({ processRunner: neverRunner }),
      policy,
      approvalManager,
      journal,
      recoverySnapshotManager: new RecoverySnapshotManager(path.join(root, "snap-toctou")),
      isHostElevated: () => true,
      planStateValidator: async () => {
        checks += 1;
        return true;
      },
      provisionActionStateValidator: async (_plan, action) => {
        provisionChecks += 1;
        return action.id !== provisionAction.id;
      },
      now: fixedNow
    });
    const toctouRun = await toctouCoord.executePlan({
      plan: linuxPlan,
      workspaceId,
      preflightOnly: false,
      approvals: [approval],
      elevatedHostConfirmed: true
    });
    expect(toctouRun.status).toBe("blocked");
    expect(checks).toBe(1);
    expect(provisionChecks).toBe(1);

    // 3. Same-millisecond rapid runs get distinct operationIds and complete journal metadata.
    const records = await journal.list();
    expect(records).toHaveLength(2);
    expect(new Set(records.map((r) => r.operationId)).size).toBe(2);
    expect(records[0]?.executable).toBe("apt-get");
    expect(records[0]?.args).toEqual(["install", "--yes", "--no-install-recommends", "cmake"]);
  });

  it("rejects stale approvals and modified actions after approval", async () => {
    const root = await makeTempDir();
    const scan = makeScanReport(root);
    const deps = makeDeps();
    const inv = {
      ...makeInventory(root, [
        { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" }
      ]),
      observations: [{ name: "winget", source: "executable", location: "C:\\Program Files\\WindowsApps\\winget.exe" }]
    };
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
      environmentInventory: {
        ...makeInventory(root, [
          { entryId: "build.cmake", entryName: "CMake", probeId: "cmake", status: "unavailable" }
        ]),
        observations: [{ name: "winget", source: "executable", location: "C:\\Program Files\\WindowsApps\\winget.exe" }]
      },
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
