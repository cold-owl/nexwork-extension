import { createHash } from "node:crypto";
import semver from "semver";
import { findCatalogEntry } from "../environment-library/catalog.js";
import type {
  EnvironmentInventoryReport,
  EnvironmentPlatform
} from "../environment-library/types.js";
import {
  PROVISIONING_CATALOG,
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
}

interface MergedRequirement {
  entryId: string;
  displayName: string;
  category: ExtractedEnvironmentRequirement["category"];
  optional: boolean;
  constraints: string[];
  dependsOn: string[];
  alternatives: string[];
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
    const existing = merged.get(req.entryId);
    if (!existing) {
      merged.set(req.entryId, {
        entryId: req.entryId,
        displayName: req.displayName || entry.name,
        category: req.category || entry.category,
        optional: req.optional,
        constraints: req.versionConstraint ? [req.versionConstraint.trim()] : [],
        dependsOn: [...new Set(req.dependsOn ?? [])].sort(),
        alternatives: [...new Set(req.alternatives ?? [])].sort(),
        provenance: [...req.provenance],
        ...(req.evidenceCaveat ?? entry.evidenceCaveat
          ? { evidenceCaveat: req.evidenceCaveat ?? entry.evidenceCaveat }
          : {})
      });
    } else {
      existing.optional = existing.optional && req.optional;
      if (req.versionConstraint?.trim() && !existing.constraints.includes(req.versionConstraint.trim())) {
        existing.constraints.push(req.versionConstraint.trim());
      }
      existing.dependsOn = [...new Set([...existing.dependsOn, ...(req.dependsOn ?? [])])].sort();
      existing.alternatives = [...new Set([...existing.alternatives, ...(req.alternatives ?? [])])].sort();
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
    const probes = probesByEntry.get(item.entryId) ?? [];
    const availableProbe = probes.find((p) => p.status === "available");
    const blockedProbe = probes.find((p) => p.status === "blocked-by-policy");
    const unavailableProbe = probes.find((p) => p.status === "unavailable");

    // Check alternative providers if this entry itself isn't available.
    const availableAlternative = !availableProbe
      ? item.alternatives.find((altId) =>
          (probesByEntry.get(altId) ?? []).some((p) => p.status === "available")
        )
      : undefined;
    const blockedAlternative = !availableProbe && !availableAlternative
      ? item.alternatives.find((altId) =>
          (probesByEntry.get(altId) ?? []).some((p) => p.status === "blocked-by-policy")
        )
      : undefined;

    const effectiveProbe = availableProbe ??
      (availableAlternative
        ? (probesByEntry.get(availableAlternative) ?? []).find((p) => p.status === "available")
        : undefined);
    const installedVersion = effectiveProbe?.version;
    const resolvedExecutable = effectiveProbe?.resolvedExecutable ?? blockedProbe?.resolvedExecutable;

    const providerDef = provisioningMap.get(item.entryId);
    const platformMapping = providerDef?.packages[input.platform];
    const resolvedProvider: ResolvedProviderInfo | undefined = platformMapping
      ? {
          manager: platformMapping.manager,
          packageId: platformMapping.packageId,
          platform: input.platform,
          scope: platformMapping.requiresElevation ? "machine" : "user",
          requiresElevation: platformMapping.requiresElevation ?? false,
          risk: platformMapping.requiresElevation ? "critical" : "high",
          supportsVersionPin: providerDef?.supportsVersionPin ?? false
        }
      : undefined;

    // Determine status strictly and honestly.
    let status: ResolvedEnvironmentRequirement["status"];
    let reason: string;

    if (constraintMerge.conflict) {
      status = "conflict";
      reason = constraintMerge.reason;
      conflicts.push({
        entryId: item.entryId,
        kind: "version-conflict",
        message: constraintMerge.reason,
        constraints: item.constraints
      });
    } else if (effectiveProbe && item.evidenceCaveat) {
      // Never claim a full SDK/native library is satisfied from a single executable on PATH.
      status = "manual";
      reason = `${effectiveProbe.probeId} detected${installedVersion ? ` (${installedVersion})` : ""}, but: ${item.evidenceCaveat}`;
      manualEntryIds.push(item.entryId);
    } else if (effectiveProbe) {
      if (constraintMerge.merged && installedVersion && !versionSatisfiesConstraint(installedVersion, constraintMerge.merged)) {
        status = "incompatible";
        reason = `Installed version ${installedVersion} does not satisfy required constraint ${constraintMerge.merged}.`;
        conflicts.push({
          entryId: item.entryId,
          kind: "incompatible-version",
          message: reason,
          constraints: [constraintMerge.merged]
        });
      } else {
        status = "satisfied";
        reason = availableAlternative
          ? `Satisfied by alternative provider ${availableAlternative}${installedVersion ? ` (${installedVersion})` : ""}.`
          : `Detected ${item.displayName}${installedVersion ? ` ${installedVersion}` : ""}${constraintMerge.merged ? ` matching ${constraintMerge.merged}` : ""}.`;
      }
    } else if (blockedProbe || blockedAlternative) {
      status = "blocked-by-policy";
      const bp = blockedProbe ?? (probesByEntry.get(blockedAlternative!) ?? []).find((p) => p.status === "blocked-by-policy")!;
      reason = bp.error ?? `Executable for ${item.displayName} was found but blocked by trusted-root security policy.`;
      conflicts.push({
        entryId: item.entryId,
        kind: "policy-blocked",
        message: reason
      });
    } else if (unavailableProbe || probes.length > 0 && probes.every((p) => p.status === "unavailable")) {
      if (!resolvedProvider) {
        status = item.alternatives.length > 0 ? "manual" : "unsupported";
        reason = item.alternatives.length > 0
          ? `No automated ${input.platform} provider selected; install one of: ${item.alternatives.join(", ")}.`
          : `No safe ${input.platform} provisioning adapter is registered for ${item.displayName}.`;
        if (status === "manual") manualEntryIds.push(item.entryId);
        else unsupportedEntryIds.push(item.entryId);
      } else if (constraintMerge.merged && !resolvedProvider.supportsVersionPin) {
        status = "unsupported";
        reason = `The ${resolvedProvider.manager} adapter cannot guarantee version ${constraintMerge.merged}; refusing an unpinned install.`;
        unsupportedEntryIds.push(item.entryId);
        conflicts.push({
          entryId: item.entryId,
          kind: "unsupported-platform",
          message: reason,
          constraints: [constraintMerge.merged]
        });
      } else {
        status = "missing";
        reason = `${item.displayName} was confirmed missing by read-only probe and can be provisioned via ${resolvedProvider.manager} (${resolvedProvider.packageId}).`;
      }
    } else if (probes.length === 0) {
      if (!resolvedProvider && item.category === "library") {
        status = "manual";
        reason = `${item.displayName} requires manual installation or ecosystem package-manager verification.`;
        manualEntryIds.push(item.entryId);
      } else {
        status = "unknown";
        reason = `No read-only probe result is available yet for ${item.displayName}.`;
      }
    } else {
      status = "unknown";
      reason = `Probe status for ${item.displayName} is inconclusive (${probes.map((p) => `${p.probeId}:${p.status}`).join(", ")}).`;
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
      alternatives: item.alternatives,
      dependsOn: item.dependsOn,
      provenance: item.provenance,
      reason,
      ...(item.evidenceCaveat ? { evidenceCaveat: item.evidenceCaveat } : {})
    });
  }

  const dependencyGraph = buildRepairGraph([...resolved.keys()], edges);
  for (const cycle of dependencyGraph.cycles) {
    conflicts.push({
      entryId: cycle[0] ?? "unknown",
      kind: "cycle",
      message: `Circular requirement dependency detected: ${cycle.join(" -> ")}.`,
      relatedEntryIds: cycle
    });
  }

  const requirements = [...resolved.values()].sort((a, b) => a.entryId.localeCompare(b.entryId));
  const inventoryFingerprint = computeInventoryFingerprint(input.inventory, input.platform);

  return {
    requirements,
    dependencyGraph,
    conflicts,
    manualEntryIds: [...new Set(manualEntryIds)].sort(),
    unsupportedEntryIds: [...new Set(unsupportedEntryIds)].sort(),
    inventoryFingerprint
  };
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

  return {
    nodes: sortedNodes,
    edges: [...edges].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
    executionOrder,
    parallelGroups,
    cycles: uniqueCycles,
    valid: uniqueCycles.length === 0 && remaining.size === 0
  };
}

