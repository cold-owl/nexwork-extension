import * as vscode from "vscode";
import { WorkspaceScanner } from "@nexwork/core";
import { NexworkDashboardProvider } from "./providers/dashboardProvider.js";

let activeProvider: NexworkDashboardProvider | undefined;

export function activate(context: vscode.ExtensionContext): NexworkDashboardProvider {
  const scanner = new WorkspaceScanner();
  const provider = new NexworkDashboardProvider(context, scanner);
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 80);
  provider.setStatusBarItem(statusBarItem);
  activeProvider = provider;

  context.subscriptions.push(
    statusBarItem,
    vscode.window.registerWebviewViewProvider(NexworkDashboardProvider.viewType, provider),
    vscode.commands.registerCommand("nexwork.openDashboard", () => provider.openDashboard()),
    vscode.commands.registerCommand("nexwork.scanWorkspace", () => provider.scanWorkspace()),
    vscode.commands.registerCommand("nexwork.cancelExecution", () => provider.cancelExecution()),
    vscode.commands.registerCommand("nexwork.cancelScan", () => provider.cancelScan())
  );
  return provider;
}

export function deactivate(): void {
  activeProvider?.cancelScan();
  activeProvider?.cancelExecution();
  activeProvider = undefined;
}
