import { createHash } from "node:crypto";
import path from "node:path";
import type {
  DependencyAnalysisReport,
  DependencyProjectReport,
  DependencyRecord,
  PackageManager
} from "../dependencies/types.js";
import type {
  DetectedProject,
  ProjectManifest,
  ScanReport,
  ScanWarning
} from "../scanner/types.js";
import { buildPlanGraph } from "./graph.js";
import type {
  EnvironmentInventoryReport,
  EnvironmentPlatform
} from "../environment-library/types.js";
import { findCatalogEntry } from "../environment-library/catalog.js";
import { resolveEnvironmentPlatform } from "../environment-library/environmentLibrary.js";
import { computeActionInventoryFingerprint, resolveRepairDependencies } from "../repair/resolver.js";
import { assertRepairStateTransition } from "../repair/stateMachine.js";
import type {
  ExtractedEnvironmentRequirement,
  RepairActionState,
  RepairPlanMetadata
} from "../repair/types.js";
import type {
  BlockedPlanAction,
  SetupEcosystem,
  SetupPlan,
  SetupPlanAction,
  SetupPlanGraph,
  SetupPlanInput,
  SetupPlanSummary,
  SetupPlanWarning,
  SetupPlannerOptions,
  SetupRisk
} from "./types.js";

interface ActionSeed {
  id: string;
  type: SetupPlanAction["type"];
  title: string;
  explanation: string;
  targetWorkspace: string;
  targetProject: string;
  ecosystem: SetupEcosystem;
  risk: SetupRisk;
  approval: SetupPlanAction["approval"];
  prerequisites: string[];
  expectedOutcome: string;
  operation: SetupPlanAction["operation"];
  affectedFiles: string[];
  reversibility: SetupPlanAction["reversibility"];
  rollbackStrategy: string;
  diagnostic: SetupPlanAction["diagnostic"];
  excludable: boolean;
  optional: boolean;
}

export class SetupPlanner {
  private readonly plans = new Map<string, SetupPlan>();

  constructor(private readonly options: SetupPlannerOptions = {}) {}

  generatePlan(scanReport: ScanReport, dependencyAnalysis: DependencyAnalysisReport): SetupPlan {
    const plan = createSetupPlan({ scanReport, dependencyAnalysis }, this.options);
    for (const existing of this.plans.values()) {
      if (existing.stateFingerprint !== plan.stateFingerprint) {
        existing.stale = true;
      }
    }
    this.plans.set(plan.id, plan);
    return plan;
  }

  retrievePlan(planId: string): SetupPlan | undefined {
    return this.plans.get(planId);
  }

  getPlanIds(): string[] {
    return [...this.plans.keys()];
  }

  retrieveAction(planId: string, actionId: string): SetupPlanAction | undefined {
    return this.plans.get(planId)?.actions.find((action) => action.id === actionId);
  }

  recalculatePlan(
    _planId: string,
    scanReport: ScanReport,
    dependencyAnalysis: DependencyAnalysisReport
  ): SetupPlan {
    return this.generatePlan(scanReport, dependencyAnalysis);
  }

  detectStale(
    plan: SetupPlan,
    scanReport: ScanReport,
    dependencyAnalysis: DependencyAnalysisReport
  ): boolean {
    return plan.stateFingerprint !== createPlanStateFingerprint(scanReport, dependencyAnalysis);
  }

  markPlanStale(
    planId: string,
    scanReport: ScanReport,
    dependencyAnalysis: DependencyAnalysisReport
  ): SetupPlan | undefined {
    const plan = this.plans.get(planId);
    if (plan) {
      plan.stale = this.detectStale(plan, scanReport, dependencyAnalysis);
    }
    return plan;
  }

  explainAction(planId: string, actionId: string): string | undefined {
    const action = this.retrieveAction(planId, actionId);
    if (!action) {
      return undefined;
    }
    return `${action.explanation} Evidence: ${action.diagnostic.evidence.join(" ")}`;
  }

  getDependencyOrdering(planId: string): string[] {
    return [...(this.plans.get(planId)?.executionOrder ?? [])];
  }

  summarize(planId: string): SetupPlanSummary | undefined {
    return this.plans.get(planId)?.summary;
  }

  excludeAction(planId: string, actionId: string): SetupPlan | undefined {
    const plan = this.plans.get(planId);
    const action = plan?.actions.find((candidate) => candidate.id === actionId);
    if (!plan || !action) {
      return undefined;
    }
    if (!action.excludable || !action.optional) {
      throw new Error("Only optional recommendations can be excluded.");
    }
    action.excluded = true;
    recomputePlan(plan);
    return plan;
  }

  includeAction(planId: string, actionId: string): SetupPlan | undefined {
    const plan = this.plans.get(planId);
    const action = plan?.actions.find((candidate) => candidate.id === actionId);
    if (!plan || !action) {
      return undefined;
    }
    action.excluded = false;
    recomputePlan(plan);
    return plan;
  }

  setOptionalActionsExcluded(planId: string, excluded: boolean): SetupPlan | undefined {
    const plan = this.plans.get(planId);
    if (!plan) {
      return undefined;
    }
    let changed = false;
    for (const action of plan.actions) {
      if (action.optional && action.excludable && action.excluded !== excluded) {
        action.excluded = excluded;
        changed = true;
      }
    }
    if (changed) {
      recomputePlan(plan);
    }
    return plan;
  }

  getPlanState(planId: string): string | undefined {
    return this.plans.get(planId)?.stateFingerprint;
  }

  generateUnifiedPlan(input: SetupPlanInput): SetupPlan {
    const plan = createSetupPlan(input, this.options);
    for (const existing of this.plans.values()) {
      if (existing.stateFingerprint !== plan.stateFingerprint) {
        existing.stale = true;
      }
    }
    this.plans.set(plan.id, plan);
    return plan;
  }

  /**
   * Produce an isolated execution view containing selected actions and their
   * complete prerequisite closure. The stored user-facing plan is not mutated.
   */
  createExecutionSubset(planId: string, rootActionIds: readonly string[]): SetupPlan | undefined {
    const source = this.plans.get(planId);
    if (!source) return undefined;
    if (rootActionIds.length === 0) {
      throw new Error("At least one root action is required for an execution subset.");
    }

    const actionById = new Map(source.actions.map((action) => [action.id, action]));
    const included = new Set<string>();
    const visit = (actionId: string): void => {
      if (included.has(actionId)) return;
      const action = actionById.get(actionId);
      if (!action) {
        throw new Error(`Execution subset references unknown action ${actionId}.`);
      }
      included.add(actionId);
      for (const prerequisite of action.prerequisites) visit(prerequisite);
    };
    for (const actionId of rootActionIds) visit(actionId);

    const actions = source.actions
      .filter((action) => included.has(action.id))
      .map((action) => ({
        ...action,
        prerequisites: [...action.prerequisites],
        affectedFiles: [...action.affectedFiles],
        blockedBy: [...action.blockedBy],
        diagnostic: { ...action.diagnostic, evidence: [...action.diagnostic.evidence] }
      }));
    const subset: SetupPlan = {
      ...source,
      actions,
      ...(source.repair
        ? {
            repair: {
              ...source.repair,
              actionStates: Object.fromEntries(
                Object.entries(source.repair.actionStates)
                  .filter(([actionId]) => included.has(actionId))
              )
            }
          }
        : {})
    };
    recomputePlan(subset);
    return subset;
  }

  transitionActionState(
    planId: string,
    actionId: string,
    nextState: RepairActionState
  ): SetupPlan | undefined {
    const plan = this.plans.get(planId);
    if (!plan?.repair) {
      return undefined;
    }
    const current = plan.repair.actionStates[actionId] ?? "discovered";
    plan.repair.actionStates[actionId] = assertRepairStateTransition(current, nextState, actionId);
    return plan;
  }
}

