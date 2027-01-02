import { createHash } from "node:crypto";
import semver from "semver";
import { findCatalogEntry } from "../environment-library/catalog.js";
import type {
  EnvironmentInventoryReport,
  EnvironmentPlatform
} from "../environment-library/types.js";
import { isExactManagedRuntimeVersion } from "../execution/managedRuntime.js";
import {
  PROVISIONING_CATALOG,
  canPinExactVersion,
  resolveExactVersionConstraint,
  selectProvisioningPackageTarget,
  type ProvisioningPackage
} from "../execution/provisioning.js";
import type {
  ExtractedEnvironmentRequirement,
  RepairConflict,
  RepairDependencyGraph,
  RepairGraphEdge,
  RequirementProvenance,
  ResolvedEnvironmentRequirement,
  ResolvedProviderInfo
} from "./types.js";

export interface RepairResolverInput {
  requirements: readonly ExtractedEnvironmentRequirement[];
  platform: EnvironmentPlatform;
  architecture?: string;
  inventory?: EnvironmentInventoryReport;
  provisioningCatalog?: readonly ProvisioningPackage[];
}

export interface RepairResolutionResult {
  requirements: ResolvedEnvironmentRequirement[];
  dependencyGraph: RepairDependencyGraph;
  conflicts: RepairConflict[];
  manualEntryIds: string[];
  unsupportedEntryIds: string[];
  inventoryFingerprint: string;
  pathFingerprint: string;
  actionInventoryFingerprints: Record<string, string>;
}

const MAX_RANGE_BRANCHES = 128;

interface RangeBound {
  version: semver.SemVer;
  inclusive: boolean;
}

interface NormalizedInterval {
  lower: RangeBound | null;
  upper: RangeBound | null;
  prereleaseTriples: Set<string> | "all";
}

export interface ConstraintMergeResult {
  merged?: string;
  conflict: boolean;
  unresolved?: boolean;
  reason: string;
}

interface MergedRequirement {
  entryId: string;
  displayName: string;
  category: ExtractedEnvironmentRequirement["category"];
  optional: boolean;
  constraints: string[];
  dependsOn: string[];
  alternatives: string[];
  preferredProviderEntryId?: string;
  providerPreferenceConflict?: boolean;
  provenance: RequirementProvenance[];
  evidenceCaveat?: string;
}

/**
 * Deterministically resolve workspace & explicit environment requirements into
 * a validated DAG with deduplicated identities, merged version constraints,
 * conflict/cycle reporting, alternative providers, and curated package mappings.
 */
