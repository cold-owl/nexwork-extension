# Ecosystem support

## Implemented scanner support

- JavaScript and TypeScript source files
- React, Next.js, Vite, Vue, Angular, and Express dependency detection
- npm, pnpm, Yarn, and Bun lockfile detection
- Python source, `pyproject.toml`, `requirements.txt`, and `Pipfile`
- C and C++ source files, CMake, and Make
- npm, pnpm, Yarn, and Bun package.json/lockfile correlation
- Python requirements, pyproject, uv, and Poetry correlation
- CMake `find_package` dependencies
- Conan `conanfile.txt`, `conanfile.py`, and `conan.lock` correlation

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
- Compiler installation and global toolchain changes remain unsupported.

## Partially supported

- CMake configuration/build can execute repository-controlled CMake logic and host commands (no OS-level sandbox).
- Python package build backends may execute third-party code (no OS-level sandbox).
- Project script validation is explicit and host-process scoped.
- Recovery for package installation and CMake partial output is limited.
- User-scoped tool installs outside `defaultTrustedExecutableRoots()` (for example WinGet, `%LOCALAPPDATA%\Programs\Python`, `%APPDATA%\npm`, or custom `nvm`/`pyenv` prefixes) are reported unavailable unless explicitly configured.
- Windows process termination uses `taskkill.exe /T /F` to terminate the spawned process tree. It is not a Windows Job Object and retains a narrow spawn/exit/PID-reuse race window.

## Unsupported

- Global package or toolchain installation.
- PATH modification.
- Real `.env` creation/update.
- Arbitrary shell commands.
- Unsupported package-manager workflows.
- Guaranteed rollback of network/external side effects.
