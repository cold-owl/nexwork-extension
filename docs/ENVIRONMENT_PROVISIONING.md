# Environment provisioning

Environment provisioning is now integrated into Nexwork's unified repair pipeline:

**Workspace Discovery → Environment Inventory → Requirement Resolution → Dependency Graph → Repair Plan → Approval → Execution → Verification → Updated Inventory**

- Requirement extraction lives in `packages/core/src/repair/requirements.ts`.
- Dependency resolution, constraint merging, conflict/cycle detection, alternative provider matching, and repair graph generation live in `packages/core/src/repair/resolver.ts`.
- Lifecycle state transitions live in `packages/core/src/repair/stateMachine.ts`.
- Unified plan generation lives in `SetupPlanner.generateUnifiedPlan()` (`packages/core/src/planner/setupPlanner.ts`).
- Policy, explicit approval binding, serialized layer execution, journaling, and post-install read-only verification live in `ExecutionPolicy`, `ApprovalManager`, `ExecutionCoordinator`, and `OperationRegistry` (`environment-provision`).
- The curated package allowlist and `buildPackageCommand()` live in `packages/core/src/execution/provisioning.ts` (which also retains `EnvironmentProvisioner` for backwards-compatible programmatic use).

Provisioning is initiated from the Nexwork Dashboard rather than a separate Command Palette command. Open the dashboard, scan the workspace, review the proposed environment changes in Maintenance, and select **Approve & Run**. The dashboard uses the unified `SetupPlan`, expands selected actions to their transitive prerequisite closure, obtains per-action explicit approvals for selected tools and required prerequisites, revalidates workspace state after approval prompts, executes the prerequisite-complete action graph through `ExecutionCoordinator` (recording lifecycle state and verification results in `FileOperationJournal`), and re-scans the workspace afterward. The extension currently contributes only the primary dashboard and scan commands; this documentation does not imply a standalone provisioning command.

## Resolution

- Requirements must reference an existing Environment Knowledge Library catalogue ID.
- Dependencies are resolved topologically; independent actions are grouped into graph layers. Execution currently serializes package-manager calls within each layer to avoid shared package-manager lock contention.
- Unknown entries, unsupported platform mappings, conflicting versions and dependency cycles
  make the graph invalid. Invalid graphs cannot execute.
- Installed entry IDs can be supplied from fresh machine inventory so already-present tools
  are omitted. Every applicable registered probe for an entry must pass before a multi-component
  toolchain is marked satisfied; partial compiler, JDK or Rust detections remain unknown.
- Provisioning mappings are selected only from package managers present in a supplied PATH
  inventory. An explicitly empty inventory is not treated as permission to assume a manager.
- Ranges, tags and partial versions are never translated into installer versions. Exact semantic-version pins are supported only on curated mappings that explicitly declare a provider strategy: WinGet uses `--version` for curated Node.js, Python 3.14.x, Temurin JDK, Go, .NET SDK, CMake, LLVM/Clang, Ninja, Deno, Dart SDK, Bun, PHP 8.4, Terraform and kubectl mappings; APT uses `package=version`; DNF uses `package-version`; and Zypper uses `package=version`. Supported Linux mappings include selected Node.js, Python, Temurin/OpenJDK, Go, CMake, Clang and Ninja packages. The exact build must exist in the machine's configured repositories; otherwise the package manager fails rather than silently selecting the latest version. The post-install registered probes must report the requested executable version for verification to pass. Pacman, apk, Homebrew and other mappings without an explicit pin strategy still reject pins. The Python WinGet package ID is fixed to 3.14 and supports exact 3.14.x pins only; 3.12/3.13 pins and partial versions are refused rather than being routed to the wrong minor family. The VS Code command also checks known
  project declarations such as `.nvmrc`/`.node-version`, `engines.node`, `.python-version`,
  `requires-python`, `rust-toolchain`, asdf `.tool-versions`, `.ruby-version`,
  `.java-version`, `.go-version`, Gemfile Ruby declarations, `go.mod` and .NET
  `global.json`; it refuses to guess a package version when one is present.

