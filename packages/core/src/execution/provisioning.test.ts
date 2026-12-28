import { describe, expect, it } from "vitest";
import {
  EnvironmentProvisioner,
  buildPackageCommand,
  type ProvisioningAction
} from "./provisioning.js";

describe("EnvironmentProvisioner", () => {
  it("resolves catalogue-backed requirements into dependency-ordered layers", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.python" },
      { entryId: "runtime.node", dependsOn: ["runtime.python"] }
    ], "windows");
    expect(graph.valid).toBe(true);
    expect(graph.actions).toHaveLength(2);
    expect(graph.parallelGroups).toHaveLength(2);
    const python = graph.actions.find((action) => action.entryId === "runtime.python")!;
    const node = graph.actions.find((action) => action.entryId === "runtime.node")!;
    expect(node.prerequisites).toEqual([python.id]);
    expect(graph.executionOrder).toEqual([python.id, node.id]);
  });

  it("does not provision unknown or unsupported catalogue entries", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.not-real" },
      { entryId: "runtime.bun" }
    ], "linux");
    expect(graph.valid).toBe(false);
    expect(graph.unresolved.map((item) => item.entryId)).toEqual([
      "runtime.not-real",
      "runtime.bun"
    ]);
  });

  it("rejects version pins when an adapter cannot guarantee the requested version", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.node", version: "22.1.0" }
    ], "windows");
    expect(graph.valid).toBe(false);
    expect(graph.unresolved[0]?.reason).toContain("cannot guarantee version");
  });

  it("builds fixed argument arrays and never accepts package-manager flags as package IDs", () => {
    const action: ProvisioningAction = {
      id: "test", entryId: "runtime.node", displayName: "Node.js",
      platform: "windows", manager: "winget", packageId: "OpenJS.NodeJS.LTS",
      requiresElevation: false, prerequisites: [], risk: "high",
      networkAccess: "required", executesThirdPartyCode: true,
      securityDisclosure: "test"
    };
    expect(buildPackageCommand(action)).toEqual({
      executable: "winget",
      args: ["install", "--id", "OpenJS.NodeJS.LTS", "--exact", "--silent",
        "--scope", "user", "--accept-package-agreements", "--accept-source-agreements"]
    });
    expect(() => buildPackageCommand({ ...action, packageId: "--source;evil" })).toThrow();
    expect(() => buildPackageCommand({ ...action, packageId: "Other.Publisher.Tool" })).toThrow();
  });

  it("detects dependency cycles and refuses execution graphs with cycles", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.node", dependsOn: ["runtime.python"] },
      { entryId: "runtime.python", dependsOn: ["runtime.node"] }
    ], "windows");
    expect(graph.valid).toBe(false);
    expect(graph.cycles).toHaveLength(1);
  });
});
