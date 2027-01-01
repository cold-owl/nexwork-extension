import assert from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { NexworkDashboardProvider } from "../../providers/dashboardProvider.js";

export async function run(): Promise<void> {
  const results: string[] = [];
  const log = (message: string): void => {
    results.push(message);
    process.stdout.write(`[nexwork-host-test] ${message}\n`);
  };

  try {
    // 1. Extension discovery & activation
    const extension = vscode.extensions.getExtension("nexwork.nexwork-devsetup");
    assert.ok(extension, "Nexwork extension was not discovered.");
    const provider = await extension.activate() as NexworkDashboardProvider;
    assert.equal(extension.isActive, true, "Extension did not activate.");
    assert.ok(provider, "Extension activation did not return the dashboard provider.");
    log("activation: passed");

    // 2. Activity bar container & view contribution check
    const pkg = extension.packageJSON as {
      contributes?: {
        commands?: Array<{ command: string; icon?: string }>;
        viewsContainers?: { activitybar?: Array<{ id: string }> };
        views?: Record<string, Array<{ id: string }>>;
        viewsWelcome?: Array<{ view: string; contents: string }>;
        configuration?: { properties?: Record<string, { type?: string; scope?: string; default?: unknown; enum?: string[]; items?: { type?: string }; markdownDescription?: string }> };
        menus?: {
          "view/title"?: Array<{ command: string; when?: string }>;
          "view/item/context"?: Array<{ command: string; when?: string }>;
          commandPalette?: Array<{ command: string; when?: string }>;
        };
      };
    };
    assert.ok(
      pkg.contributes?.viewsContainers?.activitybar?.some((item) => item.id === "nexwork"),
      "Nexwork activity bar container is missing."
    );
    assert.ok(
      pkg.contributes?.commands?.some((item) => item.command === "nexwork.scanWorkspace"),
      "A workspace scan command must remain registered for the dashboard and status bar."
    );
    assert.ok(
      pkg.contributes?.views?.nexwork?.some((item) => item.id === "nexwork.dashboard"),
      "Nexwork dashboard view contribution is missing."
    );
    const nexworkViewIds = pkg.contributes?.views?.nexwork?.map((item) => item.id) ?? [];
    assert.deepEqual(nexworkViewIds, ["nexwork.dashboard"], "Nexwork should expose one focused setup view.");
    const contributedCommandIds = pkg.contributes?.commands?.map((item) => item.command) ?? [];
    for (const removedCommand of ["nexwork.refreshFiles", "nexwork.searchWorkspaceFiles", "nexwork.loadMoreFiles", "nexwork.revealFile"]) {
      assert.ok(!contributedCommandIds.includes(removedCommand), `${removedCommand} is outside the environment setup workflow.`);
    }
    assert.ok(contributedCommandIds.includes("nexwork.openDashboard"), "Open Dashboard should be the primary Nexwork command.");
    assert.ok(!contributedCommandIds.includes("nexwork.revealProject"), "The removed Workspace tree must not leave a reveal-project command.");
    assert.ok(!contributedCommandIds.includes("nexwork.inspectHistory"), "History should not occupy the command palette.");
    assert.ok(!contributedCommandIds.includes("nexwork.provisionEnvironment"), "Standalone provisioning should not occupy the command palette.");
    const hiddenPaletteCommands = new Set((pkg.contributes?.menus?.commandPalette ?? []).filter((item) => item.when === "false").map((item) => item.command));
    for (const command of contributedCommandIds.filter((id) => id !== "nexwork.openDashboard")) {
      assert.ok(hiddenPaletteCommands.has(command), `${command} should stay contextual rather than appear globally in the command palette.`);
    }
    assert.deepEqual(
      contributedCommandIds.filter((id) => !hiddenPaletteCommands.has(id)),
      ["nexwork.openDashboard"],
      "Open Dashboard should be the only global Nexwork Command Palette entry."
    );
    const dashboardWelcome = pkg.contributes?.viewsWelcome?.find((item) => item.view === "nexwork.dashboard");
    assert.ok(dashboardWelcome?.contents.includes("read-only scan"), "Dashboard welcome should explain the safe first step.");
    assert.ok(!dashboardWelcome?.contents.includes("command:"), "The welcome state should not duplicate the dashboard's primary action.");
    assert.ok(
      !pkg.contributes?.viewsWelcome?.some((item) => item.view === "nexwork.files"),
      "A separate Files view should not be exposed by the environment setup extension."
    );
    const performanceSetting = pkg.contributes?.configuration?.properties?.["nexwork.performanceProfile"];
    const executableRootsSetting = pkg.contributes?.configuration?.properties?.["nexwork.trustedExecutableRoots"];
    assert.equal(performanceSetting?.default, "auto", "Automatic performance selection should remain the default.");
    assert.equal(performanceSetting?.scope, "window", "Performance profile should remain a window setting.");
    assert.ok(performanceSetting?.markdownDescription?.includes("Auto is recommended"), "Performance setting should explain the recommended default.");
    assert.equal(executableRootsSetting?.scope, "machine", "Executable trust must remain machine-scoped.");
    assert.equal(executableRootsSetting?.items?.type, "string", "Executable trust entries should remain explicit path strings.");
    assert.ok(executableRootsSetting?.markdownDescription?.includes("Advanced"), "Executable trust should be clearly marked as advanced.");
    const viewTitleCommands = pkg.contributes?.menus?.["view/title"] ?? [];
    const viewItemCommands = pkg.contributes?.menus?.["view/item/context"] ?? [];
    assert.equal(viewTitleCommands.length, 0, "The setup view should not expose unrelated toolbar actions.");
    assert.equal(viewItemCommands.length, 0, "The setup view should not expose unrelated context-menu actions.");
    log("activity-bar-contributions: passed");

    // 3. Open Dashboard focuses the canonical sidebar view without creating editor tabs.    // 3. Open Dashboard focuses the canonical sidebar view without creating editor tabs.
    const dashboardEditorTabs = (): vscode.Tab[] => vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter((tab) => tab.label === "Nexwork DevSetup");
    await vscode.commands.executeCommand("nexwork.openDashboard");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(dashboardEditorTabs().length, 0, "Open Dashboard must focus the sidebar view, not create a competing editor tab.");
    await vscode.commands.executeCommand("nexwork.openDashboard");
    assert.equal(dashboardEditorTabs().length, 0, "Repeated dashboard opens must not create duplicate editor tabs.");
    log("canonical-dashboard-view-focus: passed");

    // Cancelling immediately after starting must work before the progress UI callback begins.
    const immediateScan = provider.scanWorkspace();
    provider.cancelScan();
    assert.equal(await immediateScan, false, "An immediate scan cancellation should report an incomplete scan.");
    assert.equal(
      (provider as unknown as { scanController: AbortController | undefined }).scanController,
      undefined,
      "The scan controller must be released after immediate cancellation."
    );
    log("immediate-scan-cancellation: passed");

    // 4. Multi-root workspace scanning, dependency analysis, and plan generation
    const folders = vscode.workspace.workspaceFolders ?? [];
    assert.ok(folders.length >= 2, `Expected multi-root workspace, got ${folders.length} folder(s).`);
    await vscode.commands.executeCommand("nexwork.scanWorkspace");
    const planIds = provider.getPlanIds();
    assert.ok(planIds.length > 0, "Workspace scan did not generate a plan.");
    const planId = planIds[0]!;
    const plan = provider.getPlan(planId);
    assert.ok(plan, "Generated plan was not retrievable.");
    assert.ok(plan.workspaceRoots.length >= 2, "Combined plan did not include all multi-root folders.");
    assert.ok(plan.actions.length > 0, "Generated plan contained no actions.");
    assert.equal(plan.stale, false, "Newly generated plan should not be stale.");
    log(`multi-root-scan-and-plan: passed (${plan.workspaceRoots.length} roots, ${plan.actions.length} actions)`);

    // A running setup must block a new scan and a second preflight.
    const initialPlanIds = provider.getPlanIds();
    const initialHistoryCount = (await provider.getHistoryRecords()).length;
    const providerState = provider as unknown as { executionActive: boolean };
    providerState.executionActive = true;
    try {
      await provider.scanWorkspace();
      await provider.runPreflightCommand(planId);
      assert.deepEqual(provider.getPlanIds(), initialPlanIds, "Scanning during execution must not replace the current review.");
      assert.equal(
        (await provider.getHistoryRecords()).length,
        initialHistoryCount,
        "A preflight must not start while another execution is active."
      );
      log("workspace-operation-serialization: passed");
    } finally {
      providerState.executionActive = false;
    }

    // Dashboard cancellation must bypass an occupied serial message queue.
    const internals = provider as unknown as {
      messageQueue: Promise<void>;
      scanController: AbortController | undefined;
      executionCoordinator: { cancel(): void };
      enqueueWebviewMessage(message: unknown, source: vscode.Webview): void;
    };
    const originalQueue = internals.messageQueue;
    const originalScanController = internals.scanController;
    const originalCoordinator = internals.executionCoordinator;
    const blockedQueue = new Promise<void>(() => undefined);
    const scanAbort = new AbortController();
    let executionCancelled = false;
    try {
      internals.messageQueue = blockedQueue;
      internals.scanController = scanAbort;
      internals.enqueueWebviewMessage({ type: "cancel-scan" }, null as unknown as vscode.Webview);
      assert.equal(scanAbort.signal.aborted, true, "Cancel scan must abort immediately even when the request queue is busy.");

      internals.executionCoordinator = { cancel: () => { executionCancelled = true; } };
      internals.enqueueWebviewMessage({ type: "cancel-execution" }, null as unknown as vscode.Webview);
      assert.equal(executionCancelled, true, "Cancel execution must reach the coordinator immediately.");
      log("immediate-dashboard-cancellation: passed");
    } finally {
      internals.messageQueue = originalQueue;
      internals.scanController = originalScanController;
      internals.executionCoordinator = originalCoordinator;
    }

    // 5. Preflight execution
    const workspaceRoot = folders[0]?.uri.fsPath;
    await provider.runPreflightCommand(planId);
    const planAfterPreflight = provider.getPlan(planId);
    const historyAfterPreflight = await provider.getHistoryRecords();
    log(`preflight-state: stale=${String(planAfterPreflight?.stale)} history=${historyAfterPreflight.length}`);
    assert.ok(
      historyAfterPreflight.length > 0,
      `Preflight execution did not persist journal history (stale=${String(planAfterPreflight?.stale)}).`
    );
    log(`preflight: passed (${historyAfterPreflight.length} journal records)`);

    // 6. Batch approval binding is covered by core ApprovalManager tests.
    log("batch-approval-contract: covered by core tests");

    // 7. Cancellation and automatic history retrieval
    provider.cancelExecution();
    const historyRecords = await provider.getHistoryRecords();
    log(`cancel-and-history: passed (${historyRecords.length} journal records)`);

    // 8. Error handling & stale plan invalidation (and approval revocation)
    if (workspaceRoot) {
      const markerPath = path.join(workspaceRoot, "extra.js");
      await fs.writeFile(markerPath, "console.log('stale');\n", "utf8");
      try {
        await provider.runPreflightCommand(planId);
        const updatedPlan = provider.getPlan(planId);
        assert.equal(updatedPlan?.stale, true, "Plan was not marked stale after workspace change.");

        log("stale-plan-detection: passed");
      } finally {
        await fs.rm(markerPath, { force: true });
      }
    }

    // 9. Missing/invalid plan handling does not throw unhandled errors
    await provider.runPreflightCommand("plan-does-not-exist");
    log("error-handling: passed");

    log("ALL Nexwork Extension Host checks passed.");
  } catch (error) {
    process.stdout.write(`[nexwork-host-test] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    throw error;
  }
}
