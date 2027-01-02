# Ecosystem support

## Environment Knowledge Library

The core includes a deterministic, bundled catalogue covering more than 100 entries across languages, runtimes, package managers, compilers, build systems, SDKs, native libraries, frameworks, databases, services and developer tools.

- Matching uses aliases, executable names, project markers, dependency names, detected languages/frameworks and environment-variable names.
- Project-marker discovery is driven by the catalogue itself; markers without a dedicated parser are still surfaced as evidence.
- Probe steps are platform-scoped. Windows-only tools are not probed on Linux/macOS; Linux package managers are not probed on Windows.
- Shared read-only probes retain their association with every catalogue entry that references them.
- Unknown and ambiguous evidence is retained in the inventory; it is never guessed into a known tool.
- Platform guides exist for Windows, Linux and macOS. They contain read-only probe references, references to existing typed Nexwork operations, and manual instructions. They never carry arbitrary shell commands.
- PATH discovery is bounded and read-only. It records executable names and paths, not file contents. Environment-variable names are recorded, never values.
- Native evidence searches exact known header, library and package-config filenames, plus SDK version-marker files. CMake config folders are traversed deterministically to a maximum depth of three and 128 directories per probe; directory symlinks are not followed. A traversal cap is surfaced as `search-incomplete`, not as evidence that metadata is absent. Explicit package `*_DIR` variables are searched as config directories, while `WindowsSdkDir`/`WindowsSDKVersion` and macOS `SDKROOT` roots are honored even when generic standard-root scanning is disabled. Linux multiarch roots are selected only for known host architectures (`x64`, `arm64`, `arm`, `ia32`); unknown architectures are not guessed. Windows SDK version markers are reported separately from libraries/package configs and cannot by themselves count as link evidence.
- Each catalogue entry is explicitly marked `supported`, `partial` or `catalog-only`. A catalogue match does not imply automatic installation support.
- Selected Linux package mappings are available through detected APT, DNF, Pacman, Zypper and Alpine apk. This is a curated list, not complete distribution-wide package coverage.
- Alpine mappings include Node.js (`nodejs` plus `npm`), Python (`python3`), Java (`openjdk21-jdk`), Rust (`rust` plus `cargo`), Go (`go`), and selected C/C++ build tools (`build-base`, `cmake`, `clang`, `ninja`, `make`, `sqlite`).

## Implemented scanner support

- JavaScript and TypeScript source files
- React, Next.js, Vite, Vue, Angular, and Express dependency detection
- npm, pnpm, Yarn, and Bun lockfile detection
- Python source, `pyproject.toml`, `requirements.txt`, and `Pipfile`
- C/C++ source files, CMake, Make, Conan and vcpkg manifest detection
- Java, Rust, Go, C#, PHP, Ruby, Dart, Kotlin, Swift, Scala, Erlang, Elixir, Haskell, Lua, Perl, R, SQL, shell and PowerShell source extensions
- Erlang/BEAM presence is verified with the fixed read-only `erl -version` probe; it reports the emulator/ERTS version and does not evaluate project code
- Maven, Gradle, Cargo, Go modules/workspaces, Composer, Bundler, .NET project/solution files, global.json, Pubspec, Deno, Swift Package Manager, SBT, Mix, Haskell Cabal/Stack, Rust toolchain pins, Node version pins, Docker/Compose, Terraform and Protobuf project markers
- npm, pnpm, Yarn, and Bun package.json/lockfile correlation
- Python requirements, pyproject, uv, and Poetry correlation
- CMake `find_package` dependencies
- Conan `conanfile.txt`, `conanfile.py`, and `conan.lock` correlation
- Go `go.mod`/ `go.sum`, Cargo `Cargo.toml`/ `Cargo.lock`, Composer `composer.json`/ `composer.lock`, and Bundler `Gemfile`/ `Gemfile.lock` declarations and lock correlation
- Deno imports/lockfile, Dart Pub dependencies/lockfile, NuGet `PackageReference`, `Directory.Packages.props` and `packages.lock.json`, Maven POM, Gradle declarations plus `libs.versions.toml` aliases/bundles and lockfile, and Swift Package.swift/Package.resolved correlation
- vcpkg and Bazel module manifests/lockfiles, .bazelversion, build-file and workspace markers
- Scala SBT, Elixir Mix and Haskell Cabal dependency declaration analysis; local installed-state completeness varies by ecosystem
- .php-version and Composer PHP platform constraints feed runtime requirement extraction; automated PHP provisioning remains provider-dependent
- Composer local installed-state reads standard `vendor/composer/installed.json` for declared packages only; missing package entries are unknown rather than assumed missing
- NuGet local installed-state reads the standard project-local `obj/project.assets.json` `libraries` map for declared package references. Packages found there receive a restored version; packages absent from the assets map and projects without that file remain unknown, not missing. A package resolved to different versions across target frameworks remains unknown with a warning.
- Deno .deno-version, Dart .dart-version/pubspec SDK constraints and Swift .swift-version/Package.swift tools-version feed the repair requirement graph
- Go's go.mod and go.work `go` directives are interpreted as minimum supported toolchain versions, not exact pins

