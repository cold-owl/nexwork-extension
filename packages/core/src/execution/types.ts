import type {
  ApprovalRequirement,
  ProposedOperation,
  SetupPlan,
  SetupRisk
} from "../planner/types.js";
import type { RepairActionState } from "../repair/types.js";

export type ProcessStatus =
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed-out"
  | "missing-executable"
  | "blocked-by-policy"
  | "permission-error"
  | "invalid-request"
  | "process-error";

export interface ProcessRequest {
  executable: string;
  args: readonly string[];
  cwd: string;
  workspaceRoot: string;
  timeoutMs?: number;
  envAllowlist?: readonly string[];
  outputLimitBytes?: number;
  envOverrides?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

export interface ProcessResult {
  status: ProcessStatus;
  exitCode?: number;
  stdout: string;
  stderr: string;
  resolvedExecutable?: string;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  error?: string;
  timedOut: boolean;
  cancelled: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export type ToolchainStatus =
  | "available"
  | "unavailable"
  | "blocked-by-policy"
  | "inaccessible"
  | "incompatible"
  | "cancelled"
  | "timed-out"
  | "unknown";

export interface ToolchainProbeResult {
  tool: string;
  status: ToolchainStatus;
  version?: string;
  resolvedExecutable?: string;
  exitCode?: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  error?: string;
}

export type OperationCategory =
  | "read-only-probe"
  | "project-file-change"
  | "dependency-install"
  | "host-process-execution"
  | "network-operation"
  | "global-system-change"
  | "destructive-operation";

export interface ExecutionPolicyDecision {
  allowed: boolean;
  category: OperationCategory;
  approvalRequirement: ApprovalRequirement;
  requiresNetwork: boolean;
  executesRepositoryCode: boolean;
  executesThirdPartyCode: boolean;
  networkAccess: "none" | "possible" | "required";
  reason: string;
}

export type ApprovalScope =
  | "read-only"
  | "project"
  | "network"
  | "host-process"
  | "global"
  | "destructive";

export interface ApprovalRequest {
  workspaceId: string;
  planId: string;
  planFingerprint: string;
  actionId: string;
  operation: ProposedOperation;
  risk: SetupRisk;
  scope: ApprovalScope;
  expiresInMs?: number;
}

export interface ApprovalRecord {
  approvalId: string;
  workspaceId: string;
  planId: string;
  planFingerprint: string;
  actionId: string;
  operationFingerprint: string;
  risk: SetupRisk;
  scope: ApprovalScope;
  approvedAt: string;
  expiresAt: string;
}

export type JournalStatus =
  | "pending"
  | "awaiting-approval"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "unknown"
  | "blocked"
  | "skipped";

export interface OperationJournalRecord {
  schemaVersion: 1;
  operationId: string;
  planId: string;
  actionId: string;
  workspaceId: string;
  operationType: string;
  startedAt: string;
  finishedAt?: string;
  executable?: string;
  args: string[];
  cwd: string;
  approval?: ApprovalRecord;
  status: JournalStatus;
  exitCode?: number;
  durationMs?: number;
  commandCompleted?: boolean;
  setupOperationCompleted?: boolean;
  verificationStatus?: VerificationStatus;
  verificationDetails?: string;
  stdout: string;
  stderr: string;
  error?: string;
  affectedFiles: string[];
  reversibility: string;
  recovery?: {
    snapshotId?: string;
    restored: boolean;
    reason?: string;
  };
  probeStatus?: ToolchainStatus;
}

export type ExecutionOperationStatus =
  | "succeeded"
  | "failed"
  | "cancelled"
  | "blocked"
  | "awaiting-approval"
  | "skipped";

export type VerificationStatus =
  | "verified"
  | "failed"
  | "unavailable";

export type ValidationStatus =
  | "passed"
  | "failed"
  | "skipped"
  | "blocked"
  | "unknown"
  | "not-applicable";

export interface ValidationCheck {
  id: string;
  status: ValidationStatus;
  details: string;
  resolvedExecutable?: string;
  commandCompleted?: boolean;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

export interface ValidationReport {
  status: ValidationStatus;
  checks: ValidationCheck[];
  details: string;
}

export interface ExecutionOperationResult {
  operationId: string;
  actionId: string;
  status: ExecutionOperationStatus;
  startedAt: string;
  finishedAt: string;
  exitCode?: number;
  durationMs?: number;
  commandCompleted?: boolean;
  setupOperationCompleted?: boolean;
  verificationStatus?: VerificationStatus;
  verificationDetails?: string;
  stdout: string;
  stderr: string;
  error?: string;
  probeStatus?: ToolchainStatus;
  approvalId?: string;
  affectedFiles?: string[];
  recoveryStatus?: "none" | "restored" | "partial" | "blocked" | "unavailable";
  recoveryDetails?: string;
  journalRecord?: OperationJournalRecord;
}

export type ExecutionRunStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "blocked";

export interface ExecutionRun {
  runId: string;
  planId: string;
  workspaceId: string;
  status: ExecutionRunStatus;
  startedAt: string;
  finishedAt?: string;
  operations: ExecutionOperationResult[];
  currentActionId?: string;
  progress: {
    completed: number;
    total: number;
  };
  cancelled: boolean;
  error?: string;
  actionStates?: Record<string, RepairActionState>;
}

export interface ExecutionProgress {
  runId: string;
  planId: string;
  currentActionId?: string;
  completed: number;
  total: number;
  status: ExecutionRunStatus;
}

export interface ExecutionRequest {
  plan: SetupPlan;
  workspaceId: string;
  preflightOnly?: boolean;
  approvals?: readonly ApprovalRecord[];
  signal?: AbortSignal;
  elevatedHostConfirmed?: boolean;
  onProgress?: (progress: ExecutionProgress) => void | Promise<void>;
}

export interface RecoverySnapshot {
  schemaVersion: 1;
  snapshotId: string;
  workspaceId: string;
  filePath: string;
  originalHash: string;
  contentBase64: string;
  mode?: number;
  createdAt: string;
}
