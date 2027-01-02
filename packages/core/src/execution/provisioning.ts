import { createHash } from "node:crypto";
import path from "node:path";
import { ProcessRunner } from "./processRunner.js";
import type { ProcessResult } from "./types.js";
import { ENVIRONMENT_CATALOG } from "../environment-library/catalog.js";

export type ProvisioningPlatform = "windows" | "linux" | "macos";
export type ProvisioningManager = "winget" | "brew" | "apt-get" | "dnf" | "pacman" | "zypper" | "apk";

export interface EnvironmentRequirement {
  /** Stable catalogue ID, e.g. runtime.node. */
  entryId: string;
  /** Optional exact version requested by the project. */
  version?: string;
  /** Other requirement IDs that must be provisioned first. */
  dependsOn?: readonly string[];
}

export interface ProvisioningPackageTarget {
  manager: ProvisioningManager;
  packageId: string;
  /** Additional curated package IDs required to provide the complete verified toolchain. */
  additionalPackageIds?: readonly string[];
  /** True when the package manager requires an already-elevated host process. */
  requiresElevation?: boolean;
  /** WinGet installer scope. Omitted mappings default to user scope. */
  scope?: "user" | "machine";
  /** Exact-version installation syntax supported by this specific mapping. */
  versionStrategy?: "winget-exact" | "apt-exact" | "dnf-exact" | "zypper-exact";
  /** Optional package-family major version. Prevents a pinned SDK/JDK from crossing majors. */
  versionMajor?: number;
  /** Optional fixed major/minor family (for example Python 3.14). */
  versionMajorMinor?: string;
}

export interface ProvisioningPackage {
  entryId: string;
  displayName: string;
  /** Preferred package mapping for each platform. */
  packages: Partial<Record<ProvisioningPlatform, ProvisioningPackageTarget>>;
  /** Additional distro/package-manager mappings. Selected only when the manager is detected. */
  alternativePackages?: Partial<Record<ProvisioningPlatform, readonly ProvisioningPackageTarget[]>>;
}

/** Return all curated package mappings for an entry and platform. */
/** Accept only complete semantic versions, never ranges, tags or partial versions. */
export function normalizePinnedVersion(value: string): string | undefined {
  const match = /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/u.exec(value.trim());
  return match?.[1];
}


export function canPinExactVersion(
  target: ProvisioningPackageTarget,
  value: string
): boolean {
  const version = normalizePinnedVersion(value);
  if (!version || !target.versionStrategy) return false;
  if (target.versionMajor !== undefined && Number(version.split(".")[0]) !== target.versionMajor) {
    return false;
  }
  if (target.versionMajorMinor !== undefined &&
    version.split(".").slice(0, 2).join(".") !== target.versionMajorMinor) {
    return false;
  }
  return true;
}

/** All declared constraints must resolve to the same exact semantic version. */
export function resolveExactVersionConstraint(constraints: readonly string[]): string | undefined {
  if (constraints.length === 0) return undefined;
  const versions = constraints.map(normalizePinnedVersion);
  if (versions.some((version) => version === undefined)) return undefined;
  const unique = new Set(versions);
  return unique.size === 1 ? versions[0] : undefined;
}

export function getProvisioningPackageTargets(
  definition: ProvisioningPackage,
  platform: ProvisioningPlatform
): ProvisioningPackageTarget[] {
  const preferred = definition.packages[platform];
  return [
    ...(preferred ? [preferred] : []),
    ...(definition.alternativePackages?.[platform] ?? [])
  ];
}

/**
 * Select a package mapping only when its manager is present. A sole mapping
 * remains backward-compatible for callers that do not have a PATH inventory.
 */
export function selectProvisioningPackageTarget(
  definition: ProvisioningPackage,
  platform: ProvisioningPlatform,
  availableManagers?: readonly string[]
): ProvisioningPackageTarget | undefined {
  const targets = getProvisioningPackageTargets(definition, platform);
  if (availableManagers !== undefined) {
    const detected = new Set(availableManagers.map((manager) => manager.toLowerCase()));
    const matches = targets.filter((target) => detected.has(target.manager.toLowerCase()));
    // An explicitly empty inventory means no package manager was detected.
    return matches.length === 1 ? matches[0] : undefined;
  }
  // Backwards compatibility is limited to callers that have no machine inventory.
  return targets.length === 1 ? targets[0] : undefined;
}

