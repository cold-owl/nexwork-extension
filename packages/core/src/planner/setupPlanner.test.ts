import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DependencyAnalyzer } from "../dependencies/dependencyAnalyzer.js";
import { WorkspaceScanner } from "../scanner/workspaceScanner.js";
import { buildPlanGraph, validatePlanGraph } from "./graph.js";
import {
  createPlanStateFingerprint,
  createSetupPlan,
  SetupPlanner
} from "./setupPlanner.js";
import type {
  SetupActionType,
  SetupPlanAction
} from "./types.js";

const temporaryDirectories: string[] = [];
const fixedNow = () => new Date("2026-01-01T00:00:00Z");

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-planner-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value, null, 2));
}

async function analyze(root: string) {
  const scanReport = await new WorkspaceScanner().scan(root);
  const dependencyAnalysis = await new DependencyAnalyzer({ now: fixedNow })
    .analyze(scanReport);
  return { scanReport, dependencyAnalysis };
}

async function createPlan(root: string) {
  const input = await analyze(root);
  return {
    ...input,
    plan: createSetupPlan(input, { now: fixedNow })
  };
}

function action(
  id: string,
  type: SetupActionType,
  prerequisites: string[] = []
): SetupPlanAction {
  return {
    id,
    type,
    title: id,
    explanation: "Test action",
    targetWorkspace: "C:\\workspace",
    targetProject: "C:\\workspace\\project",
    ecosystem: "typescript",
    risk: "informational",
    approval: "automatic",
    prerequisites,
    expectedOutcome: "Test outcome",
    operation: {
      kind: "manual-review",
      instructions: "Review"
    },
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

describe("SetupPlanner", () => {
  it("returns an unknown-readiness plan for an empty workspace", async () => {
    const root = await fixture();
    const { plan } = await createPlan(root);

    expect(plan.actions).toEqual([]);
    expect(plan.summary.readiness).toBe("unknown");
    expect(plan.executionOrder).toEqual([]);
  });

  it("plans runtime, package-manager, install and lockfile actions for npm", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { missing: "^1" }
    });
    const { plan } = await createPlan(root);

    expect(plan.actions.map((item) => item.type)).toEqual(
      expect.arrayContaining([
        "verify-runtime",
        "verify-package-manager",
        "install-dependencies",
        "create-lockfile"
      ])
    );
    const install = plan.actions.find((item) => item.type === "install-dependencies");
    expect(install?.approval).toBe("required");
    expect(install?.risk).toBe("high");
    expect(install?.operation).toMatchObject({
      kind: "dependency-install",
      packageManager: "npm",
      args: ["install"]
    });
    expect(install?.prerequisites).toHaveLength(2);
    expect(plan.summary.requiredApprovals).toBeGreaterThanOrEqual(2);
  });

  it("creates an approval-gated blank environment template without copying values", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(
      path.join(root, "src", "app.ts"),
      'const apiKey = process.env.API_KEY;\nconst camelCase = process.env.apiKey;\nconst region = process.env["PUBLIC_REGION"];\nconst hidden = "source-secret-value";\n'
    );
    await writeFile(path.join(root, ".env"), "API_KEY=private-secret-value\n");

    const { scanReport, plan } = await createPlan(root);
    const templateAction = plan.actions.find((item) =>
      item.type === "create-environment-template"
    );

    expect(scanReport.metadata?.environmentTemplatePaths).toBeUndefined();
    expect(templateAction).toMatchObject({
      title: "Create a missing .env.example template",
      risk: "medium",
      approval: "required",
      operation: {
        kind: "file-change",
        operation: "create",
        path: path.join(root, ".env.example")
      }
    });
    if (templateAction?.operation.kind !== "file-change") {
      throw new Error("Expected a file-change operation for the environment template.");
    }
    expect(templateAction.operation.content).toContain("API_KEY=\n");
    expect(templateAction.operation.content).toContain("apiKey=\n");
    expect(templateAction.operation.content).toContain("PUBLIC_REGION=\n");
    expect(templateAction.operation.content).not.toContain("private-secret-value");
    expect(templateAction.operation.content).not.toContain("source-secret-value");
    expect(templateAction.operation.content?.split(/\r?\n/u).filter(Boolean).every((line) =>
      /^[A-Za-z_][A-Za-z0-9_]*=$/u.test(line)
    )).toBe(true);
    expect(templateAction.affectedFiles).toEqual([path.join(root, ".env.example")]);
  });

  it("does not replace an existing environment example template", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "app.js"), "const apiKey = process.env.API_KEY;\n");
    await writeFile(path.join(root, ".env.example"), "API_KEY=replace-me\n");

    const { scanReport, plan } = await createPlan(root);

    expect(scanReport.metadata?.environmentTemplatePaths).toContain(path.join(root, ".env.example"));
    expect(plan.actions.some((item) => item.type === "create-environment-template")).toBe(false);
  });

  it("plans Python runtime and virtual-environment setup", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "requirements.txt"), "requests>=2.31\n");
    const { plan } = await createPlan(root);

    expect(plan.actions.map((item) => item.type)).toEqual(
      expect.arrayContaining([
        "verify-runtime",
        "verify-package-manager",
        "create-virtual-environment"
      ])
    );
    const virtualEnvironment = plan.actions.find((item) =>
      item.type === "create-virtual-environment"
    );
    expect(virtualEnvironment?.operation).toMatchObject({
      kind: "python-virtual-environment",
      executable: "python",
      path: path.join(root, ".venv")
    });
    expect(virtualEnvironment?.prerequisites).toHaveLength(1);
  });

  it("plans CMake and Conan checks, configuration and validation", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "main.cpp"), "int main() {}");
    await writeFile(path.join(root, "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.20)");
    await writeFile(path.join(root, "conanfile.txt"), "[requires]\nzlib/1.3.1\n");
    const { plan } = await createPlan(root);

    expect(plan.actions.map((item) => item.type)).toEqual(
      expect.arrayContaining([
        "verify-build-tool",
        "configure-cmake",
        "validate-build",
        "create-lockfile"
      ])
    );
    const configure = plan.actions.find((item) => item.type === "configure-cmake");
    const validate = plan.actions.find((item) => item.type === "validate-build");
    expect(configure?.prerequisites).toHaveLength(2);
    expect(validate?.prerequisites).toContain(configure?.id);
  });

  it("configures CMake with a project-local build directory when presets exist", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "main.cpp"), "int main() {}");
    await writeFile(path.join(root, "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.20)");
    await writeFile(path.join(root, "CMakePresets.json"), "{}");
    const { plan } = await createPlan(root);

    expect(plan.actions.some((item) => item.type === "configure-cmake")).toBe(true);
    const validate = plan.actions.find((item) => item.type === "validate-build");
    expect(validate?.prerequisites).toHaveLength(1);
  });

  it("plans independent Node and Python runtime checks for mixed projects", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: {}
    });
    await writeFile(path.join(root, "main.py"), "print('hello')");
    const { plan } = await createPlan(root);

    const runtimeActions = plan.actions.filter((item) => item.type === "verify-runtime");
    expect(runtimeActions.map((item) => item.operation.kind)).toEqual([
      "read-only-check",
      "read-only-check"
    ]);
    expect(runtimeActions.map((item) =>
      item.operation.kind === "read-only-check" ? item.operation.executable : ""
    ).sort()).toEqual(["node", "python"]);
    expect(plan.parallelGroups[0]).toEqual(
      expect.arrayContaining(runtimeActions.map((item) => item.id))
    );
  });

  it("plans workspace bootstrap for a monorepo", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "pnpm@10",
      workspaces: ["packages/*"]
    });
    await writeJson(path.join(root, "packages", "api", "package.json"), {
      name: "api",
      version: "1.0.0"
    });
    await writeJson(path.join(root, "packages", "shared", "package.json"), {
      name: "shared",
      version: "1.0.0"
    });
    const { plan } = await createPlan(root);

    const workspace = plan.actions.find((item) => item.type === "workspace-bootstrap");
    expect(workspace?.operation).toMatchObject({
      kind: "workspace-bootstrap",
      packageManager: "pnpm"
    });
    expect(workspace?.affectedFiles).toEqual(
      expect.arrayContaining([
        path.join(root, "packages", "api"),
        path.join(root, "packages", "shared")
      ])
    );
  });

  it("plans malformed configuration review and invalid range repair", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), "{ invalid");
    const { plan } = await createPlan(root);

    expect(plan.actions.some((item) => item.type === "review-malformed-config")).toBe(true);
    expect(plan.actions.find((item) => item.type === "review-malformed-config")?.diagnostic.status)
      .toBe("confirmed");

    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { invalid: "not valid range" }
    });
    const invalidPlan = await createPlan(root);
    expect(invalidPlan.plan.actions.some((item) => item.type === "repair-invalid-range")).toBe(true);
  });

  it("plans dependency conflict review", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { duplicate: "1.0.0" },
      devDependencies: { duplicate: "2.0.0" }
    });
    const { plan } = await createPlan(root);

    expect(plan.actions.some((item) => item.type === "resolve-dependency-conflict")).toBe(true);
  });

  it("does not claim a missing runtime when availability is unknown", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      engines: { node: ">=20" },
      dependencies: {}
    });
    const { plan } = await createPlan(root);

    const runtime = plan.actions.find((item) => item.type === "verify-runtime");
    expect(runtime?.diagnostic.status).toBe("unknown");
    expect(runtime?.diagnostic.evidence).toContain("Project runtime requirement: >=20.");
    expect(plan.actions.some((item) => item.type === "install-runtime")).toBe(false);
  });

  it("returns deterministic plans and supports stale detection", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { react: "^19" }
    });
    const first = await createPlan(root);
    const second = await createPlan(root);

    expect(first.plan.stateFingerprint).toBe(second.plan.stateFingerprint);
    expect(first.plan.actions.map((item) => item.id)).toEqual(
      second.plan.actions.map((item) => item.id)
    );
    expect(first.plan.generatedAt).toBe(second.plan.generatedAt);

    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { react: "^20" }
    });
    const changed = await analyze(root);
    const planner = new SetupPlanner({ now: fixedNow });
    const stored = planner.generatePlan(first.scanReport, first.dependencyAnalysis);
    expect(planner.detectStale(stored, changed.scanReport, changed.dependencyAnalysis)).toBe(true);
    expect(planner.markPlanStale(stored.id, changed.scanReport, changed.dependencyAnalysis)?.stale)
      .toBe(true);
    const recalculated = planner.recalculatePlan(stored.id, changed.scanReport, changed.dependencyAnalysis);
    expect(planner.detectStale(recalculated, changed.scanReport, changed.dependencyAnalysis)).toBe(false);
  });

  it("marks previously generated plans stale when workspace state changes", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { react: "^19" }
    });
    const first = await analyze(root);
    const planner = new SetupPlanner({ now: fixedNow });
    const oldPlan = planner.generatePlan(first.scanReport, first.dependencyAnalysis);

    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { react: "^20" }
    });
    const changed = await analyze(root);
    planner.generatePlan(changed.scanReport, changed.dependencyAnalysis);

    expect(planner.retrievePlan(oldPlan.id)?.stale).toBe(true);
  });

  it("supports plan retrieval, explanation, ordering, summary and optional exclusion", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { missing: "^1" }
    });
    const input = await analyze(root);
    const planner = new SetupPlanner({ now: fixedNow });
    const plan = planner.generatePlan(input.scanReport, input.dependencyAnalysis);
    const lockfile = plan.actions.find((item) => item.type === "create-lockfile");

    expect(planner.retrievePlan(plan.id)?.id).toBe(plan.id);
    expect(planner.retrieveAction(plan.id, lockfile?.id ?? "")?.type).toBe("create-lockfile");
    expect(planner.explainAction(plan.id, lockfile?.id ?? "")).toContain("Evidence:");
    expect(planner.getDependencyOrdering(plan.id)).toEqual(plan.executionOrder);
    expect(planner.summarize(plan.id)?.requiredApprovals).toBeGreaterThan(0);

    const excluded = planner.excludeAction(plan.id, lockfile?.id ?? "");
    expect(excluded?.actions.find((item) => item.id === lockfile?.id)?.excluded).toBe(true);
    expect(excluded?.executionOrder).not.toContain(lockfile?.id);
    expect(planner.includeAction(plan.id, lockfile?.id ?? "")?.actions
      .find((item) => item.id === lockfile?.id)?.excluded).toBe(false);
  });

  it("bulk-excludes and restores only actions marked optional and excludable", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { missing: "^1" }
    });
    const input = await analyze(root);
    const planner = new SetupPlanner({ now: fixedNow });
    const plan = planner.generatePlan(input.scanReport, input.dependencyAnalysis);
    const optionalIds = plan.actions
      .filter((item) => item.optional && item.excludable)
      .map((item) => item.id);
    const protectedIds = plan.actions
      .filter((item) => !item.optional || !item.excludable)
      .map((item) => item.id);

    expect(optionalIds.length).toBeGreaterThan(0);
    const excluded = planner.setOptionalActionsExcluded(plan.id, true);
    expect(excluded?.actions.filter((item) => optionalIds.includes(item.id))
      .every((item) => item.excluded)).toBe(true);
    expect(excluded?.actions.filter((item) => protectedIds.includes(item.id))
      .every((item) => !item.excluded)).toBe(true);
    expect(excluded?.summary.excludedActions).toBe(optionalIds.length);

    const restored = planner.setOptionalActionsExcluded(plan.id, false);
    expect(restored?.actions.filter((item) => optionalIds.includes(item.id))
      .every((item) => !item.excluded)).toBe(true);
    expect(restored?.summary.excludedActions).toBe(0);
    expect(planner.setOptionalActionsExcluded("missing-plan", true)).toBeUndefined();
  });

  it("detects cycles, impossible prerequisites, duplicates and contradictions", () => {
    const cycleA = action("a", "verify-runtime", ["b"]);
    const cycleB = action("b", "verify-package-manager", ["a"]);
    const impossible = action("impossible", "install-dependencies", ["missing"]);
    const duplicate = action("duplicate", "verify-runtime");
    const duplicateTwo = action("duplicate", "verify-runtime");
    const installRuntime = action("install-runtime", "install-runtime");
    const skipRuntime = action("skip-runtime", "skip-runtime");

    const cycleValidation = validatePlanGraph([cycleA, cycleB]);
    expect(cycleValidation.cycles.length).toBeGreaterThan(0);
    expect(buildPlanGraph([cycleA, cycleB]).blockedActions.length).toBeGreaterThan(0);

    expect(validatePlanGraph([impossible]).impossiblePrerequisites).toHaveLength(1);
    expect(validatePlanGraph([duplicate, duplicateTwo]).duplicateActionIds).toContain("duplicate");

    const contradictory = validatePlanGraph([installRuntime, skipRuntime]);
    expect(contradictory.contradictoryActions).toHaveLength(1);
  });

  it("propagates blocked prerequisites through dependent actions", () => {
    const impossible = action("a", "verify-runtime", ["missing"]);
    const dependent = action("b", "verify-package-manager", ["a"]);
    const downstream = action("c", "install-dependencies", ["b"]);
    const graph = buildPlanGraph([downstream, dependent, impossible]);

    expect(graph.blockedActions.map((blocked) => blocked.actionId)).toEqual(["a", "b", "c"]);
  });

  it("orders independent actions in deterministic parallel layers", () => {
    const a = action("a", "verify-runtime");
    const b = action("b", "verify-package-manager");
    const c = action("c", "install-dependencies", ["a"]);
    const d = action("d", "create-lockfile", ["b"]);
    const graph = buildPlanGraph([d, c, b, a]);

    expect(graph.parallelGroups).toEqual([["a", "b"], ["c", "d"]]);
    expect(graph.executionOrder).toEqual(["a", "b", "c", "d"]);
  });

  it("does not execute or modify project files during planning", async () => {
    const root = await fixture();
    const packageJsonPath = path.join(root, "package.json");
    await writeJson(packageJsonPath, {
      packageManager: "npm@10",
      dependencies: { missing: "^1" }
    });
    const before = await readFile(packageJsonPath, "utf8");
    await createPlan(root);
    const after = await readFile(packageJsonPath, "utf8");

    expect(after).toBe(before);
  });

  it("uses structured operations for malicious manifest input", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { 'evil"; rm -rf /': "^1" }
    });
    const { plan } = await createPlan(root);
    const install = plan.actions.find((item) => item.type === "install-dependencies");

    expect(install?.operation.kind).toBe("dependency-install");
    expect(install?.operation).not.toHaveProperty("executable");
    expect(install?.operation).toMatchObject({ args: ["install"] });
  });

  it("ties plans to workspace state fingerprints", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: {}
    });
    const input = await analyze(root);
    const first = createSetupPlan(input, { now: fixedNow });
    const currentFingerprint = createPlanStateFingerprint(
      input.scanReport,
      input.dependencyAnalysis
    );

    expect(first.stateFingerprint).toBe(currentFingerprint);
    expect(first.sourceScanFingerprint).toBe(input.scanReport.workspaceStateFingerprint);
    expect(first.sourceDependencyFingerprint).toBe(input.dependencyAnalysis.stateFingerprint);
  });

  it("classifies TypeScript package.json projects as typescript and avoids redundant monorepo actions", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      name: "monorepo",
      packageManager: "pnpm@10"
    });
    await writeFile(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await writeFile(
      path.join(root, "pnpm-lock.yaml"),
      [
        "lockfileVersion: '9.0'",
        "packages:",
        "  typescript@5.8.3:",
        "    resolution: {integrity: sha512-abc}"
      ].join("\n")
    );
    await writeFile(path.join(root, "vitest.config.ts"), "export default {};\n");
    await writeJson(path.join(root, "packages", "core", "package.json"), {
      name: "@nexwork/core",
      version: "0.1.0",
      devDependencies: { typescript: "5.8.3" }
    });
    await writeFile(path.join(root, "packages", "core", "index.ts"), "export const ok = true;\n");
    await writeJson(path.join(root, "packages", "core", "node_modules", "typescript", "package.json"), {
      name: "typescript",
      version: "5.8.3"
    });

    const { plan } = await createPlan(root);

    expect(plan.actions.every((item) => item.ecosystem === "typescript")).toBe(true);
    expect(plan.actions.some((item) => item.type === "create-lockfile")).toBe(false);
    expect(plan.actions.some((item) => item.type === "workspace-bootstrap")).toBe(false);
    expect(plan.summary.readiness).toBe("unknown");
  });

  it("classifies optional script validation as low-risk informational recommendation requiring approval", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      name: "healthy-app",
      packageManager: "pnpm@10",
      scripts: { build: "echo build", test: "echo test", typecheck: "echo tsc" }
    });
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages:\n");
    await writeFile(path.join(root, "index.ts"), "export const ok = true;\n");

    const { plan } = await createPlan(root);
    const validations = plan.actions.filter((item) => item.type.startsWith("validate-"));

    expect(validations).toHaveLength(3);
    for (const action of validations) {
      expect(action.risk).toBe("low");
      expect(action.diagnostic.status).toBe("informational");
      expect(action.approval).toBe("required");
      expect(action.optional).toBe(true);
    }
    expect(plan.summary.confirmedProblems).toBe(0);
    expect(plan.summary.probableProblems).toBe(0);
    expect(plan.summary.readiness).toBe("unknown");
  });

  it("reuses workspace-root runtime and package-manager probes for matching monorepo members", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      name: "monorepo",
      packageManager: "pnpm@10",
      engines: { node: ">=22" }
    });
    await writeFile(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages:\n");
    await writeFile(path.join(root, "index.ts"), "export {};\n");
    await writeJson(path.join(root, "packages", "core", "package.json"), {
      name: "@nexwork/core",
      dependencies: { "workspace-only-missing": "1.0.0" },
      scripts: { build: "tsc" }
    });
    await writeFile(path.join(root, "packages", "core", "index.ts"), "export {};\n");
    await writeJson(path.join(root, "packages", "app", "package.json"), {
      name: "@nexwork/app",
      scripts: { build: "tsc" }
    });
    await writeFile(path.join(root, "packages", "app", "index.ts"), "export {};\n");

    const { plan } = await createPlan(root);
    const runtimeActions = plan.actions.filter((item) => item.type === "verify-runtime");
    const pmActions = plan.actions.filter((item) => item.type === "verify-package-manager");
    const memberBuild = plan.actions.find(
      (item) => item.type === "validate-build" && item.targetProject === path.join(root, "packages", "core")
    );
    const memberInstall = plan.actions.find(
      (item) => item.type === "install-dependencies" && item.targetProject === path.join(root, "packages", "core")
    );

    expect(runtimeActions).toHaveLength(1);
    expect(runtimeActions[0]?.targetProject).toBe(root);
    expect(pmActions).toHaveLength(1);
    expect(pmActions[0]?.targetProject).toBe(root);
    expect(memberBuild?.prerequisites).toContain(pmActions[0]?.id);
    expect(memberInstall?.operation.kind).toBe("dependency-install");
    if (memberInstall?.operation.kind === "dependency-install") {
      expect(memberInstall.operation.cwd).toBe(root);
    }
    expect(plan.graphValidation.valid).toBe(true);
  });
});
