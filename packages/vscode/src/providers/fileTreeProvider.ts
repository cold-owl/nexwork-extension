import * as vscode from "vscode";

const MAX_DIRECTORY_ENTRIES = 500;

export class NexworkFileTreeProvider implements vscode.TreeDataProvider<NexworkFileTreeItem> {
  static readonly viewType = "nexwork.files";

  private readonly emitter = new vscode.EventEmitter<NexworkFileTreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: NexworkFileTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: NexworkFileTreeItem): Promise<NexworkFileTreeItem[]> {
    if (!element) {
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (folders.length === 0) {
        return [new NexworkFileTreeItem(
          "Open a workspace folder to browse files",
          vscode.TreeItemCollapsibleState.None,
          undefined,
          false,
          "nexworkFileNotice"
        )];
      }
      return folders.map((folder) => new NexworkFileTreeItem(
        folder.name,
        vscode.TreeItemCollapsibleState.Collapsed,
        folder.uri,
        true,
        "nexworkFileFolder",
        folder.uri.fsPath
      ));
    }

    if (!element.isDirectory || !element.resourceUri) return [];

    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(element.resourceUri);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to read this folder.";
      return [new NexworkFileTreeItem(
        "Unable to read folder",
        vscode.TreeItemCollapsibleState.None,
        undefined,
        false,
        "nexworkFileNotice",
        message
      )];
    }

    const visibleEntries = entries
      .filter(([name, type]) =>
        name !== "." &&
        name !== ".." &&
        (type & vscode.FileType.SymbolicLink) === 0
      )
      .map(([name, type]) => ({
        name,
        uri: vscode.Uri.joinPath(element.resourceUri!, name),
        isDirectory: (type & vscode.FileType.Directory) !== 0
      }))
      .sort((left, right) => {
        if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
        return left.name.localeCompare(right.name, undefined, {
          numeric: true,
          sensitivity: "base"
        });
      });

    const shownEntries = visibleEntries.slice(0, MAX_DIRECTORY_ENTRIES);
    const children = shownEntries.map((entry) => new NexworkFileTreeItem(
      entry.name,
      entry.isDirectory
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
      entry.uri,
      entry.isDirectory,
      entry.isDirectory ? "nexworkFileFolder" : "nexworkFile",
      entry.uri.fsPath
    ));

    if (visibleEntries.length > MAX_DIRECTORY_ENTRIES) {
      children.push(new NexworkFileTreeItem(
        "Showing first " + MAX_DIRECTORY_ENTRIES + " of " + visibleEntries.length + " entries",
        vscode.TreeItemCollapsibleState.None,
        undefined,
        false,
        "nexworkFileNotice",
        "Open a narrower folder to browse the remaining entries."
      ));
    }

    if (children.length === 0) {
      return [new NexworkFileTreeItem(
        "Empty folder",
        vscode.TreeItemCollapsibleState.None,
        undefined,
        false,
        "nexworkFileNotice"
      )];
    }
    return children;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

export class NexworkFileTreeItem extends vscode.TreeItem {
  readonly isDirectory: boolean;

  constructor(
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    resourceUri: vscode.Uri | undefined,
    isDirectory: boolean,
    contextValue: string,
    tooltip?: string
  ) {
    super(label, collapsibleState);
    this.isDirectory = isDirectory;
    this.contextValue = contextValue;
    if (resourceUri) {
      this.resourceUri = resourceUri;
      this.id = resourceUri.toString();
      this.iconPath = new vscode.ThemeIcon(isDirectory ? "folder" : "file");
      if (!isDirectory) {
        this.command = {
          command: "vscode.open",
          title: "Open File",
          arguments: [resourceUri]
        };
      }
    } else {
      this.iconPath = new vscode.ThemeIcon("info");
    }
    if (tooltip) this.tooltip = tooltip;
  }
}
