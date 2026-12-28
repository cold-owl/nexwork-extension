import { describe, expect, it } from "vitest";
import { ApprovalManager } from "./approval.js";
import { ExecutionPolicy } from "./policy.js";

describe("ExecutionPolicy", () => {
  it("allows read-only probes automatically", () => {
    const decision = new ExecutionPolicy().evaluate({
      kind: "read-only-check",
      executable: "node",
      args: ["--version"],
      cwd: "C:\\workspace"
    });

    expect(decision).toMatchObject({
      allowed: true,
      category: "read-only-probe",
      approvalRequirement: "automatic",
      requiresNetwork: false
    });
  });

  it("requires explicit approval for project changes and dependency installation", () => {
    const policy = new ExecutionPolicy();
    expect(policy.evaluate({
      kind: "file-change",
      operation: "create",
      path: "C:\\workspace\\CMakePresets.json"
    })).toMatchObject({
      allowed: true,
      approvalRequirement: "explicit",
      category: "project-file-change"
    });
    expect(policy.evaluate({
      kind: "dependency-install",
      packageManager: "npm",
      args: ["install"],
      cwd: "C:\\workspace"
    })).toMatchObject({
      allowed: true,
      approvalRequirement: "explicit",
      requiresNetwork: true
    });
  });

  it("requires host-process approval for project scripts and blocks manual review", () => {
    const policy = new ExecutionPolicy();
    expect(policy.evaluate({
      kind: "script-run",
      packageManager: "npm",
      script: "build",
      cwd: "C:\\workspace"
    })).toMatchObject({
      allowed: true,
      category: "host-process-execution",
      approvalRequirement: "explicit",
      executesRepositoryCode: true,
      networkAccess: "possible"
    });
    expect(policy.evaluate({
      kind: "manual-review",
      instructions: "Review"
    }).allowed).toBe(false);
  });
});

describe("ApprovalManager", () => {
  it("binds approval to workspace, plan, action and exact operation", () => {
    const manager = new ApprovalManager({
      now: () => new Date("2026-01-01T00:00:00Z"),
      defaultExpiresInMs: 60_000
    });
    const request = {
      workspaceId: "workspace",
      planId: "plan",
      planFingerprint: "plan-fingerprint",
      actionId: "action",
      operation: {
        kind: "dependency-install" as const,
        packageManager: "npm" as const,
        args: ["install"],
        cwd: "C:\\workspace"
      },
      risk: "medium" as const,
      scope: "network" as const
    };
    const approval = manager.createApproval(request);

    expect(manager.validateApproval(approval, request)).toBe(true);
    expect(manager.validateApproval(approval, {
      ...request,
      operation: { ...request.operation, args: ["install", "malicious"] }
    })).toBe(false);
    expect(manager.validateApproval(approval, {
      ...request,
      planFingerprint: "changed"
    })).toBe(false);
  });

  it("expires approvals", () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const manager = new ApprovalManager({
      now: () => now,
      defaultExpiresInMs: 1_000
    });
    const request = {
      workspaceId: "workspace",
      planId: "plan",
      planFingerprint: "fingerprint",
      actionId: "action",
      operation: {
        kind: "file-change" as const,
        operation: "create" as const,
        path: "C:\\workspace\\file"
      },
      risk: "medium" as const,
      scope: "project" as const
    };
    const approval = manager.createApproval(request);
    now = new Date("2026-01-01T00:00:02Z");

    expect(manager.validateApproval(approval, request)).toBe(false);
  });

  it("invalidates approvals after manager restart", () => {
    const request = {
      workspaceId: "workspace",
      planId: "plan",
      planFingerprint: "fingerprint",
      actionId: "action",
      operation: {
        kind: "file-change" as const,
        operation: "create" as const,
        path: "C:\\workspace\\file"
      },
      risk: "medium" as const,
      scope: "project" as const
    };
    const original = new ApprovalManager();
    const approval = original.createApproval(request);

    expect(new ApprovalManager().validateApproval(approval, request)).toBe(false);
  });
});
