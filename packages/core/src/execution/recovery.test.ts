import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RecoverySnapshotManager } from "./recovery.js";
import { writeFileSafely } from "./safeFile.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-recovery-"));
  temporaryDirectories.push(directory);
  return directory;
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("RecoverySnapshotManager", () => {
  it("creates, persists and restores snapshots", async () => {
    const root = await fixture();
    const filePath = path.join(root, "config.json");
    const storage = path.join(root, "snapshots");
    await writeFile(filePath, "original");
    const manager = new RecoverySnapshotManager(storage, {
      now: () => new Date("2026-01-01T00:00:00Z")
    });
    const snapshot = await manager.createSnapshot(root, filePath, "workspace");

    expect(await manager.verifyUnchanged(snapshot, root)).toBe(true);
    await writeFile(filePath, "modified");
    await manager.restore(snapshot, hash("modified"), root);

    expect(await readFile(filePath, "utf8")).toBe("original");
    expect(await manager.get(snapshot.snapshotId)).toMatchObject({
      snapshotId: snapshot.snapshotId,
      originalHash: snapshot.originalHash
    });
  });

  it("blocks restore when a concurrent modification is detected", async () => {
    const root = await fixture();
    const filePath = path.join(root, "config.json");
    await writeFile(filePath, "original");
    const manager = new RecoverySnapshotManager(path.join(root, "snapshots"));
    const snapshot = await manager.createSnapshot(root, filePath, "workspace");
    await writeFile(filePath, "concurrent");

    await expect(manager.restore(snapshot, hash("expected"), root)).rejects.toThrow(
      "Concurrent file modification"
    );
  });

  it("rejects snapshot paths outside the workspace", async () => {
    const root = await fixture();
    const outside = path.join(path.dirname(root), "outside.txt");
    await writeFile(outside, "outside");
    temporaryDirectories.push(outside);
    const manager = new RecoverySnapshotManager(path.join(root, "snapshots"));

    await expect(manager.createSnapshot(root, outside, "workspace")).rejects.toThrow(
      "outside the workspace"
    );
  });

  it("reports missing and corrupted snapshots accurately", async () => {
    const root = await fixture();
    const filePath = path.join(root, "config.json");
    const storage = path.join(root, "snapshots");
    await writeFile(filePath, "original");
    const manager = new RecoverySnapshotManager(storage);
    const snapshot = await manager.createSnapshot(root, filePath, "workspace");

    expect(await manager.get("missing")).toBeUndefined();
    const snapshotFile = path.join(storage, `${snapshot.snapshotId}.json`);
    await writeFile(snapshotFile, JSON.stringify({
      ...snapshot,
      originalHash: "corrupted"
    }));

    await expect(manager.get(snapshot.snapshotId)).rejects.toThrow(
      "integrity validation"
    );
  });

  it("rejects path-traversal snapshot identifiers", async () => {
    const root = await fixture();
    const manager = new RecoverySnapshotManager(path.join(root, "snapshots"));
    await expect(manager.get("../outside")).rejects.toThrow("Invalid recovery snapshot identifier");
  });

  it("rejects path traversal in writeFileSafely without creating outside directories", async () => {
    const root = await fixture();
    const escapedDir = path.join(path.dirname(root), `nexwork-escaped-${Date.now()}`);
    const escapedFile = path.join(escapedDir, "evil.txt");
    temporaryDirectories.push(escapedDir);

    await expect(writeFileSafely(root, escapedFile, "evil", true)).rejects.toThrow(
      "outside the workspace"
    );
    expect(existsSync(escapedDir)).toBe(false);
  });

  it("accepts canonical absolute target paths inside a workspace", async () => {
    const root = await fixture();
    const filePath = path.join(root, "canonical.json");
    await writeFile(filePath, "before");

    await writeFileSafely(root, await realpath(filePath), "after", false, hash("before"));

    expect(await readFile(filePath, "utf8")).toBe("after");
  });

  it("preserves original content when atomic update detects concurrent modification", async () => {
    const root = await fixture();
    const filePath = path.join(root, "state.json");
    await writeFile(filePath, "initial-v2");

    await expect(
      writeFileSafely(root, filePath, "overwrite", false, hash("stale-v1"))
    ).rejects.toThrow("Concurrent file modification");
    expect(await readFile(filePath, "utf8")).toBe("initial-v2");
  });

  it.runIf(process.platform !== "win32")("rejects symlink snapshot targets", async () => {
    const root = await fixture();
    const real = path.join(root, "real.txt");
    const link = path.join(root, "link.txt");
    await writeFile(real, "secret");
    await symlink(real, link);
    const manager = new RecoverySnapshotManager(path.join(root, "snapshots"));

    await expect(manager.createSnapshot(root, link, "workspace")).rejects.toThrow(
      "Symbolic-link"
    );
  });
});
