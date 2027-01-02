# Security model

- Scan mode is read-only and never executes project code.
- The scanner skips symbolic links and configured dependency/generated directories.
- Webview messages are validated before they trigger an action.
- The webview uses a restrictive Content Security Policy and nonce-protected resources.
- The webview cannot access Node.js APIs directly.
- Setup execution requires explicit approval and structured executable arguments. It does not interpolate shell strings.
- Setup planning is pure and side-effect-free. It does not execute commands, modify files, install packages, or change system configuration.
- Process execution uses `spawn` with `shell: false`, structured argument arrays, allowlisted executable names/paths, allowlisted environment variables, explicit working directories, output limits, timeouts, and cancellation. Interpreter guards reject exact, attached and grouped evaluation forms, plus Node/Bun preload/import/loader flags; this is defense in depth, not OS-level sandboxing.
- On POSIX platforms, child processes run in a detached process group so cancellation and timeouts terminate the process group. On Windows, Nexwork invokes `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F` (with `shell: false` and a fallback to `child.kill("SIGKILL")`) to terminate descendant process trees, plus a 2-second stream-drain guard so lingering handles cannot hang completion. This is **not** a Windows Job Object; a narrow race window exists between spawn/exit/PID reuse and tree termination.
- Passing an explicitly empty `pathEnv` (`""`) disables `PATH` lookup rather than falling back to `process.env.PATH`.
- JavaScript lifecycle scripts are disabled for package installation. Python package build backends may execute third-party code.
- `pip` requirements checks reject editable (`-e`/`--editable`), nested include/constraint (`-r`/`--requirement`/`-c`/`--constraint`), custom index/link (`-i`/`--index-url`/`--extra-index-url`/`-f`/`--find-links`/`--trusted-host`/`--no-index`), and direct VCS/URL/file entries (`git+`, `hg+`, `svn+`, `bzr+`, `http(s)://`, `file:`, ` @ `).
- CMake configure/build and project scripts execute repository-controlled code and require host-process approval.
- `shell: false` is NOT an OS-level sandbox. No operation provides OS-level isolation or claims sandboxing.
- Native artifact scanning is read-only and bounded. Header, library, package-config and SDK version-marker matches are evidence only (`verified: false`); traversal limits are reported as `search-incomplete`, never as proof of absence. The Dashboard preserves that unverified state and does not claim a compile/link or ABI compatibility check.
- Environment provisioning accepts only curated `PROVISIONING_CATALOG` mappings via `buildPackageCommand()`, rejects version pins unless an adapter explicitly supports them, rejects unsafe package identifiers, serializes provisioning calls within each DAG layer to protect package-manager locks, refuses automatic elevation (`sudo`/UAC), and requires post-install verification using registered read-only probes.
- Exact runtime installation through mise is limited to stable numeric versions and fixed tool identifiers (`rust`, `node`, `python`). Install, inventory and execution commands all pass `--no-config`; the verification subprocess also sets `MISE_AUTO_INSTALL=0` so it cannot trigger a second implicit installation after the inventory check. Nexwork never calls `mise use`, tasks, hooks, plugin-management commands or shell activation. This prevents project/global mise configuration from being loaded or modified, but it is not an OS sandbox: mise backends may execute installer logic and download third-party runtime binaries. The action is high-risk and requires explicit approval. A successful installer followed by failed verification is reported as a failed operation, not success.
- Approvals are bound to workspace identity, plan fingerprint, action ID, canonically fingerprinted operation arguments, risk, scope, nonce-protected ID, and expiry.
- Operation logs are redacted before persistence (covering bearer tokens, key/value secrets, URL credentials, `--token`/`--password` CLI flags, and common token prefixes such as `ghp_`, `npm_`, `sk-`, `AKIA`). Environment dumps and secret values are not stored.
- The execution coordinator never executes an action absent from a current validated plan.
- Actions skipped during read-only preflight or blocked awaiting approval are not permanently marked completed; only succeeded operations suppress duplicate execution.
- The extension re-scans workspace and dependency state before approval and execution, marks stale plans, revokes stale approvals, and notifies the dashboard.
- Approval records are in-memory and invalidate on extension-host restart; they are not implicitly restored.
- Executable name resolution is restricted to trusted executable roots. Workspace-local executable replacement is rejected; in the VS Code adapter, only validated project-local `.venv/bin/python` (POSIX) or `.venv/Scripts/python.exe` (Windows) paths are permitted inside workspace folders.
- Child processes inherit only the default environment allowlist, not the full VS Code process environment. `HOME` (POSIX) and `USERPROFILE` (Windows) are intentionally retained because user-scoped package managers and runtime managers need the normal user profile for caches and managed installations; unrelated environment variables and secret-bearing values are not inherited by default.
- File writes verify workspace containment before creating parent directories, reject symbolic-link targets, check file identity and expected hashes, and use atomic temp-file + `fsync` + rename updates with post-write byte verification on all platforms.
- Real environment files (`.env` and `.env.*` except `.env.example`, `.env.sample`, `.env.template`) are blocked from automated writes.
- Recovery snapshots reject symlink targets, validate snapshot IDs against path traversal, write atomically, validate original hashes, and reject corrupted or missing snapshots.
- Journal writes are serialized through a queue and rewritten atomically via temp-file + `fsync` + rename to prevent concurrent corruption.

