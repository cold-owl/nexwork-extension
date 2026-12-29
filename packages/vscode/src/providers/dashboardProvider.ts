import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  ApprovalManager,
  PROVISIONING_CATALOG,
  resolveEnvironmentPlatform,
  buildEnvironmentInventory,
  combineScanReports,
  computeActionInventoryFingerprint,
  computePathFingerprint,
  findCatalogEntry,
  selectProvisioningPackageTarget,
  probeEnvironmentInventory,
  discoverPathExecutables,
  extractEnvironmentRequirements,
  DependencyAnalyzer,
  ExecutionCoordinator,
  ExecutionPolicy,
  FileOperationJournal,
  ProcessRunner,
  defaultTrustedExecutableRoots,
  RecoverySnapshotManager,
  SetupPlanner,
  ToolchainProbe,
  WorkspaceScanner,
  getPerformanceBudget,
  mapWithConcurrency,
  resolvePerformanceProfile,
  type PerformanceProfileSetting,
  createPlanStateFingerprint,
  createWorkspaceIdentity,
  type DependencyAnalysisReport,
  type EnvironmentGuideStep,
  type EnvironmentInventoryReport,
  type EnvironmentPlatform,
  type ExecutionProgress,
  type ExecutionRun,
  type OperationJournalRecord,
  type ApprovalRecord,
  type SetupPlan,
  type ScanReport
} from "@nexwork/core";
import {
  isWebviewMessage
} from "../messaging/webviewProtocol.js";
import { mergeTrustedExecutableRoots } from "../security/trustedExecutableRoots.js";
import type { NexworkWorkspaceTreeProvider } from "./workspaceTreeProvider.js";
import { VsCodeFileTreeSource, type FileTreeSource } from "./fileTreeProvider.js";

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function throwIfScanCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("Workspace scan cancelled.");
    error.name = "AbortError";
    throw error;
  }
}

