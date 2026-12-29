import type { Dirent } from "node:fs";
import { opendir } from "node:fs/promises";
import { throwIfAborted } from "./performance.js";

/**
 * Enumerate a directory with bounded memory. The result is the lexicographically
 * first entries, keeping consumers deterministic even when a folder is huge.
 */
export async function readDirectoryEntriesBounded(
  directory: string,
  maxEntries: number,
  signal?: AbortSignal
): Promise<{ entries: Dirent[]; truncated: boolean }> {
  const limit = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : 1;
  const handle = await opendir(directory);
  const heap: Dirent[] = [];
  let truncated = false;
  try {
    while (true) {
      throwIfAborted(signal, "Directory enumeration cancelled.");
      const entry = await handle.read();
      if (!entry) break;
      if (heap.length < limit) {
        pushMaxHeap(heap, entry);
        continue;
      }
      truncated = true;
      if (entry.name.localeCompare(heap[0]!.name) < 0) {
        heap[0] = entry;
        siftMaxHeap(heap, 0);
      }
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  return {
    entries: heap.sort((left, right) => left.name.localeCompare(right.name)),
    truncated
  };
}

function pushMaxHeap(heap: Dirent[], entry: Dirent): void {
  let index = heap.length;
  heap.push(entry);
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (heap[parent]!.name.localeCompare(heap[index]!.name) >= 0) break;
    [heap[parent], heap[index]] = [heap[index]!, heap[parent]!];
    index = parent;
  }
}

function siftMaxHeap(heap: Dirent[], start: number): void {
  let index = start;
  while (true) {
    const left = index * 2 + 1;
    const right = left + 1;
    let largest = index;
    if (left < heap.length && heap[left]!.name.localeCompare(heap[largest]!.name) > 0) largest = left;
    if (right < heap.length && heap[right]!.name.localeCompare(heap[largest]!.name) > 0) largest = right;
    if (largest === index) return;
    [heap[index], heap[largest]] = [heap[largest]!, heap[index]!];
    index = largest;
  }
}
