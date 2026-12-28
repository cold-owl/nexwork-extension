import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  ApprovalManager,
  EnvironmentProvisioner,
  PROVISIONING_CATALOG,
  ENVIRONMENT_CATALOG,
  buildPackageCommand,
  resolveEnvironmentPlatform,
  buildEnvironmentInventory,
  combineScanReports,
  probeEnvironmentInventory,
  discoverPathExecutables,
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
  createPlanStateFingerprint,
  createWorkspaceIdentity,
  type DependencyAnalysisReport,
  type EnvironmentInventoryReport,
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

export class NexworkDashboardProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "nexwork.dashboard";
  private view?: vscode.WebviewView;
  private panel: vscode.WebviewPanel | undefined;
  private messageQueue: Promise<void> = Promise.resolve();
  private responseWebview: vscode.Webview | undefined;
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
        planStateValidator: async (plan) => this.isPlanCurrent(plan)
      })
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.configureWebview(view.webview);
    view.webview.onDidReceiveMessage((message: unknown) => this.enqueueWebviewMessage(message, view.webview));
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
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")]
      }
    );
    this.panel = panel;
    panel.onDidDispose(() => { this.panel = undefined; });
    this.configureWebview(panel.webview);
    panel.webview.onDidReceiveMessage((message: unknown) => this.enqueueWebviewMessage(message, panel.webview));
  }

  async scanWorkspace(): Promise<void> {
    if (!this.getWebview()) {
      this.openDashboard();
    }
    const roots = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath);
    if (!roots || roots.length === 0) {
      await this.postError("Open a workspace folder before scanning.");
      return;
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Nexwork: scanning workspace", cancellable: false },
      async () => {
        try {
          const reports = await Promise.all(roots.map((root) => this.scanner.scan(root)));
          const report = combineScanReports(reports);
          const dependencies = await this.dependencyAnalyzer.analyze(report);
          const plan = this.setupPlanner.generatePlan(report, dependencies);
          const pathInventory = await discoverPathExecutables();
          const discoveredInventory = buildEnvironmentInventory(report, dependencies, pathInventory);
          const environmentInventory = await probeEnvironmentInventory(
            discoveredInventory,
            undefined,
            this.toolchainProbe
          );
          this.lastScanState = { report, dependencies, plan, environmentInventory };
          await this.postReport(report, dependencies, plan, environmentInventory);
        } catch (error) {
          await this.postError(error instanceof Error ? error.message : "Workspace scan failed.");
        }
      }
    );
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
    const observedExecutables = new Set(state.environmentInventory.observations
      .filter((observation) => observation.source === "executable")
      .map((observation) => observation.name.toLowerCase()));
    const provisionable = PROVISIONING_CATALOG.filter((definition) => {
      const match = state.environmentInventory.matches.find((item) => item.entryId === definition.entryId);
      const target = definition.packages[platform];
      if (!match || !target || !observedExecutables.has(target.manager)) return false;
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
    const requirements = await Promise.all(selected.map(async (item) => {
      const entryId = item.description!;
      const version = await detectRuntimeVersionConstraint(state.report, entryId);
      return { entryId, ...(version ? { version } : {}) };
    }));
    const installedEntryIds = state.environmentInventory.matches
      .map((match) => match.entryId)
      .filter((entryId) => {
        const probes = state.environmentInventory.probes.filter((probe) => probe.entryId === entryId);
        return probes.length > 0 && probes.every((probe) => probe.status === "available");
      });
    const provisioner = new EnvironmentProvisioner({ processRunner: this.processRunner });
    const graph = provisioner.resolve(requirements, platform, installedEntryIds);
    if (!graph.valid) {
      const details = graph.unresolved.map((item) => `${item.entryId}: ${item.reason}`).join("\n");
      await vscode.window.showWarningMessage(
        `Nexwork cannot safely provision this selection. ${details}`,
        { modal: true }
      );
      return;
    }
    const results = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Nexwork: provisioning environment",
        cancellable: true
      },
      async (_progress, token) => {
        const controller = new AbortController();
        const cancellation = token.onCancellationRequested(() => controller.abort());
        try {
          return await provisioner.execute(graph, {
            workspaceRoot: state.report.workspaceRoot,
            elevatedHostConfirmed: process.platform === "linux" && process.getuid?.() === 0,
            signal: controller.signal,
            approve: async ({ action, summary }) => {
              const choice = await vscode.window.showWarningMessage(
                `Install ${action.displayName}?`,
                { modal: true, detail: summary },
                "Approve installation"
              );
              return choice === "Approve installation";
            },
            verify: async (action) => {
              const entry = ENVIRONMENT_CATALOG.find((candidate) => candidate.id === action.entryId);
              const probes = entry?.probeIds ?? [];
              if (probes.length === 0) {
                return { verified: false, details: "No registered read-only verification probe exists for this catalogue entry." };
              }
              const checks = await Promise.all(probes.map((probeId) =>
                this.toolchainProbe.probeTool(probeId, state.report.workspaceRoot, undefined, controller.signal)
              ));
              const verified = checks.every((check) => check.status === "available");
              return {
                verified,
                details: checks.map((check) => `${check.tool}: ${check.status}`).join("; ")
              };
            },
            onResult: async (result) => {
              const action = graph.actions.find((candidate) => candidate.id === result.actionId);
              if (!action) return;
              const processResult = result.process;
              const startedAt = processResult?.startedAt ?? new Date().toISOString();
              const finishedAt = processResult?.finishedAt ?? new Date().toISOString();
              const command = buildPackageCommand(action);
              const record: OperationJournalRecord = {
                schemaVersion: 1,
                operationId: `environment-${result.actionId}-${Date.now()}`,
                planId: state.plan.id,
                actionId: result.actionId,
                workspaceId: createWorkspaceIdentity(state.report.workspaceRoot),
                operationType: "environment-provisioning",
                startedAt,
                finishedAt,
                executable: processResult?.resolvedExecutable ?? command.executable,
                args: command.args,
                cwd: state.report.workspaceRoot,
                status: result.status === "succeeded" ? "succeeded" :
                  result.status === "failed" ? "failed" :
                    result.status === "cancelled" ? "cancelled" :
                      result.status === "awaiting-approval" ? "awaiting-approval" : "blocked",
                ...(processResult?.exitCode !== undefined ? { exitCode: processResult.exitCode } : {}),
                ...(processResult ? { durationMs: processResult.durationMs } : {}),
                commandCompleted: processResult?.status === "succeeded",
                setupOperationCompleted: result.status === "succeeded",
                verificationStatus: result.status === "succeeded" ? "verified" :
                  processResult?.status === "succeeded" ? "failed" : "unavailable",
                verificationDetails: result.details,
                stdout: processResult?.stdout ?? "",
                stderr: processResult?.stderr ?? "",
                ...(result.status !== "succeeded" ? { error: result.details } : {}),
                affectedFiles: [],
                reversibility: "irreversible"
              };
              await this.journal.append(record);
            }
          });
        } finally {
          cancellation.dispose();
        }
      }
    );
    const succeeded = results.filter((result) => result.status === "succeeded").length;
    const failed = results.length - succeeded;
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

  private async isPlanCurrent(plan: SetupPlan): Promise<boolean> {
    const roots = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath);
    if (!roots || roots.length === 0) {
      return false;
    }
    const reports = await Promise.all(roots.map((root) => this.scanner.scan(root)));
    const report = combineScanReports(reports);
    const dependencies = await this.dependencyAnalyzer.analyze(report);
    return createPlanStateFingerprint(report, dependencies) === plan.stateFingerprint;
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


