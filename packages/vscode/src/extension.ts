import * as vscode from "vscode";
import { WorkspaceScanner } from "@nexwork/core";
import { NexworkDashboardProvider } from "./providers/dashboardProvider.js";
import { NexworkWorkspaceTreeProvider, type NexworkWorkspaceTreeItem } from "./providers/workspaceTreeProvider.js";
import {
  NexworkFileTreeProvider,
  VsCodeFileTreeSource,
  type NexworkFileTreeItem
} from "./providers/fileTreeProvider.js";

let activeProvider: NexworkDashboardProvider | undefined;

export function activate(context: vscode.ExtensionContext): NexworkDashboardProvider {
  const scanner = new WorkspaceScanner();
  const provider = new NexworkDashboardProvider(context, scanner);
  const workspaceTree = new NexworkWorkspaceTreeProvider();
  const fileSource = new VsCodeFileTreeSource();
  const fileTree = new NexworkFileTreeProvider(fileSource);
  provider.setFileTreeSource(fileSource);
  provider.setWorkspaceTreeProvider(workspaceTree);
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 80);
  provider.setStatusBarItem(statusBarItem);
  activeProvider = provider;

  context.subscriptions.push(
    statusBarItem,
    vscode.window.registerWebviewViewProvider(NexworkDashboardProvider.viewType, provider),
    workspaceTree,
    fileTree,
    vscode.workspace.onDidChangeWorkspaceFolders(() => fileTree.refresh()),
    vscode.window.createTreeView(NexworkWorkspaceTreeProvider.viewType, {
      treeDataProvider: workspaceTree,
      showCollapseAll: true
    }),
    vscode.window.createTreeView(NexworkFileTreeProvider.viewType, {
      treeDataProvider: fileTree,
      showCollapseAll: true
    }),
    vscode.commands.registerCommand("nexwork.openDashboard", () => provider.openDashboard()),
    vscode.commands.registerCommand("nexwork.scanWorkspace", () => provider.scanWorkspace()),
    vscode.commands.registerCommand("nexwork.cancelExecution", () => provider.cancelExecution()),
    vscode.commands.registerCommand("nexwork.cancelScan", () => provider.cancelScan()),
    vscode.commands.registerCommand("nexwork.searchWorkspaceFiles", () => provider.searchWorkspaceFiles()),
    vscode.commands.registerCommand("nexwork.refreshFiles", () => fileTree.refresh()),
    vscode.commands.registerCommand("nexwork.loadMoreFiles", (uri?: vscode.Uri) => fileTree.loadMore(uri)),
    vscode.commands.registerCommand("nexwork.revealFile", (item?: NexworkFileTreeItem) => {
      if (item?.resourceUri) return vscode.commands.executeCommand("revealInExplorer", item.resourceUri);
    }),
    vscode.commands.registerCommand("nexwork.revealProject", (item?: NexworkWorkspaceTreeItem) => {
      if (item?.resourceUri) return vscode.commands.executeCommand("revealInExplorer", item.resourceUri);
    }),
    vscode.commands.registerCommand("nexwork.inspectHistory", () => provider.inspectHistory()),
    vscode.commands.registerCommand("nexwork.provisionEnvironment", () => provider.provisionMissingEnvironment())
  );
  return provider;
}

export function deactivate(): void {
  activeProvider?.cancelScan();
  activeProvider?.cancelExecution();
  activeProvider = undefined;
}