export function createSetupPlan(
  input: SetupPlanInput,
  options: SetupPlannerOptions = {}
): SetupPlan {
  const actions = generateActions(input.scanReport, input.dependencyAnalysis);
  let repair: RepairPlanMetadata | undefined;

  if (input.environmentInventory || input.requirements) {
    const platform: EnvironmentPlatform = input.platform ?? resolveEnvironmentPlatform();
    const architecture = input.architecture ?? process.arch;
    const resolution = resolveRepairDependencies({
      requirements: input.requirements ?? [],
      platform,
      architecture,
      ...(input.environmentInventory ? { inventory: input.environmentInventory } : {})
    });
    const provisionActionIds = new Map<string, string>();
    for (const req of resolution.requirements) {
      if (req.status === "missing" && (req.resolvedProvider || req.resolvedManagedRuntime)) {
        const actionId = createStableActionId(
          input.scanReport.workspaceRoot,
          input.scanReport.workspaceRoot,
          "provision-environment",
          JSON.stringify(req.resolvedManagedRuntime
            ? [req.entryId, req.resolvedManagedRuntime.manager, req.resolvedManagedRuntime.tool, req.resolvedManagedRuntime.version]
            : [req.entryId, req.resolvedProvider!.catalogEntryId, platform, req.resolvedProvider!.manager,
                req.resolvedProvider!.packageId, req.resolvedProvider!.additionalPackageIds ?? [], req.resolvedProvider!.version ?? null])
        );
        provisionActionIds.set(req.entryId, actionId);
      }
    }
    const actionStates: Record<string, RepairActionState> = {};
    const actionInventoryFingerprints: Record<string, string> = {
      ...resolution.actionInventoryFingerprints
    };
    for (const req of resolution.requirements) {
      const actionId = provisionActionIds.get(req.entryId);
      if (req.status === "missing" && req.resolvedManagedRuntime && actionId) {
        const managed = req.resolvedManagedRuntime;
        actionInventoryFingerprints[actionId] = computeActionInventoryFingerprint(
          req.entryId, managed.manager, input.environmentInventory, platform, architecture,
          resolution.pathFingerprint, req.alternatives
        );
        const prerequisites = req.dependsOn.map((depId) => provisionActionIds.get(depId))
          .filter((id): id is string => Boolean(id));
        const runtimeName = managed.tool === "rust" ? "Rust"
          : managed.tool === "node" ? "Node.js" : "Python";
        const runtimeImpact = managed.manager === "mise"
          ? "The exact runtime is installed into mise's managed data directory with configuration loading disabled; no project config, default version, shell activation or PATH is changed."
          : managed.entryId === "runtime.rust"
            ? "The global default Rust toolchain and PATH will not be changed."
            : managed.entryId === "runtime.node"
              ? "The active Node.js version, Corepack state and PATH will not be changed."
              : "No global Python alias or PATH entry will be created; verification runs through uv without syncing project dependencies.";
        const operation: SetupPlanAction["operation"] = managed.entryId === "runtime.node"
          ? {
              kind: "managed-runtime-install",
              entryId: "runtime.node",
              manager: managed.manager,
              tool: "node",
              version: managed.version,
              cwd: input.scanReport.workspaceRoot
            }
          : managed.entryId === "runtime.python"
            ? {
                kind: "managed-runtime-install",
                entryId: "runtime.python",
                manager: managed.manager,
                tool: "python",
                version: managed.version,
                cwd: input.scanReport.workspaceRoot
              }
            : {
                kind: "managed-runtime-install",
                entryId: "runtime.rust",
                manager: managed.manager,
                tool: "rust",
                version: managed.version,
                cwd: input.scanReport.workspaceRoot
              };
        if (!actions.some((candidate) => candidate.id === actionId)) {
          actions.push(createAction({
            id: actionId, type: "provision-environment",
            title: `Install ${runtimeName} ${managed.version} with ${managed.manager}`,
            explanation: req.reason,
            targetWorkspace: input.scanReport.workspaceRoot,
            targetProject: input.scanReport.workspaceRoot,
            ecosystem: managed.tool === "rust" ? "rust" : managed.tool === "node" ? "javascript" : "python",
            risk: "high", approval: "explicit", prerequisites,
            expectedOutcome: `${runtimeName} ${managed.version} will be installed and independently verified. ${runtimeImpact}`,
            operation, affectedFiles: [], reversibility: "partially-reversible",
            rollbackStrategy: managed.manager === "mise"
              ? `No automatic rollback. Remove this exact managed runtime with mise uninstall ${managed.tool}@${managed.version}.`
              : managed.entryId === "runtime.rust"
                ? `No automatic rollback. Remove this exact toolchain with rustup toolchain uninstall ${managed.version}.`
                : managed.entryId === "runtime.node"
                  ? `No automatic rollback. Remove this exact runtime with fnm uninstall ${managed.version}.`
                  : `No automatic rollback. Remove this exact Python installation with uv python uninstall ${managed.version}.`,
            diagnostic: { status: "confirmed", evidence: req.provenance.map((item) => item.detail), source: "scan" },
            excludable: true, optional: req.optional
          }));
        }
        actionStates[actionId] = "planned";
      } else if (req.status === "missing" && req.resolvedProvider && actionId) {
        const reqFp = resolution.actionInventoryFingerprints[req.id];
        if (reqFp) {
          actionInventoryFingerprints[actionId] = reqFp;
        }
        const prov = req.resolvedProvider;
        const entry = findCatalogEntry(prov.catalogEntryId);
        const prerequisites = req.dependsOn
          .map((depId) => provisionActionIds.get(depId))
          .filter((id): id is string => Boolean(id));
        const operation: SetupPlanAction["operation"] = {
          kind: "environment-provision",
          entryId: req.entryId,
          catalogEntryId: prov.catalogEntryId,
          displayName: prov.catalogDisplayName,
          platform: prov.platform,
          manager: prov.manager,
          packageId: prov.packageId,
          ...(prov.additionalPackageIds?.length
            ? { additionalPackageIds: [...prov.additionalPackageIds] }
            : {}),
          requiresElevation: prov.requiresElevation,
          probeIds: [...(entry?.probeIds ?? [])],
          cwd: input.scanReport.workspaceRoot,
          ...(prov.version ? { version: prov.version } : {})
        };
        if (!actions.some((candidate) => candidate.id === actionId)) {
          actions.push(createAction({
            id: actionId,
            type: "provision-environment",
            title: `Install ${prov.catalogDisplayName} to fulfil ${req.displayName} via ${prov.manager}`,
            explanation: req.reason,
            targetWorkspace: input.scanReport.workspaceRoot,
            targetProject: input.scanReport.workspaceRoot,
            ecosystem: "workspace",
            risk: prov.risk,
            approval: "explicit",
            prerequisites,
            expectedOutcome: `${prov.catalogDisplayName} (${[prov.packageId, ...(prov.additionalPackageIds ?? [])].join(", ")}) will be installed in ${prov.scope} scope to fulfil ${req.displayName}, then verified with read-only probes.`,
            operation,
            affectedFiles: [],
            reversibility: "irreversible",
            rollbackStrategy: "Unavailable: system/user package installations must be removed manually via the package manager.",
            diagnostic: {
              status: "confirmed",
              evidence: req.provenance.map((item) => item.detail),
              source: "scan"
            },
            excludable: true,
            optional: req.optional
          }));
        }
        actionStates[actionId] = "planned";
      } else if (req.status === "satisfied") {
        actionStates[req.id] = "already_satisfied";
      } else if (req.status === "manual") {
        actionStates[req.id] = "requires_manual_action";
      } else if (req.status === "blocked-by-policy" || req.status === "conflict" || req.status === "unresolved" || req.status === "incompatible" || req.status === "unsupported") {
        actionStates[req.id] = "blocked";
      } else {
        actionStates[req.id] = "discovered";
      }
    }
    for (const action of actions) {
      if (!(action.id in actionStates)) {
        actionStates[action.id] = action.type === "provision-environment" ? "awaiting_approval" : "planned";
      }
    }
    repair = {
      version: 2,
      platform,
      architecture,
      inventoryFingerprint: resolution.inventoryFingerprint,
      pathFingerprint: resolution.pathFingerprint,
      actionInventoryFingerprints,
      requirements: resolution.requirements,
      dependencyGraph: resolution.dependencyGraph,
      actionStates,
      conflicts: resolution.conflicts,
      manualEntryIds: resolution.manualEntryIds,
      unsupportedEntryIds: resolution.unsupportedEntryIds,
      summary: {
        totalRequirements: resolution.requirements.length,
        satisfied: resolution.requirements.filter((r) => r.status === "satisfied").length,
        missing: resolution.requirements.filter((r) => r.status === "missing").length,
        incompatible: resolution.requirements.filter((r) => r.status === "incompatible").length,
        blockedByPolicy: resolution.requirements.filter((r) => r.status === "blocked-by-policy").length,
        manual: resolution.requirements.filter((r) => r.status === "manual").length,
        unsupported: resolution.requirements.filter((r) => r.status === "unsupported").length,
        conflicts: resolution.conflicts.length,
        unknown: resolution.requirements.filter((r) => r.status === "unknown").length
      }
    };
  }

  actions.sort((a, b) => a.id.localeCompare(b.id));
  const graph = buildPlanGraph(actions);
  applyGraphState(actions, graph);
  const summary = summarizeActions(actions, graph);
  const warnings = createPlanWarnings(graph);
  const stateFingerprint = createPlanStateFingerprint(
    input.scanReport,
    input.dependencyAnalysis,
    repair?.inventoryFingerprint
  );
  return {
    id: createPlanId(input.scanReport.workspaceRoot, stateFingerprint),
    workspaceRoot: input.scanReport.workspaceRoot,
    workspaceRoots: input.scanReport.workspaceRoots,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    stateFingerprint,
    sourceScanFingerprint: input.scanReport.workspaceStateFingerprint,
    sourceDependencyFingerprint: input.dependencyAnalysis.stateFingerprint,
    stale: false,
    actions,
    executionOrder: graph.executionOrder,
    parallelGroups: graph.parallelGroups,
    blockedActions: graph.blockedActions,
    graphValidation: graph.validation,
    summary,
    warnings,
    ...(repair ? { repair } : {})
  };
}

