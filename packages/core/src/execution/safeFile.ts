import { constants as fsConstants, promises as fs } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

export async function writeFileSafely(
  workspaceRoot: string,
  targetPath: string,
  content: string | Buffer,
  create: boolean,
  expectedHash?: string
): Promise<void> {
  const workspace = await fs.realpath(workspaceRoot);
  const target = path.resolve(workspaceRoot, targetPath);
  const parent = path.dirname(target);
  const existingAncestor = await findExistingAncestor(parent);
  const realAncestor = await fs.realpath(existingAncestor);
  const canonicalParent = path.resolve(
    realAncestor,
    path.relative(existingAncestor, parent)
  );
  const canonicalTarget = path.join(canonicalParent, path.basename(target));
  if (!isWithinRoot(workspace, canonicalParent) ||
      !isWithinRoot(workspace, canonicalTarget)) {
    throw new Error("Target parent or target is outside the workspace.");
  }
  await fs.mkdir(parent, { recursive: true });
  const realParent = await fs.realpath(parent);
  if (!isWithinRoot(workspace, realParent)) {
    throw new Error("Target parent is outside the workspace.");
  }
  const before = await lstatIfPresent(target);
  if (before?.isSymbolicLink()) {
    throw new Error("Symbolic-link targets are unsupported.");
  }
  if (create && before) {
    throw new Error("Target already exists.");
  }
  if (!create && !before) {
    throw new Error("Target does not exist.");
  }
  const expectedBuffer = Buffer.isBuffer(content)
    ? content
    : Buffer.from(content, "utf8");

  if (before) {
    const realTarget = await fs.realpath(target);
    if (!isWithinRoot(workspace, realTarget)) {
      throw new Error("Target is outside the workspace.");
    }
    if (expectedHash) {
      const current = await fs.readFile(realTarget);
      if (hash(current) !== expectedHash) {
        throw new Error("Concurrent file modification was detected.");
      }
    }
    // Use atomic write-to-temp + fsync + hash-recheck + rename on all platforms
    // so interrupted writes cannot truncate or corrupt the existing file.
    await writeAtomicUpdate(workspace, target, expectedBuffer, expectedHash, Number(before.mode));
    return;
  }

  const noFollow = process.platform === "win32"
    ? 0
    : (fsConstants as Record<string, number>).O_NOFOLLOW ?? 0;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow;
  const handle = process.platform === "win32"
    ? await fs.open(target, "wx", 0o600)
    : await fs.open(target, flags, 0o600);
  try {
    const opened = await handle.stat();
    const current = await fs.lstat(target);
    if (current.isSymbolicLink()) {
      throw new Error("Symbolic-link targets are unsupported.");
    }
    if (!sameFile(opened, current)) {
      throw new Error("Target changed during file open.");
    }
    const realTarget = await fs.realpath(target);
    if (!isWithinRoot(workspace, realTarget)) {
      throw new Error("Target is outside the workspace.");
    }
    await handle.writeFile(expectedBuffer);
    await handle.sync();
  } finally {
    await handle.close();
  }
  const realTarget = await fs.realpath(target);
  if (!isWithinRoot(workspace, realTarget)) {
    throw new Error("Target is outside the workspace.");
  }
  const written = await fs.readFile(realTarget);
  if (!written.equals(expectedBuffer)) {
    throw new Error("File write could not be verified.");
  }
}

async function writeAtomicUpdate(
  workspace: string,
  target: string,
  expectedBuffer: Buffer,
  expectedHash: string | undefined,
  mode: number
): Promise<void> {
  const parent = path.dirname(target);
  const temporary = path.join(
    parent,
    `.${path.basename(target)}.nexwork-${process.pid}-${randomBytes(8).toString("hex")}`
  );
  const tempMode = process.platform === "win32" ? 0o600 : (mode & 0o777) || 0o600;
  const handle = await fs.open(temporary, "wx", tempMode);
  try {
    await handle.writeFile(expectedBuffer);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    const currentStat = await lstatIfPresent(target);
    if (!currentStat) {
      throw new Error("Target does not exist.");
    }
    if (currentStat.isSymbolicLink()) {
      throw new Error("Symbolic-link targets are unsupported.");
    }
    const realBeforeRename = await fs.realpath(target);
    if (!isWithinRoot(workspace, realBeforeRename)) {
      throw new Error("Target is outside the workspace.");
    }
    if (expectedHash) {
      const current = await fs.readFile(realBeforeRename);
      if (hash(current) !== expectedHash) {
        throw new Error("Concurrent file modification was detected.");
      }
    }
    await fs.rename(temporary, target);
    const realTarget = await fs.realpath(target);
    if (!isWithinRoot(workspace, realTarget)) {
      throw new Error("Target is outside the workspace.");
    }
    const written = await fs.readFile(realTarget);
    if (!written.equals(expectedBuffer)) {
      throw new Error("File write could not be verified.");
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function findExistingAncestor(directory: string): Promise<string> {
  let current = path.resolve(directory);
  while (true) {
    const stat = await lstatIfPresent(current);
    if (stat) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
}

async function lstatIfPresent(
  target: string
): Promise<Awaited<ReturnType<typeof fs.lstat>> | undefined> {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

function sameFile(left: Awaited<ReturnType<typeof fs.lstat>>, right: Awaited<ReturnType<typeof fs.lstat>>): boolean {
  if (left.dev !== 0 || left.ino !== 0 || right.dev !== 0 || right.ino !== 0) {
    return left.dev === right.dev && left.ino === right.ino;
  }
  return left.birthtimeMs === right.birthtimeMs &&
    left.size === right.size;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && error.code === code;
}

function hash(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}
