import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  ApprovalManager,
  resolveEnvironmentPlatform,
  buildEnvironmentInventory,
  combineScanReports,
  computeActionInventoryFingerprint,
  computePathFingerprint,
  findCatalogEntry,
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
  type SetupPlan,
  type ScanReport
} from "@nexwork/core";
import {
  isCancellationMessage,
  isWebviewMessage
} from "../messaging/webviewProtocol.js";
import { mergeTrustedExecutableRoots } from "../security/trustedExecutableRoots.js";
import { VsCodeFileTreeSource, type FileTreeSource } from "./fileTreeProvider.js";
import { normalizeFileSearchQuery } from "./fileSearch.js";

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
  private messageQueue: Promise<void> = Promise.resolve();
  private responseWebview: vscode.Webview | undefined;
  private scanController: AbortController | undefined;
  private executionActive = false;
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
        planStateValidator: async (plan, signal) => this.isPlanCurrent(plan, signal),
        provisionActionStateValidator: async (plan, action, signal) =>
          this.isProvisionActionCurrent(plan, action, signal)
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

  async openDashboard(): Promise<void> {
    // Open the Nexwork activity-bar container, then select the Dashboard view
    // even when the user was previously viewing Files.
    await vscode.commands.executeCommand("workbench.view.extension.nexwork");
    this.view?.show(false);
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

  async scanWorkspace(): Promise<boolean> {
    if (this.executionActive) {
      void vscode.window.showInformationMessage(
        "Nexwork is applying approved setup. Wait for the current run to finish before scanning again."
      );
      return false;
    }
    if (this.scanController) {
      await vscode.window.showInformationMessage("Nexwork is already scanning this workspace.");
      return false;
    }
    const dashboardWasOpen = Boolean(this.getWebview());
    const roots = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath);
    if (!roots || roots.length === 0) {
      await this.postError("Open a workspace folder before scanning.");
      return false;
    }

    // Publish the controller before the first await so a Dashboard cancellation
    // cannot arrive in the gap before VS Code invokes the progress callback.
    const controller = new AbortController();
    this.scanController = controller;
    let scanCompleted = false;
    try {
      this.updateStatusBar("$(sync~spin) Nexwork: Scanning", "Workspace discovery is running. Click to cancel.", "nexwork.cancelScan");
      await this.getWebview()?.postMessage({ type: "scan-started" });
      const configuredProfile = vscode.workspace.getConfiguration("nexwork")
        .get<PerformanceProfileSetting>("performanceProfile", "auto");
      const profile = resolvePerformanceProfile(configuredProfile);
      const budget = getPerformanceBudget(profile);
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Nexwork: scanning workspace", cancellable: true },
        async (_progress, token) => {
          const cancellation = token.onCancellationRequested(() => controller.abort());
          try {
            if (token.isCancellationRequested) controller.abort();
            throwIfScanCancelled(controller.signal);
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
            this.showScanSummary(report, dependencies);
            await this.postReport(report, dependencies, plan, environmentInventory);
            scanCompleted = true;
            if (!dashboardWasOpen) {
              await vscode.window.showInformationMessage(
                `Nexwork scan complete: ${report.projects.length} projects and ${dependencies.summary.total} dependencies analysed.`
              );
            }
          } catch (error) {
            if (controller.signal.aborted || isAbortError(error)) {
              this.updateStatusBar("$(circle-slash) Nexwork: Cancelled", "The previous workspace scan was cancelled. Click to scan again.", "nexwork.scanWorkspace");
              const webview = this.getWebview();
              await webview?.postMessage({ type: "scan-cancelled" });
              if (!webview) void vscode.window.showInformationMessage("Nexwork workspace scan cancelled.");
            } else {
              this.updateStatusBar("$(warning) Nexwork: Scan failed", "The previous workspace scan failed. Click to retry.", "nexwork.scanWorkspace");
              await this.postError(error instanceof Error ? error.message : "Workspace scan failed.");
            }
          } finally {
            cancellation.dispose();
          }
        }
      );
      return scanCompleted;
    } finally {
      if (this.scanController === controller) this.scanController = undefined;
    }
  }

  cancelScan(): void {
    this.scanController?.abort();
  }

  async searchWorkspaceFiles(): Promise<void> {
    if (!vscode.workspace.workspaceFolders?.length) {
      await vscode.window.showInformationMessage("Open a folder or workspace before searching files.");
      return;
    }
    const rawQuery = await vscode.window.showInputBox({
      title: "Search Files",
      prompt: "Search file names or workspace-relative path fragments.",
      placeHolder: "package.json, .ts, src/main..."
    });
    if (rawQuery === undefined || rawQuery.trim().length === 0) return;
    const query = normalizeFileSearchQuery(rawQuery);
    if (!query) {
      await vscode.window.showWarningMessage("Enter a file name, extension or path fragment.");
      return;
    }

    let wasCancelled = false;
    let files: readonly vscode.Uri[];
    try {
      files = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Window,
          title: "Searching files",
          cancellable: true
        },
        async (_progress, token) => {
          wasCancelled = token.isCancellationRequested;
          const cancellation = token.onCancellationRequested(() => { wasCancelled = true; });
          try {
            return await this.fileTreeSource.searchFiles(query, 300, token);
          } finally {
            cancellation.dispose();
          }
        }
      );
    } catch (error) {
      if (wasCancelled) return;
      const message = error instanceof Error ? error.message : "Unknown search error.";
      await vscode.window.showWarningMessage("File search could not be completed: " + message);
      return;
    }
    if (wasCancelled) return;
    if (files.length === 0) {
      await vscode.window.showInformationMessage('No file or path matched "' + query + '".');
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
      title: "File Results",
      placeHolder: 'Choose a file matching "' + query + '" (' + files.length + (files.length === 300 ? "+" : "") + " results)",
      matchOnDescription: true,
      matchOnDetail: true
    });
    if (!selected) return;
    const document = await vscode.workspace.openTextDocument(selected.uri);
    await vscode.window.showTextDocument(document, { preview: true });
  }
  private enqueueWebviewMessage(message: unknown, source: vscode.Webview): void {
    // A scan or execution occupies the serialized request queue until it
    // finishes. Cancellation must bypass that queue or it cannot stop the
    // operation currently holding it.
    if (isCancellationMessage(message)) {
      if (message.type === "cancel-scan") this.cancelScan();
      else this.cancelExecution();
      return;
    }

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
    } else if (message.type === "approve-and-run") {
      await this.approveAndRun(message.planId);
    } else if (message.type === "cancel-execution") {
      this.executionCoordinator.cancel();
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
    if (this.executionActive || this.scanController) {
      void vscode.window.showInformationMessage(
        "Wait for the current workspace operation to finish before running checks."
      );
      return;
    }
    const plan = this.setupPlanner.retrievePlan(planId);
    if (!plan) {
      await this.postError("The requested plan was not found.");
      return;
    }
    if (plan.stale) {
      await this.postError("The requested plan is stale. Regenerate the plan before continuing.");
      return;
    }
    this.executionActive = true;
    try {
      const run = await this.executionCoordinator.executePlan({
        plan,
        workspaceId: createWorkspaceIdentity(plan.workspaceRoot),
        preflightOnly: true,
        onProgress: async (progress) => this.postExecutionProgress(progress)
      });
      if (run.status === "blocked" && run.error?.includes("workspace changed after the plan was generated")) {
        await this.markPlanStale(plan);
      }
      await this.postExecutionResult(run);
    } catch (error) {
      await this.postError(error instanceof Error ? error.message : "Preflight failed.");
    } finally {
      this.executionActive = false;
    }
  }

  private async approveAndRun(planId: string): Promise<void> {
    if (this.executionActive || this.scanController) {
      void vscode.window.showInformationMessage(
        "Wait for the current workspace operation to finish before applying setup."
      );
      return;
    }
    if (!await this.ensureWorkspaceTrusted()) return;
    const plan = this.setupPlanner.retrievePlan(planId);
    if (!plan) {
      await this.postError("The requested plan was not found.");
      return;
    }
    if (plan.stale) {
      await this.postError("The requested plan is stale. Analyze the workspace again before applying changes.");
      return;
    }
    if (plan.executionOrder.length === 0) {
      await vscode.window.showInformationMessage("There are no included actions to run.");
      return;
    }

    const workspaceId = createWorkspaceIdentity(plan.workspaceRoot);
    // Every registered action has a bounded timeout (the longest is 15 minutes).
    // Batch approvals stay valid for the worst-case sequential plan duration,
    // then are revoked in finally as soon as this execution finishes.
    const batchApprovalLifetimeMs = Math.max(
      5 * 60 * 1000,
      plan.executionOrder.length * (16 * 60 * 1000)
    );
    const approvalRequests = plan.actions.flatMap((action) => {
      if (action.excluded) return [];
      const decision = this.executionPolicy.evaluate(action.operation);
      if (!decision.allowed || decision.approvalRequirement !== "explicit") return [];
      return [{
        workspaceId,
        planId: plan.id,
        planFingerprint: plan.stateFingerprint,
        actionId: action.id,
        operation: action.operation,
        risk: action.risk,
        scope: this.executionPolicy.approvalScope(action.operation),
        expiresInMs: batchApprovalLifetimeMs
      }];
    });
    this.approvalManager.revokeApprovals(plan.id);
    let run: ExecutionRun;
    this.executionActive = true;
    try {
      // One user confirmation creates separate, short-lived approvals bound to
      // each included action, operation, workspace and exact plan fingerprint.
      const approvals = this.approvalManager.createApprovals(approvalRequests);
      const elevatedHostConfirmed = process.platform === "linux" && process.getuid?.() === 0;
      run = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Nexwork: applying approved setup",
          cancellable: true
        },
        async (_progress, token) => {
          const controller = new AbortController();
          const cancellation = token.onCancellationRequested(() => controller.abort());
          try {
            return await this.executionCoordinator.executePlan({
              plan,
              workspaceId,
              preflightOnly: false,
              approvals,
              elevatedHostConfirmed,
              signal: controller.signal,
              onProgress: async (progress) => this.postExecutionProgress(progress)
            });
          } finally {
            cancellation.dispose();
          }
        }
      );
    } catch (error) {
      await this.postError(error instanceof Error ? error.message : "Unable to start the approved setup.");
      return;
    } finally {
      this.approvalManager.revokeApprovals(plan.id);
      this.executionActive = false;
    }

    if (run.status === "blocked" && run.error?.includes("workspace changed after the plan was generated")) {
      await this.markPlanStale(plan);
    }
    const changedWorkspace = run.operations.some((operation) => {
      const action = plan.actions.find((candidate) => candidate.id === operation.actionId);
      const mayHaveChangedWorkspace = operation.status === "succeeded" ||
        operation.commandCompleted === true ||
        operation.setupOperationCompleted === true ||
        (operation.affectedFiles?.length ?? 0) > 0;
      return Boolean(action && mayHaveChangedWorkspace &&
        action.operation.kind !== "read-only-check" &&
        action.operation.kind !== "compiler-detection" &&
        action.operation.kind !== "manual-review");
    });
    if (changedWorkspace) {
      await this.getWebview()?.postMessage({ type: "execution-finalizing" });
      const refreshed = await this.scanWorkspace();
      if (!refreshed) await this.markPlanStale(plan);
    }
    await this.postExecutionResult(run);
    await this.postHistory();
  }

  async runPreflightCommand(planId: string): Promise<void> {
    await this.runPreflight(planId);
  }

  cancelExecution(): void {
    // The execution result confirms cancellation after the coordinator has
    // stopped active work and completed its cleanup.
    this.executionCoordinator.cancel();
  }

  async getHistoryRecords(): Promise<OperationJournalRecord[]> {
    await this.journal.recoverInterrupted?.(new Date().toISOString());
    return this.journal.list();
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

  private async postExecutionProgress(progress: ExecutionProgress): Promise<void> {
    await this.getWebview()?.postMessage({ type: "execution-progress", progress });
  }

  private async postExecutionResult(run: ExecutionRun): Promise<void> {
    await this.getWebview()?.postMessage({ type: "execution-result", run });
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
    if (!roots || roots.length === 0) return false;
    // Validate the workspace and dependency plan once before this execution run.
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
    if (plan.repair) {
      const platform = resolveEnvironmentPlatform();
      if (plan.repair.platform !== platform || plan.repair.architecture !== process.arch) return false;
    }
    return true;
  }

  private async isProvisionActionCurrent(
    plan: SetupPlan,
    action: SetupPlan["actions"][number],
    signal?: AbortSignal
  ): Promise<boolean> {
    throwIfScanCancelled(signal);
    if (action.operation.kind !== "environment-provision" || !plan.repair) return false;
    const platform = resolveEnvironmentPlatform();
    if (plan.repair.platform !== platform || plan.repair.architecture !== process.arch) return false;
    const configuredProfile = vscode.workspace.getConfiguration("nexwork")
      .get<PerformanceProfileSetting>("performanceProfile", "auto");
    const profile = resolvePerformanceProfile(configuredProfile);
    const operation = action.operation;
    const requirement = plan.repair.requirements.find((item) => item.entryId === operation.entryId);
    const pathInventory = await discoverPathExecutables({ profile, ...(signal ? { signal } : {}) });
    throwIfScanCancelled(signal);
    const freshPathFingerprint = computePathFingerprint({
      generatedAt: "",
      workspaceRoot: plan.workspaceRoot,
      observations: pathInventory.observations,
      probes: [],
      matches: [],
      unmatched: [],
      ambiguous: [],
      warnings: [],
      truncated: pathInventory.truncated,
      summary: { observedNames: 0, recognizedObservations: 0, unrecognizedObservations: 0, ambiguousObservations: 0, matchedEntries: 0 }
    });
    const relevantEntryIds = new Set([
      operation.entryId,
      operation.catalogEntryId ?? operation.entryId,
      ...(requirement?.alternatives ?? [])
    ]);
    const probeIdsToRun = new Set<string>();
    const entryByProbe = new Map<string, Array<{ entryId: string; entryName: string }>>();
    for (const entryId of relevantEntryIds) {
      const catalogEntry = findCatalogEntry(entryId);
      for (const probeId of catalogEntry?.probeIds ?? []) {
        const probeStep = catalogEntry?.guides[platform].steps.find(
          (step): step is Extract<EnvironmentGuideStep, { kind: "probe" }> =>
            step.kind === "probe" && step.probeId === probeId
        );
        const probeSupported = Boolean(
          probeStep && (!probeStep.platforms || probeStep.platforms.includes(platform as EnvironmentPlatform))
        );
        if (!probeSupported) continue;
        probeIdsToRun.add(probeId);
        const targets = entryByProbe.get(probeId) ?? [];
        if (!targets.some((item) => item.entryId === entryId)) {
          targets.push({ entryId, entryName: catalogEntry?.name ?? operation.displayName });
        }
        entryByProbe.set(probeId, targets);
      }
    }
    const providerEntryId = operation.catalogEntryId ?? operation.entryId;
    for (const probeId of operation.probeIds) {
      probeIdsToRun.add(probeId);
      const targets = entryByProbe.get(probeId) ?? [];
      if (!targets.some((item) => item.entryId === providerEntryId)) {
        targets.push({ entryId: providerEntryId, entryName: operation.displayName });
      }
      entryByProbe.set(probeId, targets);
    }
    const freshProbes: EnvironmentInventoryReport["probes"] = [];
    for (const probeId of probeIdsToRun) {
      throwIfScanCancelled(signal);
      const check = await this.toolchainProbe.probeTool(probeId, plan.workspaceRoot, undefined, signal);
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
      workspaceRoot: plan.workspaceRoot,
      observations: pathInventory.observations,
      probes: freshProbes,
      matches: [],
      unmatched: [],
      ambiguous: [],
      warnings: [],
      truncated: pathInventory.truncated,
      summary: { observedNames: 0, recognizedObservations: 0, unrecognizedObservations: 0, ambiguousObservations: 0, matchedEntries: 0 }
    };
    const expected = plan.repair.actionInventoryFingerprints?.[action.id];
    if (!expected) return false;
    const currentFingerprint = computeActionInventoryFingerprint(
      operation.entryId,
      operation.manager,
      freshMiniInventory,
      platform,
      process.arch,
      freshPathFingerprint,
      requirement?.alternatives ?? []
    );
    throwIfScanCancelled(signal);
    return currentFingerprint === expected;
  }

  private async postError(message: string): Promise<void> {
    await this.getWebview()?.postMessage({ type: "scan-error", message });
  }

  private getWebview(): vscode.Webview | undefined {
    return this.responseWebview ?? this.view?.webview;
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