export function createPlanStateFingerprint(
  scanReport: ScanReport,
  dependencyAnalysis: DependencyAnalysisReport,
  inventoryFingerprint?: string
): string {
  return hashState({
    scan: scanReport.workspaceStateFingerprint,
    dependencies: dependencyAnalysis.stateFingerprint,
    ...(inventoryFingerprint ? { inventory: inventoryFingerprint } : {})
  });
}

export function createStableActionId(
  workspaceRoot: string,
  projectRoot: string,
  type: SetupPlanAction["type"],
  subject: string
): string {
  return `action-${hashState({ workspaceRoot, projectRoot, type, subject }).slice(0, 20)}`;
}

export function createPlanId(workspaceRoot: string, stateFingerprint: string): string {
  return `plan-${hashState({ workspaceRoot, stateFingerprint }).slice(0, 20)}`;
}

function generateActions(
  scanReport: ScanReport,
  dependencyAnalysis: DependencyAnalysisReport
): SetupPlanAction[] {
  const actions: SetupPlanAction[] = [];
  const add = (action: SetupPlanAction): void => {
    if (!actions.some((candidate) => candidate.id === action.id)) {
      actions.push(action);
    }
  };

  const runtimeIdsByProject = new Map<string, Map<"node" | "python", string>>();
  const pmIdsByProject = new Map<string, { manager: PackageManager; id: string }>();
  const orderedProjects = [...scanReport.projects].sort((a, b) => {
    const aIsRoot = a.root === scanReport.workspaceRoot ? 0 : 1;
    const bIsRoot = b.root === scanReport.workspaceRoot ? 0 : 1;
    if (aIsRoot !== bIsRoot) {
      return aIsRoot - bIsRoot;
    }
    return a.root.localeCompare(b.root);
  });

  for (const project of orderedProjects) {
    const dependencyProject = dependencyAnalysis.projects.find((candidate) =>
      candidate.root === project.root
    );
    const ecosystem = ecosystemForProject(project);
    const wsRoot = dependencyProject?.workspaceRoot;
    const wsRuntimeIds = wsRoot ? runtimeIdsByProject.get(wsRoot) : undefined;
    const runtimeKinds: Array<"node" | "python"> = [];
    if (project.languages.some((language) => language === "javascript" || language === "typescript") ||
        project.manifests.some((manifest) => manifest.kind === "package-json")) {
      runtimeKinds.push("node");
    }
    if (project.languages.includes("python") ||
        project.manifests.some((manifest) =>
          manifest.kind === "pyproject" ||
          manifest.kind === "requirements" ||
          manifest.kind === "pipfile" ||
          manifest.kind === "python-version"
        )) {
      runtimeKinds.push("python");
    }
    const runtimeIds = new Map<"node" | "python", string>();
    for (const runtimeKind of runtimeKinds) {
      const inheritedRuntimeId =
        runtimeKind === "node" && !dependencyProject?.runtimeRequirement
          ? wsRuntimeIds?.get(runtimeKind)
          : undefined;
      if (inheritedRuntimeId) {
        runtimeIds.set(runtimeKind, inheritedRuntimeId);
        continue;
      }
      const runtimeId = createStableActionId(
        scanReport.workspaceRoot,
        project.root,
        "verify-runtime",
        runtimeKind
      );
      runtimeIds.set(runtimeKind, runtimeId);
      add(createRuntimeAction(
        scanReport.workspaceRoot,
        project,
        dependencyProject,
        ecosystem,
        runtimeKind,
        runtimeId
      ));
    }
    runtimeIdsByProject.set(project.root, runtimeIds);

    const packageManager = dependencyProject?.packageManager ?? "unknown";
    const wsPm = wsRoot ? pmIdsByProject.get(wsRoot) : undefined;
    const inheritedPmId =
      wsPm &&
      wsPm.manager === packageManager &&
      (packageManager === "npm" || packageManager === "pnpm" ||
       packageManager === "yarn" || packageManager === "bun")
        ? wsPm.id
        : undefined;
    const packageManagerId = inheritedPmId ?? createStableActionId(
      scanReport.workspaceRoot,
      project.root,
      "verify-package-manager",
      packageManager
    );
    const packageManagerAction = inheritedPmId
      ? undefined
      : createPackageManagerAction(
          scanReport.workspaceRoot,
          project,
          dependencyProject,
          ecosystem,
          packageManagerId,
          [...runtimeIds.values()]
        );
    if (packageManagerAction) {
      add(packageManagerAction);
      pmIdsByProject.set(project.root, { manager: packageManager, id: packageManagerId });
    }
    const effectivePmId = packageManagerAction || inheritedPmId ? packageManagerId : undefined;

    const missingDependencies = dependencyProject?.dependencies.filter(
      (dependency) => dependency.status === "missing"
    ) ?? [];
    if (missingDependencies.length > 0 && isInstallablePackageManager(packageManager)) {
      const installId = createStableActionId(
        scanReport.workspaceRoot,
        project.root,
        "install-dependencies",
        packageManager
      );
      add(createInstallDependenciesAction(
        scanReport.workspaceRoot,
        project,
        ecosystem,
        installId,
        packageManager,
        missingDependencies,
        [...runtimeIds.values()],
        effectivePmId,
        dependencyProject?.workspaceRoot ?? project.root
      ));
    }

    const lockAction = createLockfileAction(
      scanReport.workspaceRoot,
      project,
      dependencyProject,
      ecosystem,
      packageManager,
      effectivePmId
    );
    if (lockAction) {
      add(lockAction);
    }

    addDependencyProblemActions(
      actions,
      scanReport.workspaceRoot,
      project,
      dependencyProject,
      ecosystem,
      effectivePmId
    );

    const pythonVenvId = addPythonActions(
      actions,
      scanReport.workspaceRoot,
      project,
      dependencyProject,
      ecosystem,
      runtimeIds.get("python")
    );
    if (pythonVenvId) {
      const installAction = actions.find((action) =>
        action.type === "install-dependencies" &&
        action.targetProject === project.root
      );
      if (installAction && !installAction.prerequisites.includes(pythonVenvId)) {
        installAction.prerequisites.push(pythonVenvId);
      }
    }

    addNativeActions(
      actions,
      scanReport.workspaceRoot,
      project,
      ecosystem
    );

    addWorkspaceAction(
      actions,
      scanReport.workspaceRoot,
      project,
      dependencyProject,
      dependencyAnalysis.projects,
      ecosystem,
      [...runtimeIds.values()],
      effectivePmId
    );

    addScriptActions(
      actions,
      scanReport.workspaceRoot,
      project,
      dependencyProject,
      ecosystem,
      packageManager,
      effectivePmId,
      missingDependencies.length > 0
    );

    addMalformedConfigAction(
      actions,
      scanReport.workspaceRoot,
      project,
      dependencyProject,
      ecosystem,
      scanReport.warnings
    );
  }

  addEnvironmentTemplateAction(actions, scanReport);
  return actions.sort((a, b) => a.id.localeCompare(b.id));
}

