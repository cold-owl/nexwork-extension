import * as vscode from "vscode";
import path from "node:path";
import type { DependencyAnalysisReport, DependencyProjectReport, ScanReport } from "@nexwork/core";

export class NexworkWorkspaceTreeProvider implements vscode.TreeDataProvider<NexworkWorkspaceTreeItem> {
  static readonly viewType = "nexwork.workspace";

  private readonly emitter = new vscode.EventEmitter<NexworkWorkspaceTreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private roots: NexworkWorkspaceTreeItem[] = [
    new NexworkWorkspaceTreeItem(
      "Run Nexwork: Scan Workspace",
      vscode.TreeItemCollapsibleState.None,
      {
        icon: "search",
        description: "Read-only project discovery",
        command: { command: "nexwork.scanWorkspace", title: "Scan Workspace" }
      }
    )
  ];

  update(report: ScanReport, dependencies?: DependencyAnalysisReport): void {
    const dependencyProjects = new Map(
      (dependencies?.projects ?? []).map((project) => [path.resolve(project.root), project])
    );
    this.roots = report.workspaceRoots.map((workspaceRoot) => {
      const projects = report.projects
        .filter((project) => isWithin(project.root, workspaceRoot))
        .sort((left, right) => left.root.localeCompare(right.root))
        .map((project) => createProjectItem(
          project,
          dependencyProjects.get(path.resolve(project.root))
        ));
      const workspaceItem = new NexworkWorkspaceTreeItem(
        path.basename(workspaceRoot) || workspaceRoot,
        vscode.TreeItemCollapsibleState.Expanded,
        {
          icon: "folder-opened",
          description: `${projects.length} ${projects.length === 1 ? "project" : "projects"}`,
          tooltip: workspaceRoot,
          children: projects
        }
      );
      if (projects.length === 0) {
        workspaceItem.children = [
          new NexworkWorkspaceTreeItem(
            "No projects detected",
            vscode.TreeItemCollapsibleState.None,
            {
              icon: "info",
              description: "Try Deep Discovery for larger workspaces",
              command: {
                command: "workbench.action.openSettings",
                title: "Open Nexwork Performance Settings",
                arguments: ["nexwork.performanceProfile"]
              }
            }
          )
        ];
      }
      return workspaceItem;
    });
    this.emitter.fire(undefined);
  }