export function mergeVersionConstraints(
  constraints: readonly string[]
): { merged?: string; conflict: boolean; reason: string } {
  const unique = [...new Set(constraints.map((c) => c.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return { conflict: false, reason: "No version constraint declared." };
  }
  if (unique.length === 1) {
    return { merged: unique[0]!, conflict: false, reason: "Single version constraint." };
  }
  // If all constraints are valid semver ranges, check pairwise intersection.
  const allValidSemver = unique.every((c) => semver.validRange(c) !== null);
  if (allValidSemver) {
    for (let i = 0; i < unique.length; i += 1) {
      for (let j = i + 1; j < unique.length; j += 1) {
        if (!semver.intersects(unique[i]!, unique[j]!)) {
          return {
            conflict: true,
            reason: `Conflicting version constraints: ${unique[i]} and ${unique[j]} do not intersect.`
          };
        }
      }
    }
    return {
      merged: unique.join(" "),
      conflict: false,
      reason: `Compatible version constraints merged: ${unique.join(", ")}.`
    };
  }
  // For non-semver pins (e.g., rust channels "stable", "nightly-2025-01-01"), require exact match.
  return {
    conflict: true,
    reason: `Conflicting requested versions: ${unique.join(" and ")}.`
  };
}

export function versionSatisfiesConstraint(
  installedVersion: string,
  constraint: string
): boolean {
  const normalizedInstalled = semver.coerce(installedVersion);
  if (!normalizedInstalled) {
    return installedVersion.trim() === constraint.trim();
  }
  // Support combined space-separated ranges from mergeVersionConstraints (e.g., ">=20 >=22")
  if (semver.validRange(constraint) !== null) {
    return semver.satisfies(normalizedInstalled.version, constraint, { includePrerelease: true });
  }
  const coercedConstraint = semver.coerce(constraint);
  if (coercedConstraint && /^[0-9]+(?:\.[0-9]+){0,2}$/u.test(constraint.trim())) {
    const parts = constraint.trim().split(".");
    if (parts.length === 1) return normalizedInstalled.major === coercedConstraint.major;
    if (parts.length === 2) return normalizedInstalled.major === coercedConstraint.major && normalizedInstalled.minor >= coercedConstraint.minor;
    return semver.eq(normalizedInstalled.version, coercedConstraint.version);
  }
  return installedVersion.trim() === constraint.trim();
}

function computeInventoryFingerprint(
  inventory: EnvironmentInventoryReport | undefined,
  platform: EnvironmentPlatform
): string {
  const canonical = {
    platform,
    probes: (inventory?.probes ?? [])
      .map((p) => ({
        entryId: p.entryId,
        probeId: p.probeId,
        status: p.status,
        version: p.version ?? null,
        resolvedExecutable: p.resolvedExecutable ?? null
      }))
      .sort((a, b) => a.entryId.localeCompare(b.entryId) || a.probeId.localeCompare(b.probeId))
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function hashId(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);
}
