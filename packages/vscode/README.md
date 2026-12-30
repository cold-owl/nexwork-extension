# Nexwork DevSetup

**One click from project to production.**

Nexwork DevSetup is a VS Code development environment control center that performs a read-only workspace scan, correlates dependencies and lockfiles, builds a deterministic setup plan, and gates file changes, dependency installs, CMake operations, and project scripts behind explicit approval.

- The activity bar centers on the Dashboard, with an optional lazy Files view (one directory read per expanded folder, symlinks skipped, 500 entries per page, a bounded cache of 16 folders/10,000 entries, and no retained listing for larger folders). Open Dashboard always focuses that single sidebar view instead of creating a competing editor tab. Filename search uses the same replaceable source as the Files view and remains on-demand through VS Code's workspace search provider by default; no persistent file index is built.

## How it works

1. **Scan (read-only):** Detects JavaScript/TypeScript, Python, C, and C++ projects, manifests, lockfiles, and frameworks without executing project code.
2. **Analyze:** Correlates declared dependencies against lockfiles and local `node_modules` / `.venv` metadata.
3. **Plan:** Generates a deterministic DAG plan with risk classifications, prerequisites, and stale-state fingerprinting.
4. **Review & apply:** Review included actions, targets, risks and security disclosures, then use one **Approve & Run** confirmation. Nexwork creates exact action-bound approvals internally and runs read-only checks first.
5. **Verify & recover:** Reports command completion, setup completion, verification status and recovery status, then automatically rescans after successful changes.

## Commands

- **Nexwork: Open Dashboard** (the primary Command Palette entry)

Scan from the Dashboard or the Nexwork status bar. Search and refresh are in the Files view toolbar; reveal is available from a file or folder's context menu. Search supports file-name and workspace-relative path fragments and returns at most 300 results. Workspace scanning is blocked while setup is applying, preventing an intermediate report from replacing the reviewed plan. Cancellation messages bypass the dashboard request queue, and the UI only reports completion after the operation confirms it has stopped. Automatic post-setup rescans are shown as scans, not as active setup execution. The Dashboard prioritizes fixes and changes; routine checks, skipped suggestions, inventory, repair graphs, command output and history are progressively disclosed when needed. Files browsing remains lazy, paginated and cache-bounded, with no persistent background index. Performance defaults to Auto; executable trust roots remain an advanced machine-scoped security setting.

## Install and uninstall (VSIX)

```powershell
code --install-extension nexwork-devsetup.vsix
code --uninstall-extension nexwork.nexwork-devsetup
```

## Security & limitations

- Nexwork does **not** provide OS-level sandboxing. CMake configure/build, project scripts, and Python package build backends can execute arbitrary code.
- JavaScript installs require an existing lockfile, use immutable/frozen install modes, and disable lifecycle scripts.
- `pip` installs use `--only-binary=:all:` and reject editable, included (`-r`/`-c`), custom-index, and direct VCS/URL entries.
- Operation history is stored locally with secret redaction in extension global storage (`operations.jsonl`). Recovery snapshots are stored locally under `snapshots/`. Nexwork does not transmit telemetry.
- In-memory approvals expire and invalidate on restart or whenever the workspace state changes.
- Only trusted system executable roots (plus validated project-local `.venv` Python binaries) are accepted by default.
- Machine provisioning uses a fixed package allowlist: Windows user-scope `winget`, macOS `brew`, and Linux `apt-get`, `dnf`, `pacman`, `zypper` or `apk` only when exactly one matching manager is detected. The VS Code host must already be running as root for Linux system installs; Nexwork never invokes `sudo` or UAC. Each action requires explicit approval and registered read-only post-install probes. Exact pins are restricted to mappings with explicit provider-specific syntax; all other pins, unknown managers, and unsupported package mappings remain manual.
- Rollback is not guaranteed for `node_modules`, Python virtual environments, partial CMake outputs, or external/network side effects.

## Support

Report bugs and request help through the [Nexwork issue tracker](https://github.com/cold-owl/nexwork-extension/issues). Include the Nexwork version, VS Code version, operating system, relevant project type, and steps to reproduce. Remove secrets, access tokens, private paths, and proprietary project data from logs before sharing them.