export function resolveRepairDependencies(
  input: RepairResolverInput
): RepairResolutionResult {
  const provisioningCatalog = input.provisioningCatalog ?? PROVISIONING_CATALOG;
  const provisioningMap = new Map(provisioningCatalog.map((item) => [item.entryId, item]));
  const conflicts: RepairConflict[] = [];
  const merged = new Map<string, MergedRequirement>();

  // 1. Deduplicate equivalent requirements by stable entryId while preserving all provenance.
  for (const req of input.requirements) {
    const entry = findCatalogEntry(req.entryId);
    if (!entry) {
      conflicts.push({
        entryId: req.entryId,
        kind: "unsupported-platform",
        message: `Requirement "${req.entryId}" does not reference a known environment catalogue entry.`
      });
      continue;
    }
    const allowedProviderIds = new Set([req.entryId, ...(req.alternatives ?? [])]);
    if (req.preferredProviderEntryId && !allowedProviderIds.has(req.preferredProviderEntryId)) {
      conflicts.push({
        entryId: req.entryId,
        kind: "unsupported-platform",
        message: `Selected provider ${req.preferredProviderEntryId} is not a declared provider alternative for ${req.entryId}.`,
        relatedEntryIds: [req.preferredProviderEntryId]
      });
      continue;
    }
    const requestConstraints = [...new Set([
      req.versionConstraint,
      ...req.provenance.map((source) => source.versionConstraint)
    ].filter((constraint): constraint is string => typeof constraint === "string")
      .map((constraint) => constraint.trim())
      .filter(Boolean))];
    const existing = merged.get(req.entryId);
    if (!existing) {
      merged.set(req.entryId, {
        entryId: req.entryId,
        displayName: req.displayName || entry.name,
        category: req.category || entry.category,
        optional: req.optional,
        constraints: requestConstraints,
        dependsOn: [...new Set(req.dependsOn ?? [])].sort(),
        alternatives: [...new Set(req.alternatives ?? [])].sort(),
        ...(req.preferredProviderEntryId ? { preferredProviderEntryId: req.preferredProviderEntryId } : {}),
        provenance: [...req.provenance],
        ...(req.evidenceCaveat ?? entry.evidenceCaveat
          ? { evidenceCaveat: req.evidenceCaveat ?? entry.evidenceCaveat }
          : {})
      });
    } else {
      existing.optional = existing.optional && req.optional;
      for (const constraint of requestConstraints) {
        if (!existing.constraints.includes(constraint)) {
          existing.constraints.push(constraint);
        }
      }
      existing.dependsOn = [...new Set([...existing.dependsOn, ...(req.dependsOn ?? [])])].sort();
      existing.alternatives = [...new Set([...existing.alternatives, ...(req.alternatives ?? [])])].sort();
      if (req.preferredProviderEntryId) {
        if (existing.preferredProviderEntryId &&
            existing.preferredProviderEntryId !== req.preferredProviderEntryId) {
          existing.providerPreferenceConflict = true;
        } else {
          existing.preferredProviderEntryId = req.preferredProviderEntryId;
        }
      }
      existing.provenance.push(...req.provenance);
    }
  }

  // 2. Check inventory probe statuses for each requirement (and alternatives).
  const probesByEntry = new Map<string, NonNullable<EnvironmentInventoryReport["probes"]>>();
  for (const probe of input.inventory?.probes ?? []) {
    const list = probesByEntry.get(probe.entryId) ?? [];
    list.push(probe);
    probesByEntry.set(probe.entryId, list);
  }

  const resolved = new Map<string, ResolvedEnvironmentRequirement>();
  const manualEntryIds: string[] = [];
  const unsupportedEntryIds: string[] = [];
  const edges: RepairGraphEdge[] = [];

  for (const item of [...merged.values()].sort((a, b) => a.entryId.localeCompare(b.entryId))) {
    const constraintMerge = mergeVersionConstraints(item.constraints);
    const requestedExactVersion = resolveExactVersionConstraint(item.constraints);
    const managedRuntimeDefinition = item.entryId === "runtime.rust"
      ? { entryId: "runtime.rust" as const, tool: "rust" as const, managerIds: ["rustup", "mise"] as const }
      : item.entryId === "runtime.node"
        ? { entryId: "runtime.node" as const, tool: "node" as const, managerIds: ["fnm", "mise"] as const }
        : item.entryId === "runtime.python"
          ? { entryId: "runtime.python" as const, tool: "python" as const, managerIds: ["uv", "mise"] as const }
          : undefined;
    const exactManagedVersion = requestedExactVersion && isExactManagedRuntimeVersion(requestedExactVersion)
      ? requestedExactVersion : undefined;
    // Prefer the runtime-specific manager when present; use mise only as a
    // fallback. This prevents an unrelated mise installation from replacing
    // an already configured rustup/fnm/uv workflow.
    const selectedManagerId = managedRuntimeDefinition?.managerIds.find((managerId) =>
      input.inventory?.versionManagers?.some((manager) =>
        manager.id === managerId && manager.status === "available"));
    const managedRuntimeManager = selectedManagerId
      ? input.inventory?.versionManagers?.find((manager) =>
          manager.id === selectedManagerId && manager.status === "available")
      : undefined;
    const managedRuntimeTarget = managedRuntimeDefinition && selectedManagerId
      ? managedRuntimeDefinition.entryId === "runtime.rust"
        ? { entryId: "runtime.rust" as const, manager: selectedManagerId as "rustup" | "mise", tool: "rust" as const }
        : managedRuntimeDefinition.entryId === "runtime.node"
          ? { entryId: "runtime.node" as const, manager: selectedManagerId as "fnm" | "mise", tool: "node" as const }
          : { entryId: "runtime.python" as const, manager: selectedManagerId as "uv" | "mise", tool: "python" as const }
      : undefined;
    const managerHasRequestedVersion = Boolean(
      managedRuntimeTarget && managedRuntimeManager && exactManagedVersion &&
      managedRuntimeManager.managedVersions.some((managed) =>
        managed.tool === managedRuntimeTarget.tool && managed.state === "installed" &&
        (managed.version === exactManagedVersion ||
          (managedRuntimeManager.id === "rustup" && managed.version.startsWith(`${exactManagedVersion}-`)))
      )
    );
    const managedRuntime = managedRuntimeTarget && managedRuntimeManager && exactManagedVersion && !managerHasRequestedVersion
      ? { ...managedRuntimeTarget, version: exactManagedVersion,
          ...(managedRuntimeManager.version ? { versionManagerVersion: managedRuntimeManager.version } : {}) }
      : undefined;
    const probes = probesByEntry.get(item.entryId) ?? [];
    const nativeEvidence = input.inventory?.nativeEvidence?.find((evidence) => evidence.entryId === item.entryId);
    const providerCandidates = item.preferredProviderEntryId
      ? [item.preferredProviderEntryId]
      : [item.entryId, ...item.alternatives.filter((entryId) => entryId !== item.entryId)];
    const candidateProbeStates = providerCandidates.map((entryId) =>
      getEntryProbeState(entryId, input.platform, probesByEntry)
    );
    const effectiveProbeState = candidateProbeStates.find((state) => state.allAvailable);
    const availableAlternative = effectiveProbeState && effectiveProbeState.entryId !== item.entryId
      ? effectiveProbeState.entryId
      : undefined;
    const effectiveProbe = effectiveProbeState?.probes.find((probe) => probe.status === "available");
    const installedVersion = effectiveProbe?.version;
    const managedRuntimeAlreadyInstalledButInactive = Boolean(
      managedRuntimeTarget && managedRuntimeManager && exactManagedVersion && managerHasRequestedVersion &&
      !(effectiveProbe && installedVersion && versionSatisfiesAllConstraints(installedVersion, item.constraints))
    );
    const partialProbeState = candidateProbeStates.find((state) =>
      state.hasAvailable && !state.allAvailable
    );
    const availableManagers: readonly string[] | undefined = input.inventory
      ? input.inventory.observations
          .filter((observation) => observation.source === "executable")
          .map((observation) => observation.name.toLowerCase())
      : undefined;
    const providerEntryId = (managedRuntime || managedRuntimeAlreadyInstalledButInactive)
      ? undefined
      : providerCandidates.find((entryId) => {
      const definition = provisioningMap.get(entryId);
      return Boolean(definition &&
        selectProvisioningPackageTarget(definition, input.platform, availableManagers));
    });
    const providerDef = providerEntryId ? provisioningMap.get(providerEntryId) : undefined;
    const platformMapping = providerDef
      ? selectProvisioningPackageTarget(providerDef, input.platform, availableManagers)
      : undefined;
    const providerState = providerEntryId
      ? getEntryProbeState(providerEntryId, input.platform, probesByEntry)
      : undefined;
    const providerProbes = providerState?.probes ?? [];
    const selectedProbeState = candidateProbeStates.find((state) =>
      state.entryId === (providerEntryId ?? item.preferredProviderEntryId ?? item.entryId)
    );
    const blockedProviderProbe = selectedProbeState?.blockedProbe ??
      (!providerEntryId ? candidateProbeStates.find((state) => state.blockedProbe)?.blockedProbe : undefined);
    const providerConfirmedMissing = providerState?.allUnavailable ?? false;
    const resolvedExecutable = effectiveProbe?.resolvedExecutable ?? blockedProviderProbe?.resolvedExecutable;
    const requestedProviderPinSupported = Boolean(
      platformMapping && requestedExactVersion && canPinExactVersion(platformMapping, requestedExactVersion)
    );
    const resolvedProvider: ResolvedProviderInfo | undefined = providerEntryId && providerDef && platformMapping
      ? {
          catalogEntryId: providerEntryId,
          catalogDisplayName: providerDef.displayName,
          manager: platformMapping.manager,
          packageId: platformMapping.packageId,
          ...(platformMapping.additionalPackageIds
            ? { additionalPackageIds: [...platformMapping.additionalPackageIds] }
            : {}),
          platform: input.platform,
          scope: platformMapping.requiresElevation ? "machine" : "user",
          requiresElevation: platformMapping.requiresElevation ?? false,
          risk: platformMapping.requiresElevation ? "critical" : "high",
          supportsVersionPin: platformMapping.versionStrategy !== undefined,
          ...(requestedProviderPinSupported && requestedExactVersion ? { version: requestedExactVersion } : {})
        }
      : undefined;

    // Determine status strictly and honestly.
    let status: ResolvedEnvironmentRequirement["status"];
    let reason: string;

    if (item.providerPreferenceConflict) {
      status = "conflict";
      reason = `Conflicting explicit package provider selections were supplied for ${item.displayName}.`;
      conflicts.push({
        entryId: item.entryId,
        kind: "version-conflict",
        message: reason,
        relatedEntryIds: [item.preferredProviderEntryId ?? item.entryId]
      });
    } else if (constraintMerge.conflict) {
      status = "conflict";
      reason = constraintMerge.reason;
      conflicts.push({
        entryId: item.entryId,
        kind: "version-conflict",
        message: constraintMerge.reason,
        constraints: item.constraints
      });
    } else if (constraintMerge.unresolved) {
      status = "unresolved";
      reason = constraintMerge.reason;
      conflicts.push({
        entryId: item.entryId,
        kind: "version-conflict",
        message: constraintMerge.reason,
        constraints: item.constraints
      });
    } else if (managedRuntimeAlreadyInstalledButInactive && !blockedProviderProbe) {
      status = "manual";
      reason = `${item.displayName} ${exactManagedVersion} is already installed through ${managedRuntimeTarget?.manager}, but that version is not exposed by the active PATH. Nexwork will not change shell activation or PATH automatically.`;
      manualEntryIds.push(item.entryId);
    } else if (managedRuntime && !blockedProviderProbe &&
      !(effectiveProbe && installedVersion && versionSatisfiesAllConstraints(installedVersion, item.constraints))) {
      status = "missing";
      reason = `${item.displayName} ${managedRuntime.version} is pinned but is not installed through ${managedRuntime.manager}. Nexwork can install this exact version without changing the active runtime or PATH.`;
    } else if (effectiveProbe && item.evidenceCaveat) {
      // Never claim a full SDK/native library is satisfied from a single executable on PATH.
      status = "manual";
      reason = `${effectiveProbe.probeId} detected${installedVersion ? ` (${installedVersion})` : ""}, but: ${item.evidenceCaveat}${nativeEvidence ? ` Native artifact scan: ${nativeEvidence.summary}` : ""}`;
      manualEntryIds.push(item.entryId);
    } else if (effectiveProbe) {
      if (item.constraints.length > 0 && !installedVersion) {
        status = "unknown";
        reason = "Detected " + item.displayName + ", but the read-only probe did not report a version; the declared constraint " + (constraintMerge.merged ?? item.constraints.join(" && ")) + " cannot be verified."; 
      } else if (item.constraints.length > 0 && installedVersion && !versionSatisfiesAllConstraints(installedVersion, item.constraints)) {
        status = "incompatible";
        reason = "Installed version " + installedVersion + " does not satisfy required constraint " + (constraintMerge.merged ?? item.constraints.join(" && ")) + ".";
        conflicts.push({
          entryId: item.entryId,
          kind: "incompatible-version",
          message: reason,
          constraints: item.constraints
        });
      } else {
        status = "satisfied";
        const satisfiedProvider = item.preferredProviderEntryId ?? availableAlternative;
        const versionLabel = installedVersion ? ` (${installedVersion})` : "";
        const constraintLabel = constraintMerge.merged ? ` matching ${constraintMerge.merged}` : "";
        reason = satisfiedProvider && satisfiedProvider !== item.entryId
          ? `Satisfied by selected alternative provider ${satisfiedProvider}${versionLabel}.`
          : `Detected ${item.displayName}${installedVersion ? ` ${installedVersion}` : ""}${constraintLabel}.`;
      }
    } else if (blockedProviderProbe) {
      status = "blocked-by-policy";
      reason = blockedProviderProbe.error ??
        `The selected provider executable for ${item.displayName} was found but blocked by trusted-root security policy.`;
      conflicts.push({
        entryId: item.entryId,
        kind: "policy-blocked",
        message: reason
      });
    } else if (partialProbeState) {
      status = "unknown";
      const successful = partialProbeState.probes
        .filter((probe) => probe.status === "available")
        .map((probe) => probe.probeId);
      const missingCoverage = partialProbeState.expectedProbeIds.filter((probeId) =>
        !partialProbeState.probes.some((probe) => probe.probeId === probeId)
      );
      reason = "Only part of the " + partialProbeState.entryId + " toolchain was detected (available: " + successful.join(", ") + "; expected: " + partialProbeState.expectedProbeIds.join(", ") + ")." +
        (missingCoverage.length > 0 ? " Missing probe results: " + missingCoverage.join(", ") + "." : " The remaining required component is unavailable or inconclusive.");
    } else if (providerEntryId && providerConfirmedMissing) {
      if (!resolvedProvider) {
        status = item.alternatives.length > 0 ? "manual" : "unsupported";
        reason = item.alternatives.length > 0
          ? `No automated ${input.platform} provider selected; install one of: ${item.alternatives.join(", ")}.`
          : `No detected package manager has a safe ${input.platform} mapping for ${item.displayName}.`;
        if (status === "manual") manualEntryIds.push(item.entryId);
        else unsupportedEntryIds.push(item.entryId);
      } else if (constraintMerge.merged && (!resolvedProvider.supportsVersionPin || !resolvedProvider.version)) {
        status = "unsupported";
        reason = resolvedProvider.supportsVersionPin && platformMapping?.versionMajorMinor !== undefined && requestedExactVersion &&
          requestedExactVersion.split(".").slice(0, 2).join(".") !== platformMapping.versionMajorMinor
          ? `The curated ${resolvedProvider.manager} package mapping installs Python ${platformMapping.versionMajorMinor}; it cannot provide requested version family ${requestedExactVersion.split(".").slice(0, 2).join(".")}.`
          : resolvedProvider.supportsVersionPin && platformMapping?.versionMajor !== undefined && requestedExactVersion
            ? `The curated ${resolvedProvider.manager} package mapping installs major ${platformMapping.versionMajor}; it cannot provide requested major ${requestedExactVersion.split(".")[0]}.`
            : resolvedProvider.supportsVersionPin
            ? `The ${resolvedProvider.manager} adapter only supports exact semantic-version pins; ${constraintMerge.merged} cannot be safely translated into an exact package version.`
            : `The ${resolvedProvider.manager} adapter cannot guarantee version ${constraintMerge.merged}; refusing an unpinned install.`;
        unsupportedEntryIds.push(item.entryId);
        conflicts.push({
          entryId: item.entryId,
          kind: "unsupported-platform",
          message: reason,
          constraints: [constraintMerge.merged]
        });
      } else {
        status = "missing";
        reason = `${item.displayName} was confirmed missing; ${resolvedProvider.catalogDisplayName} can fulfil the requirement via ${resolvedProvider.manager} (${resolvedProvider.packageId}).`;
      }
    } else if (!providerEntryId && candidateProbeStates.some((state) => state.allUnavailable)) {
      status = item.alternatives.length > 0 ? "manual" : "unsupported";
      reason = item.alternatives.length > 0
        ? `No safe ${input.platform} package mapping matches the detected package manager(s); manual setup is required for ${item.displayName}.`
        : `No detected package manager has a safe ${input.platform} mapping for ${item.displayName}.`;
      if (status === "manual") manualEntryIds.push(item.entryId);
      else unsupportedEntryIds.push(item.entryId);
    } else if (probes.length === 0 && providerProbes.length === 0) {
      if (!resolvedProvider && item.category === "library") {
        status = "manual";
        reason = `${item.displayName} requires manual installation or ecosystem package-manager verification.${nativeEvidence ? ` Native artifact scan: ${nativeEvidence.summary}` : ""}`;
        manualEntryIds.push(item.entryId);
      } else {
        status = "unknown";
        reason = `No read-only probe result is available yet for ${item.displayName}.`;
      }
    } else {
      const inconclusive = providerProbes.length > 0
        ? providerProbes
        : candidateProbeStates.find((state) => state.probes.length > 0)?.probes ?? probes;
      status = "unknown";
      reason = `Probe status for ${item.displayName} is inconclusive (${inconclusive.map((p) => `${p.probeId}:${p.status}`).join(", ")}).`;
    }

    // Track missing declared dependencies in edges & conflicts.
    for (const depId of item.dependsOn) {
      edges.push({ from: item.entryId, to: depId, kind: item.optional ? "optional" : "requires" });
      if (!merged.has(depId)) {
        const depKnown = findCatalogEntry(depId);
        conflicts.push({
          entryId: item.entryId,
          kind: "missing-dependency",
          message: depKnown
            ? `${item.displayName} depends on ${depKnown.name} (${depId}), which is not in the requirement set.`
            : `${item.displayName} depends on unknown requirement ${depId}.`,
          relatedEntryIds: [depId]
        });
      }
    }

    resolved.set(item.entryId, {
      id: `req-${hashId({ entryId: item.entryId, platform: input.platform })}`,
      entryId: item.entryId,
      displayName: item.displayName,
      category: item.category,
      status,
      optional: item.optional,
      versionConstraints: [...new Set(item.constraints)].sort(),
      ...(constraintMerge.merged ? { mergedConstraint: constraintMerge.merged } : {}),
      ...(installedVersion ? { installedVersion } : {}),
      ...(resolvedExecutable ? { resolvedExecutable } : {}),
      ...(resolvedProvider ? { resolvedProvider } : {}),
      ...(managedRuntime ? { resolvedManagedRuntime: managedRuntime } : {}),
      alternatives: item.alternatives,
      dependsOn: item.dependsOn,
      provenance: item.provenance,
      reason,
      ...(item.evidenceCaveat ? { evidenceCaveat: item.evidenceCaveat } : {})
    });
  }

  // A requirement can only be provisioned when each declared prerequisite is
  // already satisfied or has its own trusted provisioning provider.
  blockUnresolvableDependents(resolved, conflicts);

  const dependencyGraph = buildRepairGraph([...resolved.keys()], edges);
  for (const cycle of dependencyGraph.cycles) {
    conflicts.push({
      entryId: cycle[0] ?? "unknown",
      kind: "cycle",
      message: `Circular requirement dependency detected: ${cycle.join(" -> ")}.`,
      relatedEntryIds: cycle
    });
    for (const entryId of cycle) {
      const requirement = resolved.get(entryId);
      if (requirement) {
        requirement.status = "unresolved";
        requirement.reason = `Cannot provision ${requirement.displayName} because its dependency chain contains a cycle: ${cycle.join(" -> ")}.`;
      }
    }
  }
  // Mark dependents of cyclic requirements unresolved as well.
  blockUnresolvableDependents(resolved, conflicts);

  const requirements = [...resolved.values()].sort((a, b) => a.entryId.localeCompare(b.entryId));
  const architecture = input.architecture ?? process.arch;
  const pathFingerprint = computePathFingerprint(input.inventory);
  const inventoryFingerprint = computeInventoryFingerprint(input.inventory, input.platform, architecture, pathFingerprint);
  const actionInventoryFingerprints: Record<string, string> = {};
  for (const req of requirements) {
    actionInventoryFingerprints[req.id] = computeActionInventoryFingerprint(
      req.entryId,
      req.resolvedManagedRuntime?.manager ?? req.resolvedProvider?.manager,
      input.inventory,
      input.platform,
      architecture,
      pathFingerprint,
      req.alternatives
    );
  }

  return {
    requirements,
    dependencyGraph,
    conflicts,
    manualEntryIds: [...new Set(manualEntryIds)].sort(),
    unsupportedEntryIds: [...new Set(unsupportedEntryIds)].sort(),
    inventoryFingerprint,
    pathFingerprint,
    actionInventoryFingerprints
  };
}

