import { describe, expect, it } from "vitest";
import type { SetupPlanAction } from "./protocol.js";
import { groupSetupActions } from "./presentation.js";

function action(
  id: string,
  overrides: {
    approval?: string;
    status?: string;
    excluded?: boolean;
    blockedReason?: string;
  } = {}
): SetupPlanAction {
  return {
    id,
    approval: overrides.approval ?? "none",
    diagnostic: { status: overrides.status ?? "informational" },
    excluded: overrides.excluded ?? false,
    blockedReason: overrides.blockedReason
  } as unknown as SetupPlanAction;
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