export class NexworkDashboardProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "nexwork.dashboard";
  private view?: vscode.WebviewView;
  private panel: vscode.WebviewPanel | undefined;
  private messageQueue: Promise<void> = Promise.resolve();
  private responseWebview: vscode.Webview | undefined;
  private scanController: AbortController | undefined;
  private workspaceTreeProvider: NexworkWorkspaceTreeProvider | undefined;
  private statusBarItem: vscode.StatusBarItem | undefined;
  private fileTreeSource: FileTreeSource = new VsCodeFileTreeSource();
  private lastScanState:
    | { report: ScanReport; dependencies: DependencyAnalysisReport; plan: SetupPlan; environmentInventory: EnvironmentInventoryReport }
    | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly scanner: WorkspaceScanner,
    private readonly dependencyAnalyzer: DependencyAnalyzer = new DependencyAnalyzer(),
    private readonly setupPlanner: SetupPlanner = new SetupPlanner(),
    private readonly processRunner: ProcessRunner = new ProcessRunner({
      trustedExecutableRoots: mergeTrustedExecutableRoots(
        defaultTrustedExecutableRoots(),
        vscode.workspace.getConfiguration("nexwork").get<unknown>("trustedExecutableRoots")
      ),
      allowedExecutableRoots: [],
      allowedExecutableValidator: (resolvedPath) =>
        isWorkspaceVenvPython(
          resolvedPath,
          vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? []
        )
    }),
    private readonly toolchainProbe: ToolchainProbe =
      new ToolchainProbe({ processRunner }),
    private readonly executionPolicy: ExecutionPolicy = new ExecutionPolicy(),
    private readonly approvalManager: ApprovalManager = new ApprovalManager(),
    private readonly journal: FileOperationJournal = new FileOperationJournal(
      path.join(context.globalStorageUri.fsPath, "operations.jsonl")
    ),
    private readonly recoverySnapshotManager: RecoverySnapshotManager =
      new RecoverySnapshotManager(
        path.join(context.globalStorageUri.fsPath, "snapshots")
      ),
    private readonly executionCoordinator: ExecutionCoordinator =
      new ExecutionCoordinator({
        processRunner,
        toolchainProbe,
        policy: executionPolicy,
        approvalManager,
        journal,
        recoverySnapshotManager,
        planStateValidator: async (plan, signal) => this.isPlanCurrent(plan, signal)
      })
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.configureWebview(view.webview);
    const messageSubscription = view.webview.onDidReceiveMessage(
      (message: unknown) => this.enqueueWebviewMessage(message, view.webview)
    );
    view.onDidDispose(() => {
      messageSubscription.dispose();
      if (this.view === view) delete this.view;
    });
  }

  openDashboard(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "nexworkDashboard",
      "Nexwork DevSetup",
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")]
      }
    );
    this.panel = panel;
    this.configureWebview(panel.webview);
    const messageSubscription = panel.webview.onDidReceiveMessage(
      (message: unknown) => this.enqueueWebviewMessage(message, panel.webview)
    );
    panel.onDidDispose(() => {
      messageSubscription.dispose();
      if (this.panel === panel) this.panel = undefined;
    });
  }

  setWorkspaceTreeProvider(provider: NexworkWorkspaceTreeProvider): void {
    this.workspaceTreeProvider = provider;
    if (this.lastScanState) provider.update(this.lastScanState.report, this.lastScanState.dependencies);
  }

  setFileTreeSource(source: FileTreeSource): void {
    this.fileTreeSource = source;
  }

  setStatusBarItem(item: vscode.StatusBarItem): void {
    this.statusBarItem = item;
    if (this.lastScanState) {
      this.showScanSummary(this.lastScanState.report, this.lastScanState.dependencies);
    } else {
      this.updateStatusBar("$(search) Nexwork: Scan", "Run a read-only workspace scan.", "nexwork.scanWorkspace");
    }
  }

  private updateStatusBar(text: string, tooltip: string, command: string): void {
    if (!this.statusBarItem) return;
    this.statusBarItem.text = text;
    this.statusBarItem.tooltip = tooltip;
    this.statusBarItem.command = command;
    this.statusBarItem.show();
  }

  private showScanSummary(report: ScanReport, dependencies: DependencyAnalysisReport): void {
    const issues = dependencies.summary.missing + dependencies.summary.mismatches +
      dependencies.summary.conflicts + dependencies.summary.invalidRanges;
    const icon = issues > 0 ? "$(warning)" : "$(check)";
    this.updateStatusBar(
      `${icon} Nexwork: ${report.projects.length} projects`,
      `${dependencies.summary.total} dependencies analysed · ${issues} dependency issues. Click to open the dashboard.`,
      "nexwork.openDashboard"
    );
  }

  async scanWorkspace(): Promise<void> {
    if (this.scanController) {
      await vscode.window.showInformationMessage("Nexwork is already scanning this workspace.");
      return;
    }
    const dashboardWasOpen = Boolean(this.getWebview());
    const roots = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath);
    if (!roots || roots.length === 0) {
      await this.postError("Open a workspace folder before scanning.");
      return;
    }

    this.updateStatusBar("$(sync~spin) Nexwork: Scanning", "Workspace discovery is running. Click to cancel.", "nexwork.cancelScan");
    const configuredProfile = vscode.workspace.getConfiguration("nexwork")
      .get<PerformanceProfileSetting>("performanceProfile", "auto");
    const profile = resolvePerformanceProfile(configuredProfile);
    const budget = getPerformanceBudget(profile);
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Nexwork: scanning workspace", cancellable: true },
      async (_progress, token) => {
        const controller = new AbortController();
        this.scanController = controller;
        const cancellation = token.onCancellationRequested(() => controller.abort());
        try {
          const reports = await mapWithConcurrency(
            roots,
            budget.workspaceConcurrency,
            (root) => this.scanner.scan(root, { signal: controller.signal, profile }),
            controller.signal
          );
          const report = combineScanReports(reports);
          const dependencies = await this.dependencyAnalyzer.analyze(report, controller.signal, profile);
          const pathInventory = await discoverPathExecutables({ profile, signal: controller.signal });
          const discoveredInventory = buildEnvironmentInventory(report, dependencies, pathInventory);
          const environmentInventory = await probeEnvironmentInventory(
            discoveredInventory,
            undefined,
            this.toolchainProbe,
            resolveEnvironmentPlatform(),
            controller.signal,
            budget.maxEnvironmentProbes,
            budget.probeConcurrency,
            profile
          );
          throwIfScanCancelled(controller.signal);
          const requirements = await extractEnvironmentRequirements(report, environmentInventory, {
            readFile: readWorkspaceFileBounded,
            signal: controller.signal
          });
          const plan = this.setupPlanner.generateUnifiedPlan({
            scanReport: report,
            dependencyAnalysis: dependencies,
            environmentInventory,
            requirements,
            platform: resolveEnvironmentPlatform(),
            architecture: process.arch
          });
          this.lastScanState = { report, dependencies, plan, environmentInventory };
          this.workspaceTreeProvider?.update(report, dependencies);
          this.showScanSummary(report, dependencies);
          await this.postReport(report, dependencies, plan, environmentInventory);
          if (!dashboardWasOpen) {
            await vscode.window.showInformationMessage(
              `Nexwork scan complete: ${report.projects.length} projects and ${dependencies.summary.total} dependencies analysed.`
            );
          }
        } catch (error) {
          if (controller.signal.aborted || isAbortError(error)) {
            this.updateStatusBar("$(circle-slash) Nexwork: Cancelled", "The previous workspace scan was cancelled. Click to scan again.", "nexwork.scanWorkspace");
            await vscode.window.showInformationMessage("Nexwork workspace scan cancelled.");
          } else {
            this.updateStatusBar("$(warning) Nexwork: Scan failed", "The previous workspace scan failed. Click to retry.", "nexwork.scanWorkspace");
            await this.postError(error instanceof Error ? error.message : "Workspace scan failed.");
          }
        } finally {
          cancellation.dispose();
          if (this.scanController === controller) this.scanController = undefined;
        }
      }
    );
  }

  cancelScan(): void {
    this.scanController?.abort();
  }

  async searchWorkspaceFiles(): Promise<void> {
    if (!vscode.workspace.workspaceFolders?.length) {
      await vscode.window.showInformationMessage("Open a workspace folder before searching files.");
      return;
    }
    const rawQuery = await vscode.window.showInputBox({
      title: "Nexwork: Search Workspace Files",
      prompt: "Search file and folder names across the current workspace.",
      placeHolder: "package.json, .ts, src/main..."
    });
    if (!rawQuery?.trim()) return;
    const query = rawQuery.trim().replace(/[^\p{L}\p{N}._ /-]/gu, "");
    if (!query) {
      await vscode.window.showWarningMessage("Enter a file name, extension or path fragment.");
      return;
    }

    const files = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: "Nexwork: searching workspace files",
        cancellable: true
      },
      async (_progress, token) => this.fileTreeSource.searchFiles(query, 300, token)
    );
    if (!files || files.length === 0) {
      await vscode.window.showInformationMessage(`No workspace files matched "${query}".`);
      return;
    }

    const items = files.map((uri) => {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      return {
        label: path.basename(uri.fsPath),
        description: folder?.name ?? "",
        detail: folder ? path.relative(folder.uri.fsPath, uri.fsPath) : uri.fsPath,
        uri
      };
    });
    const selected = await vscode.window.showQuickPick(items, {
      title: "Nexwork: File Results",
      placeHolder: `Choose a file matching "${query}" (${files.length}${files.length === 300 ? "+" : ""} results)`,
      matchOnDescription: true,
      matchOnDetail: true
    });
    if (!selected) return;
    const document = await vscode.workspace.openTextDocument(selected.uri);
    await vscode.window.showTextDocument(document, { preview: true });
  }

  async provisionMissingEnvironment(): Promise<void> {
    if (!await this.ensureWorkspaceTrusted()) return;
    const state = this.lastScanState;
    if (!state) {
      await this.postError("Scan the workspace before provisioning missing tools.");
      return;
    }
    if (state.plan.stale || !(await this.isPlanCurrent(state.plan))) {
      await this.markPlanStale(state.plan);
      await this.postError("The workspace changed after the environment scan. Scan again before provisioning.");
      return;
    }
    const platform = resolveEnvironmentPlatform();
    const allRequirements = await extractEnvironmentRequirements(state.report, state.environmentInventory, {
      readFile: readWorkspaceFileBounded
    });
    const observedExecutables = new Set(state.environmentInventory.observations
      .filter((observation) => observation.source === "executable")
      .map((observation) => observation.name.toLowerCase()));
    const provisionable = PROVISIONING_CATALOG.filter((definition) => {
      const isRequiredOrAlternative = allRequirements.some((requirement) =>
        requirement.entryId === definition.entryId ||
        requirement.alternatives?.includes(definition.entryId)
      );
      if (!isRequiredOrAlternative) return false;
      const match = state.environmentInventory.matches.find((item) => item.entryId === definition.entryId);
      const target = selectProvisioningPackageTarget(definition, platform, [...observedExecutables]);
      if (!match || !target) return false;
      const probes = state.environmentInventory.probes.filter((probe) => probe.entryId === definition.entryId);
      return probes.some((probe) => probe.status === "unavailable");
    });
    if (provisionable.length === 0) {
      await vscode.window.showInformationMessage(
        "Nexwork found no confirmed missing, provisionable tools. Unknown or policy-blocked probes are not treated as missing."
      );
      return;
    }
    const selected = await vscode.window.showQuickPick(
      provisionable.map((item) => ({
        label: item.displayName,
        description: item.entryId,
        detail: "Confirmed missing by a read-only toolchain probe"
      })),
      {
        canPickMany: true,
        ignoreFocusOut: true,
        title: "Nexwork: Select missing environment requirements",
        placeHolder: "Only tools confirmed missing by a registered probe are listed"
      }
    );
    if (!selected?.length) return;
    if (state.plan.stale || !(await this.isPlanCurrent(state.plan))) {
      await this.markPlanStale(state.plan);
      await this.postError("The workspace changed while selecting requirements. Scan again before provisioning.");
      return;
    }
    const selectedProviderEntryIds = new Set(selected.map((item) => item.description!));
    const preferredProviderByRequirement = new Map<string, string>();
    const ambiguousProviderChoices: string[] = [];
    for (const requirement of allRequirements) {
      const candidates = [...new Set([requirement.entryId, ...(requirement.alternatives ?? [])])];
      const chosen = candidates.filter((entryId) => selectedProviderEntryIds.has(entryId));
      if (chosen.length > 1) {
        ambiguousProviderChoices.push(requirement.displayName);
      } else if (chosen.length === 1) {
        preferredProviderByRequirement.set(requirement.entryId, chosen[0]!);
      }
    }
    if (ambiguousProviderChoices.length > 0) {
      await vscode.window.showWarningMessage(
        `Choose only one compiler/provider for each requirement: ${ambiguousProviderChoices.join(", ")}.`,
        { modal: true }
      );
      return;
    }
    const selectedEntryIds = new Set(preferredProviderByRequirement.keys());
    if (selectedEntryIds.size === 0) {
      await this.postError("The selected tools do not map to any declared workspace environment requirement.");
      return;
    }
    // Include the full transitive requirement closure. A selected tool must not
    // be provisioned while a declared prerequisite is silently omitted.
    const requirementsById = new Map(allRequirements.map((requirement) => [requirement.entryId, requirement]));
    const requirementClosure = new Set(selectedEntryIds);
    const pendingRequirements = [...selectedEntryIds];
    while (pendingRequirements.length > 0) {
      const current = pendingRequirements.pop()!;
      for (const dependencyId of requirementsById.get(current)?.dependsOn ?? []) {
        if (!requirementClosure.has(dependencyId)) {
          requirementClosure.add(dependencyId);
          pendingRequirements.push(dependencyId);
        }
      }
    }
    const selectedRequirements = allRequirements
      .filter((req) => requirementClosure.has(req.entryId))
      .map((req) => {
        const preferredProviderEntryId = preferredProviderByRequirement.get(req.entryId);
        return preferredProviderEntryId
          ? { ...req, preferredProviderEntryId }
          : req;
      });
    const unifiedPlan = this.setupPlanner.generateUnifiedPlan({
      scanReport: state.report,
      dependencyAnalysis: state.dependencies,
      environmentInventory: state.environmentInventory,
      requirements: selectedRequirements,
      platform,
      architecture: process.arch
    });
    const repair = unifiedPlan.repair;
    const blockingConflicts = (repair?.conflicts ?? []).filter((conflict) =>
      requirementClosure.has(conflict.entryId)
    );
    const provisionActions = unifiedPlan.actions.filter(
      (action) => action.operation.kind === "environment-provision" &&
        requirementClosure.has(action.operation.entryId)
    );
    if (!repair?.dependencyGraph.valid || blockingConflicts.length > 0 || provisionActions.length === 0) {
      const details = [
        ...blockingConflicts.map((c) => `${c.entryId}: ${c.message}`),
        ...(repair?.requirements ?? [])
          .filter((req) => requirementClosure.has(req.entryId) && req.status !== "missing")
          .map((req) => `${req.entryId}: ${req.reason}`)
      ].join("\n") || "No provisionable actions were generated for the selected requirements.";
      await vscode.window.showWarningMessage(
        `Nexwork cannot safely provision this selection. ${details}`,
        { modal: true }
      );
      return;
    }

    // Collect explicit approvals bound through the single authoritative ApprovalManager.
    const workspaceId = createWorkspaceIdentity(unifiedPlan.workspaceRoot);
    const elevatedHostConfirmed = process.platform === "linux" && process.getuid?.() === 0;
    const approvedIds: ApprovalRecord[] = [];
    for (const action of provisionActions) {
      if (action.operation.kind !== "environment-provision") continue;
      if (action.operation.requiresElevation && !elevatedHostConfirmed) {
        await vscode.window.showWarningMessage(
          `Cannot install ${action.title}: administrator/root privileges are required. Nexwork will not invoke sudo, UAC, or an elevation prompt.`,
          { modal: true }
        );
        continue;
      }
      const choice = await vscode.window.showWarningMessage(
        `Install ${action.operation.displayName}?`,
        {
          modal: true,
          detail: `${selectedEntryIds.has(action.operation.entryId) ? "Selected requirement" : "Required prerequisite"}\n${action.explanation}\nRisk: ${action.risk}\nPackages: ${[action.operation.packageId, ...(action.operation.additionalPackageIds ?? [])].join(", ")} (${action.operation.manager})\n${action.securityDisclosure}`
        },
        "Approve installation"
      );
      if (choice === "Approve installation") {
        approvedIds.push(this.approvalManager.createApproval({
          workspaceId,
          planId: unifiedPlan.id,
          planFingerprint: unifiedPlan.stateFingerprint,
          actionId: action.id,
          operation: action.operation,
          risk: action.risk,
          scope: this.executionPolicy.approvalScope(action.operation)
        }));
      }
    }
    if (approvedIds.length === 0) {
      await vscode.window.showInformationMessage("No provisioning actions were approved.");
      return;
    }

    // Revalidate workspace state after approval prompts before executing via ExecutionCoordinator.
    if (unifiedPlan.stale || !(await this.isPlanCurrent(unifiedPlan))) {
      await this.markPlanStale(unifiedPlan);
      await this.postError("The workspace changed during approval. Scan again before provisioning.");
      return;
    }

    // Exclude non-selected actions so ExecutionCoordinator runs only the approved provisioning subset.
    for (const action of unifiedPlan.actions) {
      if (action.excludable && action.optional &&
          !provisionActions.some((candidate) => candidate.id === action.id)) {
        try {
          this.setupPlanner.excludeAction(unifiedPlan.id, action.id);
        } catch {
          // Leave required non-optional actions alone.
        }
      }
    }

    let executionPlan: SetupPlan;
    try {
      // Execute only the selected provisioning actions and their prerequisite
      // closure, not unrelated project installs, scripts, or validation tasks.
      const scoped = this.setupPlanner.createExecutionSubset(
        unifiedPlan.id,
        provisionActions.map((action) => action.id)
      );
      if (!scoped || !scoped.graphValidation.valid) {
        await this.postError("The selected provisioning actions do not form a valid executable dependency graph.");
        return;
      }
      executionPlan = scoped;
    } catch (error) {
      await this.postError(error instanceof Error ? error.message : "Unable to isolate the provisioning action graph.");
      return;
    }

    const run = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Nexwork: provisioning environment",
        cancellable: true
      },
      async (_progress, token) => {
        const controller = new AbortController();
        const cancellation = token.onCancellationRequested(() => controller.abort());
        try {
          return await this.executionCoordinator.executePlan({
            plan: executionPlan,
            workspaceId,
            preflightOnly: false,
            approvals: approvedIds,
            elevatedHostConfirmed,
            signal: controller.signal,
            onProgress: async (progress) => this.postExecutionProgress(progress)
          });
        } finally {
          cancellation.dispose();
        }
      }
    );
    const provisionOps = run.operations.filter((op) =>
      provisionActions.some((action) => action.id === op.actionId)
    );
    const succeeded = provisionOps.filter((op) => op.status === "succeeded").length;
    const failed = provisionOps.length - succeeded;
    await this.postExecutionResult(run);
    await vscode.window.showInformationMessage(
      `Nexwork provisioning finished: ${succeeded} verified, ${failed} not completed. The environment inventory will now be refreshed.`
    );
    await this.scanWorkspace();
  }

  private enqueueWebviewMessage(message: unknown, source: vscode.Webview): void {
    const next = this.messageQueue.then(async () => {
      this.responseWebview = source;
      try {
        await this.handleMessage(message);
      } catch (error) {
        await source.postMessage({
          type: "scan-error",
          message: error instanceof Error ? error.message : "Dashboard request failed."
        });
      } finally {
        this.responseWebview = undefined;
      }
    });
    this.messageQueue = next.then(() => undefined, () => undefined);
  }

  private configureWebview(webview: vscode.Webview): void {
    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")]
    };
    webview.html = this.getHtml(webview);
  }

  private async handleMessage(message: unknown): Promise<void> {
    if (!isWebviewMessage(message)) {
      await this.postError("Rejected invalid dashboard message.");
      return;
    }
    if (message.type === "ready") {
      await this.journal.recoverInterrupted?.(new Date().toISOString());
      await this.postHistory();
      if (this.lastScanState) {
        await this.postReport(
          this.lastScanState.report,
          this.lastScanState.dependencies,
          this.lastScanState.plan,
          this.lastScanState.environmentInventory
        );
      }
    } else if (message.type === "scan") {
      await this.scanWorkspace();
    } else if (message.type === "cancel-scan") {
      this.cancelScan();
    } else if (message.type === "exclude-action") {
      try {
        const plan = this.setupPlanner.excludeAction(message.planId, message.actionId);
        if (plan) {
          await this.postPlanUpdated(plan);
        } else {
          await this.postError("The requested plan or action was not found.");
        }
      } catch (error) {
        await this.postError(error instanceof Error ? error.message : "Unable to exclude action.");
      }
    } else if (message.type === "include-action") {
      try {
        const plan = this.setupPlanner.includeAction(message.planId, message.actionId);
        if (plan) {
          await this.postPlanUpdated(plan);
        } else {
          await this.postError("The requested plan or action was not found.");
        }
      } catch (error) {
        await this.postError(error instanceof Error ? error.message : "Unable to include action.");
      }
    } else if (message.type === "run-preflight") {
      await this.runPreflight(message.planId);
    } else if (message.type === "approve-action") {
      await this.approveAction(message.planId, message.actionId);
    } else if (message.type === "start-execution") {
      await this.startExecution(message.planId);
    } else if (message.type === "cancel-execution") {
      this.executionCoordinator.cancel();
      await this.postExecutionCancelled();
    } else if (message.type === "history") {
      await this.postHistory();
    }
  }

  private async postReport(
    report: ScanReport,
    dependencies: DependencyAnalysisReport,
    plan: SetupPlan,
    environmentInventory: EnvironmentInventoryReport
  ): Promise<void> {
    await this.getWebview()?.postMessage({ type: "scan-result", report, dependencies, plan, environmentInventory });
  }

  private async postPlanUpdated(plan: SetupPlan): Promise<void> {
    await this.getWebview()?.postMessage({ type: "plan-updated", plan });
  }

  private async runPreflight(planId: string): Promise<void> {
    const plan = this.setupPlanner.retrievePlan(planId);
    if (!plan) {
      await this.postError("The requested plan was not found.");
      return;
    }

    if (plan.stale || !(await this.isPlanCurrent(plan))) {
      await this.markPlanStale(plan);
      await this.postError("The requested plan is stale. Regenerate the plan before continuing.");
      return;
    }
    try {
      const run = await this.executionCoordinator.executePlan({
        plan,
        workspaceId: createWorkspaceIdentity(plan.workspaceRoot),
        preflightOnly: true,
        onProgress: async (progress) => this.postExecutionProgress(progress)
      });
      await this.postExecutionResult(run);
    } catch (error) {
      await this.postError(error instanceof Error ? error.message : "Preflight failed.");
    }
  }

  private async approveAction(planId: string, actionId: string): Promise<void> {
    if (!await this.ensureWorkspaceTrusted()) return;
    const plan = this.setupPlanner.retrievePlan(planId);
    const action = plan?.actions.find((candidate) => candidate.id === actionId);
    if (!plan || !action) {
      await this.postError("The requested plan or action was not found.");
      return;
    }

    if (plan.stale || !(await this.isPlanCurrent(plan))) {
      await this.markPlanStale(plan);
      await this.postError("The requested plan is stale. Regenerate the plan before continuing.");
      return;
    }
    const decision = this.executionPolicy.evaluate(action.operation);
    if (!decision.allowed || decision.approvalRequirement === "automatic") {
      await this.postError("This action is not eligible for explicit approval.");
      return;
    }
    const approval = this.approvalManager.createApproval({
      workspaceId: createWorkspaceIdentity(plan.workspaceRoot),
      planId: plan.id,
      planFingerprint: plan.stateFingerprint,
      actionId: action.id,
      operation: action.operation,
      risk: action.risk,
      scope: this.executionPolicy.approvalScope(action.operation)
    });
    await this.postApproval(approval);
  }

  private async startExecution(planId: string): Promise<void> {
    if (!await this.ensureWorkspaceTrusted()) return;
    const plan = this.setupPlanner.retrievePlan(planId);
    if (!plan) {
      await this.postError("The requested plan was not found.");
      return;
    }

    if (plan.stale || !(await this.isPlanCurrent(plan))) {
      await this.markPlanStale(plan);
      await this.postError("The requested plan is stale. Regenerate the plan before continuing.");
      return;
    }
    try {
      const run = await this.executionCoordinator.executePlan({
        plan,
        workspaceId: createWorkspaceIdentity(plan.workspaceRoot),
        preflightOnly: false,
        approvals: this.approvalManager.getApprovals(plan.id),
        onProgress: async (progress) => this.postExecutionProgress(progress)
      });
      await this.postExecutionResult(run);
    } catch (error) {
      await this.postError(error instanceof Error ? error.message : "Execution failed.");
    }
  }

  private async postExecutionProgress(progress: ExecutionProgress): Promise<void> {
    await this.getWebview()?.postMessage({ type: "execution-progress", progress });
  }

  async runPreflightCommand(planId: string): Promise<void> {
    await this.runPreflight(planId);
  }

  async approveActionCommand(planId: string, actionId: string): Promise<void> {
    await this.approveAction(planId, actionId);
  }

  async startExecutionCommand(planId: string): Promise<void> {
    await this.startExecution(planId);
  }

  cancelExecution(): void {
    this.executionCoordinator.cancel();
    void this.postExecutionCancelled();
  }

  async inspectHistory(): Promise<void> {
    await this.journal.recoverInterrupted?.(new Date().toISOString());
    await this.postHistory();
  }

  async getHistoryRecords(): Promise<OperationJournalRecord[]> {
    await this.journal.recoverInterrupted?.(new Date().toISOString());
    return this.journal.list();
  }

  getApprovals(planId: string): ApprovalRecord[] {
    return this.approvalManager.getApprovals(planId);
  }

  getPlan(planId: string): SetupPlan | undefined {
    return this.setupPlanner.retrievePlan(planId);
  }

  getPlanIds(): string[] {
    return this.setupPlanner.getPlanIds();
  }

  private async markPlanStale(plan: SetupPlan): Promise<void> {
    plan.stale = true;
    this.approvalManager.revokeApprovals(plan.id);
    await this.postPlanUpdated(plan);
  }

  private async postExecutionResult(run: ExecutionRun): Promise<void> {
    await this.getWebview()?.postMessage({ type: "execution-result", run });
  }

  private async postApproval(approval: ApprovalRecord): Promise<void> {
    await this.getWebview()?.postMessage({ type: "approval-result", approval });
  }

  private async postHistory(): Promise<void> {
    const records: OperationJournalRecord[] = await this.journal.list();
    await this.getWebview()?.postMessage({ type: "history-result", records });
  }

  private async ensureWorkspaceTrusted(): Promise<boolean> {
    if (vscode.workspace.isTrusted) return true;
    await this.postError(
      "Setup execution is disabled in Restricted Mode. Trust this workspace in VS Code before approving or running changes."
    );
    return false;
  }

  private async isPlanCurrent(plan: SetupPlan, signal?: AbortSignal): Promise<boolean> {
    throwIfScanCancelled(signal);
    const roots = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath);
    if (!roots || roots.length === 0) {
      return false;
    }
    // Plan revalidation is still a workspace scan. Honor the user's performance
    // profile here too, rather than bypassing the normal concurrency and size budgets.
    const configuredProfile = vscode.workspace.getConfiguration("nexwork")
      .get<PerformanceProfileSetting>("performanceProfile", "auto");
    const profile = resolvePerformanceProfile(configuredProfile);
    const budget = getPerformanceBudget(profile);
    const reports = await mapWithConcurrency(
      roots,
      budget.workspaceConcurrency,
      (root) => this.scanner.scan(root, { profile, ...(signal ? { signal } : {}) }),
      signal
    );
    throwIfScanCancelled(signal);
    const report = combineScanReports(reports);
    const dependencies = await this.dependencyAnalyzer.analyze(report, signal, profile);
    throwIfScanCancelled(signal);
    if (createPlanStateFingerprint(report, dependencies, plan.repair?.inventoryFingerprint) !== plan.stateFingerprint) {
      return false;
    }
    if (!plan.repair) {
      return true;
    }
    const currentPlatform = resolveEnvironmentPlatform();
    if (plan.repair.platform !== currentPlatform || plan.repair.architecture !== process.arch) {
      return false;
    }
    // Check live PATH executable fingerprint (bounded read-only discovery, no env values read).
    const pathInventory = await discoverPathExecutables({ profile, ...(signal ? { signal } : {}) });
    throwIfScanCancelled(signal);
    const freshPathFingerprint = computePathFingerprint({
      generatedAt: "",
      workspaceRoot: report.workspaceRoot,
      observations: pathInventory.observations,
      probes: [],
      matches: [],
      unmatched: [],
      ambiguous: [],
      warnings: [],
      truncated: pathInventory.truncated,
      summary: { observedNames: 0, recognizedObservations: 0, unrecognizedObservations: 0, ambiguousObservations: 0, matchedEntries: 0 }
    });
    // Action-aware fingerprints below detect changes to the relevant tool and package manager.
    // Unrelated PATH entries do not invalidate an otherwise unchanged provisioning action.
    // Action-aware probe revalidation: only re-probe entries tied to included environment-provision actions.
    const provisionActions = plan.actions.filter(
      (action) => !action.excluded && action.operation.kind === "environment-provision"
    );
    if (provisionActions.length === 0) {
      return true;
    }
    const probeIdsToRun = new Set<string>();
    const entryByProbe = new Map<string, Array<{ entryId: string; entryName: string }>>();
    for (const action of provisionActions) {
      throwIfScanCancelled(signal);
      const operation = action.operation;
      if (operation.kind !== "environment-provision") continue;
      const requirement = plan.repair.requirements.find((req) => req.entryId === operation.entryId);
      const relevantEntryIds = new Set([
        operation.entryId,
        operation.catalogEntryId ?? operation.entryId,
        ...(requirement?.alternatives ?? [])
      ]);
      for (const entryId of relevantEntryIds) {
        const catalogEntry = findCatalogEntry(entryId);
        for (const probeId of catalogEntry?.probeIds ?? []) {
          const probeStep = catalogEntry?.guides[currentPlatform].steps.find(
            (step): step is Extract<EnvironmentGuideStep, { kind: "probe" }> =>
              step.kind === "probe" && step.probeId === probeId
          );
          const probeSupported = Boolean(
            probeStep && (!probeStep.platforms || probeStep.platforms.includes(currentPlatform as EnvironmentPlatform))
          );
          if (!probeSupported) continue;
          probeIdsToRun.add(probeId);
          const list = entryByProbe.get(probeId) ?? [];
          if (!list.some((item) => item.entryId === entryId)) {
            list.push({ entryId, entryName: catalogEntry?.name ?? operation.displayName });
          }
          entryByProbe.set(probeId, list);
        }
      }
      for (const probeId of operation.probeIds) {
        probeIdsToRun.add(probeId);
        const list = entryByProbe.get(probeId) ?? [];
        const providerEntryId = operation.catalogEntryId ?? operation.entryId;
        if (!list.some((item) => item.entryId === providerEntryId)) {
          list.push({ entryId: providerEntryId, entryName: operation.displayName });
        }
        entryByProbe.set(probeId, list);
      }
    }
    const freshProbes: EnvironmentInventoryReport["probes"] = [];
    for (const probeId of probeIdsToRun) {
      throwIfScanCancelled(signal);
      const check = await this.toolchainProbe.probeTool(probeId, report.workspaceRoot, undefined, signal);
      for (const target of entryByProbe.get(probeId) ?? []) {
        freshProbes.push({
          entryId: target.entryId,
          entryName: target.entryName,
          probeId,
          status: check.status,
          ...(check.version ? { version: check.version } : {}),
          ...(check.resolvedExecutable ? { resolvedExecutable: check.resolvedExecutable } : {}),
          ...(check.error ? { error: check.error } : {})
        });
      }
    }
    const freshMiniInventory: EnvironmentInventoryReport = {
      generatedAt: "",
      workspaceRoot: report.workspaceRoot,
      observations: pathInventory.observations,
      probes: freshProbes,
      matches: [],
      unmatched: [],
      ambiguous: [],
      warnings: [],
      truncated: pathInventory.truncated,
      summary: { observedNames: 0, recognizedObservations: 0, unrecognizedObservations: 0, ambiguousObservations: 0, matchedEntries: 0 }
    };
    for (const action of provisionActions) {
      if (action.operation.kind !== "environment-provision") continue;
      const expected = plan.repair.actionInventoryFingerprints?.[action.id];
      if (!expected) continue;
      const reqMeta = plan.repair.requirements.find(
        (req) => action.operation.kind === "environment-provision" && req.entryId === action.operation.entryId
      );
      const currentFp = computeActionInventoryFingerprint(
        action.operation.entryId,
        action.operation.manager,
        freshMiniInventory,
        currentPlatform,
        process.arch,
        freshPathFingerprint,
        reqMeta?.alternatives ?? []
      );
      if (currentFp !== expected) {
        return false;
      }
    }
    throwIfScanCancelled(signal);
    return true;
  }

  private async postExecutionCancelled(): Promise<void> {
    await this.getWebview()?.postMessage({ type: "execution-cancelled" });
  }

  private async postError(message: string): Promise<void> {
    await this.getWebview()?.postMessage({ type: "scan-error", message });
  }

  private getWebview(): vscode.Webview | undefined {
    return this.responseWebview ?? this.panel?.webview ?? this.view?.webview;
  }

  private getHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "dist", "dashboard.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "dist", "styles.css"));
    const nonce = createNonce();
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="${styleUri}" nonce="${nonce}">
  <title>Nexwork DevSetup</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}