  getTreeItem(element: NexworkWorkspaceTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: NexworkWorkspaceTreeItem): NexworkWorkspaceTreeItem[] {
    if (element) return element.children ?? [];
    return this.roots;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

export class NexworkWorkspaceTreeItem extends vscode.TreeItem {
  children?: NexworkWorkspaceTreeItem[];

  constructor(
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    options: {
      icon?: string;
      description?: string;
      tooltip?: string;
      children?: NexworkWorkspaceTreeItem[];
      command?: vscode.Command;
      contextValue?: string;
      resourceUri?: vscode.Uri;
    } = {}
  ) {
    super(label, collapsibleState);
    if (options.description !== undefined) this.description = options.description;
    if (options.tooltip !== undefined) this.tooltip = options.tooltip;
    if (options.children !== undefined) this.children = options.children;
    if (options.contextValue !== undefined) this.contextValue = options.contextValue;
    if (options.resourceUri !== undefined) this.resourceUri = options.resourceUri;
    if (options.icon) this.iconPath = new vscode.ThemeIcon(options.icon);
    if (options.command) this.command = options.command;
  }
}

function createProjectItem(
  project: ScanReport["projects"][number],
  dependencyProject?: DependencyProjectReport
): NexworkWorkspaceTreeItem {
  const packageManifest = project.manifests.find((manifest) => manifest.name);
  const projectName = packageManifest?.name ?? (path.basename(project.root) || project.root);
  const manifestItems = project.manifests
    .slice()
    .sort((left, right) => left.path.localeCompare(right.path))
    .map((manifest) => new NexworkWorkspaceTreeItem(
      path.basename(manifest.path),
      vscode.TreeItemCollapsibleState.None,
      {
        icon: "file-code",
        description: manifest.kind,
        tooltip: manifest.path,
        command: {
          command: "vscode.open",
          title: "Open manifest",
          arguments: [vscode.Uri.file(manifest.path)]
        },
        contextValue: "nexworkManifest"
      }
    ));

  const children: NexworkWorkspaceTreeItem[] = [];
  if (manifestItems.length > 0) {
    children.push(new NexworkWorkspaceTreeItem(
      "Manifests",
      vscode.TreeItemCollapsibleState.Collapsed,
      { icon: "files", description: String(manifestItems.length), children: manifestItems }
    ));
  }

  if (dependencyProject?.runtimeRequirement) {
    children.push(new NexworkWorkspaceTreeItem(
      `Runtime: ${dependencyProject.runtimeRequirement}`,
      vscode.TreeItemCollapsibleState.None,
      { icon: "terminal", description: dependencyProject.packageManager }
    ));
  } else if (dependencyProject && dependencyProject.packageManager !== "unknown") {
    children.push(new NexworkWorkspaceTreeItem(
      `Package manager: ${dependencyProject.packageManager}`,
      vscode.TreeItemCollapsibleState.None,
      { icon: "package" }
    ));
  }

  if (dependencyProject && dependencyProject.dependencies.length > 0) {
    const dependencyItems = dependencyProject.dependencies
      .slice()
      .sort((left, right) => left.name.localeCompare(right.name))
      .slice(0, 200)
      .map((dependency) => {
        const versions = [
          ...dependency.requestedRanges.map((range) => `requested ${range}`),
          ...(dependency.lockfileVersion ? [`locked ${dependency.lockfileVersion}`] : []),
          ...(dependency.installedVersion ? [`installed ${dependency.installedVersion}`] : [])
        ];
        const typeLabel = dependency.types.join(", ");
        const tooltip = [
          `${dependency.name}: ${dependency.status}`,
          `Types: ${typeLabel || "unknown"}`,
          ...versions,
          `Lockfile: ${dependency.lockfileStatus}`,
          ...dependency.sourceManifests
        ].join("\n");
        return new NexworkWorkspaceTreeItem(
          dependency.name,
          vscode.TreeItemCollapsibleState.None,
          {
            icon: dependencyStatusIcon(dependency.status),
            description: dependency.installedVersion
              ? `installed ${dependency.installedVersion}`
              : dependency.lockfileVersion
                ? `locked ${dependency.lockfileVersion}`
                : dependency.status,
            tooltip,
            contextValue: "nexworkDependency"
          }
        );
      });
    if (dependencyProject.dependencies.length > 200) {
      dependencyItems.push(new NexworkWorkspaceTreeItem(
        `+ ${dependencyProject.dependencies.length - 200} more dependencies`,
        vscode.TreeItemCollapsibleState.None,
        {
          icon: "ellipsis",
          description: "Open the dashboard for the complete dependency list",
          command: {
            command: "nexwork.openDashboard",
            title: "Open Dashboard"
          }
        }
      ));
    }
    children.push(new NexworkWorkspaceTreeItem(
      "Dependencies",
      vscode.TreeItemCollapsibleState.Collapsed,
      {
        icon: "package",
        description: `${dependencyProject.dependencies.length}`,
        children: dependencyItems
      }
    ));
  }

  const projectDescription = [
    project.languages.join(", "),
    dependencyProject?.packageManager && dependencyProject.packageManager !== "unknown"
      ? dependencyProject.packageManager
      : undefined
  ].filter(Boolean).join(" · ") || "Project";

  return new NexworkWorkspaceTreeItem(
    projectName,
    children.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    {
      icon: "folder",
      description: projectDescription,
      tooltip: project.root,
      resourceUri: vscode.Uri.file(project.root),
      children,
      contextValue: "nexworkProject"
    }
  );
}

function dependencyStatusIcon(status: string): string {
  switch (status) {
    case "installed": return "check";
    case "missing": return "error";
    case "mismatch": return "warning";
    case "invalid-range": return "error";
    case "conflict": return "warning";
    case "declared": return "package";
    default: return "question";
  }
}

function isWithin(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