/** Curated package identifiers only. Values are never accepted from workspace files. */
export const PROVISIONING_CATALOG: readonly ProvisioningPackage[] = [
  { entryId: "runtime.node", displayName: "Node.js LTS", packages: {
    windows: { manager: "winget", packageId: "OpenJS.NodeJS.LTS", versionStrategy: "winget-exact" },
    linux: { manager: "apt-get", packageId: "nodejs", requiresElevation: true, versionStrategy: "apt-exact" },
    macos: { manager: "brew", packageId: "node" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "nodejs", requiresElevation: true, versionStrategy: "dnf-exact" },
      { manager: "pacman", packageId: "nodejs", requiresElevation: true },
      { manager: "zypper", packageId: "nodejs", requiresElevation: true, versionStrategy: "zypper-exact" },
      { manager: "apk", packageId: "nodejs", additionalPackageIds: ["npm"], requiresElevation: true }
    ]
  } },
  { entryId: "runtime.python", displayName: "Python 3", packages: {
    windows: {
      manager: "winget",
      packageId: "Python.Python.3.14",
      versionStrategy: "winget-exact",
      versionMajorMinor: "3.14"
    },
    linux: { manager: "apt-get", packageId: "python3", requiresElevation: true, versionStrategy: "apt-exact" },
    macos: { manager: "brew", packageId: "python" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "python3", requiresElevation: true, versionStrategy: "dnf-exact" },
      { manager: "pacman", packageId: "python", requiresElevation: true },
      { manager: "zypper", packageId: "python3", requiresElevation: true, versionStrategy: "zypper-exact" },
      { manager: "apk", packageId: "python3", requiresElevation: true }
    ]
  } },
  { entryId: "runtime.java", displayName: "Eclipse Temurin JDK", packages: {
    windows: { manager: "winget", packageId: "EclipseAdoptium.Temurin.21.JDK", versionStrategy: "winget-exact", versionMajor: 21 },
    linux: { manager: "apt-get", packageId: "openjdk-21-jdk", requiresElevation: true, versionStrategy: "apt-exact" },
    macos: { manager: "brew", packageId: "temurin" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "java-21-openjdk-devel", requiresElevation: true, versionStrategy: "dnf-exact" },
      { manager: "pacman", packageId: "jdk21-openjdk", requiresElevation: true },
      { manager: "zypper", packageId: "java-21-openjdk-devel", requiresElevation: true, versionStrategy: "zypper-exact" },
      { manager: "apk", packageId: "openjdk21-jdk", requiresElevation: true }
    ]
  } },
  { entryId: "runtime.rust", displayName: "Rust toolchain", packages: {
    windows: { manager: "winget", packageId: "Rustlang.Rustup" },
    linux: { manager: "apt-get", packageId: "cargo", requiresElevation: true }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "rust", additionalPackageIds: ["cargo"], requiresElevation: true },
      { manager: "pacman", packageId: "rust", requiresElevation: true },
      { manager: "apk", packageId: "rust", additionalPackageIds: ["cargo"], requiresElevation: true }
    ]
  } },
  { entryId: "runtime.elixir", displayName: "Elixir", packages: {
    linux: { manager: "apt-get", packageId: "elixir", requiresElevation: true },
    macos: { manager: "brew", packageId: "elixir" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "elixir", requiresElevation: true },
      { manager: "pacman", packageId: "elixir", requiresElevation: true }
    ]
  } },
  { entryId: "package-manager.rebar3", displayName: "Rebar3", packages: {
    linux: { manager: "brew", packageId: "rebar3" },
    macos: { manager: "brew", packageId: "rebar3" }
  } },
  { entryId: "runtime.erlang", displayName: "Erlang/OTP", packages: {
    linux: { manager: "apt-get", packageId: "erlang", requiresElevation: true },
    macos: { manager: "brew", packageId: "erlang" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "erlang", requiresElevation: true },
      { manager: "pacman", packageId: "erlang", requiresElevation: true }
    ]
  } },
  { entryId: "runtime.go", displayName: "Go", packages: {
    windows: { manager: "winget", packageId: "GoLang.Go", versionStrategy: "winget-exact" },
    linux: { manager: "apt-get", packageId: "golang-go", requiresElevation: true, versionStrategy: "apt-exact" },
    macos: { manager: "brew", packageId: "go" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "golang", requiresElevation: true, versionStrategy: "dnf-exact" },
      { manager: "pacman", packageId: "go", requiresElevation: true },
      { manager: "apk", packageId: "go", requiresElevation: true }
    ]
  } },
  { entryId: "runtime.dotnet", displayName: ".NET SDK", packages: {
    windows: { manager: "winget", packageId: "Microsoft.DotNet.SDK.10", versionStrategy: "winget-exact", versionMajor: 10 },
    macos: { manager: "brew", packageId: "dotnet-sdk" }
  } },
  { entryId: "runtime.deno", displayName: "Deno", packages: {
    windows: { manager: "winget", packageId: "DenoLand.Deno", versionStrategy: "winget-exact" },
    macos: { manager: "brew", packageId: "deno" }
  } },
  { entryId: "runtime.dart", displayName: "Dart SDK", packages: {
    windows: { manager: "winget", packageId: "Google.DartSDK", versionStrategy: "winget-exact" },
    macos: { manager: "brew", packageId: "dart-sdk" }
  } },
  { entryId: "build.cmake", displayName: "CMake", packages: {
    windows: { manager: "winget", packageId: "Kitware.CMake", versionStrategy: "winget-exact" },
    linux: { manager: "apt-get", packageId: "cmake", requiresElevation: true, versionStrategy: "apt-exact" },
    macos: { manager: "brew", packageId: "cmake" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "cmake", requiresElevation: true, versionStrategy: "dnf-exact" },
      { manager: "pacman", packageId: "cmake", requiresElevation: true },
      { manager: "zypper", packageId: "cmake", requiresElevation: true, versionStrategy: "zypper-exact" },
      { manager: "apk", packageId: "cmake", requiresElevation: true }
    ]
  } },
  { entryId: "compiler.gcc", displayName: "GCC", packages: {
    linux: { manager: "apt-get", packageId: "build-essential", requiresElevation: true }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "gcc-c++", requiresElevation: true },
      { manager: "pacman", packageId: "gcc", requiresElevation: true },
      { manager: "zypper", packageId: "gcc", requiresElevation: true },
      { manager: "apk", packageId: "build-base", requiresElevation: true }
    ]
  } },
  { entryId: "compiler.gxx", displayName: "G++", packages: {
    linux: { manager: "apt-get", packageId: "g++", requiresElevation: true }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "gcc-c++", requiresElevation: true },
      { manager: "pacman", packageId: "gcc", requiresElevation: true },
      { manager: "zypper", packageId: "gcc-c++", requiresElevation: true },
      { manager: "apk", packageId: "build-base", requiresElevation: true }
    ]
  } },
  { entryId: "compiler.clang", displayName: "Clang", packages: {
    windows: { manager: "winget", packageId: "LLVM.LLVM", versionStrategy: "winget-exact" },
    linux: { manager: "apt-get", packageId: "clang", requiresElevation: true, versionStrategy: "apt-exact" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "clang", requiresElevation: true, versionStrategy: "dnf-exact" },
      { manager: "pacman", packageId: "clang", requiresElevation: true },
      { manager: "zypper", packageId: "clang", requiresElevation: true, versionStrategy: "zypper-exact" },
      { manager: "apk", packageId: "clang", requiresElevation: true }
    ]
  } },
  { entryId: "build.ninja", displayName: "Ninja", packages: {
    windows: { manager: "winget", packageId: "Ninja-build.Ninja", versionStrategy: "winget-exact" },
    linux: { manager: "apt-get", packageId: "ninja-build", requiresElevation: true, versionStrategy: "apt-exact" },
    macos: { manager: "brew", packageId: "ninja" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "ninja-build", requiresElevation: true, versionStrategy: "dnf-exact" },
      { manager: "pacman", packageId: "ninja", requiresElevation: true },
      { manager: "zypper", packageId: "ninja", requiresElevation: true, versionStrategy: "zypper-exact" },
      { manager: "apk", packageId: "ninja", requiresElevation: true }
    ]
  } },
  { entryId: "build.make", displayName: "GNU Make", packages: {
    linux: { manager: "apt-get", packageId: "make", requiresElevation: true }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "make", requiresElevation: true },
      { manager: "pacman", packageId: "make", requiresElevation: true },
      { manager: "zypper", packageId: "make", requiresElevation: true },
      { manager: "apk", packageId: "make", requiresElevation: true }
    ]
  } },
  { entryId: "database.sqlite", displayName: "SQLite", packages: {
    windows: { manager: "winget", packageId: "SQLite.SQLite" },
    linux: { manager: "apt-get", packageId: "sqlite3", requiresElevation: true },
    macos: { manager: "brew", packageId: "sqlite" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "sqlite", requiresElevation: true },
      { manager: "pacman", packageId: "sqlite", requiresElevation: true },
      { manager: "zypper", packageId: "sqlite3", requiresElevation: true },
      { manager: "apk", packageId: "sqlite", requiresElevation: true }
    ]
  } },
  { entryId: "runtime.bun", displayName: "Bun", packages: {
    windows: { manager: "winget", packageId: "Oven-sh.Bun", versionStrategy: "winget-exact" },
    macos: { manager: "brew", packageId: "bun" }
  } },
  { entryId: "runtime.php", displayName: "PHP 8.4 runtime", packages: {
    windows: {
      manager: "winget",
      packageId: "PHP.PHP.8.4",
      requiresElevation: true,
      scope: "machine",
      versionStrategy: "winget-exact",
      versionMajorMinor: "8.4"
    },
    linux: { manager: "apt-get", packageId: "php-cli", requiresElevation: true },
    macos: { manager: "brew", packageId: "php" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "php-cli", requiresElevation: true },
      { manager: "pacman", packageId: "php", requiresElevation: true }
    ]
  } },
  { entryId: "runtime.ruby", displayName: "Ruby", packages: {
    linux: { manager: "apt-get", packageId: "ruby", requiresElevation: true },
    macos: { manager: "brew", packageId: "ruby" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "ruby", requiresElevation: true },
      { manager: "pacman", packageId: "ruby", requiresElevation: true },
      { manager: "zypper", packageId: "ruby", requiresElevation: true },
      { manager: "apk", packageId: "ruby", requiresElevation: true }
    ]
  } },
  { entryId: "developer-tool.git", displayName: "Git", packages: {
    windows: { manager: "winget", packageId: "Git.Git", requiresElevation: true, scope: "machine" },
    linux: { manager: "apt-get", packageId: "git", requiresElevation: true },
    macos: { manager: "brew", packageId: "git" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "git", requiresElevation: true },
      { manager: "pacman", packageId: "git", requiresElevation: true },
      { manager: "zypper", packageId: "git", requiresElevation: true },
      { manager: "apk", packageId: "git", requiresElevation: true }
    ]
  } },
  { entryId: "developer-tool.terraform", displayName: "Terraform", packages: {
    windows: { manager: "winget", packageId: "Hashicorp.Terraform", versionStrategy: "winget-exact" }
  } },
  { entryId: "developer-tool.kubernetes", displayName: "Kubernetes CLI (kubectl)", packages: {
    windows: { manager: "winget", packageId: "Kubernetes.kubectl", versionStrategy: "winget-exact" },
    macos: { manager: "brew", packageId: "kubernetes-cli" }
  } },
  { entryId: "developer-tool.protobuf", displayName: "Protocol Buffers compiler", packages: {
    linux: { manager: "apt-get", packageId: "protobuf-compiler", requiresElevation: true },
    macos: { manager: "brew", packageId: "protobuf" }
  }, alternativePackages: {
    linux: [
      { manager: "dnf", packageId: "protobuf-compiler", requiresElevation: true },
      { manager: "pacman", packageId: "protobuf", requiresElevation: true },
      { manager: "apk", packageId: "protoc", requiresElevation: true }
    ]
  } },
];