async function readWorkspaceFileBounded(filePath: string): Promise<string | undefined> {
  try {
    const stat = await vscode.workspace.fs.stat(vscode.Uri.file(filePath));
    if (stat.size > 256 * 1024) return undefined;
    return new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.file(filePath)));
  } catch {
    return undefined;
  }
}

function createNonce(): string {
  return randomBytes(24).toString("base64url");
}

function isWorkspaceVenvPython(
  resolvedPath: string,
  workspaceRoots: readonly string[]
): boolean {
  const fileName = path.basename(resolvedPath).toLowerCase();
  const isPythonBinary = process.platform === "win32"
    ? fileName === "python.exe"
    : fileName === "python" || fileName === "python3";
  if (!isPythonBinary) {
    return false;
  }
  const binDir = path.dirname(resolvedPath);
  const binDirName = path.basename(binDir).toLowerCase();
  const expectedBinDir = process.platform === "win32" ? "scripts" : "bin";
  if (binDirName !== expectedBinDir) {
    return false;
  }
  const venvDir = path.dirname(binDir);
  if (path.basename(venvDir).toLowerCase() !== ".venv") {
    return false;
  }
  const normalizedTarget = path.resolve(resolvedPath);
  return workspaceRoots.some((root) => {
    const relative = path.relative(path.resolve(root), normalizedTarget);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  });
}