function addEnvironmentTemplateAction(
  actions: SetupPlanAction[],
  scanReport: ScanReport
): void {
  const references = scanReport.metadata?.environmentVariableReferences ?? [];
  if (references.length === 0 ||
      scanReport.truncated ||
      scanReport.warnings.some((warning) =>
        warning.message.toLowerCase().includes("environment-variable reference inspection")
      )) return;

  const variableNames = [...new Map(
    references
      .filter((reference) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(reference.name))
      .map((reference) => [reference.name.toLowerCase(), reference.name] as const)
  ).values()].sort((left, right) => left.localeCompare(right));
  const existingTemplateNames = new Set(
    (scanReport.metadata?.environmentVariableNames ?? []).map((name) => name.toLowerCase())
  );
  const missingNames = variableNames.filter((name) => !existingTemplateNames.has(name.toLowerCase()));
  if (missingNames.length === 0) return;

  const targetPath = path.join(scanReport.workspaceRoot, ".env.example");
  const normalizedTarget = path.resolve(targetPath).toLowerCase();
  const templatePaths = scanReport.metadata?.environmentTemplatePaths ?? [];
  if (templatePaths.some((templatePath) =>
    path.resolve(templatePath).toLowerCase() === normalizedTarget
  )) {
    return;
  }

  // Keep generated files limited to blank assignments; the executor independently
  // validates this exact shape before allowing the write.
  const content = `${variableNames.map((name) => `${name}=`).join("\n")}\n`;
  const missingSummary = missingNames.length === 1
    ? "1 referenced variable is not present in scanned safe environment templates."
    : `${missingNames.length} referenced variables are not present in scanned safe environment templates.`;

  actions.push(createAction({
    id: createStableActionId(
      scanReport.workspaceRoot,
      scanReport.workspaceRoot,
      "create-environment-template",
      variableNames.join("|")
    ),
    type: "create-environment-template",
    title: "Create a missing .env.example template",
    explanation: "Static environment-variable references were found, but the root .env.example template is missing required keys. Nexwork can create a reviewable template containing variable names only; it never copies values or writes a real .env file.",
    targetWorkspace: scanReport.workspaceRoot,
    targetProject: scanReport.workspaceRoot,
    ecosystem: "workspace",
    risk: "medium",
    approval: "required",
    prerequisites: [],
    expectedOutcome: "A root .env.example template will be created with blank values for the statically referenced variables.",
    operation: {
      kind: "file-change",
      operation: "create",
      path: targetPath,
      content,
      preview: content
    },
    affectedFiles: [targetPath],
    reversibility: "partially-reversible",
    rollbackStrategy: "Remove the generated .env.example only if it has not since been edited.",
    diagnostic: {
      status: "probable",
      evidence: [
        `Found ${variableNames.length} unique static environment-variable references.`,
        missingSummary,
        "No root .env.example template was detected."
      ],
      source: "scan"
    },
    excludable: true,
    optional: true
  }));
}

function createRuntimeAction(
  workspaceRoot: string,
  project: DetectedProject,
  dependencyProject: DependencyProjectReport | undefined,
  ecosystem: SetupEcosystem,
  runtimeKind: "node" | "python",
  actionId: string
): SetupPlanAction {
  const isNode = runtimeKind === "node";
  const executable = isNode ? "node" : "python";
  const evidence = [
    isNode
      ? "JavaScript or TypeScript project files were detected."
      : "Python project files were detected."
  ];
  if (dependencyProject?.runtimeRequirement) {
    evidence.push(`Project runtime requirement: ${dependencyProject.runtimeRequirement}.`);
  }
  return createAction({
    id: actionId,
    type: "verify-runtime",
    title: `Verify ${isNode ? "Node.js" : "Python"} runtime`,
    explanation: `A read-only runtime check is required before dependency setup can be recommended.`,
    targetWorkspace: workspaceRoot,
    targetProject: project.root,
    ecosystem,
    risk: "informational",
    approval: "automatic",
    prerequisites: [],
    expectedOutcome: `${isNode ? "Node.js" : "Python"} availability and version will be known.`,
    operation: {
      kind: "read-only-check",
      executable,
      args: ["--version"],
      cwd: project.root
    },
    affectedFiles: [],
    reversibility: "fully-reversible",
    rollbackStrategy: "No project or system changes are made.",
    diagnostic: {
      status: "unknown",
      evidence,
      source: "scan"
    },
    excludable: true,
    optional: true
  });
}

function createPackageManagerAction(
  workspaceRoot: string,
  project: DetectedProject,
  dependencyProject: DependencyProjectReport | undefined,
  ecosystem: SetupEcosystem,
  actionId: string,
  runtimeIds: readonly string[]
): SetupPlanAction | undefined {
  const manager = dependencyProject?.packageManager;
  const command = packageManagerCommand(manager);
  if (!command || !dependencyProject) {
    return undefined;
  }
  return createAction({
    id: actionId,
    type: "verify-package-manager",
    title: `Verify ${manager} package manager`,
    explanation: `The detected package manager must be available before dependency setup is attempted.`,
    targetWorkspace: workspaceRoot,
    targetProject: project.root,
    ecosystem,
    risk: "informational",
    approval: "automatic",
    prerequisites: [...runtimeIds],
    expectedOutcome: `${manager} availability and version will be known.`,
    operation: {
      kind: "read-only-check",
      executable: command.executable,
      args: command.args,
      cwd: project.root
    },
    affectedFiles: [],
    reversibility: "fully-reversible",
    rollbackStrategy: "No project or system changes are made.",
    diagnostic: {
      status: "unknown",
      evidence: [
        `Package manager detected as ${manager} from ${dependencyProject.packageManagerSource}.`
      ],
      source: "dependency"
    },
    excludable: true,
    optional: true
  });
}

function createInstallDependenciesAction(
  workspaceRoot: string,
  project: DetectedProject,
  ecosystem: SetupEcosystem,
  actionId: string,
  packageManager: PackageManager,
  missingDependencies: readonly DependencyRecord[],
  runtimeIds: readonly string[],
  packageManagerId: string | undefined,
  installRoot: string
): SetupPlanAction {
  const prerequisites = [...runtimeIds, packageManagerId].filter((id): id is string => Boolean(id));
  const affectedFiles = [...new Set(missingDependencies.flatMap((dependency) =>
    dependency.sourceManifests
  ))];
  return createAction({
    id: actionId,
    type: "install-dependencies",
    title: `Install missing ${packageManager} dependencies`,
    explanation: "Declared dependencies are missing from the local project environment.",
    targetWorkspace: workspaceRoot,
    targetProject: project.root,
    ecosystem,
    risk: "high",
    approval: "required",
    prerequisites,
    expectedOutcome: "Missing dependencies will be available in the project environment.",
    operation: {
      kind: "dependency-install",
      packageManager,
      args: ["install"],
      cwd: installRoot
    },
    affectedFiles,
    reversibility: "unknown",
    rollbackStrategy: "Unavailable: package installation may affect node_modules, lockfiles, caches, and external state.",
    diagnostic: {
      status: "confirmed",
      evidence: missingDependencies.map((dependency) => `Dependency ${dependency.name} is missing.`),
      source: "dependency"
    },
    excludable: false,
    optional: false
  });
}