export interface ProvisioningAction {
  id: string;
  entryId: string;
  displayName: string;
  platform: ProvisioningPlatform;
  manager: ProvisioningManager;
  packageId: string;
  additionalPackageIds?: string[];
  version?: string;
  requiresElevation: boolean;
  prerequisites: string[];
  risk: "high" | "critical";
  networkAccess: "required";
  executesThirdPartyCode: true;
  securityDisclosure: string;
}

export interface ProvisioningGraph {
  platform: ProvisioningPlatform;
  actions: ProvisioningAction[];
  executionOrder: string[];
  parallelGroups: string[][];
  unresolved: Array<{ entryId: string; reason: string }>;
  cycles: string[][];
  valid: boolean;
}

export interface ProvisioningApprovalRequest {
  action: ProvisioningAction;
  /** Exact human-readable effects and risk are included for the approval UI. */
  summary: string;
}

export interface ProvisioningResult {
  actionId: string;
  status: "succeeded" | "failed" | "blocked" | "awaiting-approval" | "cancelled";
  packageId: string;
  manager: ProvisioningManager;
  process?: ProcessResult;
  details: string;
}

export interface EnvironmentProvisionerOptions {
  processRunner?: ProcessRunner;
  catalog?: readonly ProvisioningPackage[];
}

