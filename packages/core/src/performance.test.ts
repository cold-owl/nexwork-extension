import { describe, expect, it } from "vitest";
import { getPerformanceBudget, mapWithConcurrency, resolvePerformanceProfile, throwIfAborted } from "./performance.js";

describe("performance budgets", () => {
  it("provides progressively larger limits for each profile", () => {
    expect(resolvePerformanceProfile("auto", 4 * 1024 ** 3)).toBe("low-resource");
    expect(resolvePerformanceProfile("auto", 16 * 1024 ** 3)).toBe("balanced");
    expect(resolvePerformanceProfile("deep-discovery", 4 * 1024 ** 3)).toBe("deep-discovery");

    const low = getPerformanceBudget("low-resource");
    const balanced = getPerformanceBudget("balanced");
    const deep = getPerformanceBudget("deep-discovery");

    expect(low.maxScanFiles).toBeLessThan(balanced.maxScanFiles);
    expect(balanced.maxScanFiles).toBeLessThan(deep.maxScanFiles);
    expect(low.maxDirectoryEntries).toBeLessThan(balanced.maxDirectoryEntries);
    expect(balanced.maxDirectoryEntries).toBeLessThan(deep.maxDirectoryEntries);
    expect(low.maxScanDirectories).toBeLessThan(balanced.maxScanDirectories);
    expect(balanced.maxScanDirectories).toBeLessThan(deep.maxScanDirectories);
    expect(low.maxNestedProjectProbeEntries).toBeLessThan(balanced.maxNestedProjectProbeEntries);
    expect(balanced.maxNestedProjectProbeEntries).toBeLessThan(deep.maxNestedProjectProbeEntries);
    expect(low.maxNestedProjectProbeDirectories).toBeLessThan(balanced.maxNestedProjectProbeDirectories);
    expect(balanced.maxNestedProjectProbeDirectories).toBeLessThan(deep.maxNestedProjectProbeDirectories);
    expect(low.maxEnvironmentSourceFiles).toBeLessThan(balanced.maxEnvironmentSourceFiles);
    expect(balanced.maxEnvironmentSourceFiles).toBeLessThan(deep.maxEnvironmentSourceFiles);
    expect(low.maxEnvironmentSourceBytes).toBeLessThan(balanced.maxEnvironmentSourceBytes);
    expect(balanced.maxEnvironmentSourceBytes).toBeLessThan(deep.maxEnvironmentSourceBytes);
    expect(low.maxEnvironmentSourceFileBytes).toBeLessThan(balanced.maxEnvironmentSourceFileBytes);
    expect(balanced.maxEnvironmentSourceFileBytes).toBeLessThan(deep.maxEnvironmentSourceFileBytes);
    expect(low.probeConcurrency).toBe(2);
    expect(balanced.probeConcurrency).toBe(4);
    expect(deep.probeConcurrency).toBeGreaterThan(balanced.probeConcurrency);
  });

  it("maps items with a bounded number of concurrent workers and preserves order", async () => {
    let active = 0;
    let maximum = 0;
    const results = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (value) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return value * 2;
    });

    expect(maximum).toBeLessThanOrEqual(2);
    expect(maximum).toBe(2);
    expect(results).toEqual([2, 4, 6, 8, 10, 12]);
  });

  it("rejects immediately when an operation has already been cancelled", async () => {
    const controller = new AbortController();
    controller.abort();

    expect(() => throwIfAborted(controller.signal)).toThrow(
      expect.objectContaining({ name: "AbortError" })
    );
    await expect(mapWithConcurrency([1, 2], 1, async (value) => value, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
  });

  it("does not start more work after cancellation between workers", async () => {
    const controller = new AbortController();
    let started = 0;
    await expect(mapWithConcurrency([1, 2, 3, 4], 1, async (value) => {
      started += 1;
      if (value === 1) controller.abort();
      return value;
    }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(started).toBe(1);
  });

  it("stops scheduling after a mapper fails and waits for in-flight work to settle", async () => {
    let releaseSlowMapper!: () => void;
    let markSlowMapperStarted!: () => void;
    const slowMapperStarted = new Promise<void>((resolve) => {
      markSlowMapperStarted = resolve;
    });
    const slowMapperGate = new Promise<void>((resolve) => {
      releaseSlowMapper = resolve;
    });
    const started: number[] = [];
    let slowMapperFinished = false;
    let rejectionObserved = false;

    const work = mapWithConcurrency([1, 2, 3, 4], 2, async (value) => {
      started.push(value);
      if (value === 1) throw new Error("mapper failed");
      if (value === 2) {
        markSlowMapperStarted();
        await slowMapperGate;
        slowMapperFinished = true;
      }
      return value;
    }).catch((error: unknown) => {
      rejectionObserved = true;
      throw error;
    });

    try {
      await slowMapperStarted;
      await Promise.resolve();
      await Promise.resolve();

      expect(started).toEqual([1, 2]);
      expect(rejectionObserved).toBe(false);

      releaseSlowMapper();
      await expect(work).rejects.toThrow("mapper failed");
      expect(slowMapperFinished).toBe(true);
      expect(started).toEqual([1, 2]);
    } finally {
      releaseSlowMapper();
    }
  });
});