function createLockfileAction(
  workspaceRoot: string,
  project: DetectedProject,
  dependencyProject: DependencyProjectReport | undefined,
  ecosystem: SetupEcosystem,
  packageManager: PackageManager,
  packageManagerId: string | undefined
): SetupPlanAction | undefined {
  const lockfileName = lockfileNameFor(packageManager);
  if (!lockfileName || !dependencyProject) {
    return undefined;
  }
  if (dependencyProject.workspaceRoot &&
      (packageManager === "npm" || packageManager === "pnpm" ||
       packageManager === "yarn" || packageManager === "bun")) {
    return undefined;
  }
  const hasLockfile = project.manifests.some((manifest) =>
    lockfileKindFor(packageManager) === manifest.kind
  );
  if (hasLockfile) {
    return undefined;
  }
  const lockfilePath = path.join(project.root, lockfileName);
  return createAction({
    id: createStableActionId(workspaceRoot, project.root, "create-lockfile", packageManager),
    type: "create-lockfile",
    title: `Create ${lockfileName}`,
    explanation: `No ${packageManager} lockfile was detected for this project.`,
    targetWorkspace: workspaceRoot,
    targetProject: project.root,
    ecosystem,
    risk: "medium",
    approval: "required",
    prerequisites: packageManagerId ? [packageManagerId] : [],
    expectedOutcome: `A ${packageManager} lockfile will be prepared for review.`,
    operation: {
      kind: "file-change",
      operation: "create",
      path: lockfilePath
    },
    affectedFiles: [lockfilePath],
    reversibility: "unknown",
    rollbackStrategy: "Unavailable: snapshot the project before creating the lockfile.",
    diagnostic: {
      status: "probable",
      evidence: [`No ${lockfileName} manifest was detected.`],
      source: "scan"
    },
    excludable: true,
    optional: true
  });
}

function addDependencyProblemActions(
  actions: SetupPlanAction[],
  workspaceRoot: string,
  project: DetectedProject,
  dependencyProject: DependencyProjectReport | undefined,
  ecosystem: SetupEcosystem,
  packageManagerId: string | undefined
): void {
  if (!dependencyProject) {
    return;
  }
  const mismatches = dependencyProject.dependencies.filter((dependency) =>
    dependency.status === "mismatch"
  );
  if (mismatches.length > 0) {
    actions.push(createAction({
      id: createStableActionId(workspaceRoot, project.root, "resolve-version-mismatch", "dependencies"),
      type: "resolve-version-mismatch",
      title: "Review dependency version mismatches",
      explanation: "One or more installed or lockfile versions do not satisfy the declared range.",
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "critical",
      approval: "required",
      prerequisites: packageManagerId ? [packageManagerId] : [],
      expectedOutcome: "Version mismatch evidence will be reviewed before changes.",
      operation: {
        kind: "manual-review",
        instructions: "Review the listed dependency ranges, lockfile versions, and installed versions."
      },
      affectedFiles: sourceManifests(mismatches),
      reversibility: "unknown",
      rollbackStrategy: "Unavailable: no file changes are proposed by this review action.",
      diagnostic: {
        status: "confirmed",
        evidence: mismatches.map((dependency) =>
          `Dependency ${dependency.name} has a version mismatch.`
        ),
        source: "dependency"
      },
      excludable: false,
      optional: false
    }));
  }

  const invalidRanges = dependencyProject.dependencies.filter((dependency) =>
    dependency.invalidRange
  );
  if (invalidRanges.length > 0) {
    actions.push(createAction({
      id: createStableActionId(workspaceRoot, project.root, "repair-invalid-range", "dependencies"),
      type: "repair-invalid-range",
      title: "Review invalid dependency ranges",
      explanation: "A declared dependency range could not be interpreted safely.",
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "high",
      approval: "required",
      prerequisites: packageManagerId ? [packageManagerId] : [],
      expectedOutcome: "Invalid ranges will be reviewed without inventing replacement values.",
      operation: {
        kind: "manual-review",
        instructions: "Review the invalid range in its source manifest."
      },
      affectedFiles: sourceManifests(invalidRanges),
      reversibility: "unknown",
      rollbackStrategy: "Unavailable: no replacement range is proposed.",
      diagnostic: {
        status: "confirmed",
        evidence: invalidRanges.map((dependency) =>
          `Dependency ${dependency.name} has an invalid range: ${dependency.requestedRanges.join(", ")}.`
        ),
        source: "dependency"
      },
      excludable: false,
      optional: false
    }));
  }

  const conflicts = dependencyProject.dependencies.filter((dependency) =>
    dependency.conflict
  );
  if (conflicts.length > 0) {
    actions.push(createAction({
      id: createStableActionId(workspaceRoot, project.root, "resolve-dependency-conflict", "dependencies"),
      type: "resolve-dependency-conflict",
      title: "Resolve dependency declaration conflicts",
      explanation: "The same dependency is declared with different requested ranges.",
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "high",
      approval: "required",
      prerequisites: packageManagerId ? [packageManagerId] : [],
      expectedOutcome: "Conflicting declarations will be reviewed before modification.",
      operation: {
        kind: "manual-review",
        instructions: "Review all declarations for the conflicting dependency."
      },
      affectedFiles: sourceManifests(conflicts),
      reversibility: "unknown",
      rollbackStrategy: "Unavailable: no conflict resolution is proposed.",
      diagnostic: {
        status: "confirmed",
        evidence: conflicts.map((dependency) =>
          `Dependency ${dependency.name} has conflicting ranges: ${dependency.requestedRanges.join(", ")}.`
        ),
        source: "dependency"
      },
      excludable: false,
      optional: false
    }));
  }

  if (dependencyProject.packageManager === "multiple") {
    actions.push(createAction({
      id: createStableActionId(workspaceRoot, project.root, "resolve-package-manager-conflict", "project"),
      type: "resolve-package-manager-conflict",
      title: "Resolve package-manager ambiguity",
      explanation: "Multiple package managers or lockfiles were detected for the project.",
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "high",
      approval: "required",
      prerequisites: [],
      expectedOutcome: "The authoritative package manager will be selected by review.",
      operation: {
        kind: "manual-review",
        instructions: "Review package-manager metadata and lockfiles before choosing one."
      },
      affectedFiles: project.manifests.map((manifest) => manifest.path),
      reversibility: "unknown",
      rollbackStrategy: "Unavailable: no package-manager change is proposed.",
      diagnostic: {
        status: "confirmed",
        evidence: ["Multiple package managers were detected."],
        source: "dependency"
      },
      excludable: false,
      optional: false
    }));
  }

  const incompatible = dependencyProject.dependencies.filter((dependency) =>
    dependency.compatibility.runtime.status === "incompatible" ||
    dependency.compatibility.framework.status === "incompatible"
  );
  if (incompatible.length > 0) {
    actions.push(createAction({
      id: createStableActionId(workspaceRoot, project.root, "resolve-compatibility", "dependencies"),
      type: "resolve-compatibility",
      title: "Review runtime or framework incompatibility",
      explanation: "Local compatibility evidence indicates an incompatible runtime or framework requirement.",
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "high",
      approval: "required",
      prerequisites: packageManagerId ? [packageManagerId] : [],
      expectedOutcome: "Compatibility evidence will be reviewed before changes.",
      operation: {
        kind: "manual-review",
        instructions: "Review the incompatible runtime and framework evidence."
      },
      affectedFiles: sourceManifests(incompatible),
      reversibility: "unknown",
      rollbackStrategy: "Unavailable: no compatibility change is proposed.",
      diagnostic: {
        status: "confirmed",
        evidence: incompatible.flatMap((dependency) => [
          ...dependency.compatibility.runtime.details,
          ...dependency.compatibility.framework.details
        ]),
        source: "dependency"
      },
      excludable: false,
      optional: false
    }));
  }
}

function addPythonActions(
  actions: SetupPlanAction[],
  workspaceRoot: string,
  project: DetectedProject,
  dependencyProject: DependencyProjectReport | undefined,
  ecosystem: SetupEcosystem,
  runtimeId: string | undefined
): string | undefined {
  if (ecosystem !== "python" || !dependencyProject ||
      dependencyProject.pythonEnvironmentStatus !== "missing" ||
      dependencyProject.dependencies.length === 0 ||
      (dependencyProject.packageManager !== "pip" &&
       dependencyProject.packageManager !== "uv" &&
       dependencyProject.packageManager !== "poetry")) {
    return undefined;
  }
  const venvPath = path.join(project.root, ".venv");
  const actionId = createStableActionId(
    workspaceRoot,
    project.root,
    "create-virtual-environment",
    ".venv"
  );
  actions.push(createAction({
    id: actionId,
    type: "create-virtual-environment",
    title: "Create project virtual environment",
    explanation: "Python dependencies are declared but no project-local virtual environment was detected.",
    targetWorkspace: workspaceRoot,
    targetProject: project.root,
    ecosystem,
    risk: "medium",
    approval: "required",
    prerequisites: runtimeId ? [runtimeId] : [],
    expectedOutcome: "A project-local virtual environment will be prepared for review.",
    operation: {
      kind: "python-virtual-environment",
      executable: "python",
      path: venvPath,
      cwd: project.root
    },
    affectedFiles: [venvPath],
    reversibility: "unknown",
    rollbackStrategy: "Unavailable: snapshot and verify .venv before any removal.",
    diagnostic: {
      status: "probable",
      evidence: ["No project-local Python virtual environment was detected."],
      source: "dependency"
    },
    excludable: true,
    optional: true
  }));
  return actionId;
}

