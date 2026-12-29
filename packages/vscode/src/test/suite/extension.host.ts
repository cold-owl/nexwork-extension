import assert from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { DependencyAnalysisReport, ScanReport } from "@nexwork/core";
import type { NexworkDashboardProvider } from "../../providers/dashboardProvider.js";
import { NexworkWorkspaceTreeProvider } from "../../providers/workspaceTreeProvider.js";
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
        commands?: Array<{ command: string }>;
        viewsContainers?: { activitybar?: Array<{ id: string }> };
        views?: Record<string, Array<{ id: string }>>;
        menus?: {
          "view/title"?: Array<{ command: string; when?: string }>;
          "view/item/context"?: Array<{ command: string; when?: string }>;
        };
      };
    };
    assert.ok(
      pkg.contributes?.viewsContainers?.activitybar?.some((item) => item.id === "nexwork"),
      "Nexwork activity bar container is missing."
    );
    assert.ok(
      pkg.contributes?.views?.nexwork?.some((item) => item.id === "nexwork.dashboard"),
      "Nexwork dashboard view contribution is missing."
    );
    assert.ok(
      pkg.contributes?.views?.nexwork?.some((item) => item.id === "nexwork.workspace"),
      "Nexwork Workspace tree contribution is missing."
    );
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
    const workspaceTitleCommands = pkg.contributes?.menus?.["view/title"]
      ?.filter((item) => item.when === "view == nexwork.workspace")
      .map((item) => item.command) ?? [];
    assert.ok(workspaceTitleCommands.includes("nexwork.scanWorkspace"), "Workspace toolbar scan action is missing.");
    assert.ok(workspaceTitleCommands.includes("nexwork.searchWorkspaceFiles"), "Workspace toolbar search action is missing.");
    assert.ok(workspaceTitleCommands.includes("nexwork.openDashboard"), "Workspace toolbar dashboard action is missing.");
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

    // 2a. Native Workspace tree root and leaf semantics.
    const treeProvider = new NexworkWorkspaceTreeProvider();
    try {
      const treeRoots = treeProvider.getChildren();
      assert.equal(treeRoots.length, 1, "Workspace tree should expose its scan action before the first scan.");
      assert.equal(treeProvider.getChildren(treeRoots[0]!).length, 0, "Workspace scan action must be a leaf.");

      const treeWorkspaceRoot = path.resolve("nexwork-tree-fixture");
      const treeProjectRoot = path.join(treeWorkspaceRoot, "app");
      const packageJsonPath = path.join(treeProjectRoot, "package.json");
      const treeScanReport: ScanReport = {
        workspaceRoot: treeWorkspaceRoot,
        workspaceRoots: [treeWorkspaceRoot],
        scannedAt: "2026-12-29T00:00:00.000Z",
        projects: [{
          root: treeProjectRoot,
          languages: ["typescript"],
          manifests: [{
            kind: "package-json",
            path: packageJsonPath,
            name: "tree-fixture",
            confidence: "high"
          }],
          frameworks: ["React"],
          packageManagers: ["pnpm"]
        }, {
          root: path.join(treeWorkspaceRoot, "source-only"),
          languages: ["python"],
          manifests: [],
          frameworks: [],
          packageManagers: []
        }],
        languages: ["python", "typescript"],
        warnings: [],
        filesScanned: 1,
        directoriesScanned: 2,
        truncated: false,
        workspaceStateFingerprint: "tree-fixture-scan"
      };
      const treeDependencies: DependencyAnalysisReport = {
        analyzedAt: "2026-12-29T00:00:00.000Z",
        sourceScanFingerprint: "tree-fixture-scan",
        stateFingerprint: "tree-fixture-dependencies",
        projects: [{
          root: treeProjectRoot,
          packageManager: "pnpm",
          packageManagerSource: "lockfile",
          packageManagerConfidence: "high",
          dependencies: [{
            name: "react",
            declarations: [{
              type: "production",
              requestedRange: "^19.0.0",
              sourceKind: "package-json",
              sourceManifest: packageJsonPath
            }],
            types: ["production"],
            requestedRanges: ["^19.0.0"],
            sourceKinds: ["package-json"],
            sourceManifests: [packageJsonPath],
            packageManager: "pnpm",
            installedStatus: "unknown",
            lockfileStatus: "matched",
            status: "declared",
            duplicate: false,
            conflict: false,
            invalidRange: false,
            workspace: false,
            updateStatus: "unknown",
            compatibility: {
              runtime: { status: "unknown", details: [] },
              framework: { status: "unknown", details: [] }
            },
            lockfileVersion: "19.0.0"
          }],
          frameworks: ["React"],
          pythonEnvironmentStatus: "unknown",
          workspaceMembers: [],
          scripts: [],
          warnings: []
        }],
        warnings: [],
        summary: {
          total: 1, production: 1, development: 0,
          missing: 0, mismatches: 0, conflicts: 0, invalidRanges: 0, unknown: 0
        }
      };
      const baseDependency = treeDependencies.projects[0]!.dependencies[0]!;
      treeDependencies.projects[0]!.dependencies = Array.from({ length: 201 }, (_, index) => ({
        ...baseDependency,
        name: `react-${index}`
      }));
      treeProvider.update(treeScanReport, treeDependencies);
      const populatedRoots = treeProvider.getChildren();
      assert.equal(populatedRoots.length, 1);
      const workspaceProjects = treeProvider.getChildren(populatedRoots[0]!);
      assert.equal(workspaceProjects.length, 2);
      const projectItem = workspaceProjects[0];
      assert.equal(projectItem?.label, "tree-fixture");
      assert.equal(workspaceProjects[1]?.collapsibleState, vscode.TreeItemCollapsibleState.None);
      const projectChildren = treeProvider.getChildren(projectItem!);
      assert.ok(projectChildren.some((item) => item.label === "Manifests"));
      assert.ok(projectChildren.some((item) => item.label === "Package manager: pnpm"));
      const dependencyGroup = projectChildren.find((item) => item.label === "Dependencies");
      assert.ok(dependencyGroup, "Project dependency group is missing.");
      const dependencyItems = treeProvider.getChildren(dependencyGroup);
      const dependency = dependencyItems[0];
      assert.equal(dependency?.label, "react-0");
      assert.ok(String(dependency?.tooltip).includes("requested ^19.0.0"));
      assert.ok(String(dependency?.tooltip).includes("locked 19.0.0"));
      const moreDependencies = dependencyItems[dependencyItems.length - 1];
      assert.equal(moreDependencies?.label, "+ 1 more dependencies");
      assert.equal(moreDependencies?.command?.command, "nexwork.openDashboard");
    } finally {
      treeProvider.dispose();
    }
    log("workspace-tree-project-and-dependency-navigation: passed");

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

    // 3. Dashboard opening, closing, and reopening
    await vscode.commands.executeCommand("nexwork.openDashboard");
    await new Promise((resolve) => setTimeout(resolve, 400));
    const dashboardTab = (): vscode.Tab | undefined =>
      vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .find((tab) => tab.label === "Nexwork DevSetup");
    const waitForDashboardTab = async (): Promise<vscode.Tab | undefined> => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const tab = dashboardTab();
        if (tab) return tab;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return dashboardTab();
    };
    await vscode.commands.executeCommand("nexwork.openDashboard");
    const openedDashboard = await waitForDashboardTab();
    assert.ok(openedDashboard, "The dashboard tab did not open within five seconds.");
    await vscode.window.tabGroups.close(openedDashboard!);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await vscode.commands.executeCommand("nexwork.openDashboard");
    const reopenedDashboard = await waitForDashboardTab();
    assert.ok(reopenedDashboard, "The dashboard tab did not reopen within five seconds.");
    log("open-and-reopen-dashboard: passed");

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

    // 6. Approval creation & binding
    const approvable = plan.actions.find(
      (action) => action.approval === "required" || action.approval === "explicit"
    );
    if (approvable) {
      await provider.approveActionCommand(planId, approvable.id);
      const approvals = provider.getApprovals(planId);
      assert.ok(
        approvals.some((record) => record.actionId === approvable.id),
        "Approval record was not bound for the action."
      );
      log(`approval: passed (${approvable.id})`);
    } else {
      log("approval: skipped (no approvable action in fixture)");
    }

    // 7. Cancellation and history commands
    await vscode.commands.executeCommand("nexwork.cancelExecution");
    await vscode.commands.executeCommand("nexwork.inspectHistory");
    log("cancel-and-history-commands: passed");

    // 8. Error handling & stale plan invalidation (and approval revocation)
    if (workspaceRoot) {
      const markerPath = path.join(workspaceRoot, "extra.js");
      await fs.writeFile(markerPath, "console.log('stale');\n", "utf8");
      try {
        await provider.runPreflightCommand(planId);
        const updatedPlan = provider.getPlan(planId);
        assert.equal(updatedPlan?.stale, true, "Plan was not marked stale after workspace change.");
        assert.equal(
          provider.getApprovals(planId).length,
          0,
          "Stale plan approvals were not revoked."
        );
        log("stale-plan-detection-and-revocation: passed");
      } finally {
        await fs.rm(markerPath, { force: true });
      }
    }

    // 9. Missing/invalid plan handling does not throw unhandled errors
    await provider.runPreflightCommand("plan-does-not-exist");
    await provider.startExecutionCommand("plan-does-not-exist");
    await provider.approveActionCommand("plan-does-not-exist", "action-missing");
    log("error-handling: passed");

    log("ALL Nexwork Extension Host checks passed.");
  } catch (error) {
    process.stdout.write(`[nexwork-host-test] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    throw error;
  }
}