export interface ProvisioningExecutionOptions {
  workspaceRoot: string;
  /** Approval callback must be backed by an explicit user action in the host UI. */
  approve: (request: ProvisioningApprovalRequest) => Promise<boolean>;
  /** Elevation is never requested or invoked by Nexwork; caller confirms host is already elevated. */
  elevatedHostConfirmed?: boolean;
  signal?: AbortSignal;
  /** Must run a registered read-only probe after installation; success alone is not proof of a usable toolchain. */
  verify: (action: ProvisioningAction) => Promise<{ verified: boolean; details: string; version?: string }>;
  onResult?: (result: ProvisioningResult) => void | Promise<void>;
}

export class EnvironmentProvisioner {
  private readonly processRunner: ProcessRunner;
  private readonly catalog: readonly ProvisioningPackage[];

  constructor(options: EnvironmentProvisionerOptions = {}) {
    this.processRunner = options.processRunner ?? new ProcessRunner();
    this.catalog = options.catalog ?? PROVISIONING_CATALOG;
    validateProvisioningCatalog(this.catalog);
  }

  resolve(
    requirements: readonly EnvironmentRequirement[],
    platform: ProvisioningPlatform,
    installedEntryIds: readonly string[] = [],
    availableManagers?: readonly string[]
  ): ProvisioningGraph {
    const definitions = new Map(this.catalog.map((item) => [item.entryId, item]));
    const requested = new Map<string, EnvironmentRequirement>();
    const unresolved: ProvisioningGraph["unresolved"] = [];
    for (const requirement of requirements) {
      if (!ENVIRONMENT_CATALOG.some((entry) => entry.id === requirement.entryId)) {
        unresolved.push({ entryId: requirement.entryId, reason: "Requirement does not reference a known environment catalogue entry." });
        continue;
      }
      const previous = requested.get(requirement.entryId);
      if (previous?.version && requirement.version && previous.version !== requirement.version) {
        unresolved.push({ entryId: requirement.entryId, reason: `Conflicting requested versions: ${previous.version} and ${requirement.version}.` });
      } else if (!previous) {
        requested.set(requirement.entryId, requirement);
      } else {
        requested.set(requirement.entryId, {
          ...previous,
          ...(previous.version || !requirement.version ? {} : { version: requirement.version }),
          ...(previous.dependsOn || requirement.dependsOn
            ? { dependsOn: [...new Set([...(previous.dependsOn ?? []), ...(requirement.dependsOn ?? [])])] }
            : {})
        });
      }
    }
    const installed = new Set(installedEntryIds);
    const actions = new Map<string, ProvisioningAction>();
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const cycles: string[][] = [];
    const visit = (entryId: string, stack: string[]): void => {
      if (installed.has(entryId) || visited.has(entryId)) return;
      if (visiting.has(entryId)) {
        const start = stack.indexOf(entryId);
        cycles.push([...new Set([...stack.slice(Math.max(0, start)), entryId])].sort());
        return;
      }
      const requirement = requested.get(entryId);
      const definition = definitions.get(entryId);
      if (!requirement) {
        unresolved.push({ entryId, reason: "Required dependency is not declared in the requirement set." });
        return;
      }
      if (!definition) {
        unresolved.push({ entryId, reason: "No curated provisioning definition exists; manual setup is required." });
        return;
      }
      const target = selectProvisioningPackageTarget(definition, platform, availableManagers);
      if (!target) {
        unresolved.push({
          entryId,
          reason: (availableManagers?.length ?? 0) > 0
            ? `No curated ${platform} package mapping matches the detected package managers (${availableManagers!.join(", ")}).`
            : `No detected package manager has a safe ${platform} package mapping.`
        });
        return;
      }
      const pinnedVersion = requirement.version ? normalizePinnedVersion(requirement.version) : undefined;
      if (requirement.version && !canPinExactVersion(target, requirement.version)) {
        const requestedMajor = pinnedVersion ? Number(pinnedVersion.split(".")[0]) : undefined;
        unresolved.push({
          entryId,
          reason: !target.versionStrategy
            ? `The ${target.manager} adapter cannot guarantee version ${requirement.version}; refusing an unpinned install.`
            : !pinnedVersion
              ? `The ${target.manager} adapter requires a complete exact semantic version; ${requirement.version} is a range, tag, partial version or unsupported format.`
              : target.versionMajorMinor !== undefined &&
                  pinnedVersion!.split(".").slice(0, 2).join(".") !== target.versionMajorMinor
                ? `The curated ${target.manager} package mapping installs Python ${target.versionMajorMinor}; it cannot provide requested version family ${pinnedVersion!.split(".").slice(0, 2).join(".")}.`
                : target.versionMajor !== undefined && requestedMajor !== target.versionMajor
                  ? `The curated ${target.manager} package mapping installs major ${target.versionMajor}; it cannot provide requested major ${requestedMajor}.`
                  : `The ${target.manager} adapter cannot guarantee version ${requirement.version}.`
        });
        return;
      }
      visiting.add(entryId);
      for (const dependency of requirement.dependsOn ?? []) visit(dependency, [...stack, entryId]);
      visiting.delete(entryId);
      visited.add(entryId);
      const prerequisites = (requirement.dependsOn ?? [])
        .filter((id) => !installed.has(id) && actions.has(id))
        .map((id) => actions.get(id)!.id);
      const additionalPackageIds = [...(target.additionalPackageIds ?? [])];
      const id = stableActionId({
        entryId, platform, manager: target.manager, packageId: target.packageId,
        additionalPackageIds, version: requirement.version
      });
      actions.set(entryId, {
        id, entryId, displayName: definition.displayName, platform,
        manager: target.manager, packageId: target.packageId,
        ...(additionalPackageIds.length > 0 ? { additionalPackageIds } : {}),
        ...(pinnedVersion ? { version: pinnedVersion } : {}),
        requiresElevation: target.requiresElevation ?? false,
        prerequisites, risk: target.requiresElevation ? "critical" : "high",
        networkAccess: "required", executesThirdPartyCode: true,
        securityDisclosure: target.requiresElevation
          ? "Installs an operating-system package using an already-elevated Nexwork host process. This changes machine state, accesses a package repository and may run maintainer scripts."
          : "Installs a package through a package-manager-managed prefix. This accesses a package repository and may execute installer-provided code."
      });
    };
    for (const requirement of requested.values()) visit(requirement.entryId, []);
    const actionList = [...actions.values()];
    const order: string[] = [];
    const parallelGroups: string[][] = [];
    const remaining = new Map(actionList.map((action) => [action.id, action]));
    const completed = new Set<string>();
    while (remaining.size) {
      const layer = [...remaining.values()]
        .filter((action) => action.prerequisites.every((id) => completed.has(id)))
        .map((action) => action.id).sort();
      if (!layer.length) break;
      parallelGroups.push(layer);
      for (const id of layer) { completed.add(id); order.push(id); remaining.delete(id); }
    }
    return {
      platform, actions: actionList.sort((a, b) => a.id.localeCompare(b.id)),
      executionOrder: order, parallelGroups, unresolved,
      cycles: deduplicateCycles(cycles),
      valid: unresolved.length === 0 && cycles.length === 0 && remaining.size === 0
    };
  }