## Provisioning adapters

The initial curated adapter set is intentionally small:

| Platform | Adapter | Scope |
|---|---|---|
| Windows | `winget` | User scope by default; curated PHP/Git machine-scope mappings require an already-elevated host |
| macOS | `brew` | Homebrew-managed installation |
| Linux | `apt-get`, `dnf`, `pacman`, `zypper`, or `apk` | The manager must be detected on PATH; the extension host must already be running with administrator/root privileges |

The adapter constructs fixed argument arrays from a bundled package allowlist. It does not
accept shell strings, package IDs, URLs, extra flags or commands from workspace manifests.
The process runner still applies its executable allowlist, trusted-root checks, environment
filtering, timeout and cancellation behavior. No shell is used.

## Approval and verification

Every `environment-provision` action passes through the single authoritative `ExecutionPolicy` and `ApprovalManager`. Approval is bound to workspace identity, plan fingerprint (including the inventory fingerprint), action ID, exact package mapping, risk, scope, and expiry. Machine-level Linux package installation additionally requires `elevatedHostConfirmed: true` (the host process is already running as root). Nexwork never runs `sudo`, requests UAC elevation, prompts for passwords, or escalates privileges itself.

A successful package-manager exit is not treated as proof that the environment is usable.
`OperationRegistry` runs every registered read-only probe listed in `operation.probeIds` after installation; every applicable probe must report `available` before the action is marked verified. Failed or unavailable verification is recorded as `verification_failed` (with `commandCompleted: true`, `verificationStatus: "failed"`), not `succeeded`. Installers may update the operating-system PATH outside the already-running VS Code process; if a tool was installed but its probe reports `unavailable`, reload the VS Code window and scan again before retrying. Nexwork does not claim the package was rolled back when post-install verification fails.

Execution results and verification statuses are persisted in `FileOperationJournal`, and the VS Code command triggers a fresh workspace scan afterward. Provisioning does not silently modify PATH, shell startup files, SDK workloads, drivers, services, or project files.

## Environment configuration templates

The scanner records names and locations of static environment-variable references and key names from explicitly recognised example/sample/template files. It never reads values from real `.env` files. When the scan is complete, references are missing from all recognised templates, and the workspace root has no `.env.example`, the setup plan can propose creating one. The generated file contains only deduplicated variable names with blank values; it does not copy source literals, secrets, or existing `.env` contents. Creating it requires explicit approval, and an existing root `.env.example` is never overwritten. Real `.env` files and other real environment files remain blocked from automated writes.

## Deliberate limitations

This is a controlled first adapter layer, not universal machine provisioning. Read-only native-artifact evidence currently covers OpenSSL, Boost, Eigen, Qt, SDL, CUDA Toolkit and Windows SDK, but it does not compile/link against them or prove ABI compatibility. Automated provisioning does not
yet cover every runtime, SDK, native library, package-manager distribution, service or driver.
Version-manager inventory is read-only by default. Three exact-version installation paths are supported for already-installed managers:
- Exact stable Rust versions through rustup: `rustup toolchain install <exact-version> --profile minimal`, followed by `rustup toolchain list` and exact `rustc --version` verification through `rustup run`.
- Exact stable Node.js versions through fnm: `fnm install <exact-version> --progress=never`, followed by `fnm list` and exact `node --version` verification through `fnm exec --using <exact-version>`.
- Exact stable Rust, Node.js or Python versions through mise: `mise --no-config install <tool>@<exact-version>`, followed by `mise --no-config ls --installed --json` and an exact one-shot runtime check through `mise --no-config exec <tool>@<exact-version> -- <runtime> --version`.

