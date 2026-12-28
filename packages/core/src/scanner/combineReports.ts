import type { ScanReport } from "./types.js";
import { createHash } from "node:crypto";

export function combineScanReports(reports: readonly ScanReport[]): ScanReport {
  if (reports.length === 0) {
    throw new Error("At least one scan report is required.");
  }
  const first = reports[0]!;
  return {
    workspaceRoot: first.workspaceRoot,
    workspaceRoots: reports.flatMap((report) => report.workspaceRoots),
    scannedAt: new Date().toISOString(),
    projects: reports.flatMap((report) => report.projects),
    languages: [...new Set(reports.flatMap((report) => report.languages))].sort(),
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
      documentationDirs: [...new Set(reports.flatMap((report) => report.metadata?.documentationDirs ?? []))].sort()
    }
  };
}
