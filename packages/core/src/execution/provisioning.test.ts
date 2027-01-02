import { describe, expect, it } from "vitest";
import { ENVIRONMENT_CATALOG } from "../environment-library/catalog.js";
import type { ProcessRunner } from "./processRunner.js";
import type { ProcessRequest, ProcessResult } from "./types.js";
import { TOOLCHAIN_DEFINITIONS } from "./toolchainProbe.js";
import {
  EnvironmentProvisioner,
  PROVISIONING_CATALOG,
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
      { entryId: "runtime.swift" },
      { entryId: "runtime.dart" }
    ], "linux");
    expect(graph.valid).toBe(false);
    expect(graph.unresolved.map((item) => item.entryId)).toEqual([
      "runtime.not-real",
      "runtime.swift",
      "runtime.dart"
    ]);

    const windowsErlang = new EnvironmentProvisioner().resolve(
      [{ entryId: "runtime.erlang" }],
      "windows",
      [],
      ["winget"]
    );
    expect(windowsErlang.valid).toBe(false);
    expect(windowsErlang.unresolved[0]?.entryId).toBe("runtime.erlang");
  });

  it("uses Linuxbrew only when explicitly detected and keeps the package command fixed", () => {
    const provisioner = new EnvironmentProvisioner();
    const absent = provisioner.resolve(
      [{ entryId: "package-manager.rebar3" }],
      "linux",
      [],
      []
    );
    expect(absent.valid).toBe(false);
    expect(absent.unresolved[0]?.reason).toContain("No detected package manager");

    const detected = provisioner.resolve(
      [{ entryId: "package-manager.rebar3" }],
      "linux",
      [],
      ["brew"]
    );
    expect(detected.valid).toBe(true);
    expect(detected.actions[0]?.manager).toBe("brew");
    expect(buildPackageCommand(detected.actions[0]!)).toEqual({
      executable: "brew",
      args: ["install", "rebar3"]
    });
    expect(() => buildPackageCommand({
      ...detected.actions[0]!,
      packageId: "rebar3;--eval=malicious"
    })).toThrow();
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

    const unknownManager = provisioner.resolve([{ entryId: "runtime.node" }], "linux", [], ["yum"]);
    expect(unknownManager.valid).toBe(false);
    expect(unknownManager.unresolved[0]?.reason).toContain("yum");

    const ambiguousManagers = provisioner.resolve(
      [{ entryId: "runtime.node" }],
      "linux",
      [],
      ["apt-get", "dnf"]
    );
    expect(ambiguousManagers.valid).toBe(false);
    expect(ambiguousManagers.unresolved[0]?.reason).toContain("apt-get, dnf");
  });

  it("rejects version ranges when the selected adapter only supports exact versions", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.node", version: ">=22 <23" }
    ], "windows");
    expect(graph.valid).toBe(false);
    expect(graph.unresolved[0]?.reason).toContain("exact semantic version");
  });

  it("supports exact WinGet versions and emits the pinned version as a separate argument", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.node", version: "v22.14.0" }
    ], "windows");
    expect(graph.valid).toBe(true);
    expect(graph.actions[0]?.version).toBe("22.14.0");
    expect(buildPackageCommand(graph.actions[0]!)).toEqual({
      executable: "winget",
      args: ["install", "--id", "OpenJS.NodeJS.LTS", "--exact", "--version", "22.14.0", "--silent",
        "--scope", "user", "--accept-package-agreements", "--accept-source-agreements"]
    });
    const partial = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.node", version: "22" }
    ], "windows");
    expect(partial.valid).toBe(false);
  });



  it("does not apply a pinned version to a different JDK or SDK major family", () => {
    const provisioner = new EnvironmentProvisioner();
    const javaMismatch = provisioner.resolve([
      { entryId: "runtime.java", version: "17.0.11" }
    ], "windows");
    expect(javaMismatch.valid).toBe(false);
    expect(javaMismatch.unresolved[0]?.reason).toContain("installs major 21");

    const dotnetMismatch = provisioner.resolve([
      { entryId: "runtime.dotnet", version: "8.0.100" }
    ], "windows");
    expect(dotnetMismatch.valid).toBe(false);
    expect(dotnetMismatch.unresolved[0]?.reason).toContain("installs major 10");

    const javaMatch = provisioner.resolve([
      { entryId: "runtime.java", version: "21.0.5" }
    ], "windows");
    expect(javaMatch.valid).toBe(true);
    const dotnetMatch = provisioner.resolve([
      { entryId: "runtime.dotnet", version: "10.0.100" }
    ], "windows");
    expect(dotnetMatch.valid).toBe(true);
  });


  it("supports exact Python patch pins only for the curated Python 3.14 WinGet family", () => {
    const provisioner = new EnvironmentProvisioner();
    const supported = provisioner.resolve([
      { entryId: "runtime.python", version: "3.14.2" }
    ], "windows");
    expect(supported.valid).toBe(true);
    expect(supported.actions[0]?.packageId).toBe("Python.Python.3.14");
    expect(buildPackageCommand(supported.actions[0]!).args).toContain("--version");
    expect(buildPackageCommand(supported.actions[0]!).args).toContain("3.14.2");

    for (const version of ["3.13.7", "3.12.8"]) {
      const unsupported = provisioner.resolve([
        { entryId: "runtime.python", version }
      ], "windows");
      expect(unsupported.valid, version).toBe(false);
      expect(unsupported.unresolved[0]?.reason).toContain("Python 3.14");
    }

    const partial = provisioner.resolve([
      { entryId: "runtime.python", version: "3.14" }
    ], "windows");
    expect(partial.valid).toBe(false);
    expect(partial.unresolved[0]?.reason).toContain("complete exact semantic version");
  });

  it("supports exact WinGet pins for additional curated toolchains", () => {
    const provisioner = new EnvironmentProvisioner();
    const cases = [
      { entryId: "runtime.go", version: "1.23.4" },
      { entryId: "runtime.deno", version: "2.1.4" },
      { entryId: "runtime.dart", version: "3.13.6" },
      { entryId: "runtime.java", version: "21.0.5" },
      { entryId: "runtime.dotnet", version: "10.0.100" },
      { entryId: "build.cmake", version: "3.30.5" },
      { entryId: "compiler.clang", version: "19.1.0" },
      { entryId: "build.ninja", version: "1.12.1" }
    ];
    for (const requirement of cases) {
      const graph = provisioner.resolve([requirement], "windows");
      expect(graph.valid, requirement.entryId).toBe(true);
      expect(graph.actions[0]?.version).toBe(requirement.version);
      const command = buildPackageCommand(graph.actions[0]!);
      expect(command.args).toContain("--version");
      expect(command.args).toContain(requirement.version);
    }

    const deno = provisioner.resolve([{ entryId: "runtime.deno", version: "2.1.4" }], "windows");
    expect(deno.actions[0]?.packageId).toBe("DenoLand.Deno");

    const unqualifiedPythonPin = provisioner.resolve([
      { entryId: "runtime.python", version: "3.12.8" }
    ], "windows");
    expect(unqualifiedPythonPin.valid).toBe(false);
  });


  it("supports exact semantic versions through APT, DNF and Zypper selectors", () => {
    const provisioner = new EnvironmentProvisioner();
    const cases = [
      {
        manager: "apt-get",
        expected: {
          executable: "apt-get",
          args: ["install", "--yes", "--no-install-recommends", "nodejs=22.14.0"]
        }
      },
      {
        manager: "dnf",
        expected: {
          executable: "dnf",
          args: ["install", "--assumeyes", "nodejs-22.14.0"]
        }
      },
      {
        manager: "zypper",
        expected: {
          executable: "zypper",
          args: ["--non-interactive", "install", "--no-recommends", "nodejs=22.14.0"]
        }
      }
    ] as const;
    for (const item of cases) {
      const graph = provisioner.resolve(
        [{ entryId: "runtime.node", version: "22.14.0" }],
        "linux",
        [],
        [item.manager]
      );
      expect(graph.valid, item.manager).toBe(true);
      expect(graph.actions[0]?.version).toBe("22.14.0");
      expect(buildPackageCommand(graph.actions[0]!)).toEqual(item.expected);
    }
  });

  it("keeps exact package versions unavailable on adapters without an explicit strategy", () => {
    const provisioner = new EnvironmentProvisioner();
    for (const manager of ["pacman", "apk"] as const) {
      const graph = provisioner.resolve(
        [{ entryId: "runtime.node", version: "22.14.0" }],
        "linux",
        [],
        [manager]
      );
      expect(graph.valid).toBe(false);
      expect(graph.unresolved[0]?.reason).toContain("cannot guarantee version");
    }

    for (const [platform, manager] of [
      ["linux", "apt-get"], ["linux", "dnf"], ["linux", "pacman"], ["macos", "brew"]
    ] as const) {
      const pinned = provisioner.resolve(
        [{ entryId: "runtime.erlang", version: "27.3.4.21" }],
        platform,
        [],
        [manager]
      );
      expect(pinned.valid, `${platform} via ${manager}`).toBe(false);
      expect(pinned.unresolved[0]?.reason).toContain("cannot guarantee version");
    }

    for (const [platform, manager] of [
      ["linux", "apt-get"], ["linux", "dnf"], ["linux", "pacman"], ["macos", "brew"]
    ] as const) {
      const pinned = provisioner.resolve(
        [{ entryId: "runtime.elixir", version: "1.18.4" }],
        platform,
        [],
        [manager]
      );
      expect(pinned.valid, `${platform} via ${manager}`).toBe(false);
      expect(pinned.unresolved[0]?.reason).toContain("cannot guarantee version");
    }

    for (const platform of ["linux", "macos"] as const) {
      const pinnedRebar3 = provisioner.resolve(
        [{ entryId: "package-manager.rebar3", version: "3.27.0" }],
        platform,
        [],
        ["brew"]
      );
      expect(pinnedRebar3.valid, platform).toBe(false);
      expect(pinnedRebar3.unresolved[0]?.reason).toContain("cannot guarantee version");
    }
  });

  it("supports Zypper and Alpine apk with curated package names and fixed arguments", () => {
    const provisioner = new EnvironmentProvisioner();
    const zypper = provisioner.resolve([{ entryId: "build.cmake" }], "linux", [], ["zypper"]);
    expect(zypper.valid).toBe(true);
    expect(buildPackageCommand(zypper.actions[0]!)).toEqual({
      executable: "zypper",
      args: ["--non-interactive", "install", "--no-recommends", "cmake"]
    });
    const apk = provisioner.resolve([{ entryId: "runtime.node" }], "linux", [], ["apk"]);
    expect(apk.valid).toBe(true);
    expect(apk.actions[0]?.additionalPackageIds).toEqual(["npm"]);
    expect(buildPackageCommand(apk.actions[0]!)).toEqual({
      executable: "apk",
      args: ["add", "--no-progress", "nodejs", "npm"]
    });

    const alpineJava = provisioner.resolve([{ entryId: "runtime.java" }], "linux", [], ["apk"]);
    expect(alpineJava.valid).toBe(true);
    expect(alpineJava.actions[0]?.packageId).toBe("openjdk21-jdk");
    const alpineRust = provisioner.resolve([{ entryId: "runtime.rust" }], "linux", [], ["apk"]);
    expect(alpineRust.valid).toBe(true);
    expect(alpineRust.actions[0]?.packageId).toBe("rust");
    expect(alpineRust.actions[0]?.additionalPackageIds).toEqual(["cargo"]);
    const alpineGo = provisioner.resolve([{ entryId: "runtime.go" }], "linux", [], ["apk"]);
    expect(alpineGo.valid).toBe(true);
    expect(alpineGo.actions[0]?.packageId).toBe("go");
  });

  it("does not discard duplicate version constraints", () => {
    const graph = new EnvironmentProvisioner().resolve([
      { entryId: "runtime.node" },
      { entryId: "runtime.node", version: "22" }
    ], "windows");
    expect(graph.valid).toBe(false);
    expect(graph.unresolved[0]?.reason).toContain("exact semantic version");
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


  it("provisions the expanded runtime and developer-tool catalogue only through detected providers", () => {
    const provisioner = new EnvironmentProvisioner();
    const cases = [
      ["runtime.bun", "windows", "winget", "Oven-sh.Bun", "1.3.14"],
      ["runtime.bun", "macos", "brew", "bun"],
      ["runtime.deno", "macos", "brew", "deno"],
      ["runtime.dart", "windows", "winget", "Google.DartSDK", "3.13.6"],
      ["runtime.dart", "macos", "brew", "dart-sdk"],
      ["runtime.erlang", "linux", "apt-get", "erlang"],
      ["runtime.erlang", "linux", "dnf", "erlang"],
      ["runtime.erlang", "linux", "pacman", "erlang"],
      ["runtime.erlang", "macos", "brew", "erlang"],
      ["runtime.elixir", "linux", "apt-get", "elixir"],
      ["runtime.elixir", "linux", "dnf", "elixir"],
      ["runtime.elixir", "linux", "pacman", "elixir"],
      ["runtime.elixir", "macos", "brew", "elixir"],
      ["package-manager.rebar3", "linux", "brew", "rebar3"],
      ["package-manager.rebar3", "macos", "brew", "rebar3"],
      ["runtime.php", "windows", "winget", "PHP.PHP.8.4", "8.4.29"],
      ["runtime.php", "linux", "apt-get", "php-cli"],
      ["runtime.php", "linux", "dnf", "php-cli"],
      ["runtime.php", "linux", "pacman", "php"],
      ["runtime.php", "macos", "brew", "php"],
      ["runtime.ruby", "linux", "apt-get", "ruby"],
      ["runtime.ruby", "linux", "dnf", "ruby"],
      ["runtime.ruby", "linux", "pacman", "ruby"],
      ["runtime.ruby", "linux", "zypper", "ruby"],
      ["runtime.ruby", "linux", "apk", "ruby"],
      ["runtime.ruby", "macos", "brew", "ruby"],
      ["developer-tool.git", "windows", "winget", "Git.Git"],
      ["developer-tool.git", "linux", "apt-get", "git"],
      ["developer-tool.git", "linux", "dnf", "git"],
      ["developer-tool.git", "linux", "pacman", "git"],
      ["developer-tool.git", "linux", "zypper", "git"],
      ["developer-tool.git", "linux", "apk", "git"],
      ["developer-tool.git", "macos", "brew", "git"],
      ["developer-tool.terraform", "windows", "winget", "Hashicorp.Terraform", "1.15.8"],
      ["developer-tool.kubernetes", "windows", "winget", "Kubernetes.kubectl", "1.38.0"],
      ["developer-tool.kubernetes", "macos", "brew", "kubernetes-cli"],
      ["developer-tool.protobuf", "linux", "apt-get", "protobuf-compiler"],
      ["developer-tool.protobuf", "linux", "dnf", "protobuf-compiler"],
      ["developer-tool.protobuf", "linux", "pacman", "protobuf"],
      ["developer-tool.protobuf", "linux", "apk", "protoc"],
      ["developer-tool.protobuf", "macos", "brew", "protobuf"]
    ] as const;

    for (const [entryId, platform, manager, packageId, version] of cases) {
      const graph = provisioner.resolve(
        [{ entryId, ...(version ? { version } : {}) }],
        platform,
        [],
        [manager]
      );
      expect(graph.valid, `${entryId} via ${manager}`).toBe(true);
      expect(graph.actions).toHaveLength(1);
      expect(graph.actions[0]?.packageId).toBe(packageId);
      const command = buildPackageCommand(graph.actions[0]!);
      expect(command.executable).toBe(manager);
      if (version) {
        expect(graph.actions[0]?.version).toBe(version);
        expect(command.args).toContain("--version");
        expect(command.args).toContain(version);
      }
    }
  });

  it("requires an elevated machine-scope WinGet install for PHP and full Git for Windows", () => {
    const provisioner = new EnvironmentProvisioner();
    for (const entryId of ["runtime.php", "developer-tool.git"]) {
      const graph = provisioner.resolve([{ entryId }], "windows", [], ["winget"]);
      expect(graph.valid, entryId).toBe(true);
      expect(graph.actions[0]?.requiresElevation, entryId).toBe(true);
      const command = buildPackageCommand(graph.actions[0]!);
      const scopeIndex = command.args.indexOf("--scope");
      expect(scopeIndex).toBeGreaterThanOrEqual(0);
      expect(command.args[scopeIndex + 1]).toBe("machine");
      expect(graph.actions[0]?.requiresElevation).toBe(true);
    }
  });

  it("requires every provisionable catalogue entry to have registered read-only verification", () => {
    for (const provider of PROVISIONING_CATALOG) {
      const entry = ENVIRONMENT_CATALOG.find((candidate) => candidate.id === provider.entryId);
      expect(entry, provider.entryId).toBeDefined();
      expect(entry?.lifecycle, provider.entryId).not.toBe("catalog-only");
      expect(entry?.probeIds?.length, provider.entryId).toBeGreaterThan(0);
      for (const probeId of entry?.probeIds ?? []) {
        expect(TOOLCHAIN_DEFINITIONS[probeId], `${provider.entryId}: ${probeId}`).toBeDefined();
      }
    }
  });

describe("EnvironmentProvisioner approval gates", () => {
  it("refuses to guess a Linux package manager when none is supplied", () => {
    const graph = new EnvironmentProvisioner().resolve([{ entryId: "runtime.node" }], "linux");
    expect(graph.valid).toBe(false);
    expect(graph.actions).toHaveLength(0);
    expect(graph.unresolved[0]?.reason).toContain("detected package manager");
  });

  it("prevents Homebrew installs from upgrading existing formulas", async () => {
    const requests: ProcessRequest[] = [];
    const processResult: ProcessResult = {
      status: "succeeded",
      exitCode: 0,
      stdout: "",
      stderr: "",
      resolvedExecutable: "brew",
      durationMs: 1,
      startedAt: "2027-01-02T00:00:00.000Z",
      finishedAt: "2027-01-02T00:00:01.000Z",
      timedOut: false,
      cancelled: false,
      stdoutTruncated: false,
      stderrTruncated: false
    };
    const fakeRunner = {
      run: async (request: ProcessRequest): Promise<ProcessResult> => {
        requests.push(request);
        return processResult;
      }
    } as unknown as ProcessRunner;
    const provisioner = new EnvironmentProvisioner({ processRunner: fakeRunner });
    const graph = provisioner.resolve(
      [{ entryId: "package-manager.rebar3" }],
      "linux",
      [],
      ["brew"]
    );
    expect(graph.valid).toBe(true);

    const results = await provisioner.execute(graph, {
      workspaceRoot: process.cwd(),
      approve: async () => true,
      verify: async () => ({ verified: true, details: "registered version probe passed" })
    });

    expect(results[0]?.status).toBe("succeeded");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.envOverrides).toEqual({ HOMEBREW_NO_INSTALL_UPGRADE: "1" });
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