Every path requires explicit high-risk approval, uses fixed argument arrays, serializes with machine provisioning, and revalidates the selected manager executable and installed-version inventory immediately before execution. fnm deliberately omits `--use`; mise uses `--no-config` on install, inventory and verification, never runs `mise use`, tasks, hooks or shell activation, and does not write project/global tool configuration. Mise installs may execute manager-provided backend installer logic and download third-party runtime binaries; `--no-config` is configuration isolation, not OS sandboxing. Manager-managed files remain in the manager's own data directory. Existing dedicated managers (rustup/fnm/uv) take precedence; mise is used only when the dedicated manager for that runtime is not available. Managed versions installed but not active through PATH are reported for manual selection rather than silently switched. Other managers remain inventory-only; their install, activation and switching commands are not supported. Linux mappings currently cover selected runtimes and build tools through
APT, DNF, Pacman, Zypper and Alpine apk. Alpine additionally maps Java, Rust and Go as well as Node.js and Python; this is not complete distribution coverage. Some JDK package availability depends on the Alpine community repository being enabled. Some verified toolchains require multiple curated package IDs
(for example Fedora Rust installs both `rust` and `cargo`); the resolver selects a mapping only when exactly one matching package
manager executable is present in the bounded PATH inventory. Exact version pins are limited to selected curated WinGet, APT, DNF and Zypper mappings listed above; the public
`EnvironmentProvisioner.resolve()` API also requires detected manager names whenever multiple
mappings exist. It does not infer a distribution, choose between multiple detected package
databases, or silently substitute another manager. Nix and all package mappings not explicitly listed in the curated catalogue remain unsupported.
Windows machine-scope packages run only when the extension host is already elevated; Nexwork never launches an implicit UAC or administrator prompt. PHP 8.4 and Git for Windows are curated machine-scope mappings with this requirement. Visual Studio workloads remain manual. Missing catalogue mappings are surfaced as unresolved rather than guessed.


## Expanded curated package coverage

The curated package allowlist now includes Bun (WinGet/Homebrew), Deno (WinGet/Homebrew), Erlang/OTP (APT, DNF, Pacman and Homebrew), Elixir (APT, DNF, Pacman and Homebrew), Rebar3 (Homebrew on macOS/Linux), PHP (WinGet PHP 8.4, APT, DNF, Pacman and Homebrew), Ruby (APT, DNF, Pacman, Zypper, apk and Homebrew), Git (WinGet, APT, DNF, Pacman, Zypper, apk and Homebrew), Terraform (WinGet), kubectl (WinGet and Homebrew), and the Protocol Buffers compiler (APT, DNF, Pacman, apk and Homebrew). Erlang/OTP and Elixir system-package mappings are intentionally unpinned: projects with exact runtime constraints remain unresolved instead of silently installing a different release. Elixir setup also requires a compatible Erlang/OTP prerequisite. Rebar3 is installed from the official Homebrew formula on macOS and Linux only when Homebrew is detected. Nexwork sets `HOMEBREW_NO_INSTALL_UPGRADE=1` so the install does not implicitly upgrade an existing formula. Linuxbrew is trusted by default only at the standard multi-user prefix `/home/linuxbrew/.linuxbrew`; user-local or nonstandard prefixes still require the explicit user-level trusted-executable setting. Its provisioning graph requires Erlang/OTP first. This mapping is unpinned; exact Rebar3 pins remain unresolved. Dart SDK is also available through WinGet (`Google.DartSDK`, exact pins) on Windows and the Homebrew `dart-sdk` formula on macOS. Linux installation remains manual: the official flow requires configuring Google's APT signing key and repository, and nonstandard Linuxbrew executable roots are not trusted automatically. Homebrew mappings without an exact-version strategy still reject pinned requests. Linux package-manager selection remains strict: only an explicitly detected, unique matching manager is selected, and system package changes still require an already-elevated host.

These are executable/toolchain installs, not service orchestration. Nexwork does not start databases, container daemons, Kubernetes clusters, or infrastructure changes. It does not claim native library or SDK readiness from a CLI probe; OpenSSL development files, Boost, Eigen, Qt, SDL, CUDA and Windows SDK remain outside automated provisioning until header/library, workload and ABI verification exists. The Windows PHP package mapping is deliberately restricted to the PHP 8.4 family; other requested minor versions are unresolved rather than silently substituted. Windows PHP and Git mappings select machine scope and therefore require the VS Code host to be started elevated. Alpine's Protocol Buffers compiler mapping targets its `protoc` package rather than the separate generic library package.


