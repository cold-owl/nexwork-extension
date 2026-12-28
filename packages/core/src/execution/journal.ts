import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { redactSecrets } from "./processRunner.js";
import type {
  OperationJournalRecord
} from "./types.js";

export interface OperationJournal {
  append(record: OperationJournalRecord): Promise<void>;
  update(
    operationId: string,
    update: Partial<OperationJournalRecord>
  ): Promise<OperationJournalRecord | undefined>;
  get(operationId: string): Promise<OperationJournalRecord | undefined>;
  list(): Promise<OperationJournalRecord[]>;
  clear(): Promise<void>;
  recoverInterrupted?(now: string): Promise<void>;
}

export class FileOperationJournal implements OperationJournal {
  private readonly records = new Map<string, OperationJournalRecord>();
  private initialized = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async append(record: OperationJournalRecord): Promise<void> {
    return this.enqueue(async () => {
      await this.initialize();
      const redacted = redactJournalRecord(record);
      await fs.appendFile(this.filePath, `${JSON.stringify(redacted)}\n`, "utf8");
      this.records.set(redacted.operationId, redacted);
    });
  }

  async update(
    operationId: string,
    update: Partial<OperationJournalRecord>
  ): Promise<OperationJournalRecord | undefined> {
    return this.enqueue(async () => {
      await this.initialize();
      const existing = this.records.get(operationId);
      if (!existing) {
        return undefined;
      }
      const updated = redactJournalRecord({
        ...existing,
        ...update,
        operationId,
        schemaVersion: 1
      });
      this.records.set(operationId, updated);
      await this.writeAll();
      return updated;
    });
  }

  async get(operationId: string): Promise<OperationJournalRecord | undefined> {
    await this.writeQueue;
    await this.initialize();
    return this.records.get(operationId);
  }

  async list(): Promise<OperationJournalRecord[]> {
    await this.writeQueue;
    await this.initialize();
    return [...this.records.values()]
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  async clear(): Promise<void> {
    return this.enqueue(async () => {
      await this.initialize();
      this.records.clear();
      await this.writeAll();
    });
  }

  async recoverInterrupted(now: string): Promise<void> {
    return this.enqueue(async () => {
      await this.initialize();
      let changed = false;
      for (const record of this.records.values()) {
        if (record.status === "pending" ||
            record.status === "running" ||
            record.status === "awaiting-approval") {
          this.records.set(record.operationId, {
            ...record,
            status: "interrupted",
            finishedAt: now,
            error: "The operation was interrupted before a terminal result was recorded."
          });
          changed = true;
        }
      }
      if (changed) {
        await this.writeAll();
      }
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation);
    this.writeQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const text = await fs.readFile(this.filePath, "utf8");
      const lines = text.split(/\r?\n/u);
      const validLines: string[] = [];
      let discardedTruncatedTail = false;
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        if (!line.trim()) continue;
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch (error) {
          const isUnterminatedFinalLine =
            index === lines.length - 1 && !text.endsWith("\n");
          if (!isUnterminatedFinalLine) throw error;
          // appendFile writes each record atomically at the application level,
          // but a process crash can leave only the last JSONL row incomplete.
          discardedTruncatedTail = true;
          break;
        }
        if (!isJournalRecord(value)) {
          throw new Error("Operation journal contains an invalid record.");
        }
        this.records.set(value.operationId, value);
        validLines.push(JSON.stringify(value));
      }
      const repairedText = validLines.length > 0 ? validLines.join("\n") + "\n" : "";
      if (discardedTruncatedTail || repairedText !== text) {
        await fs.writeFile(this.filePath, repairedText, "utf8");
      }
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) {
        await fs.writeFile(this.filePath, "", "utf8");
      } else {
        throw error;
      }
    }
    this.initialized = true;
  }

  private async writeAll(): Promise<void> {
    const content = [...this.records.values()]
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .map((record) => JSON.stringify(record))
      .join("\n");
    const serialized = content ? `${content}\n` : "";
    const directory = path.dirname(this.filePath);
    const temporary = path.join(
      directory,
      `.${path.basename(this.filePath)}.nexwork-${process.pid}-${randomBytes(8).toString("hex")}`
    );
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(serialized, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.rename(temporary, this.filePath);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
}

function redactArgs(args: readonly string[]): string[] {
  const result: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      result.push("[REDACTED]");
      redactNext = false;
      continue;
    }
    if (/^--?(?:token|password|passwd|api[_-]?key|auth[_-]?token|secret)$/iu.test(arg)) {
      result.push(arg);
      redactNext = true;
      continue;
    }
    result.push(redactSecrets(arg));
  }
  return result;
}

function redactJournalRecord(record: OperationJournalRecord): OperationJournalRecord {
  return {
    ...record,
    args: redactArgs(record.args),
    stdout: redactSecrets(record.stdout),
    stderr: redactSecrets(record.stderr),
    ...(record.error ? { error: redactSecrets(record.error) } : {}),
    ...(record.executable ? { executable: redactSecrets(record.executable) } : {})
  };
}

function isJournalRecord(value: unknown): value is OperationJournalRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Partial<OperationJournalRecord>;
  return record.schemaVersion === 1 &&
    typeof record.operationId === "string" &&
    typeof record.planId === "string" &&
    typeof record.actionId === "string" &&
    typeof record.workspaceId === "string" &&
    typeof record.operationType === "string" &&
    typeof record.startedAt === "string" &&
    Array.isArray(record.args) &&
    record.args.every((arg) => typeof arg === "string") &&
    typeof record.cwd === "string" &&
    typeof record.status === "string" &&
    typeof record.stdout === "string" &&
    typeof record.stderr === "string" &&
    Array.isArray(record.affectedFiles) &&
    record.affectedFiles.every((file) => typeof file === "string") &&
    typeof record.reversibility === "string";
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && error.code === code;
}
