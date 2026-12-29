import { describe, expect, it } from "vitest";
import type { ProcessRunner } from "./processRunner.js";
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

  it("does not guess a unique mapping when an explicitly empty manager inventory is supplied", () => {
    const graph = new EnvironmentProvisioner().resolve(
      [{ entryId: "runtime.node" }],
      "windows",
      [],
      []
    );
    expect(graph.valid).toBe(false);
    expect(graph.actions).toHaveLength(0);
    expect(graph.unresolved[0]?.reason).toContain("No detected package manager");
  });

  it("selects a Linux mapping only when its package manager is detected", () => {
    const provisioner = new EnvironmentProvisioner();
    const dnf = provisioner.resolve([{ entryId: "runtime.node" }], "linux", [], ["DNF"]);
    expect(dnf.valid).toBe(true);
    expect(dnf.actions[0]?.manager).toBe("dnf");
    expect(dnf.actions[0]?.packageId).toBe("nodejs");

    const pacman = provisioner.resolve([{ entryId: "runtime.node" }], "linux", [], ["pacman"]);
    expect(pacman.valid).toBe(true);
    expect(pacman.actions[0]?.manager).toBe("pacman");

    const unknownManager = provisioner.resolve([{ entryId: "runtime.node" }], "linux", [], ["zypper"]);
    expect(unknownManager.valid).toBe(false);
    expect(unknownManager.unresolved[0]?.reason).toContain("zypper");

    const ambiguousManagers = provisioner.resolve(
      [{ entryId: "runtime.node" }],
      "linux",
      [],
      ["apt-get", "dnf"]
    );
    expect(ambiguousManagers.valid).toBe(false);
    expect(ambiguousManagers.unresolved[0]?.reason).toContain("apt-get, dnf");
  });

  it("rejects version pins when an adapter cannot guarantee the requested version", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.node", version: "22.1.0" }
    ], "windows");
    expect(graph.valid).toBe(false);
    expect(graph.unresolved[0]?.reason).toContain("cannot guarantee version");
  });

  it("does not discard duplicate version constraints", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.node" },
      { entryId: "runtime.node", version: "22" }
    ], "windows");
    expect(graph.valid).toBe(false);
    expect(graph.unresolved[0]?.reason).toContain("cannot guarantee version 22");
  });

  it("reports conflicting versions for the same requirement", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.node", version: "20" },
      { entryId: "runtime.node", version: "22" }
    ], "windows");
    expect(graph.valid).toBe(false);
    expect(graph.unresolved[0]?.reason).toContain("Conflicting requested versions");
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

  it("maps apt Rust provisioning to Cargo so both registered probes can verify", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.rust" }
    ], "linux", [], ["apt-get"]);
    expect(graph.valid).toBe(true);
    expect(graph.actions[0]?.packageId).toBe("cargo");
    expect(graph.actions[0]?.manager).toBe("apt-get");
  });

  it("resolves G++ through the distribution's compiler package", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "compiler.gxx" }
    ], "linux", [], ["apt-get"]);
    expect(graph.valid).toBe(true);
    expect(graph.actions[0]?.manager).toBe("apt-get");
    expect(graph.actions[0]?.packageId).toBe("g++");
  });

  it("installs Rust and Cargo together on Fedora using curated package IDs", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.rust" }
    ], "linux", [], ["dnf"]);
    expect(graph.valid).toBe(true);
    expect(graph.actions[0]?.packageId).toBe("rust");
    expect(graph.actions[0]?.additionalPackageIds).toEqual(["cargo"]);
    expect(buildPackageCommand(graph.actions[0]!)).toEqual({
      executable: "dnf",
      args: ["install", "--assumeyes", "rust", "cargo"]
    });
  });

  it("uses fixed distro-specific command arguments for DNF and Pacman", () => {
    const base: ProvisioningAction = {
      id: "linux-node",
      entryId: "runtime.node",
      displayName: "Node.js",
      platform: "linux",
      manager: "dnf",
      packageId: "nodejs",
      requiresElevation: true,
      prerequisites: [],
      risk: "critical",
      networkAccess: "required",
      executesThirdPartyCode: true,
      securityDisclosure: "test"
    };
    expect(buildPackageCommand(base)).toEqual({
      executable: "dnf",
      args: ["install", "--assumeyes", "nodejs"]
    });
    expect(buildPackageCommand({
      ...base,
      manager: "pacman",
      packageId: "nodejs"
    })).toEqual({
      executable: "pacman",
      args: ["-S", "--noconfirm", "--needed", "nodejs"]
    });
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

describe("EnvironmentProvisioner approval gates", () => {
  it("refuses to guess a Linux package manager when none is supplied", () => {
    const graph = new EnvironmentProvisioner().resolve([{ entryId: "runtime.node" }], "linux");
    expect(graph.valid).toBe(false);
    expect(graph.actions).toHaveLength(0);
    expect(graph.unresolved[0]?.reason).toContain("detected package manager");
  });

  it("does not invoke an installer when explicit approval is declined", async () => {
    const runner = { run: async () => { throw new Error("installer must not run"); } } as unknown as ProcessRunner;
    const provisioner = new EnvironmentProvisioner({ processRunner: runner });
    const graph = provisioner.resolve([{ entryId: "runtime.node" }], "windows");
    const result = await provisioner.execute(graph, {
      workspaceRoot: process.cwd(),
      approve: async () => false,
      verify: async () => ({ verified: true, details: "not expected to run" })
    });
    expect(result).toHaveLength(1);
    expect(result[0]?.status).toBe("awaiting-approval");
  });

  it("does not invoke privileged Linux installation from an unprivileged host", async () => {
    const runner = { run: async () => { throw new Error("installer must not run"); } } as unknown as ProcessRunner;
    const provisioner = new EnvironmentProvisioner({ processRunner: runner });
    const graph = provisioner.resolve([{ entryId: "runtime.node" }], "linux", [], ["apt-get"]);
    let approvalRequested = false;
    const result = await provisioner.execute(graph, {
      workspaceRoot: process.cwd(),
      approve: async () => { approvalRequested = true; return true; },
      verify: async () => ({ verified: true, details: "not expected to run" })
    });
    expect(result[0]?.status).toBe("blocked");
    expect(approvalRequested).toBe(false);
  });
});