## Version-manager inventory (read-only)

Environment scans inspect mise, asdf, fnm, pyenv/pyenv-win, Volta, rustup, uv, nodenv, rbenv, goenv, jenv, NVM for Windows and `n` when their executable is observed on PATH. Nexwork runs only fixed, bundled read-only version/list commands through the ordinary executable trust checks, timeouts, cancellation and bounded concurrency. Rustup's `toolchain list` and `show active-toolchain` checks run only when the separately probed Rustup version is at least 1.28.0; older or unrecognized clients are left unknown because older releases may automatically install a missing active toolchain. Listings distinguish installed versions from selected versions; `n` downloads are reported as `cached`, never installed or active. The inventory keeps Windows command shims as the effective PATH/PATHEXT entry point and does not confuse a shim's underlying host executable with the manager. Manager output is parsed with bounded, allowlisted tool/version tokens; interpreter paths and arbitrary output are not copied into the inventory. Empty or unrecognized listing output remains unknown rather than being reported as an empty installation.

The manager-specific read-only listings are: `mise --no-config ls --installed --json` (avoids loading project/global mise config), `asdf current`, `fnm list`, `pyenv versions` on Linux/macOS, `pyenv versions` through pyenv-win on Windows, `nodenv versions`, `rbenv versions`, `goenv versions`, `jenv versions`, `rustup toolchain list`, `uv python list --only-installed --managed-python --no-config --output-format json`, `nvm list` for NVM for Windows, and `n ls` for the local cache managed by `n`. The asterisk marks a selected version for managers whose output supports it; asdf's `system` fallback is not treated as a managed install. pyenv virtual-environment rows are normalized to their base interpreter version. Cached `n` versions never satisfy installed-runtime requirements.

The scanner recognises `mise.toml` and `.mise.toml`. Requirement extraction reads only literal versions for supported runtimes from the `[tools]` section, including simple strings and inline `{ version = "..." }` values. It ignores `[env]`, `[tasks]` and other sections. The exact-pin mise path is deliberately independent of project files: every manager invocation includes `--no-config`, so project/global mise configuration is not loaded. Verification additionally sets `MISE_AUTO_INSTALL=0`; the one-shot `mise exec` cannot silently install a missing runtime if it disappears between the inventory check and execution. It uses only the runtime identifier and validated exact version extracted from the requirement. It never runs `mise use`, tasks, hooks, shell activation or other project-defined commands. The dedicated rustup/fnm/uv paths remain preferred when their matching manager is available. Exact stable Python pins through uv continue to use `uv python install <version> --no-bin`, inventory only uv-managed interpreters with `--managed-python`, and verify through `uv run --no-project --no-sync --no-python-downloads --no-config --no-env-file --managed-python` without syncing project dependencies, reading project `.env` values, falling back to system Python, or creating a PATH shim. All managed-runtime install flows require explicit approval, use fixed command arguments, are serialized with other machine provisioning, and are rejected when the manager executable or its managed-version inventory changes after the plan was generated. They do not activate or switch the selected runtime. Other manager-driven installs, switching and activation remain outside this integration.

Native-library and SDK artifact discovery is still presence-only. A discovered header, library or package-config file is not a successful compiler/linker check; actual compile/link verification remains planned and must be a separately approved operation, never an automatic scan step.


C/C++ compiler validation now goes beyond `--version`: it compiles and links a fixed, generated one-function smoke program in an OS temporary directory and removes the temporary source/output afterward. No project source, CMake scripts, headers or project build commands are executed by this check. This validates the compiler/linker toolchain only; it does not prove that a separately discovered native library or SDK can be included, linked, or used by a project.


C/C++ toolchain preflight is implemented separately from native-library verification. The generated smoke test proves that an allowlisted compiler can produce a linked executable; it does not include or link OpenSSL, Boost, Eigen, Qt, SDL, CUDA or platform SDKs. Header/library discovery remains presence-only, and library/SDK-specific compile/link and ABI tests remain future work.
