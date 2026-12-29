import * as vscode from "vscode";
import path from "node:path";
import type { ScanReport } from "@nexwork/core";

export class NexworkWorkspaceTreeProvider implements vscode.TreeDataProvider<NexworkWorkspaceTreeItem> {
  static readonly viewType = "nexwork.workspace";

  private readonly emitter = new vscode.EventEmitter<NexworkWorkspaceTreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private roots: NexworkWorkspaceTreeItem[] = [
    new NexworkWorkspaceTreeItem(
      "Run Nexwork: Scan Workspace",
      vscode.TreeItemCollapsibleState.None,
      { icon: "search", description: "Read-only project discovery" }
    )
  ];

  update(report: ScanReport): void {
    this.roots = report.workspaceRoots.map((workspaceRoot) => {
      const projects = report.projects
        .filter((project) => isWithin(project.root, workspaceRoot))
        .sort((left, right) => left.root.localeCompare(right.root))
        .map((project) => createProjectItem(project));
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
            { icon: "info", description: "Try Deep Discovery for larger workspaces" }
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
    return element?.children ?? this.roots;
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

function createProjectItem(project: ScanReport["projects"][number]): NexworkWorkspaceTreeItem {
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
  return new NexworkWorkspaceTreeItem(
    projectName,
    vscode.TreeItemCollapsibleState.Collapsed,
    {
      icon: "folder",
      description: project.languages.join(", ") || "Project",
      tooltip: project.root,
      resourceUri: vscode.Uri.file(project.root),
      children: manifestItems,
      contextValue: "nexworkProject"
    }
  );
}

function isWithin(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