function addNativeActions(
  actions: SetupPlanAction[],
  workspaceRoot: string,
  project: DetectedProject,
  ecosystem: SetupEcosystem
): void {
  const isNative = ecosystem === "c" || ecosystem === "cpp" || ecosystem === "mixed";
  if (!isNative) {
    return;
  }
  const hasCMake = project.manifests.some((manifest) => manifest.kind === "cmake");
  const hasConan = project.manifests.some((manifest) => manifest.kind === "conan");
  const hasMake = project.manifests.some((manifest) => manifest.kind === "makefile");
  const hasCMakePresets = project.manifests.some((manifest) => manifest.kind === "cmake-presets");

  if (hasCMake) {
    const cmakeId = createStableActionId(workspaceRoot, project.root, "verify-build-tool", "cmake");
    actions.push(createAction({
      id: cmakeId,
      type: "verify-build-tool",
      title: "Verify CMake availability",
      explanation: "CMake configuration was detected, but tool availability is unknown.",
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "informational",
      approval: "automatic",
      prerequisites: [],
      expectedOutcome: "CMake availability and version will be known.",
      operation: {
        kind: "read-only-check",
        executable: "cmake",
        args: ["--version"],
        cwd: project.root
      },
      affectedFiles: [],
      reversibility: "fully-reversible",
      rollbackStrategy: "No project or system changes are made.",
      diagnostic: {
        status: "unknown",
        evidence: ["CMakeLists.txt was detected."],
        source: "scan"
      },
      excludable: true,
      optional: true
    }));

    const compilerId = createStableActionId(workspaceRoot, project.root, "verify-build-tool", "compiler");
    actions.push(createAction({
      id: compilerId,
      type: "verify-build-tool",
      title: "Check compiler and linker",
      explanation: "A C/C++ project was detected. Nexwork will compile and link a fixed smoke program without reading or executing project source.",
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "informational",
      approval: "automatic",
      prerequisites: [],
      expectedOutcome: "At least one supported C/C++ compiler and linker can build a generated smoke program.",
      operation: {
        kind: "compiler-detection",
        executables: ["gcc", "g++", "clang", "cl"],
        cwd: project.root
      },
      affectedFiles: [],
      reversibility: "fully-reversible",
      rollbackStrategy: "No project or system changes are made.",
      diagnostic: {
        status: "unknown",
        evidence: ["C/C++ source files or CMake configuration were detected."],
        source: "scan"
      },
      excludable: true,
      optional: true
    }));

    const configureId = createStableActionId(
      workspaceRoot,
      project.root,
      "configure-cmake",
      "build"
    );
    const buildDirectory = path.join(project.root, "build");
    actions.push(createAction({
      id: configureId,
      type: "configure-cmake",
      title: "Configure CMake project",
      explanation: "CMakeLists.txt was detected; a project-local build directory can be configured after review.",
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "critical",
      approval: "required",
      prerequisites: [cmakeId, compilerId],
      expectedOutcome: "CMake will configure a project-local build directory.",
      operation: {
        kind: "cmake-configure",
        executable: "cmake",
        args: ["-S", project.root, "-B", buildDirectory],
        cwd: project.root,
        buildDirectory
      },
      affectedFiles: [buildDirectory],
      reversibility: "unknown",
      rollbackStrategy: "Unavailable: CMake may create partial build output.",
      diagnostic: {
        status: "probable",
        evidence: ["CMakeLists.txt was detected."],
        source: "scan"
      },
      excludable: true,
      optional: true
    }));

    actions.push(createAction({
      id: createStableActionId(workspaceRoot, project.root, "validate-build", "cmake"),
      type: "validate-build",
      title: "Validate CMake build",
      explanation: "A build validation command is proposed after CMake and compiler checks.",
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "critical",
      approval: "required",
      prerequisites: [configureId],
      expectedOutcome: "A CMake build will be reviewed and validated after approval.",
      operation: {
        kind: "build-validation",
        executable: "cmake",
        args: ["--build", "build"],
        cwd: project.root
      },
      affectedFiles: [path.join(project.root, "build")],
      reversibility: "unknown",
      rollbackStrategy: "Unavailable: build output may be partially generated.",
      diagnostic: {
        status: "informational",
        evidence: ["CMakeLists.txt was detected."],
        source: "scan"
      },
      excludable: true,
      optional: true
    }));
  }

  if (hasConan) {
    const conanId = createStableActionId(workspaceRoot, project.root, "verify-build-tool", "conan");
    actions.push(createAction({
      id: conanId,
      type: "verify-build-tool",
      title: "Verify Conan availability",
      explanation: "Conan configuration was detected, but tool availability is unknown.",
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "informational",
      approval: "automatic",
      prerequisites: [],
      expectedOutcome: "Conan availability and version will be known.",
      operation: {
        kind: "read-only-check",
        executable: "conan",
        args: ["--version"],
        cwd: project.root
      },
      affectedFiles: [],
      reversibility: "fully-reversible",
      rollbackStrategy: "No project or system changes are made.",
      diagnostic: {
        status: "unknown",
        evidence: ["Conan configuration was detected."],
        source: "scan"
      },
      excludable: true,
      optional: true
    }));
    if (!project.manifests.some((manifest) => manifest.kind === "conan-lock")) {
      actions.push(createAction({
        id: createStableActionId(workspaceRoot, project.root, "create-lockfile", "conan"),
        type: "create-lockfile",
        title: "Prepare Conan lockfile",
        explanation: "Conan configuration was detected without a conan.lock manifest.",
        targetWorkspace: workspaceRoot,
        targetProject: project.root,
        ecosystem,
        risk: "high",
        approval: "required",
        prerequisites: [conanId],
        expectedOutcome: "A Conan lockfile will be prepared for review.",
        operation: {
          kind: "file-change",
          operation: "create",
          path: path.join(project.root, "conan.lock")
        },
        affectedFiles: [path.join(project.root, "conan.lock")],
        reversibility: "unknown",
        rollbackStrategy: "Unavailable: snapshot the project before creating conan.lock.",
        diagnostic: {
          status: "probable",
          evidence: ["Conan configuration was detected without conan.lock."],
          source: "scan"
        },
        excludable: true,
        optional: true
      }));
    }
  }

  if (hasMake) {
    actions.push(createAction({
      id: createStableActionId(workspaceRoot, project.root, "verify-build-tool", "make"),
      type: "verify-build-tool",
      title: "Verify Make availability",
      explanation: "A Makefile was detected, but Make availability is unknown.",
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "informational",
      approval: "automatic",
      prerequisites: [],
      expectedOutcome: "Make availability and version will be known.",
      operation: {
        kind: "read-only-check",
        executable: "make",
        args: ["--version"],
        cwd: project.root
      },
      affectedFiles: [],
      reversibility: "fully-reversible",
      rollbackStrategy: "No project or system changes are made.",
      diagnostic: {
        status: "unknown",
        evidence: ["Makefile was detected."],
        source: "scan"
      },
      excludable: true,
      optional: true
    }));
  }
}

