# Changelog

All notable changes to Nexwork DevSetup are documented in this file.

## 0.1.0 (Release Candidate)

### Changed
- Simplified the Files view welcome state and moved search/refresh guidance to the existing toolbar; the Command Palette now exposes only the primary Open Dashboard command.
- File search now matches partial file names, matching folder names and workspace-relative path fragments across Windows and POSIX path separators, while remaining on-demand and capped at 300 results.
- Clarified the Auto/Low Resource/Balanced/Deep Discovery trade-offs and marked executable trust roots as an advanced machine-level security setting; trust and approval behavior are unchanged.
- Workspace scanning is blocked while setup is executing, preventing an intermediate scan from replacing the plan currently being applied.
- Dashboard cancellation bypasses the serialized message queue; scan cancellation resets the Dashboard, and execution cancellation remains pending until the coordinator returns its final result.
- Automatic post-setup rescans have a separate scan state and can be cancelled independently; an unsuccessful refresh marks the previous plan stale.

### Added
- Editor-independent workspace scanner for JavaScript/TypeScript, Python, C, and C++ projects with symlink skipping, depth/file limits, and deterministic state fingerprinting.
- Dependency analyzer correlating manifests, lockfiles, local `node_modules`, and local Python `.venv` metadata without executing project code.
- Deterministic DAG setup planner with conflict/cycle/stale detection and explicit risk disclosures.
- Structured process runner (`shell: false`), allowlisted environment variables, output limits, timeouts, secret redaction, POSIX process-group termination, and Windows process-tree termination via `taskkill.exe /T /F`.
- Policy-bound in-memory approval manager (invalidated on restart or stale plan) and execution coordinator with DAG layering.
- Serialized, atomic, redacted operation journal (`operations.jsonl`) with interrupted-operation recovery.
- Atomic file writes with pre-creation containment checks, symlink rejection, hash verification, and recovery snapshots.
- Unified validation engine for JavaScript/TypeScript, Python, CMake configure/build (including non-metadata build artifact checks), compilers, and explicitly approved project scripts.
- React dashboard webview with accessible landmarks, status badges, per-action approvals, progress indicator, inline high/critical risk disclosures, error dismissal, onboarding guide, and persisted history auto-reload.
- VS Code adapter with activity bar view, welcome view, commands, restrictive CSP, and isolated multi-root Extension Development Host tests.
- Cross-platform CI matrix (Windows, Linux, macOS) in `.github/workflows/ci.yml`.

- Unified Environment Repair Engine v2 with provenance-preserving requirement extraction, version-constraint conflict detection, transitive repair graphs, provider alternatives, package-manager detection, explicit approval binding, journaled installation and post-install verification.
- Curated Windows WinGet, macOS Homebrew, and Linux APT/DNF/Pacman provisioning adapters, including multi-package toolchain mappings and mandatory elevation restrictions.
- Bounded native artifact evidence for selected native libraries and SDKs; the report remains explicitly unverified and does not replace compile/link checks.
- Curated openSUSE Zypper and Alpine apk adapters for selected runtime/build-tool packages, while retaining detected-manager selection and already-elevated-host requirements.
- Exact Node.js semantic-version pins through WinGet `--version`, with post-install verification requiring the detected Node version to match exactly.
- VS Code dashboard section navigation, ecosystem-category coverage summary, and workbench theme-variable integration.

### Known limitations
- No OS-level sandboxing (`shell: false` does not isolate repository scripts, CMake logic, or Python build backends).
- Windows termination uses `taskkill.exe /T /F` rather than a Windows Job Object.
- User-scoped tool installations outside `defaultTrustedExecutableRoots()` are rejected by default.
- Rollback is verified only for snapshot-backed project-local file changes, not `node_modules`, Python virtual environments, or external/network side effects.
- Public Marketplace release still requires the owner to confirm control of the `nexwork` publisher identity and configure Marketplace publishing authentication.
