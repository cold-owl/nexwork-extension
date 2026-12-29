import * as vscode from "vscode";
import { WorkspaceScanner } from "@nexwork/core";
import { NexworkDashboardProvider } from "./providers/dashboardProvider.js";
import { NexworkWorkspaceTreeProvider, type NexworkWorkspaceTreeItem } from "./providers/workspaceTreeProvider.js";

let activeProvider: NexworkDashboardProvider | undefined;

export function activate(context: vscode.ExtensionContext): NexworkDashboardProvider {
  const scanner = new WorkspaceScanner();
  const provider = new NexworkDashboardProvider(context, scanner);
  const workspaceTree = new NexworkWorkspaceTreeProvider();
  provider.setWorkspaceTreeProvider(workspaceTree);
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 80);
  provider.setStatusBarItem(statusBarItem);
  activeProvider = provider;

  context.subscriptions.push(
    statusBarItem,
    vscode.window.registerWebviewViewProvider(NexworkDashboardProvider.viewType, provider),
    workspaceTree,
    vscode.window.createTreeView(NexworkWorkspaceTreeProvider.viewType, {
      treeDataProvider: workspaceTree,
      showCollapseAll: true
    }),
    vscode.commands.registerCommand("nexwork.openDashboard", () => provider.openDashboard()),
    vscode.commands.registerCommand("nexwork.scanWorkspace", () => provider.scanWorkspace()),
    vscode.commands.registerCommand("nexwork.cancelExecution", () => provider.cancelExecution()),
    vscode.commands.registerCommand("nexwork.cancelScan", () => provider.cancelScan()),
    vscode.commands.registerCommand("nexwork.searchWorkspaceFiles", () => provider.searchWorkspaceFiles()),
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
