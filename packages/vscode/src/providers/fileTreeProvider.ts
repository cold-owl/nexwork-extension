import * as vscode from "vscode";
import { buildFileSearchGlob } from "./fileSearch.js";

const DEFAULT_DIRECTORY_PAGE_SIZE = 500;
const MAX_CACHED_DIRECTORIES = 16;
const MAX_CACHED_ENTRIES = 10_000;

interface CachedFileTreeEntry {
  name: string;
  uri: vscode.Uri;
  isDirectory: boolean;
}

export interface FileTreeRoot {
  name: string;
  uri: vscode.Uri;
}

/** Filesystem seam for a future optional NTFS/Everything metadata source. */
export interface FileTreeSource {
  getRoots(): readonly FileTreeRoot[];
  readDirectory(uri: vscode.Uri): Promise<readonly [string, vscode.FileType][]>;
  searchFiles(query: string, maxResults: number, token: vscode.CancellationToken): Promise<readonly vscode.Uri[]>;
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

  async searchFiles(
    query: string,
    maxResults: number,
    token: vscode.CancellationToken
  ): Promise<readonly vscode.Uri[]> {
    const include = buildFileSearchGlob(query);
    if (!include) return [];
    return vscode.workspace.findFiles(
      include,
      "**/{node_modules,.git,.venv,venv,dist,build,target,out,.next,.turbo}/**",
      maxResults,
      token
    );
  }
}

export class NexworkFileTreeProvider implements vscode.TreeDataProvider<NexworkFileTreeItem> {
  static readonly viewType = "nexwork.files";

  private readonly emitter = new vscode.EventEmitter<NexworkFileTreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly visibleLimits = new Map<string, number>();
  private readonly directoryCache = new Map<string, CachedFileTreeEntry[]>();
  private readonly pendingDirectoryReads = new Map<string, { generation: number; promise: Promise<CachedFileTreeEntry[]> }>();
  private cacheGeneration = 0;
  private cachedEntryCount = 0;
  private readonly pageSize: number;

  constructor(
    private readonly source: FileTreeSource = new VsCodeFileTreeSource(),
    pageSize = DEFAULT_DIRECTORY_PAGE_SIZE
  ) {
    this.pageSize = Number.isSafeInteger(pageSize) && pageSize > 0
      ? pageSize
      : DEFAULT_DIRECTORY_PAGE_SIZE;
  }

  refresh(): void {
    this.cacheGeneration += 1;
    this.visibleLimits.clear();
    this.directoryCache.clear();
    this.cachedEntryCount = 0;
    this.emitter.fire(undefined);
  }

  loadMore(uri?: vscode.Uri): void {
    if (!uri) return;
    const key = uri.toString();
    const currentLimit = this.visibleLimits.get(key) ?? this.pageSize;
    this.visibleLimits.delete(key);
    this.visibleLimits.set(key, currentLimit + this.pageSize);
    this.trimVisibleLimits();
    this.emitter.fire(undefined);
  }

  private trimVisibleLimits(): void {
    while (this.visibleLimits.size > MAX_CACHED_DIRECTORIES) {
      const oldest = this.visibleLimits.keys().next().value;
      if (oldest === undefined) break;
      this.visibleLimits.delete(oldest);
    }
  }

  private async readDirectoryOnce(key: string, uri: vscode.Uri): Promise<CachedFileTreeEntry[]> {
    const generation = this.cacheGeneration;
    const pending = this.pendingDirectoryReads.get(key);
    if (pending?.generation === generation) return pending.promise;

    let promise: Promise<CachedFileTreeEntry[]>;
    promise = this.source.readDirectory(uri).then((entries) => {
      // Build one mapped array instead of filter()+map()+sort() intermediates.
      // This matters for directories with tens of thousands of children: the
      // VS Code filesystem API already materializes the source listing for us.
      const mapped: CachedFileTreeEntry[] = [];
      for (const [name, type] of entries) {
        if (
          name === "." ||
          name === ".." ||
          (type & vscode.FileType.SymbolicLink) !== 0
        ) continue;
        mapped.push({
          name,
          uri: vscode.Uri.joinPath(uri, name),
          isDirectory: (type & vscode.FileType.Directory) !== 0
        });
      }
      mapped.sort((left, right) => {
        if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
        return left.name.localeCompare(right.name, undefined, {
          numeric: true,
          sensitivity: "base"
        });
      });

      // A refresh during I/O invalidates the result; do not repopulate a fresh cache
      // with a directory snapshot captured before that refresh.
      if (this.cacheGeneration === generation) this.cacheDirectory(key, mapped);
      return mapped;
    }).finally(() => {
      if (this.pendingDirectoryReads.get(key)?.promise === promise) {
        this.pendingDirectoryReads.delete(key);
      }
    });

    this.pendingDirectoryReads.set(key, { generation, promise });
    return promise;
  }

  private cacheDirectory(key: string, entries: CachedFileTreeEntry[]): void {
    // A very large directory is still pageable, but is deliberately not retained.
    if (entries.length > MAX_CACHED_ENTRIES) return;

    const previous = this.directoryCache.get(key);
    if (previous) {
      this.cachedEntryCount -= previous.length;
      this.directoryCache.delete(key);
    }

    while (
      this.directoryCache.size >= MAX_CACHED_DIRECTORIES ||
      this.cachedEntryCount + entries.length > MAX_CACHED_ENTRIES
    ) {
      const oldest = this.directoryCache.keys().next().value;
      if (oldest === undefined) break;
      const removed = this.directoryCache.get(oldest);
      if (removed) this.cachedEntryCount -= removed.length;
      this.directoryCache.delete(oldest);
    }

    this.directoryCache.set(key, entries);
    this.cachedEntryCount += entries.length;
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

    const requestGeneration = this.cacheGeneration;
    const directoryKey = element.resourceUri.toString();
    let visibleEntries = this.directoryCache.get(directoryKey);
    if (visibleEntries) {
      // Refresh the cache's recency so frequently browsed folders remain warm.
      this.directoryCache.delete(directoryKey);
      this.directoryCache.set(directoryKey, visibleEntries);
    } else {
      try {
        visibleEntries = await this.readDirectoryOnce(directoryKey, element.resourceUri);
      } catch (error) {
        if (requestGeneration !== this.cacheGeneration) return [];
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
    }
    // A refresh can occur while the filesystem request is in flight. Do not
    // publish the old snapshot into the newly refreshed tree.
    if (requestGeneration !== this.cacheGeneration) return [];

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
