# Architecture

Nexwork uses a strict TypeScript monorepo with a VS Code-independent core.

## Packages

- `packages/core` contains the filesystem scanner and shared result types. It does not depend on VS Code APIs.
- `packages/core/src/dependencies` contains normalized dependency analysis. It consumes scan reports and reads manifests, lockfiles, local `node_modules`, and local Python virtual-environment metadata without executing project code.
- `packages/core/src/planner` converts scan and dependency results into a deterministic setup DAG. It performs no filesystem writes, command execution, or package installation.
- `packages/core/src/execution` provides structured process execution, toolchain probes, approval binding, plan coordination, persistent journaling, and recovery snapshots. It remains editor-independent and does not import VS Code APIs.
- `packages/vscode` is the editor adapter. It activates the extension, registers commands and the activity bar view, validates webview messages, and applies a restrictive Content Security Policy.
- `apps/dashboard` is a React user interface. It is bundled into static assets and loaded through the VS Code webview.

## Scan flow

1. The VS Code adapter resolves the first workspace folder.
2. `WorkspaceScanner.scan()` traverses the directory with deterministic ordering.
3. Dependency directories, generated directories, and symlinks are skipped.
4. Source extensions and manifests are classified.
5. Nested source folders are attached to the nearest manifest root.
6. A structured `ScanReport` is posted to the dashboard.

## Dependency flow

1. The VS Code adapter combines workspace scan reports.
2. `DependencyAnalyzer` correlates project manifests and lockfiles.
3. It reads only local installed-package metadata for declared versions.
4. It records declared, installed, missing, mismatch, conflict, invalid-range, unknown, and workspace states.
5. It performs runtime/framework compatibility checks only when local metadata is sufficient.
6. A structured `DependencyAnalysisReport` is posted to the dashboard.

## Planning flow

1. `SetupPlanner` creates a workspace-state fingerprint from scanner and dependency fingerprints.
2. It proposes typed read-only checks, dependency-install operations, file-change operations, manual reviews, workspace bootstrap, and script validation.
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

The scanner never executes project code or writes to the workspace.
