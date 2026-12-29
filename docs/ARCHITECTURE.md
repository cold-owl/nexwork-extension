# Architecture

Nexwork uses a strict TypeScript monorepo with a VS Code-independent core.

## Packages

- `packages/core` contains the filesystem scanner and shared result types. It does not depend on VS Code APIs.
- `packages/core/src/environment-library` contains the static, typed Environment Knowledge Library, cross-platform guide metadata, inventory matching and bounded PATH/environment-variable discovery.
- `packages/core/src/repair` contains the Environment Repair Engine v2: provenance-preserving requirement extraction, deterministic dependency-graph resolution, version-constraint merging/conflict detection, cycle detection, alternative provider matching, and the action lifecycle state machine.
- `packages/core/src/dependencies` contains normalized dependency analysis. It consumes scan reports and reads manifests, lockfiles, local `node_modules`, and local Python virtual-environment metadata without executing project code.
- `packages/core/src/planner` converts scan, dependency, environment inventory, and requirement results into a single unified setup DAG (`SetupPlan` with optional `RepairPlanMetadata`). It performs no filesystem writes, command execution, or package installation.
- `packages/core/src/execution` provides structured process execution, toolchain probes, curated provisioning command builders, operation registry, approval binding, plan coordination, persistent journaling, and recovery snapshots. It remains editor-independent and does not import VS Code APIs.
- `packages/vscode` is the editor adapter. It activates lazily through contributed views/commands, registers the detected-project tree, a separate lazy filesystem tree and on-demand file search, validates webview messages, and applies a restrictive Content Security Policy.
- Optional Windows NTFS-backed file discovery is deliberately separate from the VS Code host; see [the indexing-service proposal](./NTFS_INDEXING.md).
- `apps/dashboard` is a React user interface. It is bundled into static assets and loaded through the VS Code webview.

## Native file browsing

The separate `nexwork.files` view is deliberately not a second workspace scanner or persistent index. It enumerates workspace roots, then calls a replaceable `FileTreeSource` only when a user expands a directory; the default source delegates to `workspace.fs.readDirectory()` and `workspace.findFiles()` for filename queries. It sorts directories before files, skips symbolic links, displays large folders in pages of 500 entries, and opens leaf files through VS Code's native editor command. It retains at most 16 expanded-directory listings and 10,000 entry records in a small LRU cache, does not retain larger directory listings, and clears the cache when refreshed. Filename search remains a separate on-demand call to VS Code's workspace search provider with a 300-result cap. This keeps idle cost close to zero and gives an optional NTFS/Everything-compatible backend a narrow adapter boundary without coupling it to project detection.

## Scan flow

1. The VS Code adapter resolves all workspace folders and selects the configured performance profile.
2. Profile budgets bound total files and directories, depth, per-directory entries, generated-folder nested-project entry and directory-open budgets, metadata sizes, PATH discovery, probe count, and workspace/probe concurrency.
3. Workspace scanning is cancellable and does not activate until the user opens Nexwork or invokes a Nexwork command.
4. `WorkspaceScanner.scan()` traverses directories with deterministic ordering, bounded total directory/file counts, per-directory entries, and a scan-wide budget for nested-project checks inside generated folders; hitting any cap marks the report as truncated.
5. Dependency directories, generated directories, and symlinks are skipped.
6. Source extensions and manifests are classified.
7. Nested source folders are attached to the nearest manifest root.
8. A structured `ScanReport` is combined with dependency analysis. Multi-root scanning and dependency analysis use profile-bounded concurrency; cancellation is propagated through directory enumeration, filesystem discovery, metadata inspection and requirement extraction.
8. A bounded PATH inventory records executable names and paths without running binaries; environment-variable names are collected without reading values.
9. The Environment Library matches project manifests, languages, dependencies, package managers and machine observations. Unknown and ambiguous names are retained.
10. The extension runs only registered read-only probes for matched catalogue entries.
11. A bounded native-artifact scanner records exact header, library and package-config evidence from known roots; the results remain explicitly unverified and workspace warnings are emitted only for relevant library/SDK requirements.

## Environment library flow

