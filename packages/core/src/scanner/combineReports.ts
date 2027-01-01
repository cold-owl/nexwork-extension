import type { ScanReport } from "./types.js";
import { createHash } from "node:crypto";

export function combineScanReports(reports: readonly ScanReport[]): ScanReport {
  if (reports.length === 0) {
    throw new Error("At least one scan report is required.");
  }
  const first = reports[0]!;
  const confirmedLanguages = [...new Set(reports.flatMap((report) => report.languages))].sort();
  const confirmedSet = new Set(confirmedLanguages);
  const inferredLanguages = [...new Set(
    reports.flatMap((report) => report.inferredLanguages ?? [])
  )]
    .filter((language) => !confirmedSet.has(language))
    .sort();
  return {
    workspaceRoot: first.workspaceRoot,
    workspaceRoots: reports.flatMap((report) => report.workspaceRoots),
    scannedAt: new Date().toISOString(),
    projects: reports.flatMap((report) => report.projects),
    languages: confirmedLanguages,
    inferredLanguages,
    warnings: reports.flatMap((report) => report.warnings),
    filesScanned: reports.reduce((sum, report) => sum + report.filesScanned, 0),
    directoriesScanned: reports.reduce((sum, report) => sum + report.directoriesScanned, 0),
    truncated: reports.some((report) => report.truncated),
    workspaceStateFingerprint: createHash("sha256")
      .update(JSON.stringify(reports.map((report) => report.workspaceStateFingerprint)))
      .digest("hex"),
    metadata: {
      typescriptConfigs: [...new Set(reports.flatMap((report) => report.metadata?.typescriptConfigs ?? []))].sort(),
      ciWorkflows: [...new Set(reports.flatMap((report) => report.metadata?.ciWorkflows ?? []))].sort(),
      documentationDirs: [...new Set(reports.flatMap((report) => report.metadata?.documentationDirs ?? []))].sort(),
      environmentVariableNames: [...new Set(reports.flatMap((report) => report.metadata?.environmentVariableNames ?? []))].sort(),
      ...(reports.some((report) => (report.metadata?.environmentTemplatePaths?.length ?? 0) > 0)
        ? {
            environmentTemplatePaths: [...new Set(
              reports.flatMap((report) => report.metadata?.environmentTemplatePaths ?? [])
            )].sort()
          }
        : {}),
      ...(reports.some((report) => (report.metadata?.environmentVariableReferences?.length ?? 0) > 0)
        ? {
            environmentVariableReferences: [...new Map(
              reports.flatMap((report) => report.metadata?.environmentVariableReferences ?? [])
                .map((reference) => [`${reference.location}\\0${reference.name.toLowerCase()}`, reference] as const)
            ).values()].sort((left, right) =>
              left.location.localeCompare(right.location) || left.name.localeCompare(right.name)
            )
          }
        : {}),
      environmentMarkers: [...new Set(reports.flatMap((report) => report.metadata?.environmentMarkers ?? []))].sort()
    }
  };
}