  async execute(
    graph: ProvisioningGraph,
    options: ProvisioningExecutionOptions
  ): Promise<ProvisioningResult[]> {
    const root = path.resolve(options.workspaceRoot);
    if (!graph.valid) {
      return graph.actions.map((action) => ({
        actionId: action.id, status: "blocked", packageId: action.packageId,
        manager: action.manager, details: "Provisioning graph is invalid; resolve missing requirements or dependency cycles first."
      }));
    }
    const byId = new Map(graph.actions.map((action) => [action.id, action]));
    const results: ProvisioningResult[] = [];
    const failed = new Set<string>();
    for (const layer of graph.parallelGroups) {
      const layerResults: ProvisioningResult[] = [];
      // Package managers commonly share global locks (dpkg, RPM, Homebrew).
      // Keep each layer deterministic and serial even when the dependency graph exposes parallel work.
      for (const id of layer) {
        const action = byId.get(id)!;
        if (options.signal?.aborted) {
          layerResults.push(blocked(action, "cancelled", "Provisioning was cancelled."));
          continue;
        }
        if (action.prerequisites.some((dependency) => failed.has(dependency))) {
          layerResults.push(blocked(action, "blocked", "A prerequisite provisioning action failed."));
          continue;
        }
        if (action.requiresElevation && !options.elevatedHostConfirmed) {
          layerResults.push(blocked(action, "blocked", "This package requires administrator/root privileges. Nexwork will not invoke sudo, UAC, or an elevation prompt. Start the host with the required privileges only if you explicitly choose to do so."));
          continue;
        }
        const packageIds = [action.packageId, ...(action.additionalPackageIds ?? [])];
        const approved = await options.approve({
          action,
          summary: `Install ${action.displayName} (${packageIds.join(", ")}) using ${action.manager} on ${action.platform}. Risk: ${action.risk}. Network access and third-party installer code are involved. ${action.securityDisclosure}`
        });
        if (!approved) {
          layerResults.push(blocked(action, "awaiting-approval", "Explicit approval was not granted."));
          continue;
        }
        if (options.signal?.aborted) {
          layerResults.push(blocked(action, "cancelled", "Provisioning was cancelled before the package manager started."));
          continue;
        }
        let command: { executable: ProvisioningManager; args: string[] };
        try {
          command = buildPackageCommand(action, this.catalog);
        } catch (error) {
          layerResults.push(blocked(action, "blocked", error instanceof Error ? error.message : "Provisioning action failed catalogue validation."));
          continue;
        }
        const process = await this.processRunner.run({
          executable: command.executable, args: command.args,
          cwd: root, workspaceRoot: root, timeoutMs: 15 * 60 * 1000,
          ...(action.manager === "brew"
            ? { envOverrides: { HOMEBREW_NO_INSTALL_UPGRADE: "1" } }
            : {}),
          ...(options.signal ? { signal: options.signal } : {})
        });
        if (process.status !== "succeeded") {
          layerResults.push({
            actionId: action.id,
            status: process.status === "cancelled" ? "cancelled" : "failed",
            packageId: action.packageId, manager: action.manager, process,
            details: process.error ?? (process.stderr || `Package manager exited with status ${process.status}.`)
          });
          continue;
        }
        let verification: { verified: boolean; details: string; version?: string };
        try {
          verification = await options.verify(action);
        } catch (error) {
          verification = {
            verified: false,
            details: error instanceof Error ? error.message : "Post-install verification failed."
          };
        }
        const versionMatches = !action.version ||
          normalizePinnedVersion(verification.version ?? "") === action.version;
        const verificationPassed = verification.verified && versionMatches;
        layerResults.push({
          actionId: action.id,
          status: verificationPassed ? "succeeded" : "failed",
          packageId: action.packageId, manager: action.manager, process,
          details: verificationPassed
            ? `Installed ${[action.packageId, ...(action.additionalPackageIds ?? [])].join(", ")}${action.version ? ` at exact version ${action.version}` : ""}; post-install verification passed: ${verification.details}`
            : action.version && verification.verified && !versionMatches
              ? `Package manager completed, but exact version ${action.version} was not confirmed (reported: ${verification.version ?? "unknown"}). ${verification.details}`
              : `Package manager completed, but post-install verification did not pass: ${verification.details}`
        });
      }
      for (const result of layerResults) {
        results.push(result);
        if (result.status !== "succeeded") failed.add(result.actionId);
        await options.onResult?.(result);
      }
      if (options.signal?.aborted) break;
    }
    return results;
  }
}

