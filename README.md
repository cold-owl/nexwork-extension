# Nexwork DevSetup

**One click from project to production.**

Nexwork is a VS Code development environment control center. It performs a real, read-only workspace scan and presents detected languages, projects, manifests, frameworks, package managers, and warnings in a React dashboard.

## Current implementation

- Strict TypeScript pnpm monorepo
- VS Code-independent core scanner
- React dashboard bundled with esbuild
- VS Code activity bar webview and commands
- Read-only filesystem scanning with exclusions, depth/file limits, malformed-manifest warnings, symlink skipping, cancellation and Low Resource / Balanced / Deep Discovery profiles
- Lazy VS Code activation, bounded workspace/PATH/probe concurrency, and targeted native SDK evidence checks
- Source and manifest detection for JavaScript/TypeScript, Python, C/C++, Java, Rust, Go, C#, PHP, Ruby, Dart, Kotlin, Swift, Scala, Elixir, Haskell, Lua, Perl, R, SQL, shell and PowerShell
- Deterministic Environment Knowledge Library with 100+ catalogue entries across runtimes, package managers, compilers, build systems, SDKs, libraries, frameworks, databases, services and developer tools
- Bounded, read-only PATH executable inventory and environment-variable-name inventory (values are never persisted)
- Bounded native-development artifact evidence for OpenSSL, Boost, Eigen, Qt, SDL, CUDA and Windows SDK headers, libraries and package metadata; evidence is explicitly unverified and never substitutes for compile/link checks
- Alias, executable, project-marker, dependency, language, framework and environment-variable matching with explicit unknown and ambiguous observations
- Per-platform structured setup guides with typed read-only probe references and existing Nexwork operation references; no arbitrary guide shell commands
- Package manager detection from package manager metadata and lockfiles
- Editor-independent dependency intelligence with normalized production/development declarations
- npm, pnpm, Yarn, Bun, pip/uv/Poetry, CMake, Conan, Go modules, Cargo, Composer, Bundler, Deno, Dart Pub, NuGet including `Directory.Packages.props`, Maven, Gradle build scripts and `libs.versions.toml` aliases/bundles, SwiftPM, vcpkg, Bazel, SBT, Mix and Cabal dependency declaration analysis, with supported lockfile correlation (installed-state verification remains ecosystem-specific)
- PHP runtime requirement extraction from .php-version and Composer platform constraints
- Deno, Dart and Swift toolchain requirements from version files and ecosystem manifests; Go's go.mod directive is treated as a minimum version
- Local Composer installed versions from the declared project's standard `vendor/composer/installed.json`, without executing Composer; absent packages/vendor metadata remain unknown
- Declared, installed, lockfile, workspace, conflict, invalid-range, and mismatch status
- Runtime and framework compatibility checks where installed metadata is available
- Dependency dashboard metrics and analysis warnings
- Pure, deterministic setup planner with dependency-aware DAG ordering and unified Environment Repair Engine v2 (`packages/core/src/repair`)
- Provenance-preserving requirement extraction, deterministic dependency resolution, version-constraint merging/conflict detection, cycle detection, alternative provider matching, and repair-plan metadata integrated directly into `SetupPlan`
- Unified execution pipeline: `environment-provision` operations execute through `ExecutionPolicy`, `ApprovalManager`, `ExecutionCoordinator` (serialized per DAG layer to avoid package-manager lock contention), `OperationRegistry`, and `FileOperationJournal`, with separate command-completion and post-install read-only probe verification statuses (`succeeded` vs `verification_failed`)
- A single Dashboard for detected projects, dependencies and setup, plus an optional lazy Files view for direct folder/file browsing
- Dashboard section navigation and project/dependency filtering without building a second file index
- Setup Center with real plan generation, Environment Requirements & Repair Graph view, action lifecycle state badges, action details, stale warnings, and optional exclusion controls
- Plan stale detection tied to scanner, dependency, and environment-inventory state fingerprints
- Secure editor-independent process runner with structured arguments, allowlisted environment, timeouts and cancellation
- Lazy Files tree reads one expanded directory at a time, skips symlinks, pages through large folders 500 entries at a time, caches at most 16 directories and 10,000 entry records and opens files in the native editor
- On-demand file-name and workspace-relative path-fragment search uses VS Code's workspace search provider and caps results at 300; neither browsing nor search builds a persistent index
- Read-only version probes for supported runtimes, package managers (including Zypper and Alpine apk), compilers, build tools, SDK utilities, databases and developer tools
- Curated Linux installation adapters for APT, DNF, Pacman, Zypper and Alpine apk for selected runtimes/build tools; exact semantic-version pins use provider-specific selectors on curated WinGet, APT, DNF and Zypper mappings, with post-install verification and no fallback to unpinned latest versions; current WinGet exact-pin mappings include Node.js, Python 3.14.x, Temurin JDK, Go, .NET SDK, CMake, LLVM/Clang, Ninja and Deno
- Policy-bound approvals, execution coordinator, persistent redacted operation journal, and recovery snapshots
- Setup Center execution status, preflight, approval, cancellation, and history controls
- Fixture-based scanner tests
- Unified validation engine with explicit passed/failed/skipped/blocked/unknown/not-applicable statuses
- Approval-gated JavaScript, Python, CMake and project-local file operations
- Extension Development Host test harness

## Requirements

- Node.js 22 or newer
- pnpm 10
- VS Code 1.95 or newer

## Install and build

```powershell
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm package
pnpm test:extension
```

## Launch and debug

