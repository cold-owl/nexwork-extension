# Environment Knowledge Library

Nexwork's Environment Knowledge Library is deterministic, bundled reference data. It is not an AI prompt collection, executable plugin system, or package installer.

## Responsibilities

The library knows how tools and requirements are named, what evidence can identify them, which read-only version probes are available, and where to find the platform-specific setup guidance.

It reads only explicitly named sample files such as `.env.example`, `.env.dist`, `.env.defaults`, `env.example`, and `example.env`. Real `.env`, `.env.local`, and other runtime configuration files are never opened.

It deliberately separates five concerns:

1. **Observation:** the workspace scanner, dependency analyser and bounded PATH inventory discover names and evidence.
2. **Matching:** aliases, executable names, project markers, dependency names, language/framework names and environment-variable names map to catalogue IDs.
3. **Diagnosis evidence:** registered read-only probes report whether a known executable can be resolved and which version it reports.
4. **Guide resolution:** the matching entry provides Windows, Linux and macOS guidance.
5. **Execution:** only existing typed Nexwork operations can execute. A catalogue entry never grants permission and never carries an arbitrary shell command.
6. **Native artifact evidence:** bounded read-only checks can record known headers, library files and package-config metadata for selected native SDKs/libraries, currently including OpenSSL, Boost, Eigen, Qt, SDL, zlib, libcurl, Protocol Buffers, SQLite, CUDA and the Windows SDK. Evidence is labelled unverified; compile/link and ABI compatibility require separate project-specific validation.

## Catalogue entry shape

Entries are defined in `packages/core/src/environment-library/catalog.ts` and validated when an `EnvironmentLibrary` is constructed.

Each entry has:

- A stable namespaced `id` and display `name`.
- A `category` such as language, runtime, package manager, compiler, build system, SDK, library, framework, database, service, developer tool or infrastructure.
- `aliases`, `executables`, `projectFiles`, `dependencyNames`, `languageNames`, `frameworkNames` and `environmentVariables` detection lists.
- Optional `probeIds` which must refer to an existing `TOOLCHAIN_DEFINITIONS` entry.
- A lifecycle marker: `supported`, `partial` or `catalog-only`.
- Optional evidence caveats where a simple version probe cannot establish that all required components exist.
- Generated per-platform guides containing only registered probe references, existing typed-operation references and manual instructions.

Add a catalogue entry when Nexwork can identify the thing by deterministic evidence. Add parser or executor support separately; do not mark a catalogue-only item as automatically repairable just because it has a setup description.

## Matching rules

- Matching is case-insensitive and normalizes executable suffixes and separators.
- Project-file matching supports exact names, suffix markers such as `*.csproj` and `.toml`, and prefix markers.
- Cross-category matches are retained. For example, a `Cargo.toml` marker can identify the Rust language/runtime and Cargo package manager.
- Multiple candidates within the same category are reported as ambiguous instead of guessed.
- Unknown names remain in the report for future catalogue work.

## Machine inventory and privacy

PATH discovery inspects a bounded number of PATH directories and entries. It records executable filenames and paths; it does not execute files while discovering them. On POSIX, executable permissions are checked. File symlink targets may be resolved for executable discovery; workspace tree symlinks remain excluded from the workspace scanner.

Environment inventory records variable names only. It never records values, contents of `.env` files, credentials or private keys. The workspace scanner also detects a bounded set of static environment-variable references in supported source/configuration files (for example `process.env.NAME`, `os.getenv("NAME")` and `${NAME}`); it stores only the variable name and source-file location. This heuristic does not execute code, read `.env` values, or claim a reference is mandatory. A variable name can be evidence for a toolchain (for example `JAVA_HOME` or `ANDROID_SDK_ROOT`), but it is not proof that the corresponding SDK is complete or usable.

## Read-only probes

The extension runs version probes only for probe IDs that exist in the catalogue and registered toolchain probe table. Probe execution still goes through Nexwork's process runner, executable allowlist, trusted-root policy, timeouts and cancellation.

A successful version probe proves only that the executable ran and reported a version. It does not prove that:

- SDK workloads, headers, linkers or import libraries are installed.
- A service is running or reachable.
- A driver is compatible with a specific GPU or SDK.
- A library's development files are discoverable by the build system.
- A tool satisfies the project's version constraint unless a constraint is separately parsed and compared.

These conditions should be validated by ecosystem-specific checks, not inferred from the presence of a command. The native-artifact inventory is intentionally weaker than a compile/link check and does not turn header/library presence into a satisfied SDK requirement.

## Setup guidance and safety

Platform guides are documentation and a deterministic resolution mechanism. Manual steps remain manual. Existing-operation steps point only to typed operations already implemented by Nexwork.

Uncurated operating-system installation, PATH editing, driver changes, SDK replacement, service provisioning and arbitrary shell commands remain unsupported. The unified Environment Repair Engine v2 integrates a deliberately small curated set of runtime and build-tool packages into `SetupPlanner`, `ApprovalManager`, `ExecutionCoordinator`, and `OperationRegistry`. On Linux, it can select curated APT, DNF, Pacman, Zypper or Alpine apk mappings only when exactly one corresponding manager is actually found on PATH. It resolves workspace requirements into a dependency graph, uses fixed package-manager argument arrays, requires per-action explicit approval and requires post-install read-only probe verification. See [Environment Provisioning](ENVIRONMENT_PROVISIONING.md) for supported mappings and limitations.