interface EntryProbeState {
  entryId: string;
  expectedProbeIds: string[];
  probes: EnvironmentInventoryReport["probes"];
  allAvailable: boolean;
  allUnavailable: boolean;
  hasAvailable: boolean;
  blockedProbe?: EnvironmentInventoryReport["probes"][number];
}

function getEntryProbeState(
  entryId: string,
  platform: EnvironmentPlatform,
  probesByEntry: Map<string, NonNullable<EnvironmentInventoryReport["probes"]>>
): EntryProbeState {
  const entry = findCatalogEntry(entryId);
  const expectedProbeIds = [...new Set((entry?.guides[platform].steps ?? [])
    .flatMap((step) => step.kind === "probe" &&
      (!step.platforms || step.platforms.includes(platform))
      ? [step.probeId]
      : []))];
  const reported = probesByEntry.get(entryId) ?? [];
  const probes = expectedProbeIds
    .map((probeId) => reported.find((probe) => probe.probeId === probeId))
    .filter((probe): probe is NonNullable<typeof probe> => Boolean(probe));
  const complete = expectedProbeIds.length > 0 && probes.length === expectedProbeIds.length;
  const blockedProbe = probes.find((probe) => probe.status === "blocked-by-policy");
  return {
    entryId,
    expectedProbeIds,
    probes,
    allAvailable: complete && probes.every((probe) => probe.status === "available"),
    allUnavailable: complete && probes.every((probe) => probe.status === "unavailable"),
    hasAvailable: probes.some((probe) => probe.status === "available"),
    ...(blockedProbe ? { blockedProbe } : {})
  };
}