function addWorkspaceAction(
  actions: SetupPlanAction[],
  workspaceRoot: string,
  project: DetectedProject,
  dependencyProject: DependencyProjectReport | undefined,
  allDependencyProjects: readonly DependencyProjectReport[],
  ecosystem: SetupEcosystem,
  runtimeIds: readonly string[],
  packageManagerId: string | undefined
): void {
  if (!dependencyProject || dependencyProject.workspaceMembers.length === 0) {
    return;
  }
  const memberProjects = allDependencyProjects.filter((candidate) =>
    dependencyProject.workspaceMembers.includes(candidate.root)
  );
  const hasLockfile = project.manifests.some((manifest) =>
    lockfileKindFor(dependencyProject.packageManager) === manifest.kind
  );
  const hasDependencyIssues = [dependencyProject, ...memberProjects].some((candidate) =>
    candidate.dependencies.some((dependency) =>
      dependency.status === "missing" ||
      dependency.status === "mismatch" ||
      dependency.conflict ||
      dependency.invalidRange
    )
  );
  if (hasLockfile && !hasDependencyIssues) {
    return;
  }
  actions.push(createAction({
    id: createStableActionId(workspaceRoot, project.root, "workspace-bootstrap", "members"),
    type: "workspace-bootstrap",
    title: "Prepare workspace bootstrap",
    explanation: "A workspace root with multiple project members was detected.",
    targetWorkspace: workspaceRoot,
    targetProject: project.root,
    ecosystem,
    risk: "high",
    approval: "required",
    prerequisites: [...runtimeIds, packageManagerId].filter((id): id is string => Boolean(id)),
    expectedOutcome: "Workspace bootstrap will be reviewed before dependency setup.",
    operation: {
      kind: "workspace-bootstrap",
      packageManager: dependencyProject.packageManager,
      cwd: project.root
    },
    affectedFiles: dependencyProject.workspaceMembers,
    reversibility: "unknown",
    rollbackStrategy: "Unavailable: workspace bootstrap may modify multiple project states.",
    diagnostic: {
      status: "confirmed",
      evidence: [
        `Workspace members detected: ${dependencyProject.workspaceMembers.join(", ")}.`
      ],
      source: "dependency"
    },
    excludable: true,
    optional: true
  }));
}

function addScriptActions(
  actions: SetupPlanAction[],
  workspaceRoot: string,
  project: DetectedProject,
  dependencyProject: DependencyProjectReport | undefined,
  ecosystem: SetupEcosystem,
  packageManager: PackageManager,
  packageManagerId: string | undefined,
  hasMissingDependencies: boolean
): void {
  if (!dependencyProject || !isInstallablePackageManager(packageManager)) {
    return;
  }
  const installId = hasMissingDependencies
    ? createStableActionId(workspaceRoot, project.root, "install-dependencies", packageManager)
    : undefined;
  const scripts: Array<[string, SetupPlanAction["type"], string | undefined]> = [
    ["build", "validate-build", dependencyProject.buildScript],
    ["test", "validate-test", dependencyProject.testScript],
    ["lint", "validate-lint", dependencyProject.lintScript],
    ["typecheck", "validate-typecheck", dependencyProject.scripts.includes("typecheck")
      ? "typecheck"
      : dependencyProject.scripts.includes("type-check")
        ? "type-check"
        : undefined]
  ];
  for (const [scriptName, type, script] of scripts) {
    if (!script) {
      continue;
    }
    const prerequisites = [
      packageManagerId,
      installId
    ].filter((id): id is string => Boolean(id));
    actions.push(createAction({
      id: createStableActionId(workspaceRoot, project.root, type, scriptName),
      type,
      title: `Validate ${scriptName} script`,
      explanation: `Optional validation: the project declares a ${scriptName} script. No problem was detected; explicit approval is required because it executes repository code.`,
      targetWorkspace: workspaceRoot,
      targetProject: project.root,
      ecosystem,
      risk: "low",
      approval: "required",
      prerequisites,
      expectedOutcome: `The ${scriptName} script will be reviewed and validated after approval.`,
      operation: {
        kind: "script-run",
        packageManager,
        script: scriptName,
        cwd: project.root
      },
      affectedFiles: project.manifests
        .filter((manifest) => manifest.kind === "package-json")
        .map((manifest) => manifest.path),
      reversibility: "unknown",
      rollbackStrategy: "Unavailable: script output and side effects are project-defined.",
      diagnostic: {
        status: "informational",
        evidence: [`Project script ${scriptName} was detected; no defect has been reported.`],
        source: "dependency"
      },
      excludable: true,
      optional: true
    }));
  }
}

function addMalformedConfigAction(
  actions: SetupPlanAction[],
  workspaceRoot: string,
  project: DetectedProject,
  dependencyProject: DependencyProjectReport | undefined,
  ecosystem: SetupEcosystem,
  scanWarnings: readonly ScanWarning[]
): void {
  const warnings = [
    ...scanWarningsForProject(project, scanWarnings),
    ...(dependencyProject?.warnings ?? [])
  ];
  if (warnings.length === 0) {
    return;
  }
  actions.push(createAction({
    id: createStableActionId(workspaceRoot, project.root, "review-malformed-config", "warnings"),
    type: "review-malformed-config",
    title: "Review malformed project configuration",
    explanation: "The scanner or dependency analyzer reported malformed or inaccessible configuration.",
    targetWorkspace: workspaceRoot,
    targetProject: project.root,
    ecosystem,
    risk: "medium",
    approval: "required",
    prerequisites: [],
    expectedOutcome: "Malformed configuration will be reviewed without executing project code.",
    operation: {
      kind: "manual-review",
      instructions: "Review the reported configuration paths and diagnostics."
    },
    affectedFiles: warnings.map((warning) => warning.path),
    reversibility: "unknown",
    rollbackStrategy: "Unavailable: no configuration change is proposed.",
    diagnostic: {
      status: "confirmed",
      evidence: warnings.map((warning) => warning.message),
      source: "dependency"
    },
    excludable: true,
    optional: true
  }));
}

function createAction(seed: ActionSeed): SetupPlanAction {
  return {
    ...seed,
    securityDisclosure: describeOperation(seed.operation),
    blockedBy: [],
    excluded: false
  };
}

function describeOperation(operation: SetupPlanAction["operation"]): string {
  switch (operation.kind) {
    case "read-only-check":
      return "Read-only version probe; no project code is executed.";
    case "compiler-detection":
      return "Runs compiler version probes and links a fixed generated smoke program in a temporary directory; no project source or build scripts are executed, and temporary files are removed.";
    case "dependency-install":
      return operation.packageManager === "pip" ||
        operation.packageManager === "uv" ||
        operation.packageManager === "poetry"
        ? "May execute third-party Python package build backends and access the network. Not OS-sandboxed."
        : "Downloads third-party packages over the network; lifecycle scripts are disabled. Not OS-sandboxed.";
    case "workspace-bootstrap":
      return "Downloads workspace packages over the network; lifecycle scripts are disabled. Not OS-sandboxed.";
    case "cmake-configure":
    case "build-validation":
      return "Executes repository-controlled CMake/build logic on the host and may run commands or access the network. Not OS-sandboxed.";
    case "script-run":
      return "Executes repository-controlled project script code on the host. Not OS-sandboxed.";
    case "python-validation":
      return "Executes an explicitly approved Python build/test/lint command on the host. Not OS-sandboxed.";
    case "python-virtual-environment":
      return "Runs the selected Python interpreter to create a project-local environment inside the workspace.";
    case "file-change":
      return "Writes only the exact approved project-local file content after hash verification.";
    case "manual-review":
      return "No executable operation is performed.";
    case "managed-runtime-install":
      if (operation.manager === "mise") {
        return `Installs exact ${operation.tool} ${operation.version} with mise using --no-config. It does not load project/global mise configuration, edit configuration files, run mise tasks/hooks, change the active shell selection or PATH. Verification uses MISE_AUTO_INSTALL=0 so a missing version cannot trigger another installer run.`;
      }
      if (operation.manager === "rustup") {
        return `Installs exact Rust ${operation.version} through the already-detected rustup manager after approval. Does not run project code, install plugins, change the default toolchain, or edit PATH. Post-install verification is required.`;
      }
      if (operation.manager === "fnm") {
        return `Installs exact Node.js ${operation.version} through the already-detected fnm manager after approval. Does not change the active Node.js version, enable Corepack, edit PATH or shell configuration, or run project hooks. Verification uses fnm exec for the exact version.`;
      }
      return `Installs exact Python ${operation.version} through the already-detected uv manager after approval. It uses --no-bin, does not create PATH shims, and verifies with --no-project, --no-sync and --no-python-downloads so project dependencies are not installed or changed.`;
    case "environment-provision": {
      const packageIds = [operation.packageId, ...(operation.additionalPackageIds ?? [])].join(", ");
      return operation.requiresElevation
        ? `Installs ${packageIds} via ${operation.manager} using an already-elevated host process. Accesses a package repository and may run maintainer scripts. Not OS-sandboxed.`
        : `Installs ${packageIds} via ${operation.manager} in user scope. Accesses a package repository and may execute installer-provided code. Not OS-sandboxed.`;
    }
  }
}

