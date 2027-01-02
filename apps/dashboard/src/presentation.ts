import type { ExecutionRun, SetupPlan, SetupPlanAction } from "./protocol.js";

export interface SetupActionGroups {
  changes: SetupPlanAction[];
  checks: SetupPlanAction[];
  excluded: SetupPlanAction[];
}

export function groupSetupActions(actions: readonly SetupPlanAction[]): SetupActionGroups {
  const groups: SetupActionGroups = { changes: [], checks: [], excluded: [] };

  for (const action of actions) {
    if (action.excluded) {
      groups.excluded.push(action);
      continue;
    }

    const needsAttention =
      action.approval === "required" ||
      action.approval === "explicit" ||
      action.diagnostic.status === "confirmed" ||
      action.diagnostic.status === "probable" ||
      Boolean(action.blockedReason);

    (needsAttention ? groups.changes : groups.checks).push(action);
  }

  return groups;
}

export interface WorkspaceStatus {
  label: string;
  tone: "blocked" | "warning" | "ready" | "unknown";
}

/**
 * A workspace is only healthy when its known problems are resolved and all
 * required evidence is present. Unknown read-only checks become verified after
 * a successful preflight; unknown dependency inventory remains visible until
 * an ecosystem-specific installed-state adapter can inspect it.
 */
export function computeOverallStatus(
  plan: SetupPlan | null,
  warningCount: number,
  dependencyProblems: number,
  dependencyUnknownCount: number,
  executionRun: ExecutionRun | null
): WorkspaceStatus {
  if (executionRun?.operations.some((operation) => operation.probeStatus === "blocked-by-policy") ||
      (plan?.repair?.summary.blockedByPolicy ?? 0) > 0) {
    return { label: "Blocked by policy", tone: "blocked" };
  }
  if (plan?.summary.readiness === "blocked" || executionRun?.status === "blocked") {
    return { label: "Blocked", tone: "blocked" };
  }

  const hasVerificationFailure = Object.values(executionRun?.actionStates ?? {})
    .some((state) => state === "verification_failed");
  const hasRepairProblems = Boolean(
    plan?.repair && (
      plan.repair.summary.missing > 0 ||
      plan.repair.summary.incompatible > 0 ||
      plan.repair.summary.conflicts > 0 ||
      plan.repair.summary.unsupported > 0 ||
      plan.repair.conflicts.length > 0
    )
  );
  if (executionRun?.status === "failed" ||
      hasVerificationFailure ||
      hasRepairProblems ||
      dependencyProblems > 0 ||
      (plan?.summary.confirmedProblems ?? 0) > 0 ||
      (plan?.summary.probableProblems ?? 0) > 0 ||
      warningCount > 0) {
    return { label: "Needs attention", tone: "warning" };
  }

  const hasUnverifiedActions = plan?.actions.some((action) => {
    if (action.excluded || action.diagnostic.status !== "unknown") return false;
    const operationNeedsPreflight =
      action.operation.kind === "read-only-check" ||
      action.operation.kind === "compiler-detection";
    return !operationNeedsPreflight ||
      executionRun?.actionStates?.[action.id] !== "succeeded";
  }) ?? false;
  const hasUnresolvedRepairEvidence = Boolean(
    plan?.repair && (
      plan.repair.summary.unknown > 0 ||
      plan.repair.summary.manual > 0
    )
  );

  if (hasUnverifiedActions ||
      dependencyUnknownCount > 0 ||
      hasUnresolvedRepairEvidence) {
    return { label: "Partially verified", tone: "unknown" };
  }

  const hasAnalyzedActions = (plan?.summary.includedActions ?? 0) > 0;
  if (plan && hasAnalyzedActions &&
      (plan.summary.readiness === "ready" || plan.summary.readiness === "unknown")) {
    return { label: "Healthy", tone: "ready" };
  }
  return { label: "Unknown", tone: "unknown" };
}