export function buildPackageCommand(
  action: ProvisioningAction,
  catalog: readonly ProvisioningPackage[] = PROVISIONING_CATALOG
): { executable: ProvisioningManager; args: string[] } {
  const definition = catalog.find((item) => item.entryId === action.entryId);
  const target = definition
    ? getProvisioningPackageTargets(definition, action.platform).find((candidate) =>
        candidate.manager === action.manager && candidate.packageId === action.packageId
      )
    : undefined;
  const expectedAdditional = [...(target?.additionalPackageIds ?? [])];
  const suppliedAdditional = [...(action.additionalPackageIds ?? [])];
  const packageIds = [action.packageId, ...suppliedAdditional];
  const pinnedVersion = action.version ? normalizePinnedVersion(action.version) : undefined;
  const versionedPackageIds = action.version && pinnedVersion
    ? [
        target?.versionStrategy === "apt-exact" || target?.versionStrategy === "zypper-exact"
          ? `${action.packageId}=${pinnedVersion}`
          : target?.versionStrategy === "dnf-exact"
            ? `${action.packageId}-${pinnedVersion}`
            : action.packageId,
        ...suppliedAdditional
      ]
    : packageIds;
  if (!target ||
      (target.requiresElevation ?? false) !== action.requiresElevation ||
      JSON.stringify(expectedAdditional) !== JSON.stringify(suppliedAdditional) ||
      !packageIds.every(isSafePackageId) ||
      new Set(packageIds).size !== packageIds.length ||
      (action.version !== undefined && !canPinExactVersion(target, action.version))) {
    throw new Error("Provisioning action does not exactly match a curated package mapping.");
  }
  if (["winget", "brew"].includes(action.manager) && packageIds.length !== 1) {
    throw new Error(`${action.manager} mappings must contain exactly one package ID.`);
  }
  switch (action.manager) {
    case "winget":
      if (action.platform !== "windows") throw new Error("winget is Windows-only.");
      return { executable: "winget", args: ["install", "--id", action.packageId, "--exact", ...(pinnedVersion ? ["--version", pinnedVersion] : []), "--silent", "--scope", target.scope ?? "user", "--accept-package-agreements", "--accept-source-agreements"] };
    case "brew":
      if (action.platform !== "macos" && action.platform !== "linux") throw new Error("Homebrew is supported only on macOS and Linux.");
      return { executable: "brew", args: ["install", action.packageId] };
    case "apt-get":
      if (action.platform !== "linux" || !action.requiresElevation) throw new Error("apt-get is available only as an elevated Linux adapter.");
      return { executable: "apt-get", args: ["install", "--yes", "--no-install-recommends", ...versionedPackageIds] };
    case "dnf":
      if (action.platform !== "linux" || !action.requiresElevation) throw new Error("dnf is available only as an elevated Linux adapter.");
      return { executable: "dnf", args: ["install", "--assumeyes", ...versionedPackageIds] };
    case "pacman":
      if (action.platform !== "linux" || !action.requiresElevation) throw new Error("pacman is available only as an elevated Linux adapter.");
      return { executable: "pacman", args: ["-S", "--noconfirm", "--needed", ...packageIds] };
    case "zypper":
      if (action.platform !== "linux" || !action.requiresElevation) throw new Error("zypper is available only as an elevated Linux adapter.");
      return { executable: "zypper", args: ["--non-interactive", "install", "--no-recommends", ...versionedPackageIds] };
    case "apk":
      if (action.platform !== "linux" || !action.requiresElevation) throw new Error("apk is available only as an elevated Linux adapter.");
      return { executable: "apk", args: ["add", "--no-progress", ...packageIds] };
  }
}