function blockUnresolvableDependents(
  requirements: Map<string, ResolvedEnvironmentRequirement>,
  conflicts: RepairConflict[]
): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const requirement of requirements.values()) {
      if (requirement.status !== "missing" && requirement.status !== "satisfied") {
        continue;
      }
      const blockingDependency = requirement.dependsOn
        .map((entryId) => ({ entryId, dependency: requirements.get(entryId) }))
        .find(({ dependency }) =>
          !dependency ||
          (dependency.status !== "satisfied" &&
            !(dependency.status === "missing" && (dependency.resolvedProvider || dependency.resolvedManagedRuntime)))
        );
      if (!blockingDependency) continue;

      const { entryId, dependency } = blockingDependency;
      requirement.status = "unresolved";
      requirement.reason = dependency
        ? `Cannot provision ${requirement.displayName} because prerequisite ${dependency.displayName} (${entryId}) is ${dependency.status}: ${dependency.reason}`
        : `Cannot provision ${requirement.displayName} because required prerequisite ${entryId} is not declared in the requirement set.`;
      if (!conflicts.some((conflict) =>
        conflict.entryId === requirement.entryId &&
        conflict.kind === "missing-dependency" &&
        conflict.relatedEntryIds?.includes(entryId)
      )) {
        conflicts.push({
          entryId: requirement.entryId,
          kind: "missing-dependency",
          message: requirement.reason,
          relatedEntryIds: [entryId]
        });
      }
      changed = true;
    }
  }
}