1. The library validates catalogue IDs, detection lists, platform guides and registered probe identifiers at construction time.
2. Inventory combines project manifests, languages, frameworks, dependencies, package managers, PATH executable names and environment-variable names.
3. Matching is deterministic and category-aware. Multiple candidates in the same category remain explicitly ambiguous; unmatched evidence is preserved.
4. Guide resolution selects Windows, Linux or macOS reference data. Probe steps must resolve to a registered read-only `ToolchainProbe`; other steps are manual or references to existing typed Nexwork operations.
5. Catalogue entries do not contain arbitrary shell commands or dynamic installer scripts. A catalogue match does not authorize execution or imply that an item can be installed.
6. Native header/library/package-config evidence is separate from executable probes. It can establish that files were found, but not that the compiler can include/link them or that ABI, architecture, workload and SDK compatibility are correct.

## Dependency flow

1. The VS Code adapter combines workspace scan reports.
2. `DependencyAnalyzer` correlates JavaScript/TypeScript, Python, CMake/Conan, Go modules, Cargo, Composer, Bundler, Deno, Dart Pub, NuGet (including central `Directory.Packages.props`), Maven, Gradle (including `libs.versions.toml` aliases/bundles and lockfiles), Swift Package Manager, vcpkg, Bazel, Scala SBT, Elixir Mix and Haskell Cabal/Stack manifests and the lock formats that are supported.
3. Local installed-state metadata is read for Node packages, Python virtual environments and Composer's declared packages under `vendor/composer/installed.json`; other ecosystems remain unknown until explicit local evidence support is added.
4. Parser depth varies by ecosystem. Declarations and lockfile-resolved versions are distinct from installed-state evidence; unavailable installed metadata remains unknown.
4. Analysis concurrency is bounded by the active performance profile and can be cancelled.
5. It reads local installed-package metadata only for ecosystems with explicit inspection support.
4. It records declared, installed, missing, mismatch, conflict, invalid-range, unknown, and workspace states.
5. It performs runtime/framework compatibility checks only when local metadata is sufficient.
6. A structured `DependencyAnalysisReport` is posted to the dashboard.

## Unified repair pipeline (v2)

`Workspace Discovery → Environment Inventory → Requirement Resolution → Dependency Graph → Repair Plan → Approval → Execution → Verification → Updated Inventory`

1. `extractEnvironmentRequirements()` reads bounded, workspace-contained manifests and version files (`.nvmrc`, `.node-version`, `package.json#engines.node`, `.python-version`, `pyproject.toml#requires-python`, `rust-toolchain*`, asdf `.tool-versions`, `.ruby-version`, `.java-version`, `.go-version`, `.deno-version`, `.dart-version`, `.swift-version`, Gemfile Ruby declarations, `pubspec.yaml#environment.sdk`, `Package.swift#swift-tools-version`, `Cargo.toml`, `go.mod`, `global.json`, `.csproj`, `pom.xml`, `build.gradle*`, `CMakeLists.txt`, `CMakePresets.json`, `Makefile`, `conan`, `vcpkg`) and attaches provenance and `evidenceCaveat` metadata without executing project code. PEP 440 Python specifier lists and Ruby `~>` constraints are normalized before range resolution; Go's `go` directive is treated as a minimum toolchain version.
2. `resolveRepairDependencies()` deduplicates equivalent requirements by stable catalogue `entryId`, merges or rejects conflicting version constraints (`semver`), detects dependency cycles and missing prerequisites, resolves alternative providers (e.g., `compiler.gcc` / `compiler.clang` / `compiler.msvc`), preserves `blocked-by-policy` states honestly, forces `manual` status whenever an `evidenceCaveat` prevents treating a single executable probe as a complete SDK/library, and maps confirmed missing entries to curated `PROVISIONING_CATALOG` providers.
3. `SetupPlanner.generateUnifiedPlan()` embeds `RepairPlanMetadata` (requirements, DAG, conflicts, manual/unsupported lists, action states, inventory fingerprint) into `SetupPlan` and generates typed `provision-environment` actions alongside regular setup/validation actions.
4. `ExecutionPolicy`, `ApprovalManager`, `ExecutionCoordinator`, `OperationRegistry`, and `FileOperationJournal` execute both regular setup actions and `environment-provision` actions through one authoritative pathway. Provisioning actions are serialized within each DAG layer to avoid shared package-manager lock contention.
5. `environment-provision` verifies completion using registered read-only `TOOLCHAIN_DEFINITIONS` probes. Installer exit code `0` with a failing probe is recorded as `verification_failed` (not `succeeded`).
6. The Dashboard's single **Approve & Run** action creates separate approvals bound to each included action through `ApprovalManager` and submits the unified plan to `ExecutionCoordinator`. Read-only checks run first, provisioning steps are serialized, and the workspace is rescanned after successful changes.

