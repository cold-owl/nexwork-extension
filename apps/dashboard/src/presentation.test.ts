import { describe, expect, it } from "vitest";
import type { ExecutionRun, SetupPlan, SetupPlanAction } from "./protocol.js";
import { computeOverallStatus, groupSetupActions } from "./presentation.js";

function action(
  id: string,
  overrides: {
    approval?: string;
    status?: string;
    excluded?: boolean;
    blockedReason?: string;
    operation?: SetupPlanAction["operation"];
  } = {}
): SetupPlanAction {
  return {
    id,
    approval: overrides.approval ?? "none",
    diagnostic: { status: overrides.status ?? "informational" },
    excluded: overrides.excluded ?? false,
    blockedReason: overrides.blockedReason,
    operation: overrides.operation ?? { kind: "manual-review", instructions: "Review" }
  } as unknown as SetupPlanAction;
}

function plan(overrides: {
  readiness?: string;
  actions?: SetupPlanAction[];
  includedActions?: number;
  unknownStates?: number;
  repair?: SetupPlan["repair"];
} = {}): SetupPlan {
  return {
    id: "plan",
    actions: overrides.actions ?? [],
    repair: overrides.repair,
    summary: {
      readiness: overrides.readiness ?? "ready",
      totalActions: overrides.includedActions ?? 1,
      includedActions: overrides.includedActions ?? 1,
      excludedActions: 0,
      requiredApprovals: 0,
      riskCounts: {},
      confirmedProblems: 0,
      probableProblems: 0,
      unknownStates: overrides.unknownStates ?? 0,
      informationalRecommendations: 0
    }
  } as unknown as SetupPlan;
}

function executionRun(actionStates: Record<string, string> = {}): ExecutionRun {
  return {
    planId: "plan",
    status: "succeeded",
    operations: [],
    actionStates
  } as unknown as ExecutionRun;
}

describe("groupSetupActions", () => {
  it("groups fixes, routine checks and excluded suggestions without dropping actions", () => {
    const actions = [
      action("dependency-install", { approval: "required" }),
      action("missing-runtime", { status: "confirmed" }),
      action("probable-config", { status: "probable" }),
      action("blocked-action", { blockedReason: "Unsupported by policy." }),
      action("read-only-check"),
      action("validation", { status: "informational" }),
      action("skipped-suggestion", { approval: "explicit", excluded: true })
    ];

    const groups = groupSetupActions(actions);

    expect(groups.changes.map((item) => item.id)).toEqual([
      "dependency-install",
      "missing-runtime",
      "probable-config",
      "blocked-action"
    ]);
    expect(groups.checks.map((item) => item.id)).toEqual(["read-only-check", "validation"]);
    expect(groups.excluded.map((item) => item.id)).toEqual(["skipped-suggestion"]);

    const groupedIds = [...groups.changes, ...groups.checks, ...groups.excluded].map((item) => item.id);
    expect(groupedIds.sort()).toEqual(actions.map((item) => item.id).sort());
    expect(new Set(groupedIds).size).toBe(actions.length);
  });

  it("keeps every explicit approval in the changes group", () => {
    const groups = groupSetupActions([
      action("host-command", { approval: "explicit", status: "informational" })
    ]);

    expect(groups.changes.map((item) => item.id)).toEqual(["host-command"]);
    expect(groups.checks).toHaveLength(0);
  });
});

describe("computeOverallStatus", () => {
  it("does not call an unprobed runtime healthy", () => {
    const runtime = action("node-runtime", {
      status: "unknown",
      operation: { kind: "read-only-check", executable: "node", args: ["--version"], cwd: "/workspace" } as unknown as SetupPlanAction["operation"]
    });
    const result = computeOverallStatus(
      plan({ readiness: "unknown", actions: [runtime], unknownStates: 1 }),
      0,
      0,
      0,
      null
    );

    expect(result).toEqual({ label: "Partially verified", tone: "unknown" });
  });

  it("promotes a plan after all unknown read-only checks pass preflight", () => {
    const runtime = action("node-runtime", {
      status: "unknown",
      operation: { kind: "read-only-check", executable: "node", args: ["--version"], cwd: "/workspace" } as unknown as SetupPlanAction["operation"]
    });
    const result = computeOverallStatus(
      plan({ readiness: "unknown", actions: [runtime], unknownStates: 1 }),
      0,
      0,
      0,
      executionRun({ "node-runtime": "succeeded" })
    );

    expect(result).toEqual({ label: "Healthy", tone: "ready" });
  });

  it("keeps dependency installed-state uncertainty visible after preflight", () => {
    const runtime = action("node-runtime", {
      status: "unknown",
      operation: { kind: "read-only-check", executable: "node", args: ["--version"], cwd: "/workspace" } as unknown as SetupPlanAction["operation"]
    });
    const result = computeOverallStatus(
      plan({ readiness: "unknown", actions: [runtime], unknownStates: 1 }),
      0,
      0,
      3,
      executionRun({ "node-runtime": "succeeded" })
    );

    expect(result).toEqual({ label: "Partially verified", tone: "unknown" });
  });

  it("treats unsupported repair requirements as problems, not successful setup", () => {
    const result = computeOverallStatus(
      plan({
        repair: {
          summary: { missing: 0, incompatible: 0, conflicts: 0, unsupported: 1, unknown: 0, manual: 0, blockedByPolicy: 0 },
          conflicts: []
        } as unknown as SetupPlan["repair"]
      }),
      0,
      0,
      0,
      null
    );

    expect(result).toEqual({ label: "Needs attention", tone: "warning" });
  });

  it("keeps an empty workspace unknown", () => {
    const result = computeOverallStatus(
      plan({ readiness: "unknown", includedActions: 0 }),
      0,
      0,
      0,
      null
    );

    expect(result).toEqual({ label: "Unknown", tone: "unknown" });
  });
});