## Implemented setup operations

### JavaScript/TypeScript

- npm, pnpm, Yarn, and Bun installs with an existing lockfile.
- Immutable/frozen install modes.
- Lifecycle scripts disabled.
- Package-manager consistency and dependency state validation.
- Workspace bootstrap for recognized JavaScript managers.
- TypeScript/build/test/lint project scripts remain explicit host-process operations.

### Python

- Project-local `.venv` creation.
- pip requirements installation with `--only-binary=:all:`; pip command-line options, continuations, editable/include directives, and direct/VCS/URL source entries are rejected so requirements files cannot override the binary-only policy.
- uv (`--frozen --no-install-project --no-build`) and Poetry (`--only main --no-root`) lockfile-based installation.
- Interpreter, virtual-environment, and `.venv` pip consistency validation.
- Import checks and build/test/lint commands require separate explicit host-process approval.

### C/C++

- CMake configuration in a project-local build directory.
- CMake build validation with non-metadata build artifact verification.
- Compiler detection (`gcc`, `g++`, `clang`, `cl`).
- Conan and Make availability probes.
- Compiler installation and global toolchain changes remain unsupported outside the selected curated package mappings; all compiler packages remain machine-scope and require an already-elevated host.
- Additional ecosystem manifests can be catalogued and displayed before their dependency formats and setup workflows are implemented.
- Read-only version probes do not prove SDK completeness, library headers, running services, or correct linker/search paths. Catalogue caveats identify these limits where relevant. Native artifact presence checks now cover OpenSSL, Boost, Eigen, Qt, SDL, zlib, libcurl, Protocol Buffers, SQLite, CUDA and the Windows SDK. The Dashboard exposes header, library, package-config and version-marker findings in a collapsed evidence section; none claim successful linking or ABI compatibility.

## Partially supported

- CMake configuration/build can execute repository-controlled CMake logic and host commands (no OS-level sandbox).
- Python package build backends may execute third-party code (no OS-level sandbox).
- Project script validation is explicit and host-process scoped.
- Recovery for package installation and CMake partial output is limited.
- User-scoped tool installs outside `defaultTrustedExecutableRoots()` (for example WinGet, `%LOCALAPPDATA%\Programs\Python`, `%APPDATA%\npm`, or custom `nvm`/`pyenv` prefixes) are reported unavailable unless explicitly configured.
- Windows process termination uses `taskkill.exe /T /F` to terminate the spawned process tree. It is not a Windows Job Object and retains a narrow spawn/exit/PID-reuse race window.

## Unsupported

- Global package or toolchain installation outside the curated package-manager mappings and the narrow exact stable runtime installers described above. The only manager-native installs are approved exact Rust through rustup, Node.js through fnm, and Python through uv; these do not activate or switch the selected runtime.
- PATH modification.
- Real `.env` creation/update.
- Arbitrary shell commands.
- Unsupported package-manager workflows.
- Guaranteed rollback of network/external side effects.


## Machine environment evidence

Nexwork inspects PATH directories in their effective order and reports duplicate command names with the first PATH/PATHEXT candidate marked as effective and later candidates marked as shadowed. On POSIX systems, executable permission—not a filename suffix—determines whether a file is treated as a command. Missing or inaccessible PATH directories and broken symbolic-link targets remain visible as inventory warnings. User/system scope is a best-effort directory hint only; it never changes executable trust or authorizes execution. Host platform and process architecture are reported separately from project requirements. Only registered read-only probes execute, and a catalogue match without a successful probe is not evidence that a tool is installed.


For recognised toolchains with duplicate PATH commands, Nexwork also probes a small bounded set of shadowed executable paths using the tool's registered read-only arguments. Those extra probes share the same profile budget and normal executable trust checks; a blocked candidate is reported as blocked rather than executed. Candidate versions are displayed with their exact path and PATH position.


Version-suffixed command names (for example `python3.12`, `gcc-14` or `clang-18`) are matched to their registered toolchain family when the suffix is a numeric version. When relevant to a detected workspace, Nexwork runs the matching registered read-only probe against that exact executable path. This path-specific probe uses the same process-runner trust checks and counts against the bounded probe budget; it never assumes the versioned name is interchangeable with the unversioned PATH command.


