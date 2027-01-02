# Nexwork DevSetup

**A focused workspace for development environment setup.**

Nexwork is a VS Code extension for preparing and maintaining the tools a project needs to build, run, test and debug. It scans the workspace without changing files, checks available runtimes and toolchains, and presents setup changes for review before execution. The dashboard has four focused areas: Overview, Environment, Dependencies and Maintenance.

## Current implementation

- Strict TypeScript pnpm monorepo
- VS Code-independent core scanner
- React dashboard bundled with esbuild
- VS Code activity bar webview and commands
- Read-only filesystem scanning with exclusions, depth/file limits, malformed-manifest warnings, symlink skipping, cancellation and Low Resource / Balanced / Deep Discovery profiles
- Lazy VS Code activation, bounded workspace/PATH/probe concurrency, and targeted native SDK evidence checks
- Source and manifest detection for JavaScript/TypeScript, Python, C/C++, Java, Rust, Go, C#, PHP, Ruby, Dart, Kotlin, Swift, Scala, Elixir, Haskell, Lua, Perl, R, SQL, shell, PowerShell, Zig, Nim, OCaml, Clojure, Erlang, F# and Julia
- Deterministic Environment Knowledge Library with 100+ catalogue entries across runtimes, package managers, compilers, build systems, SDKs, libraries, frameworks, databases, services and developer tools
- Bounded, read-only PATH inventory with executable suffix handling, version-suffixed toolchain matching (for example Python 3.x and versioned compiler binaries), PATH precedence/shadowing conflicts, missing/inaccessible directory reporting, best-effort user/system scope hints, and environment-variable-name inventory (values are never persisted)
- Bounded static environment-variable reference discovery across supported source/configuration files; stores only referenced variable names and file locations, never values, using low-resource-aware file/byte limits
- Approval-gated generation of a blank root `.env.example` from static references when no matching safe template exists; never reads or writes a real `.env` file and never copies values
- Host platform and extension-runtime architecture reporting, with selected toolchain versions and exact executable paths
- Bounded extra version probes for shadowed PATH candidates, using only registered read-only commands and normal executable trust checks
- Bounded native-development artifact evidence for OpenSSL, Boost, Eigen, Qt, SDL, CUDA and Windows SDK headers, libraries, package configs and version markers; these are surfaced in the Dashboard as explicitly unverified findings and never substitute for compile/link checks
- Read-only version-manager inventory for mise, asdf, fnm, pyenv/pyenv-win, Volta, rustup, uv, nodenv, rbenv, goenv, jenv, NVM for Windows and n; installed, selected and cached versions are distinguished, only literal mise [tools] pins feed project requirements, and cached `n` downloads never count as installed runtimes; exact stable Rust, Node.js and Python pins can use approved rustup, fnm and uv installs, with mise as a fallback when the dedicated manager is unavailable; installs do not change the selected shell runtime
- Alias, executable, project-marker, dependency, language, framework and environment-variable matching with explicit unknown and ambiguous observations
- Per-platform structured setup guides with typed read-only probe references and existing Nexwork operation references; no arbitrary guide shell commands
- Package manager detection from package manager metadata and lockfiles
- Editor-independent dependency intelligence with normalized production/development declarations
- npm, pnpm, Yarn, Bun, pip/uv/Poetry, CMake, Conan, Go modules, Cargo, Composer, Bundler, Deno, Dart Pub, NuGet including `Directory.Packages.props`, Maven, Gradle build scripts and `libs.versions.toml` aliases/bundles, SwiftPM, vcpkg, Bazel, SBT, Mix and Cabal dependency declaration analysis, with supported lockfile correlation and NuGet restored-package evidence from `obj/project.assets.json` (installed-state verification remains ecosystem-specific)
- PHP runtime requirement extraction from .php-version and Composer platform constraints
- Deno, Dart and Swift toolchain requirements from version files and ecosystem manifests; Go's go.mod directive is treated as a minimum version
- Local Composer installed versions from the declared project's standard `vendor/composer/installed.json`, without executing Composer; absent packages/vendor metadata remain unknown
- Declared, installed, lockfile, workspace, conflict, invalid-range, and mismatch status
- Runtime and framework compatibility checks where installed metadata is available
- Dependency dashboard metrics and analysis warnings
- Pure, deterministic setup planner with dependency-aware DAG ordering and unified Environment Repair Engine v2 (`packages/core/src/repair`)
- Provenance-preserving requirement extraction, deterministic dependency resolution, version-constraint merging/conflict detection, cycle detection, alternative provider matching, and repair-plan metadata integrated directly into `SetupPlan`
- Unified execution pipeline: `environment-provision` operations execute through `ExecutionPolicy`, `ApprovalManager`, `ExecutionCoordinator` (serialized per DAG layer to avoid package-manager lock contention), `OperationRegistry`, and `FileOperationJournal`, with separate command-completion and post-install read-only probe verification statuses (`succeeded` vs `verification_failed`)
- Four task-focused dashboard areas: Overview, Environment, Dependencies and Maintenance
- A single primary setup workflow with read-only preparation, grouped changes, explicit approval and verification
- Setup Center with real plan generation, Environment Requirements & Repair Graph view, action lifecycle state badges, action details, stale warnings, and optional exclusion controls
- Plan stale detection tied to scanner, dependency, and environment-inventory state fingerprints
- Secure editor-independent process runner with structured arguments, allowlisted environment, timeouts and cancellation
- Read-only version probes for supported runtimes, package managers (including Zypper and Alpine apk), compilers, build tools, SDK utilities, databases and developer tools
- Curated Linux installation adapters for APT, DNF, Pacman, Zypper and Alpine apk for selected runtimes/build tools; exact semantic-version pins use provider-specific selectors on curated WinGet, APT, DNF and Zypper mappings, with post-install verification and no fallback to unpinned latest versions; current WinGet exact-pin mappings include Node.js, Python 3.14.x, Temurin JDK, Go, .NET SDK, CMake, LLVM/Clang, Ninja, Deno and Dart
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
- Select **Prepare environment** in the Dashboard, or use the Nexwork status bar to run a read-only scan.
- Review proposed changes in **Maintenance** before approving setup execution.