## Operation risk disclosures

| Operation | Repository code | Third-party code | Network | Approval |
|---|---|---|---|---|
| Runtime/toolchain probe | No | No | No | Automatic |
| Exact managed runtime install (rustup/fnm/uv/mise) | No project code; mise backends may execute | Runtime distribution binaries and mise backend installer logic | Required | Explicit, high risk |
| npm/pnpm/Yarn/Bun install | No | Lifecycle scripts disabled | Required | Explicit |
| pip/uv/Poetry install | No | Build backends may execute | Required | Explicit, high risk |
| CMake configure/build | Yes | Dependencies/modules may execute | Possible | Explicit, host-process |
| Project script | Yes | Possible | Possible | Explicit, host-process |
| File change | No | No | No | Explicit |
| Curated environment provision (`environment-provision`) | No | Package installer / maintainer scripts may execute | Required | Explicit (high/critical; `elevatedHostConfirmed` required on Linux) |

## Recovery limitations

- File changes capture and verify original hashes. Recovery restores only when the current hash matches the approved post-write state.
- JavaScript install recovery restores lockfile state but does not claim rollback of `node_modules` or external side effects.
- Python installs do not claim rollback of the virtual environment or external package state.
- CMake configure/build may leave partial build output; automatic removal is not guaranteed.
- External network side effects cannot be rolled back.

## Data storage and privacy

- **Operation journal**: Stored locally under VS Code `globalStorageUri/operations.jsonl`. Redacted before persistence; contains no environment dumps.
- **Recovery snapshots**: Stored locally under VS Code `globalStorageUri/snapshots/`. Contains original project-local file contents and SHA-256 hashes solely to support safe restoration.
- **Approvals**: Stored strictly in memory and cleared on stale-plan detection or extension-host restart.
- **Telemetry**: Nexwork sends no telemetry or analytics. Network access occurs only when the user explicitly approves a dependency install or host-process operation that accesses a registry or remote resource.

## Cross-platform behavior

- Windows executable discovery supports `.EXE`, `.CMD`, and `.BAT`; `.BAT`/PowerShell script execution remains unsupported.
- `.CMD` wrappers are resolved to supported JS scripts or `.EXE` targets without invoking `cmd.exe`.
- Linux/macOS executable discovery uses PATH candidates and rejects candidates outside trusted roots.
- Python virtual environments are accepted only when `.venv/bin/python` or `.venv/Scripts/python.exe` is a regular file; POSIX interpreters must also have executable permissions. Failed creation/verification removes only the newly created environment where possible.
- MSVC detection is limited to `cl /Bv`; compiler installation remains unsupported.
- Symlink/reparse-point targets are rejected where the platform exposes them.
- Process termination uses `SIGKILL` and may leave child processes or partial output on unsupported platforms.
- macOS/Linux package-manager and compiler locations outside trusted roots are reported unavailable rather than trusted automatically.