function createRuntimePackageManagerCommand(
  manager: PackageManager
): { executable: string; args: string[] } | undefined {
  const commands: Partial<Record<PackageManager, { executable: string; args: string[] }>> = {
    npm: { executable: "npm", args: ["--version"] },
    pnpm: { executable: "pnpm", args: ["--version"] },
    yarn: { executable: "yarn", args: ["--version"] },
    bun: { executable: "bun", args: ["--version"] },
    pip: { executable: "python", args: ["-m", "pip", "--version"] },
    pipenv: { executable: "pipenv", args: ["--version"] },
    uv: { executable: "uv", args: ["--version"] },
    poetry: { executable: "poetry", args: ["--version"] },
    conan: { executable: "conan", args: ["--version"] },
    cmake: { executable: "cmake", args: ["--version"] }
  };
  return commands[manager];
}

function packageManagerCommand(
  manager: PackageManager | undefined
): { executable: string; args: string[] } | undefined {
  return manager ? createRuntimePackageManagerCommand(manager) : undefined;
}

function isInstallablePackageManager(manager: PackageManager): boolean {
  return manager === "npm" || manager === "pnpm" || manager === "yarn" ||
    manager === "bun" || manager === "pip" || manager === "pipenv" ||
    manager === "uv" || manager === "poetry";
}

function lockfileNameFor(manager: PackageManager): string | undefined {
  const names: Partial<Record<PackageManager, string>> = {
    npm: "package-lock.json",
    pnpm: "pnpm-lock.yaml",
    yarn: "yarn.lock",
    bun: "bun.lock",
    uv: "uv.lock",
    poetry: "poetry.lock",
    conan: "conan.lock"
  };
  return names[manager];
}

function lockfileKindFor(manager: PackageManager): ProjectManifest["kind"] | undefined {
  const kinds: Partial<Record<PackageManager, ProjectManifest["kind"]>> = {
    npm: "npm-lock",
    pnpm: "pnpm-lock",
    yarn: "yarn-lock",
    bun: "bun-lock",
    uv: "uv-lock",
    poetry: "poetry-lock",
    conan: "conan-lock"
  };
  return kinds[manager];
}

function ecosystemForProject(project: DetectedProject): SetupEcosystem {
  const languages = new Set([...project.languages, ...(project.inferredLanguages ?? [])]);
  const hasNodeManifest = project.manifests.some((manifest) => manifest.kind === "package-json");
  const hasPythonManifest = project.manifests.some((manifest) =>
    manifest.kind === "pyproject" ||
    manifest.kind === "requirements" ||
    manifest.kind === "pipfile" ||
    manifest.kind === "python-version"
  );
  const hasNativeManifest = project.manifests.some((manifest) =>
    manifest.kind === "cmake" ||
    manifest.kind === "makefile" ||
    manifest.kind === "conan" ||
    manifest.kind === "vcpkg"
  );
  const ecosystemSet = new Set<SetupEcosystem>();
  if (languages.has("typescript")) {
    ecosystemSet.add("typescript");
  } else if (languages.has("javascript")) {
    ecosystemSet.add("javascript");
  }
  if (languages.has("python")) {
    ecosystemSet.add("python");
  }
  if (languages.has("cpp")) {
    ecosystemSet.add("cpp");
  } else if (languages.has("c")) {
    ecosystemSet.add("c");
  }
  for (const language of ["java", "rust", "go", "csharp", "php", "ruby", "dart", "kotlin", "swift", "scala", "elixir", "haskell", "lua", "perl", "r", "sql", "shell", "powershell"] as const) {
    if (languages.has(language)) ecosystemSet.add(language);
  }
  if (hasNodeManifest && !ecosystemSet.has("typescript") && !ecosystemSet.has("javascript")) {
    ecosystemSet.add("javascript");
  }
  if (hasPythonManifest) {
    ecosystemSet.add("python");
  }
  if (hasNativeManifest && !languages.has("c") && !languages.has("cpp")) {
    ecosystemSet.add("c");
  }
  if (ecosystemSet.size > 1) {
    return "mixed";
  }
  const [ecosystem] = ecosystemSet;
  if (ecosystem) {
    return ecosystem;
  }
  return "workspace";
}

function sourceManifests(dependencies: readonly DependencyRecord[]): string[] {
  return [...new Set(dependencies.flatMap((dependency) => dependency.sourceManifests))].sort();
}

function scanWarningsForProject(
  project: DetectedProject,
  scanWarnings: readonly ScanWarning[]
): Array<{ path: string; message: string }> {
  const warnings = scanWarnings
    .filter((warning) =>
      warning.path === project.root ||
      warning.path.startsWith(`${project.root}${path.sep}`)
    )
    .map((warning) => ({ path: warning.path, message: warning.message }));
  return [
    ...warnings,
    ...project.manifests
    .filter((manifest) => manifest.contentFingerprint === undefined)
    .map((manifest) => ({
      path: manifest.path,
      message: "Manifest could not be read or fingerprinted."
    }))
  ];
}

function summarizeActions(
  actions: readonly SetupPlanAction[],
  graph: SetupPlanGraph
): SetupPlanSummary {
  const included = actions.filter((action) => !action.excluded);
  const excluded = actions.filter((action) => action.excluded);
  const riskCounts: Record<SetupRisk, number> = {
    informational: 0,
    low: 0,
    medium: 0,
    high: 0,
    critical: 0
  };
  for (const action of included) {
    riskCounts[action.risk] += 1;
  }
  const requiredApprovals = included.filter((action) =>
    action.approval === "required" || action.approval === "explicit"
  ).length;
  const confirmedProblems = included.filter((action) =>
    action.diagnostic.status === "confirmed"
  ).length;
  const probableProblems = included.filter((action) =>
    action.diagnostic.status === "probable"
  ).length;
  const unknownStates = included.filter((action) =>
    action.diagnostic.status === "unknown"
  ).length;
  const informationalRecommendations = included.filter((action) =>
    action.diagnostic.status === "informational"
  ).length;
  const readiness = graph.blockedActions.length > 0
    ? "blocked"
    : included.length === 0
      ? "unknown"
      : confirmedProblems > 0 || probableProblems > 0
        ? "needs-attention"
        : unknownStates > 0
          ? "unknown"
          : "ready";
  return {
    readiness,
    totalActions: actions.length,
    includedActions: included.length,
    excludedActions: excluded.length,
    requiredApprovals,
    riskCounts,
    confirmedProblems,
    probableProblems,
    unknownStates,
    informationalRecommendations
  };
}

function createPlanWarnings(graph: SetupPlanGraph): SetupPlanWarning[] {
  if (graph.validation.valid) {
    return [];
  }
  return [{
    kind: "graph",
    message: "The proposed action graph contains validation problems.",
    actionIds: [
      ...graph.validation.duplicateActionIds,
      ...graph.validation.cycles.flat(),
      ...graph.validation.impossiblePrerequisites.map((item) => item.actionId),
      ...graph.validation.contradictoryActions.flatMap((item) => item.actionIds)
    ]
  }];
}

function applyGraphState(actions: SetupPlanAction[], graph: SetupPlanGraph): void {
  const blockedMap = new Map(graph.blockedActions.map((blocked) => [blocked.actionId, blocked]));
  for (const action of actions) {
    const blocked = blockedMap.get(action.id);
    action.blockedBy = blocked?.blockingActionIds ?? [];
    if (blocked?.reason) {
      action.blockedReason = blocked.reason;
    } else {
      delete action.blockedReason;
    }
  }
}

function recomputePlan(plan: SetupPlan): void {
  const graph = buildPlanGraph(plan.actions);
  applyGraphState(plan.actions, graph);
  plan.executionOrder = graph.executionOrder;
  plan.parallelGroups = graph.parallelGroups;
  plan.blockedActions = graph.blockedActions;
  plan.graphValidation = graph.validation;
  plan.summary = summarizeActions(plan.actions, graph);
  plan.warnings = createPlanWarnings(graph);
}

function hashState(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