export function validateProvisioningCatalog(catalog: readonly ProvisioningPackage[]): void {
  const ids = new Set<string>();
  for (const item of catalog) {
    if (!item.entryId.trim() || ids.has(item.entryId)) throw new Error(`Invalid or duplicate provisioning entry: ${item.entryId}`);
    ids.add(item.entryId);
    if (!item.displayName.trim()) throw new Error(`Provisioning entry ${item.entryId} has no display name.`);
    if (Object.keys(item.packages).length === 0) throw new Error(`Provisioning entry ${item.entryId} has no platform package mappings.`);
    const mappings = [
      ...Object.entries(item.packages).map(([platform, target]) => ({ platform, target })),
      ...Object.entries(item.alternativePackages ?? {}).flatMap(([platform, targets]) =>
        targets.map((target) => ({ platform, target }))
      )
    ];
    for (const { platform, target } of mappings) {
      const packageIds = [target.packageId, ...(target.additionalPackageIds ?? [])];
      if (!target || !["windows", "linux", "macos"].includes(platform) ||
          !["winget", "brew", "apt-get", "dnf", "pacman", "zypper", "apk"].includes(target.manager) ||
          !packageIds.every(isSafePackageId) ||
          new Set(packageIds).size !== packageIds.length) {
        throw new Error(`Provisioning entry ${item.entryId} has an unsafe package mapping.`);
      }
      if (target.scope !== undefined &&
            (target.manager !== "winget" || platform !== "windows" ||
             !["user", "machine"].includes(target.scope)) ||
          target.scope === "machine" && !(target.requiresElevation ?? false) ||
          target.manager === "winget" && platform !== "windows" ||
          target.manager === "brew" && platform !== "macos" && platform !== "linux" ||
          ["apt-get", "dnf", "pacman", "zypper", "apk"].includes(target.manager) && platform !== "linux" ||
          target.versionStrategy !== undefined && !(
            target.versionStrategy === "winget-exact" && target.manager === "winget" && platform === "windows" ||
            target.versionStrategy === "apt-exact" && target.manager === "apt-get" && platform === "linux" ||
            target.versionStrategy === "dnf-exact" && target.manager === "dnf" && platform === "linux" ||
            target.versionStrategy === "zypper-exact" && target.manager === "zypper" && platform === "linux"
          ) ||
          (target.versionMajor !== undefined &&
            (!Number.isSafeInteger(target.versionMajor) || target.versionMajor < 1)) ||
          (target.versionMajorMinor !== undefined &&
            (!/^\d+\.\d+$/u.test(target.versionMajorMinor) || !target.versionStrategy))) {
        throw new Error(`Provisioning entry ${item.entryId} maps a package manager to the wrong platform.`);
      }
    }
    for (const platform of ["windows", "linux", "macos"] as const) {
      const managers = getProvisioningPackageTargets(item, platform).map((target) => target.manager);
      if (new Set(managers).size !== managers.length) {
        throw new Error(`Provisioning entry ${item.entryId} repeats a manager mapping for ${platform}.`);
      }
    }
  }
}

function isSafePackageId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9.+_@-]{0,127}$/u.test(value);
}
function stableActionId(value: unknown): string {
  return `provision-${createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20)}`;
}
function deduplicateCycles(cycles: string[][]): string[][] {
  return [...new Map(cycles.map((cycle) => [cycle.slice().sort().join("|"), cycle.slice().sort()])).values()];
}
function blocked(action: ProvisioningAction, status: ProvisioningResult["status"], details: string): ProvisioningResult {
  return { actionId: action.id, status, packageId: action.packageId, manager: action.manager, details };
}
