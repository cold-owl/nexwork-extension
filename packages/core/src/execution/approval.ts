import { createHash, randomBytes } from "node:crypto";
import type {
  ApprovalRecord,
  ApprovalRequest
} from "./types.js";

export interface ApprovalManagerOptions {
  now?: () => Date;
  defaultExpiresInMs?: number;
}

export class ApprovalManager {
  private readonly approvals = new Map<string, ApprovalRecord>();

  constructor(private readonly options: ApprovalManagerOptions = {}) {}

  createApproval(request: ApprovalRequest): ApprovalRecord {
    const approvedAt = (this.options.now?.() ?? new Date()).toISOString();
    const expiresInMs = request.expiresInMs ??
      this.options.defaultExpiresInMs ??
      5 * 60 * 1000;
    if (!Number.isFinite(expiresInMs) || expiresInMs <= 0) {
      throw new Error("Approval expiry must be a positive duration.");
    }
    const expiresAt = new Date(
      Date.parse(approvedAt) + expiresInMs
    ).toISOString();
    const operationFingerprint = createOperationFingerprint(request.operation);
    const approval: ApprovalRecord = {
      approvalId: createApprovalId(request, operationFingerprint, approvedAt),
      workspaceId: request.workspaceId,
      planId: request.planId,
      planFingerprint: request.planFingerprint,
      actionId: request.actionId,
      operationFingerprint,
      risk: request.risk,
      scope: request.scope,
      approvedAt,
      expiresAt
    };
    this.approvals.set(approval.approvalId, approval);
    return approval;
  }

  createApprovals(requests: readonly ApprovalRequest[]): ApprovalRecord[] {
    const created: ApprovalRecord[] = [];
    try {
      for (const request of requests) created.push(this.createApproval(request));
      return created;
    } catch (error) {
      // A failed batch must not leave a partially approved execution plan.
      for (const record of created) this.approvals.delete(record.approvalId);
      throw error;
    }
  }

  validateApproval(
    approval: ApprovalRecord,
    request: ApprovalRequest
  ): boolean {
    if (this.approvals.get(approval.approvalId) !== approval) {
      return false;
    }
    const now = (this.options.now?.() ?? new Date()).getTime();
    return approval.workspaceId === request.workspaceId &&
      approval.planId === request.planId &&
      approval.planFingerprint === request.planFingerprint &&
      approval.actionId === request.actionId &&
      approval.operationFingerprint === createOperationFingerprint(request.operation) &&
      approval.risk === request.risk &&
      approval.scope === request.scope &&
      Date.parse(approval.expiresAt) > now;
  }

  getApproval(approvalId: string): ApprovalRecord | undefined {
    return this.approvals.get(approvalId);
  }

  getApprovals(planId: string): ApprovalRecord[] {
    return [...this.approvals.values()]
      .filter((approval) => approval.planId === planId)
      .sort((a, b) => a.approvalId.localeCompare(b.approvalId));
  }

  revokeApprovals(planId?: string): void {
    if (planId === undefined) {
      this.approvals.clear();
      return;
    }
    for (const [id, approval] of this.approvals) {
      if (approval.planId === planId) {
        this.approvals.delete(id);
      }
    }
  }
}

export function createOperationFingerprint(operation: unknown): string {
  return createHash("sha256")
    .update(canonicalJson(operation))
    .digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entryValue]) =>
      `${JSON.stringify(key)}:${canonicalJson(entryValue)}`
    ).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function createApprovalId(
  request: ApprovalRequest,
  operationFingerprint: string,
  approvedAt: string
): string {
  return `approval-${createHash("sha256")
    .update(canonicalJson({
      workspaceId: request.workspaceId,
      planId: request.planId,
      planFingerprint: request.planFingerprint,
      actionId: request.actionId,
      operationFingerprint,
      risk: request.risk,
      scope: request.scope,
      approvedAt,
      nonce: randomBytes(6).toString("hex")
    }))
    .digest("hex")
    .slice(0, 20)}`;
}
