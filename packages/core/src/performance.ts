import { totalmem } from "node:os";

export type PerformanceProfile = "low-resource" | "balanced" | "deep-discovery";
export type PerformanceProfileSetting = PerformanceProfile | "auto";

export function resolvePerformanceProfile(
  profile: PerformanceProfileSetting = "auto",
  availableMemoryBytes = totalmem()
): PerformanceProfile {
  if (profile !== "auto") return profile;
  return availableMemoryBytes < 8 * 1024 * 1024 * 1024 ? "low-resource" : "balanced";
}

export interface PerformanceBudget {
  maxScanFiles: number;
  maxScanDirectories: number;
  maxScanDepth: number;
  maxDirectoryEntries: number;
  maxNestedProjectProbeEntries: number;
  maxNestedProjectProbeDirectories: number;
  maxMetadataFileBytes: number;
  maxEnvironmentSourceFiles: number;
  maxEnvironmentSourceFileBytes: number;
  maxEnvironmentSourceBytes: number;
  maxPathDirectories: number;
  maxPathFilesPerDirectory: number;
  maxExecutables: number;
  maxEnvironmentProbes: number;
  probeConcurrency: number;
  workspaceConcurrency: number;
  nativeEvidenceMaxRoots: number;
}

const PERFORMANCE_BUDGETS: Readonly<Record<PerformanceProfile, PerformanceBudget>> = {
  "low-resource": {
    maxScanFiles: 12_000, maxScanDirectories: 4_000, maxScanDepth: 16, maxDirectoryEntries: 4_000, maxNestedProjectProbeEntries: 500, maxNestedProjectProbeDirectories: 64, maxMetadataFileBytes: 2 * 1024 * 1024, maxEnvironmentSourceFiles: 64, maxEnvironmentSourceFileBytes: 128 * 1024, maxEnvironmentSourceBytes: 4 * 1024 * 1024,
    maxPathDirectories: 32, maxPathFilesPerDirectory: 800, maxExecutables: 3_000,
    maxEnvironmentProbes: 12, probeConcurrency: 2, workspaceConcurrency: 1,
    nativeEvidenceMaxRoots: 8
  },
  balanced: {
    maxScanFiles: 30_000, maxScanDirectories: 12_000, maxScanDepth: 20, maxDirectoryEntries: 12_000, maxNestedProjectProbeEntries: 1_500, maxNestedProjectProbeDirectories: 256, maxMetadataFileBytes: 5 * 1024 * 1024, maxEnvironmentSourceFiles: 192, maxEnvironmentSourceFileBytes: 256 * 1024, maxEnvironmentSourceBytes: 16 * 1024 * 1024,
    maxPathDirectories: 96, maxPathFilesPerDirectory: 2_000, maxExecutables: 8_000,
    maxEnvironmentProbes: 32, probeConcurrency: 4, workspaceConcurrency: 2,
    nativeEvidenceMaxRoots: 16
  },
  "deep-discovery": {
    maxScanFiles: 50_000, maxScanDirectories: 24_000, maxScanDepth: 25, maxDirectoryEntries: 30_000, maxNestedProjectProbeEntries: 3_000, maxNestedProjectProbeDirectories: 512, maxMetadataFileBytes: 10 * 1024 * 1024, maxEnvironmentSourceFiles: 384, maxEnvironmentSourceFileBytes: 512 * 1024, maxEnvironmentSourceBytes: 48 * 1024 * 1024,
    maxPathDirectories: 256, maxPathFilesPerDirectory: 5_000, maxExecutables: 20_000,
    maxEnvironmentProbes: 64, probeConcurrency: 6, workspaceConcurrency: 4,
    nativeEvidenceMaxRoots: 32
  }
};

export function getPerformanceBudget(profile: PerformanceProfile = "balanced"): PerformanceBudget {
  return { ...PERFORMANCE_BUDGETS[profile] };
}

export function throwIfAborted(signal?: AbortSignal, message = "Operation cancelled."): void {
  if (!signal?.aborted) return;
  const error = new Error(message);
  error.name = "AbortError";
  throw error;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;
  let failure: unknown;
  const workerCount = Math.min(items.length, Math.max(1, Math.floor(concurrency) || 1));

  const recordFailure = (error: unknown): void => {
    if (failed) return;
    failed = true;
    failure = error;
  };

  const worker = async (): Promise<void> => {
    while (!failed) {
      try {
        throwIfAborted(signal);
      } catch (error) {
        recordFailure(error);
        return;
      }

      const index = nextIndex++;
      if (index >= items.length) return;

      try {
        results[index] = await mapper(items[index]!, index);
      } catch (error) {
        // Stop scheduling new items immediately, but let other in-flight
        // mappers settle before returning so callers never inherit orphan work.
        recordFailure(error);
        return;
      }
    }
  };

  // Workers capture their own failures so Promise.all does not reject early
  // while sibling workers are still using resources.
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (failed) throw failure;
  throwIfAborted(signal);
  return results;
}
