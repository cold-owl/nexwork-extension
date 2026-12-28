# Nexwork DevSetup

**One click from project to production.**

Nexwork is a VS Code development environment control center. It performs a real, read-only workspace scan and presents detected languages, projects, manifests, frameworks, package managers, and warnings in a React dashboard.

## Current implementation

- Strict TypeScript pnpm monorepo
- VS Code-independent core scanner
- React dashboard bundled with esbuild
- VS Code activity bar webview and commands
- Read-only filesystem scanning with exclusions, depth/file limits, malformed-manifest warnings, and symlink skipping
- JavaScript/TypeScript, Python, C, and C++ detection
- Package manager detection from package manager metadata and lockfiles
- Editor-independent dependency intelligence with normalized production/development declarations
- npm, pnpm, Yarn, Bun, pip/uv/Poetry, CMake, and Conan manifest/lockfile correlation
- Declared, installed, lockfile, workspace, conflict, invalid-range, and mismatch status
- Runtime and framework compatibility checks where installed metadata is available
- Dependency dashboard metrics and analysis warnings
- Pure, deterministic setup planner with dependency-aware DAG ordering
- Setup Center with real plan generation, action details, stale warnings, and optional exclusion controls
- Plan stale detection tied to scanner and dependency state fingerprints
- Secure editor-independent process runner with structured arguments, allowlisted environment, timeouts and cancellation
- Read-only Node, npm, pnpm, Yarn, Bun, Python, pip, uv, Poetry, GCC, Clang, CMake, Ninja, Make and Conan probes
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

- `Nexwork: Open Dashboard`
- `Nexwork: Scan Workspace`
- `Nexwork: Cancel Execution`
- `Nexwork: Inspect History`

The command `Nexwork: Scan Workspace` also works from the Command Palette. It is read-only and does not install packages or edit files. Dependency analysis reads manifests, lockfiles, local `node_modules`, and local Python virtual-environment metadata only.

## Package VSIX

```powershell
pnpm package
```

This creates `nexwork-devsetup.vsix` at the repository root.

## Architecture

- `packages/core`: editor-independent scanner and shared types
- `packages/core/src/dependencies`: editor-independent dependency analysis
- `packages/core/src/planner`: editor-independent setup planning and graph validation
- `packages/core/src/execution`: process runner, probes, policy, approvals, coordinator, journal, and recovery
- `packages/vscode`: VS Code activation, commands, webview provider, and CSP
- `apps/dashboard`: React UI

## Troubleshooting

- **PowerShell blocks `pnpm`**: When script execution is disabled (`PSSecurityException`), run `pnpm.cmd` instead of `pnpm` (for example `pnpm.cmd test`, `pnpm.cmd build`).
- **Tools reported unavailable**: Nexwork only resolves executable names inside trusted system roots (`defaultTrustedExecutableRoots()`). User-scoped installs (such as WinGet, `%LOCALAPPDATA%`, `%APPDATA%\npm`, `nvm`, or `pyenv`) are rejected by default rather than automatically trusted.
- **Stale plan warnings**: Any workspace or dependency fingerprint change invalidates the plan and revokes in-memory approvals. Click **Regenerate plan** before running preflight or approving actions.
- **Extension Host tests require VS Code binary access**: `pnpm test:extension` uses `@vscode/test-electron` to launch an isolated VS Code instance. In offline or headless Linux environments without a display server (`xvfb-run`), the test may be blocked.
- **Restart behavior**: Operation history persists in `operations.jsonl` under extension global storage and reloads automatically when the dashboard opens. In-memory approvals are intentionally invalidated across extension-host restarts.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md), [docs/SECURITY.md](docs/SECURITY.md), and [CHANGELOG.md](CHANGELOG.md).

## Release metadata checklist (owner action required before public Marketplace publishing)

- Confirm verified VS Code Marketplace publisher identity and credentials.
- Add the public repository URL and remove `--allow-missing-repository` from the package script.
- Supply a PNG extension icon (128x128 or larger) in `packages/vscode/package.json` (`icon`).
- Remove `"private": true` in `packages/vscode/package.json` if publishing publicly.

## Reliability boundaries

Nexwork does not provide OS-level sandboxing. CMake configuration/build and project scripts can execute repository-controlled code. Python package installation can execute third-party build backends. JavaScript installs require an existing lockfile, use immutable modes, and disable lifecycle scripts.

A process exit code is not treated as project readiness. Setup completion and verification are reported separately. Package installation and CMake partial output recovery are limited; external side effects are not rolled back.
# nexwork-extension
# nexwork-extension
