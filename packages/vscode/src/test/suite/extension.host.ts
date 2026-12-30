import assert from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { NexworkDashboardProvider } from "../../providers/dashboardProvider.js";
import { NexworkFileTreeProvider, VsCodeFileTreeSource } from "../../providers/fileTreeProvider.js"; 
import type { FileTreeSource } from "../../providers/fileTreeProvider.js";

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
    assert.deepEqual(nexworkViewIds, ["nexwork.dashboard", "nexwork.files"], "Nexwork should expose only the primary Dashboard and optional Files view.");
    assert.ok(
      pkg.contributes?.views?.nexwork?.some((item) => item.id === "nexwork.files"),
      "Nexwork Files tree contribution is missing."
    );
    assert.ok(
      pkg.contributes?.commands?.some((item) => item.command === "nexwork.refreshFiles"),
      "Nexwork file tree refresh command is missing."
    );
    assert.ok(
      pkg.contributes?.commands?.some((item) => item.command === "nexwork.searchWorkspaceFiles"),
      "Nexwork workspace file search command is missing."
    );
    const searchCommand = pkg.contributes?.commands?.find((item) => item.command === "nexwork.searchWorkspaceFiles");
    const refreshCommand = pkg.contributes?.commands?.find((item) => item.command === "nexwork.refreshFiles");
    assert.equal(searchCommand?.icon, "$(search)", "Files search should have a clear search icon.");
    assert.equal(refreshCommand?.icon, "$(refresh)", "Files refresh should have a clear refresh icon.");
    const contributedCommandIds = pkg.contributes?.commands?.map((item) => item.command) ?? [];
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
    assert.ok(dashboardWelcome?.contents.includes("command:nexwork.scanWorkspace"), "Dashboard welcome should offer the initial scan.");
    assert.ok(!dashboardWelcome?.contents.includes("Open Full Dashboard"), "The duplicate full-dashboard action should be removed.");
    const filesWelcome = pkg.contributes?.viewsWelcome?.find((item) => item.view === "nexwork.files");
    assert.ok(filesWelcome?.contents.includes("Search and refresh are in the view toolbar"), "Files welcome text should direct users to the existing toolbar actions.");
    assert.ok(!filesWelcome?.contents.includes("command:nexwork.refreshFiles"), "Files refresh should not be duplicated as a welcome action.");
    assert.ok(!filesWelcome?.contents.includes("command:nexwork.searchWorkspaceFiles"), "Files search should not be duplicated as a welcome action.");
    const performanceSetting = pkg.contributes?.configuration?.properties?.["nexwork.performanceProfile"];
    const executableRootsSetting = pkg.contributes?.configuration?.properties?.["nexwork.trustedExecutableRoots"];
    assert.equal(performanceSetting?.default, "auto", "Automatic performance selection should remain the default.");
    assert.equal(performanceSetting?.scope, "window", "Performance profile should remain a window setting.");
    assert.ok(performanceSetting?.markdownDescription?.includes("Auto is recommended"), "Performance setting should explain the recommended default.");
    assert.equal(executableRootsSetting?.scope, "machine", "Executable trust must remain machine-scoped.");
    assert.equal(executableRootsSetting?.items?.type, "string", "Executable trust entries should remain explicit path strings.");
    assert.ok(executableRootsSetting?.markdownDescription?.includes("Advanced"), "Executable trust should be clearly marked as advanced.");
    const fileTitleCommands = pkg.contributes?.menus?.["view/title"]
      ?.filter((item) => item.when === "view == nexwork.files")
      .map((item) => item.command) ?? [];
    assert.ok(fileTitleCommands.includes("nexwork.refreshFiles"), "Files toolbar refresh action is missing.");
    assert.ok(fileTitleCommands.includes("nexwork.searchWorkspaceFiles"), "Files toolbar search action is missing.");
    const fileContextMenu = pkg.contributes?.menus?.["view/item/context"] ?? [];
    assert.ok(
      fileContextMenu.some((item) =>
        item.command === "nexwork.revealFile" &&
        item.when?.includes("nexworkFileFolder") &&
        item.when.includes("nexworkFile")
      ),
      "Files tree reveal action should be available on both files and folders."
    );
    log("activity-bar-contributions: passed");

    // 2b. Native Files tree browses only the expanded directory.
    const fileWorkspace = vscode.workspace.workspaceFolders?.[0];
    assert.ok(fileWorkspace, "The Extension Host fixture workspace is missing.");
    const fileFixturePath = path.join(
      fileWorkspace!.uri.fsPath,
      "nexwork-file-tree-fixture-" + String(Date.now())
    );
    const fileTreeProvider = new NexworkFileTreeProvider();
    try {
      await fs.mkdir(path.join(fileFixturePath, "nested"), { recursive: true });
      await fs.writeFile(path.join(fileFixturePath, "root.txt"), "root");
      await fs.writeFile(path.join(fileFixturePath, "nested", "child.txt"), "child");
      const searchableName = "nexwork-search-fixture-" + String(Date.now()) + ".txt";
      await fs.writeFile(path.join(fileFixturePath, searchableName), "search");

      const fileSource = new VsCodeFileTreeSource();
      const searchCancellation = new vscode.CancellationTokenSource();
      try {
        const searchResults = await fileSource.searchFiles(
          searchableName.replace(/\.txt$/u, ""),
          10,
          searchCancellation.token
        );
        assert.ok(
          searchResults.some((uri) => uri.fsPath === path.join(fileFixturePath, searchableName)),
          "The shared file source did not return the workspace filename search result."
        );
        const searchableFolder = "nexwork-search-path-" + String(Date.now());
        const searchablePath = path.join(fileFixturePath, searchableFolder, "deeper");
        const nestedSearchTarget = path.join(searchablePath, "nested-path-target.txt");
        await fs.mkdir(searchablePath, { recursive: true });
        await fs.writeFile(nestedSearchTarget, "nested search");
        const folderResults = await fileSource.searchFiles(searchableFolder, 10, searchCancellation.token);
        assert.ok(folderResults.some((uri) => uri.fsPath === nestedSearchTarget), "Searching a folder-name fragment should return files inside matching folders.");
        const pathQuery = [searchableFolder, "deeper", "nested-path-target"].join(path.sep);
        const pathResults = await fileSource.searchFiles(pathQuery, 10, searchCancellation.token);
        assert.ok(pathResults.some((uri) => uri.fsPath === nestedSearchTarget), "Searching a path fragment should support the host operating system's separators.");
      } finally {
        searchCancellation.dispose();
      }

      const fileRoots = await fileTreeProvider.getChildren();
      const fileRoot = fileRoots.find((item) =>
        item.resourceUri?.fsPath === fileWorkspace!.uri.fsPath
      );
      assert.ok(fileRoot, "Files tree did not expose the workspace folder.");
      const rootEntries = await fileTreeProvider.getChildren(fileRoot!);
      const fixtureFolder = rootEntries.find((item) => item.resourceUri?.fsPath === fileFixturePath);
      assert.ok(fixtureFolder, "Files tree did not expose the immediate child folder.");
      assert.equal(fixtureFolder!.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
      assert.equal(rootEntries.some((item) => item.label === "root.txt" || item.label === "child.txt"), false,
        "Files tree eagerly traversed a child folder.");

      const fixtureEntries = await fileTreeProvider.getChildren(fixtureFolder!);
      const rootFile = fixtureEntries.find((item) => item.label === "root.txt");
      const nestedFolder = fixtureEntries.find((item) => item.resourceUri?.fsPath === path.join(fileFixturePath, "nested"));
      assert.ok(rootFile, "Files tree did not expose the fixture folder's immediate file.");
      assert.ok(nestedFolder, "Files tree did not expose the nested directory.");
      assert.equal(fixtureEntries.some((item) => item.label === "child.txt"), false,
        "Files tree eagerly traversed a nested folder.");

      const nestedEntries = await fileTreeProvider.getChildren(nestedFolder!);
      const nestedFile = nestedEntries.find((item) => item.label === "child.txt");
      assert.ok(nestedFile, "Files tree did not expose nested files after the folder was expanded.");
      assert.equal(nestedFile!.command?.command, "vscode.open");
      assert.equal(nestedFile!.resourceUri?.fsPath, path.join(fileFixturePath, "nested", "child.txt"));
      log("lazy-files-tree-navigation: passed");
    } finally {
      fileTreeProvider.dispose();
      await fs.rm(fileFixturePath, { recursive: true, force: true });
    }

    // 2c. Large folders can be paged in bounded batches without a full index.
    const pageRoot = vscode.Uri.file(path.join(fileWorkspace!.uri.fsPath, ".nexwork-pagination-fixture"));
    const pageFolder = vscode.Uri.joinPath(pageRoot, "large");
    let pageReads = 0;
    const pageSource: FileTreeSource = {
      getRoots: () => [{ name: "Pagination Fixture", uri: pageRoot }],
      readDirectory: async (uri) => {
        pageReads += 1;
        if (uri.toString() === pageRoot.toString()) {
          return [["large", vscode.FileType.Directory]];
        }
        return Array.from({ length: 5 }, (_, index) => [
          "entry-" + String(index + 1) + ".txt",
          vscode.FileType.File
        ] as [string, vscode.FileType]);
      },
      searchFiles: async () => []
    };
    const pagedFileTree = new NexworkFileTreeProvider(pageSource, 2);
    try {
      const roots = await pagedFileTree.getChildren();
      const largeFolder = (await pagedFileTree.getChildren(roots[0]!))[0];
      assert.ok(largeFolder?.resourceUri);
      const firstPage = await pagedFileTree.getChildren(largeFolder!);
      assert.equal(firstPage.length, 3, "First page should show two entries plus the load-more row.");
      assert.equal(firstPage[2]?.command?.command, "nexwork.loadMoreFiles");
      pagedFileTree.loadMore(largeFolder!.resourceUri);
      const secondPage = await pagedFileTree.getChildren(largeFolder!);
      assert.equal(secondPage.length, 5, "Second page should expose four entries plus one load-more row.");
      pagedFileTree.loadMore(largeFolder!.resourceUri);
      const finalPage = await pagedFileTree.getChildren(largeFolder!);
      assert.equal(finalPage.length, 5, "Final page should expose all entries without a load-more row.");
      assert.equal(pageReads, 2, "Each directory should be read once per refresh, regardless of pagination.");
      log("large-folder-pagination: passed");
    } finally {
      pagedFileTree.dispose();
    }

    // 2d. Concurrent expansion requests share one filesystem enumeration.
    let concurrentReads = 0;
    const concurrentSource: FileTreeSource = {
      getRoots: () => [{ name: "Concurrent Fixture", uri: pageRoot }],
      readDirectory: async (uri) => {
        concurrentReads += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (uri.toString() === pageRoot.toString()) {
          return [["shared", vscode.FileType.Directory]];
        }
        return [["shared.txt", vscode.FileType.File]];
      },
      searchFiles: async () => []
    };
    const concurrentTree = new NexworkFileTreeProvider(concurrentSource, 10);
    try {
      const concurrentRoot = (await concurrentTree.getChildren())[0]!;
      const sharedFolder = (await concurrentTree.getChildren(concurrentRoot))[0]!;
      const [firstExpansion, secondExpansion] = await Promise.all([
        concurrentTree.getChildren(sharedFolder),
        concurrentTree.getChildren(sharedFolder)
      ]);
      assert.deepEqual(
        firstExpansion.map((item) => item.label),
        secondExpansion.map((item) => item.label),
        "Concurrent expansion requests should receive the same directory snapshot."
      );
      assert.equal(concurrentReads, 2, "The workspace root and shared folder should each be enumerated once.");
      concurrentTree.refresh();
      await concurrentTree.getChildren(sharedFolder);
      assert.equal(concurrentReads, 3, "Refreshing should invalidate the cached directory snapshot.");
      log("concurrent-files-directory-read-deduplication: passed");
    } finally {
      concurrentTree.dispose();
    }

    // 2e. Refresh fences off an older in-flight directory snapshot.
    let releaseOldRead!: () => void;
    let staleReadCount = 0;
    const staleReadGate = new Promise<void>((resolve) => { releaseOldRead = resolve; });
    const staleSource: FileTreeSource = {
      getRoots: () => [{ name: "Refresh Fixture", uri: pageRoot }],
      readDirectory: async (uri) => {
        if (uri.toString() === pageRoot.toString()) {
          return [["refresh-target", vscode.FileType.Directory]];
        }
        staleReadCount += 1;
        if (staleReadCount === 1) {
          await staleReadGate;
          return [["old-snapshot.txt", vscode.FileType.File]];
        }
        return [["fresh-snapshot.txt", vscode.FileType.File]];
      },
      searchFiles: async () => []
    };
    const staleTree = new NexworkFileTreeProvider(staleSource, 10);
    try {
      const staleRoot = (await staleTree.getChildren())[0]!;
      const refreshTarget = (await staleTree.getChildren(staleRoot))[0]!;
      const oldExpansion = staleTree.getChildren(refreshTarget);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(staleReadCount, 1, "The initial directory read should be in flight.");
      staleTree.refresh();
      const freshExpansion = await staleTree.getChildren(refreshTarget);
      assert.ok(freshExpansion.some((item) => item.label === "fresh-snapshot.txt"));
      releaseOldRead();
      const oldResult = await oldExpansion;
      assert.deepEqual(oldResult, [], "An expansion started before refresh must not publish stale entries.");
      assert.equal(staleReadCount, 2, "Refresh should permit a fresh read while the old request is still pending.");
      log("files-refresh-stale-read-fencing: passed");
    } finally {
      releaseOldRead();
      staleTree.dispose();
    }

    // 3. Open Dashboard focuses the canonical sidebar view without creating editor tabs.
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