1. Open this repository in VS Code.
2. Run `pnpm build`.
3. Press `F5` or choose **Run and Debug > Nexwork Extension**.
4. In the Extension Development Host, open a folder containing a project.
5. Run **Nexwork: Open Dashboard** from the Command Palette.
6. Click **Scan workspace**.

The debug configuration uses `.vscode/launch.json` and the extension entry point at `packages/vscode/dist/extension.js`.

## Commands

- `Nexwork: Open Dashboard` (the primary Nexwork Command Palette entry)
- Scan from the Dashboard's **Scan workspace** action or the Nexwork status bar.
- Search and refresh from the Files view toolbar; reveal a file or folder through its context menu. Search supports file names and workspace-relative path fragments, with results capped at 300.

Workspace scans and setup execution are serialized so a new scan cannot capture a half-applied workspace. The Dashboard analyzes the workspace with read-only checks, then presents one review of project changes and environment setup. Dashboard cancellation requests bypass the serialized request queue, so long-running scans and setup runs can be stopped immediately. After setup, the Dashboard separately shows the automatic workspace refresh and allows that refresh to be cancelled; a cancelled or failed refresh invalidates the old plan. A single **Approve & Run** confirmation creates separate approvals bound to each included action; read-only checks run automatically first, and the workspace is rescanned after successful changes. The first view prioritizes fixes and changes; inventory, repair diagnostics, command output and history are available through Advanced disclosures. Environment inventory records executable names and paths from PATH plus environment-variable names only; it never reads environment-variable values or executes unknown commands.

## Package VSIX

```powershell
pnpm package
```

This creates `nexwork-devsetup.vsix` at the repository root.

The optional Files view remains on-demand: folders are read only when expanded, large directories are paged, and no persistent or background index is created. The performance profile is set to **Auto** by default; executable trust roots are an advanced machine-level security setting.

## Architecture

- `packages/core`: editor-independent scanner and shared types
- `packages/core/src/environment-library`: typed environment catalogue, deterministic matching, bounded machine inventory and platform guide resolution
- `packages/core/src/repair`: provenance-preserving requirement extraction, deterministic dependency graph resolver, version-constraint merging, conflict/cycle detection, and repair action lifecycle state machine
- `packages/core/src/dependencies`: editor-independent dependency analysis
- `packages/core/src/planner`: editor-independent setup planning, unified repair-plan generation, and graph validation
- `packages/core/src/execution`: process runner, probes, curated provisioning catalog (`provisioning.ts`), operation registry, policy, approvals, coordinator, journal, and recovery
- `packages/vscode`: VS Code activation, commands, webview provider, and CSP
- `apps/dashboard`: React UI

## Troubleshooting

- **PowerShell blocks `pnpm`**: When script execution is disabled (`PSSecurityException`), run `pnpm.cmd` instead of `pnpm` (for example `pnpm.cmd test`, `pnpm.cmd build`).
- **Tools reported unavailable**: Nexwork only resolves executable names inside trusted system roots (`defaultTrustedExecutableRoots()`). User-scoped installs (such as WinGet, `%LOCALAPPDATA%`, `%APPDATA%\npm`, `nvm`, or `pyenv`) are rejected by default rather than automatically trusted.
- **Stale plan warnings**: Any workspace or dependency fingerprint change invalidates the plan and revokes in-memory approvals. Click **Regenerate plan** before running preflight or approving actions.
- **Extension Host tests require VS Code binary access**: `pnpm test:extension` uses `@vscode/test-electron` to launch an isolated VS Code instance. In offline or headless Linux environments without a display server (`xvfb-run`), the test may be blocked.
- **Restart behavior**: Operation history persists in `operations.jsonl` under extension global storage and reloads automatically when the dashboard opens. In-memory approvals are intentionally invalidated across extension-host restarts.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md), [docs/ENVIRONMENT_LIBRARY.md](docs/ENVIRONMENT_LIBRARY.md), [docs/SECURITY.md](docs/SECURITY.md), and [CHANGELOG.md](CHANGELOG.md).

## Release checklist (owner action required before public Marketplace publishing)

- Confirm that the VS Code Marketplace publisher ID `nexwork` exists and is controlled by the release owner. Publisher IDs are permanent and cannot be changed after creation.
- Configure the Marketplace publishing identity. Prefer GitHub Actions Trusted Publishing (OIDC) rather than storing a long-lived publishing token; this requires a Trusted Publishing policy in the Marketplace publisher settings and a compatible `@vscode/vsce` version.
- Review the generated VSIX and decide when the extension is ready to leave preview status; remove `"preview": true` only for the intended stable release.

## Reliability boundaries

Nexwork does not provide OS-level sandboxing. CMake configuration/build and project scripts can execute repository-controlled code. Python package installation can execute third-party build backends. JavaScript installs require an existing lockfile, use immutable modes, and disable lifecycle scripts.

A process exit code is not treated as project readiness. Setup completion and verification are reported separately. Package installation and CMake partial output recovery are limited; external side effects are not rolled back. The Environment Knowledge Library is deterministic and bundled; its platform guides are structured reference data, not executable shell scripts. Environment provisioning is limited to a curated per-platform package allowlist (Windows user-scope `winget`, macOS `brew`, and Linux `apt-get`, `dnf`, `pacman`, `zypper` or `apk` when detected and already elevated). Exact semantic-version pins use explicit curated WinGet, APT, DNF and Zypper strategies; package versions must exist in the configured repositories. The Windows Python mapping is fixed to the Python 3.14 package ID and accepts exact 3.14.x pins only; 3.12/3.13 pins and partial versions are refused rather than being routed to the wrong minor family. Ranges and pins for unsupported providers remain manual.
