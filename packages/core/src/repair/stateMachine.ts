import type { RepairActionState } from "./types.js";

/**
 * Valid directed transitions for repair action lifecycle states.
 * Terminal states (`succeeded`, `already_satisfied`) never transition back to `running`.
 * Failed/cancelled/verification_failed actions may be retried via `planned` only on a fresh/re-approved plan.
 */
export const VALID_REPAIR_STATE_TRANSITIONS: Readonly<
  Record<RepairActionState, readonly RepairActionState[]>
> = {
  discovered: [
    "already_satisfied",
    "planned",
    "blocked",
    "requires_manual_action"
  ],
  already_satisfied: [],
  planned: [
    "awaiting_approval",
    "approved",
    "running",
    "blocked",
    "cancelled",
    "requires_manual_action",
    "already_satisfied"
  ],
  awaiting_approval: [
    "approved",
    "blocked",
    "cancelled",
    "planned"
  ],
  approved: [
    "running",
    "blocked",
    "cancelled",
    "awaiting_approval"
  ],
  running: [
    "succeeded",
    "failed",
    "cancelled",
    "verification_failed",
    "blocked"
  ],
  succeeded: [],
  failed: [
    "planned",
    "requires_manual_action",
    "blocked"
  ],
  cancelled: [
    "planned",
    "awaiting_approval"
  ],
  blocked: [
    "planned",
    "awaiting_approval",
    "requires_manual_action",
    "already_satisfied"
  ],
  verification_failed: [
    "planned",
    "requires_manual_action",
    "already_satisfied"
  ],
  requires_manual_action: [
    "already_satisfied",
    "planned"
  ]
};

export function canTransitionRepairState(
  from: RepairActionState,
  to: RepairActionState
): boolean {
  if (from === to) {
    return true;
  }
  return VALID_REPAIR_STATE_TRANSITIONS[from].includes(to);
}

export function assertRepairStateTransition(
  from: RepairActionState,
  to: RepairActionState,
  actionId?: string
): RepairActionState {
  if (!canTransitionRepairState(from, to)) {
    const target = actionId ? ` for action ${actionId}` : "";
    throw new Error(`Invalid repair action state transition${target}: ${from} -> ${to}.`);
  }
  return to;
}