async function detectRuntimeVersionConstraint(
  report: ScanReport,
  entryId: string
): Promise<string | undefined> {
  const relevantKinds: Readonly<Record<string, readonly string[]>> = {
    "runtime.node": ["node-version", "package-json"],
    "runtime.python": ["python-version", "pyproject"],
    "runtime.rust": ["rust-toolchain"],
    "runtime.go": ["go-mod"],
    "runtime.dotnet": ["global-json"],
    "runtime.java": ["maven", "gradle"]
  };
  const kinds = relevantKinds[entryId];
  if (!kinds) return undefined;
  for (const project of report.projects) {
    for (const manifest of project.manifests) {
      if (!kinds.includes(manifest.kind)) continue;
      const target = path.resolve(project.root, manifest.path);
      const relative = path.relative(path.resolve(project.root), target);
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      let content: string;
      try {
        content = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.file(target)));
      } catch {
        continue;
      }
      if (manifest.kind === "node-version" || manifest.kind === "python-version") {
        const value = content.trim();
        if (value) return value;
      }
      if (manifest.kind === "package-json") {
        try {
          const parsed: unknown = JSON.parse(content);
          if (typeof parsed === "object" && parsed !== null &&
              "engines" in parsed && typeof parsed.engines === "object" &&
              parsed.engines !== null && "node" in parsed.engines &&
              typeof parsed.engines.node === "string" && parsed.engines.node.trim()) {
            return parsed.engines.node.trim();
          }
        } catch {
          // Invalid manifests are handled by the existing scanner/planner diagnostics.
        }
      }
      if (manifest.kind === "pyproject") {
        const match = /requires-python\s*=\s*["']([^"']+)["']/u.exec(content);
        if (match?.[1]) return match[1];
      }
      if (manifest.kind === "rust-toolchain") {
        const match = /channel\s*=\s*["']([^"']+)["']/u.exec(content);
        if (match?.[1]) return match[1];
        const plainToolchain = content.trim();
        if (plainToolchain && !plainToolchain.startsWith("[")) return plainToolchain;
      }
      if (manifest.kind === "go-mod") {
        const match = /^\s*go\s+([0-9.]+)/mu.exec(content);
        if (match?.[1]) return match[1];
      }
      if (manifest.kind === "global-json") {
        try {
          const parsed: unknown = JSON.parse(content);
          if (typeof parsed === "object" && parsed !== null &&
              "sdk" in parsed && typeof parsed.sdk === "object" &&
              parsed.sdk !== null && "version" in parsed.sdk &&
              typeof parsed.sdk.version === "string") return parsed.sdk.version;
        } catch {
          // Invalid manifests are handled by the existing scanner/planner diagnostics.
        }
      }
      if (manifest.kind === "maven" || manifest.kind === "gradle") {
        const match = /(?:JavaLanguageVersion\.of|<maven\.compiler\.(?:release|source|target)>)[(>\s]*["']?([0-9.]+)/u.exec(content);
        if (match?.[1]) return match[1];
      }
    }
  }
  return undefined;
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