Workspace scans and setup execution are serialized so a new scan cannot capture a half-applied workspace. The Dashboard analyzes the workspace with read-only checks, then presents one review of project changes and environment setup. Dashboard cancellation requests bypass the serialized request queue, so long-running scans and setup runs can be stopped immediately. After setup, the Dashboard separately shows the automatic workspace refresh and allows that refresh to be cancelled; a cancelled or failed refresh invalidates the old plan. A single **Approve & Run** confirmation creates separate approvals bound to each included action; read-only checks run automatically first, and the workspace is rescanned after successful changes. The first view prioritizes fixes and changes; inventory, repair diagnostics, command output and history are available through Advanced disclosures. Environment inventory records executable names and paths from PATH plus environment-variable names only; it never reads environment-variable values or executes unknown commands.

## Package VSIX

```powershell
pnpm package
```

This creates `nexwork-devsetup.vsix` at the repository root.

The performance profile is set to **Auto** by default; executable trust roots are an advanced machine-level security setting.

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


Global environment provisioning now also includes curated providers for Bun, Deno, PHP 8.4, Ruby, Git, Terraform, kubectl and Protocol Buffers. Each provider is selected from detected package managers, uses fixed package IDs and arguments, requires explicit approval, and must pass registered read-only post-install probes. Services, drivers and native SDK/library completeness remain manual where a CLI probe cannot establish readiness.


Version-manager inventory is read-only except for approval-gated exact-version installs through rustup (Rust), fnm (Node.js), uv (Python), and mise as a fallback for exact Rust/Node.js/Python pins when the matching dedicated manager is unavailable. Mise invocations use `--no-config`, and verification sets `MISE_AUTO_INSTALL=0` to prevent implicit installs; Nexwork never runs `use`, tasks, hooks or shell activation. Backend installers may execute third-party installer logic and are disclosed as high-risk. Nexwork also inspects pyenv-win on Windows, nodenv/rbenv/goenv/jenv on supported Unix platforms, NVM for Windows and n's local cache without installing or switching versions. The uv installer uses `--no-bin` and isolated verification, so it does not create global Python shims or sync project dependencies. Native header/library evidence remains presence-only until approved compile/link checks are implemented.