## Expanded global tool provisioning

Curated global tool mappings now include Bun, Deno, Erlang/OTP, Elixir, Rebar3, PHP, Ruby, Git, Terraform, kubectl and the Protocol Buffers compiler across selected WinGet, Homebrew and Linux package-manager combinations. Dart SDK installation is supported through WinGet on Windows and the Homebrew `dart-sdk` formula on macOS; Linux repository setup remains manual. Every provisionable entry has a registered read-only probe; package IDs and installer arguments remain fixed in the bundled catalogue. Exact pins remain provider-specific; mappings without an exact selector reject pinned requests instead of installing an unpinned latest version.

These mappings install executable toolchains, not project dependencies or running services. A version probe verifies a CLI only; it does not initialize databases, start container daemons, configure Kubernetes clusters, install optional SDK workloads, or prove native headers and linker libraries are usable.


## Version-manager evidence

The Environment inventory recognises mise, asdf, fnm, pyenv/pyenv-win, Volta, rustup, uv, nodenv, rbenv, goenv, jenv, NVM for Windows and n when their executables are found on PATH. The mise manager listing runs with the global `--no-config` flag, so it does not load project or global mise configuration during inventory; Nexwork separately extracts only literal `[tools]` pins from supported project config files. The fnm, nodenv, rbenv and goenv inventory uses their read-only local `list`/`versions` commands; an asterisk marks the currently selected version, while `system` is not recorded as a managed runtime. jenv uses its read-only `versions` command and retains the JDK aliases it reports, with the active alias marked as selected. NVM for Windows is detected separately from Unix shell-based nvm and uses only the local `nvm list` command; `list available` and all install/switch commands are excluded. Its default marker is surfaced as the selected Node.js version. On Linux/macOS, `n` uses only `n ls` and reports local downloaded versions as `cached`, not installed or active runtimes; Nexwork does not open its interactive selector, download or switch versions. Rustup's `toolchain list` command is run only when its independently probed version is at least 1.28.0 and parses as a stable semantic version; older or unrecognized versions remain unknown without running the listing command because older Rustup clients may automatically install a missing active toolchain. A global Rustup default is not presented as the toolchain selected for a workspace: after the version safety gate, Nexwork also runs `rustup show active-toolchain` and marks the matching installed toolchain as selected, while omitting the override path from the inventory. Their installed/selected version listings use fixed read-only arguments and registered probes; asdf `system` fallbacks are not recorded as managed versions, Unix pyenv uses `versions` (not `--bare`) to retain its starred active version, and virtual-environment rows are normalized to the base interpreter version; Windows pyenv-win uses its distinct `versions` output and reports the starred version as selected, and uv CPython/PyPy rows are recognized without storing install paths. Listing commands run against the same effective PATH/PATHEXT manager entry point that passed the version probe; Windows command shims remain entry points even when ProcessRunner launches them through an underlying host executable. Empty or unknown listing output remains `unknown`; valid empty JSON inventories are reported as empty only when their output shape is recognized. asdf selections are kept distinct from confirmed installed versions. `mise.toml` and `.mise.toml` are scanned as project markers, and only literal supported runtime pins from `[tools]` become requirements. Tasks, environment assignments, plugins and shell hooks are not evaluated. Exact stable Rust pins may be installed through an already-detected rustup manager, exact stable Node.js pins through an already-detected fnm manager, and exact stable Python pins through an already-detected uv manager. All require explicit approval, fixed arguments and post-install version verification. Rustup does not change the global default; fnm installation does not switch the active Node.js version, enable Corepack or edit PATH; uv uses `--no-bin` and verifies with `--managed-python`, `--no-sync` and `--no-env-file`, without project sync, `.env` reads or PATH changes. Versions already present in a manager but not active on PATH are surfaced for manual activation. Other managers remain inventory-only; their installs, activation and switching are not implemented.

Native artifact evidence remains unverified presence data. Nexwork does not yet compile or link test programs against OpenSSL, Boost, Eigen, Qt, SDL, CUDA or SDKs. Windows SDK version markers are informational and do not substitute for architecture-matched libraries.


The C/C++ compiler preflight also attempts to compile and link a fixed generated smoke program in an OS temporary directory, then removes the temporary files. This verifies that a compiler can produce a linked executable; it does not verify linkage against project-specific libraries such as OpenSSL, Qt, Boost, SDL or CUDA.


C/C++ compiler validation now distinguishes version detection from a successful generated compiler/linker smoke build. It does not validate native library linkage or ABI compatibility; those remain future work.