function buildRepairGraph(
  nodes: readonly string[],
  edges: readonly RepairGraphEdge[]
): RepairDependencyGraph {
  const sortedNodes = [...new Set(nodes)].sort();
  const nodeSet = new Set(sortedNodes);
  const prereqs = new Map<string, string[]>();
  for (const node of sortedNodes) {
    prereqs.set(node, []);
  }
  for (const edge of edges) {
    if (nodeSet.has(edge.from) && nodeSet.has(edge.to)) {
      const list = prereqs.get(edge.from)!;
      if (!list.includes(edge.to)) list.push(edge.to);
    }
  }
  for (const list of prereqs.values()) list.sort();

  // Cycle detection
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const cycles: string[][] = [];
  const visit = (node: string, stack: string[]): void => {
    if (visited.has(node)) return;
    if (visiting.has(node)) {
      const start = stack.indexOf(node);
      cycles.push([...new Set([...stack.slice(Math.max(0, start)), node])].sort());
      return;
    }
    visiting.add(node);
    for (const dep of prereqs.get(node) ?? []) {
      visit(dep, [...stack, node]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const node of sortedNodes) visit(node, []);

  const uniqueCycles = [...new Map(cycles.map((c) => [c.join("|"), c])).values()]
    .sort((a, b) => a.join(",").localeCompare(b.join(",")));

  // Topological layering (dependencies first)
  const remaining = new Set(sortedNodes);
  const completed = new Set<string>();
  const parallelGroups: string[][] = [];
  const executionOrder: string[] = [];
  while (remaining.size > 0) {
    const layer = [...remaining]
      .filter((node) => (prereqs.get(node) ?? []).every((dep) => completed.has(dep)))
      .sort();
    if (layer.length === 0) break;
    parallelGroups.push(layer);
    for (const node of layer) {
      executionOrder.push(node);
      completed.add(node);
      remaining.delete(node);
    }
  }

  const hasUndeclaredDependencies = edges.some((edge) =>
    nodeSet.has(edge.from) && !nodeSet.has(edge.to)
  );
  return {
    nodes: sortedNodes,
    edges: [...edges].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
    executionOrder,
    parallelGroups,
    cycles: uniqueCycles,
    valid: uniqueCycles.length === 0 && !hasUndeclaredDependencies && remaining.size === 0
  };
}

export function mergeVersionConstraints(
  constraints: readonly string[],
  options: { includePrerelease?: boolean } = {}
): ConstraintMergeResult {
  const unique = [...new Set(constraints.map((c) => c.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return { conflict: false, reason: "No version constraint declared." };
  }

  const includePrerelease = options.includePrerelease ?? false;
  const rangeOptions = includePrerelease ? { includePrerelease: true } : undefined;
  const parsedRanges: semver.Range[] = [];
  const nonSemverPins: string[] = [];
  const malformed: string[] = [];

  for (const raw of unique) {
    if (semver.validRange(raw, rangeOptions) !== null) {
      try {
        parsedRanges.push(new semver.Range(raw, rangeOptions));
        continue;
      } catch {
        malformed.push(raw);
        continue;
      }
    }
    if (looksLikeChannelOrPin(raw)) {
      nonSemverPins.push(raw);
    } else {
      malformed.push(raw);
    }
  }

  if (malformed.length > 0) {
    return {
      conflict: false,
      unresolved: true,
      reason: `Unsupported or malformed version constraint(s): ${malformed.join(", ")}.`
    };
  }

  if (nonSemverPins.length > 0) {
    if (parsedRanges.length === 0 && nonSemverPins.length === 1) {
      return {
        merged: nonSemverPins[0]!,
        conflict: false,
        reason: "Single non-semver version pin."
      };
    }
    return {
      conflict: true,
      reason: `Conflicting requested versions: ${unique.join(" and ")}.`
    };
  }

  // Exact DNF interval intersection across ALL semver ranges.
  let branches: NormalizedInterval[] = rangeToIntervals(parsedRanges[0]!, includePrerelease);
  if (branches.length > MAX_RANGE_BRANCHES) {
    return {
      conflict: false,
      unresolved: true,
      reason: `Version constraint exceeds safe branch limit (${MAX_RANGE_BRANCHES}).`
    };
  }

  for (let i = 1; i < parsedRanges.length; i += 1) {
    const nextBranches = rangeToIntervals(parsedRanges[i]!, includePrerelease);
    const intersected: NormalizedInterval[] = [];
    for (const left of branches) {
      for (const right of nextBranches) {
        if (intersected.length > MAX_RANGE_BRANCHES) {
          return {
            conflict: false,
            unresolved: true,
            reason: `Combined version constraints exceed safe branch limit (${MAX_RANGE_BRANCHES}).`
          };
        }
        const candidate = intersectIntervals(left, right);
        if (candidate && isIntervalNonEmpty(candidate)) {
          intersected.push(candidate);
        }
      }
    }
    if (intersected.length === 0) {
      return {
        conflict: true,
        reason: `Conflicting version constraints: no version satisfies all of (${unique.join(", ")}).`
      };
    }
    branches = deduplicateIntervals(intersected);
  }

  const nonEmptyBranches = branches.filter(isIntervalNonEmpty);
  if (nonEmptyBranches.length === 0) {
    return {
      conflict: true,
      reason: `Constraint set has no valid version: ${unique.join(", ")}.`
    };
  }

  if (unique.length === 1) {
    return { merged: unique[0]!, conflict: false, reason: "Single version constraint." };
  }

  const merged = nonEmptyBranches.map(formatInterval).join(" || ");
  return {
    merged,
    conflict: false,
    reason: `Compatible version constraints merged: ${unique.join(", ")}.`
  };
}

export function versionSatisfiesAllConstraints(
  installedVersion: string,
  constraints: readonly string[],
  options: { includePrerelease?: boolean } = {}
): boolean {
  const unique = [...new Set(constraints.map((c) => c.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return true;
  }
  return unique.every((constraint) =>
    versionSatisfiesConstraint(installedVersion, constraint, options)
  );
}

export function versionSatisfiesConstraint(
  installedVersion: string,
  constraint: string,
  options: { includePrerelease?: boolean } = {}
): boolean {
  const trimmedConstraint = constraint.trim();
  const rangeOptions = options.includePrerelease ? { includePrerelease: true } : undefined;
  const exact = semver.valid(installedVersion.trim());
  const normalizedInstalled = exact ? new semver.SemVer(exact) : semver.coerce(installedVersion);
  if (!normalizedInstalled) {
    return installedVersion.trim() === trimmedConstraint;
  }
  if (semver.validRange(trimmedConstraint, rangeOptions) !== null) {
    return semver.satisfies(normalizedInstalled.version, trimmedConstraint, rangeOptions);
  }
  const coercedConstraint = semver.coerce(trimmedConstraint);
  if (coercedConstraint && /^[0-9]+(?:\.[0-9]+){0,2}$/u.test(trimmedConstraint)) {
    const parts = trimmedConstraint.split(".");
    if (parts.length === 1) return normalizedInstalled.major === coercedConstraint.major;
    if (parts.length === 2) return normalizedInstalled.major === coercedConstraint.major && normalizedInstalled.minor >= coercedConstraint.minor;
    return semver.eq(normalizedInstalled.version, coercedConstraint.version);
  }
  return installedVersion.trim() === trimmedConstraint;
}

function looksLikeChannelOrPin(value: string): boolean {
  return /^(?:stable|beta|nightly(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?|lts|latest|canary|[0-9]+(?:\.[0-9]+){0,2}(?:-[0-9A-Za-z.-]+)?)$/iu.test(value);
}

function rangeToIntervals(
  range: semver.Range,
  includePrerelease: boolean
): NormalizedInterval[] {
  const result: NormalizedInterval[] = [];
  for (const comparators of range.set) {
    const triples = new Set<string>();
    let lower: RangeBound | null = null;
    let upper: RangeBound | null = null;
    let impossible = false;

    for (const comp of comparators) {
      if (comp.operator === "" && comp.value === "") {
        // ANY comparator (*) matches all non-prerelease (or all if includePrerelease).
        continue;
      }
      const v = comp.semver;
      if (v.prerelease.length > 0) {
        triples.add(`${v.major}.${v.minor}.${v.patch}`);
      }
      switch (comp.operator) {
        case "":
        case "=": {
          lower = tightenLower(lower, { version: v, inclusive: true });
          upper = tightenUpper(upper, { version: v, inclusive: true });
          break;
        }
        case ">=":
          lower = tightenLower(lower, { version: v, inclusive: true });
          break;
        case ">":
          lower = tightenLower(lower, { version: v, inclusive: false });
          break;
        case "<=":
          upper = tightenUpper(upper, { version: v, inclusive: true });
          break;
        case "<":
          upper = tightenUpper(upper, { version: v, inclusive: false });
          break;
        default:
          impossible = true;
      }
    }
    if (impossible) continue;
    const interval: NormalizedInterval = {
      lower,
      upper,
      prereleaseTriples: includePrerelease ? "all" : triples
    };
    if (isIntervalNonEmpty(interval)) {
      result.push(interval);
    }
  }
  return result;
}

function tightenLower(current: RangeBound | null, next: RangeBound): RangeBound {
  if (!current) return next;
  const cmp = semver.compare(next.version, current.version);
  if (cmp > 0) return next;
  if (cmp === 0 && !next.inclusive && current.inclusive) return next;
  return current;
}

function tightenUpper(current: RangeBound | null, next: RangeBound): RangeBound {
  if (!current) return next;
  const cmp = semver.compare(next.version, current.version);
  if (cmp < 0) return next;
  if (cmp === 0 && !next.inclusive && current.inclusive) return next;
  return current;
}

function intersectIntervals(
  left: NormalizedInterval,
  right: NormalizedInterval
): NormalizedInterval | null {
  const lower = left.lower && right.lower
    ? tightenLower(left.lower, right.lower)
    : (left.lower ?? right.lower);
  const upper = left.upper && right.upper
    ? tightenUpper(left.upper, right.upper)
    : (left.upper ?? right.upper);
  let prereleaseTriples: Set<string> | "all";
  if (left.prereleaseTriples === "all") {
    prereleaseTriples = right.prereleaseTriples === "all"
      ? "all"
      : new Set(right.prereleaseTriples);
  } else if (right.prereleaseTriples === "all") {
    prereleaseTriples = new Set(left.prereleaseTriples);
  } else {
    prereleaseTriples = new Set(
      [...left.prereleaseTriples].filter((t) =>
        (right.prereleaseTriples as Set<string>).has(t)
      )
    );
  }
  return { lower, upper, prereleaseTriples };
}

function allowsPrereleaseVersion(
  version: semver.SemVer,
  prereleaseTriples: Set<string> | "all"
): boolean {
  if (version.prerelease.length === 0) return true;
  if (prereleaseTriples === "all") return true;
  return prereleaseTriples.has(`${version.major}.${version.minor}.${version.patch}`);
}

function isIntervalNonEmpty(interval: NormalizedInterval): boolean {
  const { lower, upper, prereleaseTriples } = interval;
  if (!lower && !upper) {
    return true;
  }
  if (!lower && upper) {
    const zero = new semver.SemVer("0.0.0");
    const cmp = semver.compare(zero, upper.version);
    if (cmp < 0) return true;
    if (cmp === 0) return upper.inclusive;
    if (!allowsPrereleaseVersion(new semver.SemVer("0.0.0-0"), prereleaseTriples)) {
      return false;
    }
    const cmpZeroPre = semver.compare("0.0.0-0", upper.version);
    return cmpZeroPre < 0 || (cmpZeroPre === 0 && upper.inclusive);
  }
  if (lower && !upper) {
    return true;
  }
  // Both lower and upper are defined.
  const cmp = semver.compare(lower!.version, upper!.version);
  if (cmp > 0) return false;
  if (cmp === 0) {
    return lower!.inclusive && upper!.inclusive &&
      allowsPrereleaseVersion(lower!.version, prereleaseTriples);
  }
  if (lower!.inclusive && allowsPrereleaseVersion(lower!.version, prereleaseTriples)) {
    return true;
  }
  if (upper!.inclusive && allowsPrereleaseVersion(upper!.version, prereleaseTriples)) {
    return true;
  }
  const lv = lower!.version;
  const uv = upper!.version;
  const nextRelease = lv.prerelease.length > 0
    ? new semver.SemVer(`${lv.major}.${lv.minor}.${lv.patch}`)
    : new semver.SemVer(`${lv.major}.${lv.minor}.${lv.patch + 1}`);
  const cmpNext = semver.compare(nextRelease, uv);
  if (cmpNext < 0 || (cmpNext === 0 && upper!.inclusive)) {
    return true;
  }
  // Check whether an allowed prerelease exists strictly inside (lower, upper).
  if (lv.prerelease.length > 0 && allowsPrereleaseVersion(lv, prereleaseTriples)) {
    const immediateSuccessor = `${lv.version}.0`;
    if (semver.valid(immediateSuccessor) && semver.compare(immediateSuccessor, uv) < 0) {
      return true;
    }
  }
  if (uv.prerelease.length > 0 || (uv.major !== lv.major || uv.minor !== lv.minor || uv.patch !== lv.patch)) {
    const upperZeroPre = new semver.SemVer(`${uv.major}.${uv.minor}.${uv.patch}-0`);
    if (allowsPrereleaseVersion(upperZeroPre, prereleaseTriples) &&
        semver.compare(upperZeroPre, lv) > 0 &&
        semver.compare(upperZeroPre, uv) < 0) {
      return true;
    }
  }
  return false;
}

function formatInterval(interval: NormalizedInterval): string {
  const { lower, upper } = interval;
  if (lower && upper && semver.compare(lower.version, upper.version) === 0 &&
      lower.inclusive && upper.inclusive) {
    return lower.version.version;
  }
  const parts: string[] = [];
  if (lower) parts.push(`${lower.inclusive ? ">=" : ">"}${lower.version.version}`);
  if (upper) parts.push(`${upper.inclusive ? "<=" : "<"}${upper.version.version}`);
  return parts.length > 0 ? parts.join(" ") : "*";
}

function deduplicateIntervals(intervals: readonly NormalizedInterval[]): NormalizedInterval[] {
  const map = new Map<string, NormalizedInterval>();
  for (const interval of intervals) {
    const key = `${formatInterval(interval)}|${interval.prereleaseTriples === "all" ? "*" : [...interval.prereleaseTriples].sort().join(",")}`;
    if (!map.has(key)) {
      map.set(key, interval);
    }
  }
  return [...map.values()];
}

export function computePathFingerprint(
  inventory: EnvironmentInventoryReport | undefined
): string {
  const executables = (inventory?.observations ?? [])
    .filter((obs) => obs.source === "executable")
    .map((obs) => ({ name: obs.name.toLowerCase(), location: obs.location ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name) || (a.location ?? "").localeCompare(b.location ?? ""));
  return createHash("sha256").update(JSON.stringify(executables)).digest("hex");
}

export function computeActionInventoryFingerprint(
  entryId: string,
  manager: string | undefined,
  inventory: EnvironmentInventoryReport | undefined,
  platform: EnvironmentPlatform,
  architecture: string,
  _pathFingerprint: string,
  alternatives: readonly string[] = []
): string {
  const relevantEntryIds = new Set([entryId, ...alternatives]);
  const relevantProbes = (inventory?.probes ?? [])
    .filter((p) => relevantEntryIds.has(p.entryId))
    .map((p) => ({
      entryId: p.entryId,
      probeId: p.probeId,
      status: p.status,
      version: p.version ?? null,
      resolvedExecutable: p.resolvedExecutable ?? null
    }))
    .sort((a, b) => a.entryId.localeCompare(b.entryId) || a.probeId.localeCompare(b.probeId));
  const relevantExecutableNames = new Set<string>();
  if (manager) {
    relevantExecutableNames.add(manager.toLowerCase());
  }
  for (const probe of relevantProbes) {
    if (!probe.resolvedExecutable) continue;
    const basename = probe.resolvedExecutable.replace(/\\/gu, "/").split("/").pop()
      ?.replace(/\\.(?:exe|cmd|bat)$/iu, "").toLowerCase();
    if (basename) relevantExecutableNames.add(basename);
  }
  const relevantExecutables = (inventory?.observations ?? [])
    .filter((obs) => obs.source === "executable" && relevantExecutableNames.has(obs.name.toLowerCase()))
    .map((obs) => ({ name: obs.name.toLowerCase(), location: obs.location ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name) || (a.location ?? "").localeCompare(b.location ?? ""));
  const managerAvailable = manager
    ? relevantExecutables.some((obs) => obs.name === manager.toLowerCase())
    : null;
  const versionManager = inventory?.versionManagers?.find((entry) => entry.id === manager);
  const managedVersions = (versionManager?.managedVersions ?? [])
    .map((entry) => ({ tool: entry.tool, version: entry.version, state: entry.state }))
    .sort((a, b) => a.tool.localeCompare(b.tool) || a.version.localeCompare(b.version) || a.state.localeCompare(b.state));
  return createHash("sha256").update(JSON.stringify({
    platform, architecture, entryId, manager: manager ?? null, managerAvailable,
    versionManager: versionManager ? {
      status: versionManager.status,
      version: versionManager.version ?? null,
      resolvedExecutable: versionManager.resolvedExecutable ?? null,
      managedVersions
    } : null,
    relevantExecutables, probes: relevantProbes
  })).digest("hex");
}

function computeInventoryFingerprint(
  inventory: EnvironmentInventoryReport | undefined,
  platform: EnvironmentPlatform,
  architecture: string,
  pathFingerprint: string
): string {
  const canonical = {
    platform,
    architecture,
    pathFingerprint,
    probes: (inventory?.probes ?? [])
      .map((p) => ({
        entryId: p.entryId,
        probeId: p.probeId,
        status: p.status,
        version: p.version ?? null,
        resolvedExecutable: p.resolvedExecutable ?? null
      }))
      .sort((a, b) => a.entryId.localeCompare(b.entryId) || a.probeId.localeCompare(b.probeId)),
    versionManagers: (inventory?.versionManagers ?? [])
      .map((manager) => ({
        id: manager.id, status: manager.status, version: manager.version ?? null,
        resolvedExecutable: manager.resolvedExecutable ?? null,
        managedVersions: manager.managedVersions.map((entry) => ({ tool: entry.tool, version: entry.version, state: entry.state }))
          .sort((a, b) => a.tool.localeCompare(b.tool) || a.version.localeCompare(b.version) || a.state.localeCompare(b.state))
      })).sort((a, b) => a.id.localeCompare(b.id))
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function hashId(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);
}
