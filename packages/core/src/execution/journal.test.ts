import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileOperationJournal } from "./journal.js";
import type { OperationJournalRecord } from "./types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-journal-"));
  temporaryDirectories.push(directory);
  return directory;
}

function record(): OperationJournalRecord {
  return {
    schemaVersion: 1,
    operationId: "operation",
    planId: "plan",
    actionId: "action",
    workspaceId: "workspace",
    operationType: "read-only-check",
    startedAt: "2026-01-01T00:00:00Z",
    args: ["token=abc123"],
    cwd: "C:\\workspace",
    status: "running",
    stdout: "Authorization: Bearer xyz",
    stderr: "password: secret",
    affectedFiles: [],
    reversibility: "fully-reversible"
  };
}

describe("FileOperationJournal", () => {
  it("persists records and redacts secret-like output", async () => {
    const root = await fixture();
    const filePath = path.join(root, "journal.jsonl");
    const journal = new FileOperationJournal(filePath);
    await journal.append({
      ...record(),
      args: ["token=abc123", "--token", "separate-secret"]
    });

    const persisted = await new FileOperationJournal(filePath).list();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.args[0]).toBe("token=[REDACTED]");
    expect(persisted[0]?.args[1]).toBe("--token");
    expect(persisted[0]?.args[2]).toBe("[REDACTED]");
    expect(persisted[0]?.stdout).not.toContain("xyz");
    expect(persisted[0]?.stderr).not.toContain("secret");
  });

  it("updates persisted operation status", async () => {
    const root = await fixture();
    const filePath = path.join(root, "journal.jsonl");
    const journal = new FileOperationJournal(filePath);
    await journal.append(record());
    await journal.update("operation", {
      status: "succeeded",
      finishedAt: "2026-01-01T00:00:01Z",
      exitCode: 0,
      durationMs: 100
    });

    const updated = await new FileOperationJournal(filePath).get("operation");
    expect(updated?.status).toBe("succeeded");
    expect(updated?.exitCode).toBe(0);
  });

  it("recovers valid records before a truncated final JSONL record", async () => {
    const root = await fixture();
    const filePath = path.join(root, "journal.jsonl");
    const valid = JSON.stringify(record());
    await writeFile(filePath, valid + "\n{\"schemaVersion\":");

    const recovered = await new FileOperationJournal(filePath).list();

    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.operationId).toBe("operation");
    expect(await readFile(filePath, "utf8")).toBe(valid + "\n");
  });

  it("rejects malformed journal records", async () => {
    const root = await fixture();
    const filePath = path.join(root, "journal.jsonl");
    await writeFile(filePath, "{ invalid\n");

    await expect(new FileOperationJournal(filePath).list()).rejects.toThrow();
  });

  it("marks interrupted operations as interrupted on recovery", async () => {
    const root = await fixture();
    const filePath = path.join(root, "journal.jsonl");
    const journal = new FileOperationJournal(filePath);
    await journal.append(record());

    await journal.recoverInterrupted?.("2026-01-01T00:00:01Z");

    const recovered = await new FileOperationJournal(filePath).get("operation");
    expect(recovered?.status).toBe("interrupted");
    expect(recovered?.error).toContain("interrupted");
  });

  it("serializes concurrent appends and updates without losing records", async () => {
    const root = await fixture();
    const filePath = path.join(root, "journal.jsonl");
    const journal = new FileOperationJournal(filePath);
    const ids = Array.from({ length: 12 }, (_, index) => `op-${index}`);

    await Promise.all(ids.map((operationId) =>
      journal.append({ ...record(), operationId })
    ));
    await Promise.all(ids.map((operationId) =>
      journal.update(operationId, { status: "succeeded", exitCode: 0 })
    ));

    const persisted = await new FileOperationJournal(filePath).list();
    expect(persisted).toHaveLength(12);
    expect(persisted.every((item) => item.status === "succeeded")).toBe(true);
  });
});
