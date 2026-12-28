import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { writeFileSafely } from "./safeFile.js";
import type { RecoverySnapshot } from "./types.js";

export interface RecoverySnapshotManagerOptions {
  now?: () => Date;
}

export class RecoverySnapshotManager {
  constructor(
    private readonly storageDirectory: string,
    private readonly options: RecoverySnapshotManagerOptions = {}
  ) {}

  async createSnapshot(
    workspaceRoot: string,
    filePath: string,
    workspaceId: string
  ): Promise<RecoverySnapshot> {
    const realWorkspace = await fs.realpath(workspaceRoot);
    const linkStat = await fs.lstat(filePath);
    if (linkStat.isSymbolicLink()) {
      throw new Error("Symbolic-link snapshot targets are unsupported.");
    }
    const realFile = await fs.realpath(filePath);
    if (!isWithinRoot(realWorkspace, realFile)) {
      throw new Error("Snapshot file is outside the workspace.");
    }
    const stat = await fs.stat(realFile);
    if (!stat.isFile()) {
      throw new Error("Snapshot target is not a file.");
    }
    const content = await fs.readFile(realFile);
    const originalHash = hash(content);
    const createdAt = (this.options.now?.() ?? new Date()).toISOString();
    const snapshot: RecoverySnapshot = {
      schemaVersion: 1,
      snapshotId: createSnapshotId(workspaceId, realFile, originalHash, createdAt),
      workspaceId,
      filePath: realFile,
      originalHash,
      contentBase64: content.toString("base64"),
      ...(stat.mode !== undefined ? { mode: stat.mode } : {}),
      createdAt
    };
    await fs.mkdir(this.storageDirectory, { recursive: true });
    const destination = path.join(this.storageDirectory, `${snapshot.snapshotId}.json`);
    const temporary = path.join(
      this.storageDirectory,
      `.${snapshot.snapshotId}.nexwork-${process.pid}-${randomBytes(8).toString("hex")}`
    );
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(snapshot), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.rename(temporary, destination);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return snapshot;
  }

  async verifyUnchanged(
    snapshot: RecoverySnapshot,
    workspaceRoot: string
  ): Promise<boolean> {
    if (!isRecoverySnapshot(snapshot)) {
      throw new Error("Recovery snapshot integrity validation failed.");
    }
    try {
      const linkStat = await fs.lstat(snapshot.filePath);
      if (linkStat.isSymbolicLink()) {
        return false;
      }
      const realWorkspace = await fs.realpath(workspaceRoot);
      const realFile = await fs.realpath(snapshot.filePath);
      if (!isWithinRoot(realWorkspace, realFile)) {
        throw new Error("Snapshot file is outside the workspace.");
      }
      const current = await fs.readFile(realFile);
      return hash(current) === snapshot.originalHash;
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) {
        return false;
      }
      throw error;
    }
  }

  async restore(
    snapshot: RecoverySnapshot,
    expectedHash: string,
    workspaceRoot: string
  ): Promise<void> {
    if (!isRecoverySnapshot(snapshot)) {
      throw new Error("Recovery snapshot integrity validation failed.");
    }
    const linkStat = await fs.lstat(snapshot.filePath);
    if (linkStat.isSymbolicLink()) {
      throw new Error("Symbolic-link restore targets are unsupported.");
    }
    const realWorkspace = await fs.realpath(workspaceRoot);
    const realFile = await fs.realpath(snapshot.filePath);
    if (!isWithinRoot(realWorkspace, realFile)) {
      throw new Error("Snapshot restore path is outside the workspace.");
    }
    const current = await fs.readFile(realFile);
    if (hash(current) !== expectedHash) {
      throw new Error("Concurrent file modification was detected; restore was blocked.");
    }
    const original = Buffer.from(snapshot.contentBase64, "base64");
    await writeFileSafely(
      workspaceRoot,
      realFile,
      original,
      false,
      expectedHash
    );
    if (process.platform !== "win32" && snapshot.mode !== undefined) {
      await fs.chmod(realFile, snapshot.mode & 0o777);
    }
    const restored = await fs.readFile(realFile);
    if (hash(restored) !== snapshot.originalHash) {
      throw new Error("Snapshot restoration could not be verified.");
    }
  }

  async get(snapshotId: string): Promise<RecoverySnapshot | undefined> {
    if (!/^[A-Za-z0-9_-]+$/u.test(snapshotId)) {
      throw new Error("Invalid recovery snapshot identifier.");
    }
    const snapshotPath = path.resolve(this.storageDirectory, `${snapshotId}.json`);
    if (!isWithinRoot(this.storageDirectory, snapshotPath)) {
      throw new Error("Recovery snapshot path is outside storage directory.");
    }
    try {
      const value: unknown = JSON.parse(await fs.readFile(snapshotPath, "utf8"));
      if (!isRecoverySnapshot(value)) {
        throw new Error("Recovery snapshot integrity validation failed.");
      }
      return value;
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) {
        return undefined;
      }
      throw error;
    }
  }
}

function createSnapshotId(
  workspaceId: string,
  filePath: string,
  originalHash: string,
  createdAt: string
): string {
  return `snapshot-${createHash("sha256")
    .update(JSON.stringify({ workspaceId, filePath, originalHash, createdAt }))
    .digest("hex")
    .slice(0, 20)}`;
}

function hash(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isRecoverySnapshot(value: unknown): value is RecoverySnapshot {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const snapshot = value as Partial<RecoverySnapshot>;
  if (!(snapshot.schemaVersion === 1 &&
    typeof snapshot.snapshotId === "string" &&
    typeof snapshot.workspaceId === "string" &&
    typeof snapshot.filePath === "string" &&
    typeof snapshot.originalHash === "string" &&
    typeof snapshot.contentBase64 === "string" &&
    typeof snapshot.createdAt === "string")) {
    return false;
  }
  try {
    const content = Buffer.from(snapshot.contentBase64, "base64");
    return hash(content) === snapshot.originalHash;
  } catch {
    return false;
  }
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && error.code === code;
}