## Planning flow

1. `SetupPlanner` creates a workspace-state fingerprint from scanner, dependency, and (when present) environment-inventory fingerprints.
2. It proposes typed read-only checks, dependency-install operations, `environment-provision` operations, file-change operations, manual reviews, workspace bootstrap, and script validation.
3. It validates duplicate IDs, cycles, impossible prerequisites, and contradictory actions.
4. It produces deterministic execution layers and blocked-action explanations.
5. The VS Code adapter posts the plan to the dashboard.
6. Optional recommendations can be excluded or included without executing them.

## Execution flow

1. The dashboard sends only plan/action identifiers to the extension host.
2. The extension host retrieves the current plan and validates freshness.
3. The execution policy classifies the operation.
4. The execution policy classifies operation capabilities, including repository code, third-party code, network access, and host-process execution.
5. Read-only checks run through the structured process runner; file changes, dependency installs, CMake, and project scripts require explicit approval.
6. Approval is bound to workspace, plan fingerprint, action, exact operation arguments, risk, and timestamp.
7. The coordinator executes independent read-only checks in DAG layers, records outcomes, handles cancellation, and blocks dependent actions after failures.
8. The operation journal persists redacted, versioned records across extension restarts.
9. File recovery snapshots are captured before reversible file changes.
10. The unified validation engine reports passed, failed, skipped, blocked, unknown, and not-applicable checks.
11. The coordinator records command completion, setup completion, verification, recovery, and output separately.

## Validation flow

The validation engine is editor-independent and uses the same structured process runner as execution. It supports cancellation (`AbortSignal`) and performs real checks for:

- JavaScript runtime compatibility, package-manager consistency, lockfile presence and conflict detection, dependency state, and (only when explicitly approved via `allowHostProcessExecution`) configured `typecheck`, `build`, `test`, and `lint` scripts.
- Python interpreter and virtual-environment integrity (without duplicating missing-`.venv` checks), pip consistency inside `.venv` (blocked instead of falling back to global Python when `.venv` is absent), optional explicit host-process import checks, and explicit Python command validation.
- CMake project/configuration/cache checks, actual build exit status, and non-metadata build artifact inspection (`passed` when artifacts are detected, `unknown` when no recognizable artifact is found after a clean exit).
- Explicit project script validation (verifying `package.json` declares the script before executing it).
- Compiler detection across `gcc`, `g++`, `clang`, and `cl`, passing when at least one compiler is detected and reporting missing alternatives as `not-applicable`.

Validation never invents a result. Missing tools, unavailable evidence, and skipped checks remain explicit.

## Production boundaries

- `shell: false` is not a sandbox. CMake configuration/build and project scripts can execute repository-controlled code.
- Dependency installation may execute third-party package build backends, especially for Python.
- JavaScript installs require an existing lockfile and use immutable install modes with lifecycle scripts disabled.
- The extension does not provide OS-level isolation.
- The dashboard cannot supply unrestricted executable paths or arbitrary shell commands.

The scanner and environment inventory never execute project code or write to the workspace. PATH discovery is bounded by directory, file and observation limits. Environment-variable values are deliberately excluded. The library is deterministic and does not require an AI provider.

Native artifact evidence currently covers OpenSSL, Boost, Eigen, Qt, SDL, CUDA Toolkit and Windows SDK with bounded exact-file checks; it never runs a compiler or claims a successful link.

Environment provisioning is limited to the curated `PROVISIONING_CATALOG` allowlist (Windows user-scope `winget`, macOS `brew`, and Linux `apt-get`, `dnf`, `pacman`, `zypper` or `apk` when the manager is detected and the host is already elevated). Exact pins are supported only by mappings with an explicit provider strategy: WinGet, APT, DNF and Zypper use their own fixed version argument formats. Current WinGet pin mappings cover Node.js, Python 3.14.x, Temurin JDK, Go, .NET SDK, CMake, LLVM/Clang, Ninja and Deno; selected Linux pins cover Node.js, Python, Temurin/OpenJDK, Go, CMake, Clang and Ninja. A package missing from the configured repository fails rather than falling back to an unpinned latest release. Arbitrary shell commands, PATH editing, automatic elevation (`sudo`/UAC), driver/SDK replacement, unsupported version-pinned installs and service provisioning remain outside the supported executor. Catalogue-only and partial entries provide discovery and guidance, not a promise of automatic repair.
