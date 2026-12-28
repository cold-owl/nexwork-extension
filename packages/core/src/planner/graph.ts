import type {
  BlockedPlanAction,
  SetupPlanAction,
  SetupPlanGraph,
  SetupPlanGraphValidation
} from "./types.js";

export function validatePlanGraph(actions: readonly SetupPlanAction[]): SetupPlanGraphValidation {
  const ids = actions.map((action) => action.id);
  const duplicateActionIds = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  const impossiblePrerequisites = actions.flatMap((action) =>
    action.prerequisites
      .filter((prerequisite) => !ids.includes(prerequisite))
      .map((prerequisite) => ({ actionId: action.id, prerequisiteId: prerequisite }))
  );
  const cycles = findCycles(actions);
  const contradictoryActions = findContradictions(actions);
  return {
    valid: duplicateActionIds.length === 0 &&
      cycles.length === 0 &&
      impossiblePrerequisites.length === 0 &&
      contradictoryActions.length === 0,
    duplicateActionIds,
    cycles,
    impossiblePrerequisites,
    contradictoryActions
  };
}

export function buildPlanGraph(actions: readonly SetupPlanAction[]): SetupPlanGraph {
  const validation = validatePlanGraph(actions);
  const activeActions = actions.filter((action) => !action.excluded);
  const activeIds = new Set(activeActions.map((action) => action.id));
  const blockedActions: BlockedPlanAction[] = [];
  const blockedIds = new Set<string>();

  for (const impossible of validation.impossiblePrerequisites) {
    if (activeIds.has(impossible.actionId)) {
      blockedIds.add(impossible.actionId);
      blockedActions.push({
        actionId: impossible.actionId,
        reason: `Prerequisite ${impossible.prerequisiteId} does not exist.`,
        blockingActionIds: [impossible.prerequisiteId]
      });
    }
  }

  for (const cycle of validation.cycles) {
    for (const actionId of cycle) {
      if (activeIds.has(actionId)) {
        blockedIds.add(actionId);
        blockedActions.push({
          actionId,
          reason: "Action participates in a prerequisite cycle.",
          blockingActionIds: cycle.filter((id) => id !== actionId)
        });
      }
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const action of activeActions) {
      if (blockedIds.has(action.id)) {
        continue;
      }
      const missingPrerequisites = action.prerequisites.filter((prerequisite) =>
        activeIds.has(prerequisite) && blockedIds.has(prerequisite)
      );
      const excludedPrerequisites = action.prerequisites.filter((prerequisite) =>
        !activeIds.has(prerequisite) &&
        actions.some((candidate) => candidate.id === prerequisite && candidate.excluded)
      );
      if (missingPrerequisites.length > 0 || excludedPrerequisites.length > 0) {
        const blockingActionIds = [...new Set([...missingPrerequisites, ...excludedPrerequisites])];
        blockedIds.add(action.id);
        blockedActions.push({
          actionId: action.id,
          reason: excludedPrerequisites.length > 0
            ? "A prerequisite action was excluded."
            : "A prerequisite action is blocked.",
          blockingActionIds
        });
        changed = true;
      }
    }
  }

  const remaining = activeActions.filter((action) => !blockedIds.has(action.id));
  const ordered: string[] = [];
  const parallelGroups: string[][] = [];
  const completed = new Set<string>();
  while (remaining.length > 0) {
    const layer = remaining
      .filter((action) => action.prerequisites.every((prerequisite) =>
        completed.has(prerequisite)
      ))
      .map((action) => action.id)
      .sort();
    if (layer.length === 0) {
      break;
    }
    parallelGroups.push(layer);
    ordered.push(...layer);
    for (const actionId of layer) {
      completed.add(actionId);
    }
    for (const actionId of layer) {
      const index = remaining.findIndex((action) => action.id === actionId);
      if (index >= 0) {
        remaining.splice(index, 1);
      }
    }
  }

  const uniqueBlockedActions = [...new Map(
    blockedActions.map((blocked) => [blocked.actionId, blocked])
  ).values()].sort((a, b) => a.actionId.localeCompare(b.actionId));

  return {
    executionOrder: ordered,
    parallelGroups,
    blockedActions: uniqueBlockedActions,
    validation
  };
}

function findCycles(actions: readonly SetupPlanAction[]): string[][] {
  const actionMap = new Map(actions.map((action) => [action.id, action]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const visit = (actionId: string): void => {
    if (visiting.has(actionId)) {
      const cycleStart = stack.indexOf(actionId);
      if (cycleStart >= 0) {
        cycles.push([...stack.slice(cycleStart), actionId]);
      }
      return;
    }
    if (visited.has(actionId)) {
      return;
    }
    visiting.add(actionId);
    stack.push(actionId);
    const action = actionMap.get(actionId);
    for (const prerequisite of action?.prerequisites ?? []) {
      if (actionMap.has(prerequisite)) {
        visit(prerequisite);
      }
    }
    stack.pop();
    visiting.delete(actionId);
    visited.add(actionId);
  };

  for (const action of [...actions].sort((a, b) => a.id.localeCompare(b.id))) {
    visit(action.id);
  }
  return cycles
    .map((cycle) => [...new Set(cycle)].sort())
    .sort((a, b) => a.join(",").localeCompare(b.join(",")));
}

function findContradictions(actions: readonly SetupPlanAction[]): Array<{ actionIds: string[]; reason: string }> {
  const contradictions: Array<{ actionIds: string[]; reason: string }> = [];
  const pairs: Array<[SetupPlanAction["type"], SetupPlanAction["type"], string]> = [
    ["install-runtime", "skip-runtime", "Runtime installation and runtime skip contradict."],
    ["install-dependencies", "skip-dependency-install", "Dependency installation and dependency skip contradict."],
    ["create-virtual-environment", "remove-virtual-environment", "Virtual environment creation and removal contradict."]
  ];
  for (const [leftType, rightType, reason] of pairs) {
    const left = actions.filter((action) => action.type === leftType);
    const right = actions.filter((action) => action.type === rightType);
    for (const leftAction of left) {
      for (const rightAction of right) {
        if (leftAction.targetProject === rightAction.targetProject &&
            leftAction.ecosystem === rightAction.ecosystem) {
          contradictions.push({
            actionIds: [leftAction.id, rightAction.id].sort(),
            reason
          });
        }
      }
    }
  }
  return contradictions;
}
