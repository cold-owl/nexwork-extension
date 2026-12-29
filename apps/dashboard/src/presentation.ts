import type { SetupPlanAction } from "./protocol.js";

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
