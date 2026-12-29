import * as vscode from "vscode";

const DEFAULT_DIRECTORY_PAGE_SIZE = 500;

export interface FileTreeRoot {
  name: string;
  uri: vscode.Uri;
}

/** Filesystem seam for a future optional NTFS/Everything metadata source. */
export interface FileTreeSource {
  getRoots(): readonly FileTreeRoot[];
  readDirectory(uri: vscode.Uri): Promise<readonly [string, vscode.FileType][]>;
}

export class VsCodeFileTreeSource implements FileTreeSource {
  getRoots(): readonly FileTreeRoot[] {
    return (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
      name: folder.name,
      uri: folder.uri
    }));
  }

  async readDirectory(uri: vscode.Uri): Promise<readonly [string, vscode.FileType][]> {
    return vscode.workspace.fs.readDirectory(uri);
  }
}

export class NexworkFileTreeProvider implements vscode.TreeDataProvider<NexworkFileTreeItem> {
  static readonly viewType = "nexwork.files";

  private readonly emitter = new vscode.EventEmitter<NexworkFileTreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly visibleLimits = new Map<string, number>();

  constructor(
    private readonly source: FileTreeSource = new VsCodeFileTreeSource(),
    private readonly pageSize = DEFAULT_DIRECTORY_PAGE_SIZE
  ) {}

  refresh(): void {
    this.visibleLimits.clear();
    this.emitter.fire(undefined);
  }

  loadMore(uri?: vscode.Uri): void {
    if (!uri) return;
    const key = uri.toString();
    const currentLimit = this.visibleLimits.get(key) ?? this.pageSize;
    this.visibleLimits.set(key, currentLimit + this.pageSize);
    this.emitter.fire(undefined);
  }

  getTreeItem(element: NexworkFileTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: NexworkFileTreeItem): Promise<NexworkFileTreeItem[]> {
    if (!element) {
      const folders = this.source.getRoots();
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
      entries = [...await this.source.readDirectory(element.resourceUri)];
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

    const directoryKey = element.resourceUri.toString();
    const visibleLimit = this.visibleLimits.get(directoryKey) ?? this.pageSize;
    const shownEntries = visibleEntries.slice(0, visibleLimit);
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

    if (visibleEntries.length > visibleLimit) {
      const remaining = visibleEntries.length - visibleLimit;
      const loadMore = new NexworkFileTreeItem(
        "Load next " + Math.min(this.pageSize, remaining) + " of " + remaining + " remaining entries",
        vscode.TreeItemCollapsibleState.None,
        undefined,
        false,
        "nexworkFileLoadMore",
        "Load the next page without recursively scanning the directory."
      );
      loadMore.command = {
        command: "nexwork.loadMoreFiles",
        title: "Load More Files",
        arguments: [element.resourceUri]
      };
      children.push(loadMore);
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
