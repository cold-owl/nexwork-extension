# Performance and resource profiles

Nexwork is designed to remain idle until the user opens its view or invokes a command. Workspace discovery is read-only and cancellable.

## Profiles

The setting `nexwork.performanceProfile` controls bounded work. Its default is `auto`: machines with less than 8 GiB physical RAM use Low Resource, and other machines use Balanced. Deep Discovery remains an explicit opt-in. It does not weaken execution policy, trust checks or approval requirements.

| Budget | Low Resource | Balanced | Deep Discovery |
|---|---:|---:|---:|
| Maximum scanned files per root | 12,000 | 30,000 | 50,000 |
| Maximum directory depth | 16 | 20 | 25 |
| Entries retained per directory | 4,000 | 12,000 | 30,000 |
| Maximum metadata file size | 2 MiB | 5 MiB | 10 MiB |
| PATH directories | 32 | 96 | 256 |
| Entries per PATH directory | 800 | 2,000 | 5,000 |
| Executable observations | 3,000 | 8,000 | 20,000 |
| Selected tool probes | 12 | 32 | 64 |
| Concurrent tool probes | 2 | 4 | 6 |
| Concurrent workspace roots/projects | 1 | 2 | 4 |

The limits are ceilings, not targets. A small project will use less work. Truncation and skipped-probe warnings are surfaced rather than silently reported as complete discovery.

## Cancellation and lifecycle

- Workspace scans can be cancelled from the progress notification or the Nexwork view.
- Cancellation is propagated into traversal, dependency analysis, PATH discovery and tool probes.
- The extension is not activated on every VS Code startup; contributed view/command activation loads it only when needed.
- Hidden dashboard webviews do not retain their complete renderer context. The extension host keeps the last scan state and rehydrates a recreated view.
- Native library/SDK evidence is checked only for relevant project inventory matches, not unconditionally for every workspace.

## Resource boundaries

These profiles do not measure or guarantee a specific RAM/CPU figure. Actual usage depends on project size, filesystem latency, installed package metadata, number of projects, tool startup costs and the VS Code extension host. Use VS Code's Process Explorer and extension-host profiling on representative machines before publishing hardware recommendations.

Deep discovery increases limits but does not index whole NTFS volumes. A future optional system-wide file indexer should remain a separately installed service with its own resource governor and explicit volume selection.
