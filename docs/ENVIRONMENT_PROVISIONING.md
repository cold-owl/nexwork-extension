# Environment provisioning

The core provisioning API is implemented in `packages/core/src/execution/provisioning.ts`.
It is deliberately separate from the workspace planner: callers convert confirmed missing
catalogue entries into `EnvironmentRequirement` records, resolve the dependency graph, show
the resulting actions and risk disclosures, and then invoke execution after an explicit
user approval.

## Resolution

- Requirements must reference an existing Environment Knowledge Library catalogue ID.
- Dependencies are resolved topologically; independent actions are grouped into graph layers. Execution currently serializes package-manager calls within each layer to avoid shared package-manager lock contention.
- Unknown entries, unsupported platform mappings, conflicting versions and dependency cycles
  make the graph invalid. Invalid graphs cannot execute.
- Installed entry IDs can be supplied from fresh machine inventory so already-present tools
  are omitted.
- Version pins and ranges are rejected unless an adapter explicitly guarantees the requested version.
  Current adapters do not claim version-pin support. The VS Code command also checks known
  project declarations such as `.nvmrc`/`.node-version`, `engines.node`, `.python-version`,
  `requires-python`, `rust-toolchain`, `go.mod` and .NET `global.json`; it refuses to guess
  a package version when one is present.

## Provisioning adapters

The initial curated adapter set is intentionally small:

| Platform | Adapter | Scope |
|---|---|---|
| Windows | `winget` | User scope only |
| macOS | `brew` | Homebrew-managed installation |
| Linux | `apt-get` | Requires the extension host to already be running with administrator/root privileges |

The adapter constructs fixed argument arrays from a bundled package allowlist. It does not
accept shell strings, package IDs, URLs, extra flags or commands from workspace manifests.
The process runner still applies its executable allowlist, trusted-root checks, environment
filtering, timeout and cancellation behavior. No shell is used.

## Approval and verification

Every action is presented to the host through the `approve` callback. The host must back
this callback with a real explicit user confirmation; returning `true` without user approval
would violate the API contract. Machine-level Linux package installation additionally
requires the caller to confirm that the host process is already elevated. Nexwork never
runs `sudo`, requests UAC elevation, prompts for passwords or escalates privileges itself.

A successful package-manager exit is not treated as proof that the environment is usable.
The caller must supply a `verify` callback that runs an appropriate registered read-only
probe after installation. Failed or unavailable verification is reported as a failed
provisioning result, not success. Installers may update the operating-system PATH outside
the already-running VS Code process; if a tool was installed but its probe reports
`missing-executable`, reload the VS Code window and scan again before retrying. Nexwork
does not claim the package was rolled back when post-install verification fails.

The host should persist each result in the existing operation journal and invalidate/rebuild
the environment inventory after execution. The core API exposes `onResult` for this purpose.
Provisioning does not silently modify PATH, shell startup files, SDK workloads, drivers,
services or project files.

## Deliberate limitations

This is a controlled first adapter layer, not universal machine provisioning. It does not
yet cover every runtime, SDK, native library, package-manager distribution, version manager,
service or driver. In particular, Linux currently has an apt-based package mapping only;
Fedora/DNF and Arch/pacman command adapters are defined but no package catalogue mappings
are enabled for them. Windows machine-scope packages and Visual Studio workloads remain
manual. Missing catalogue mappings are surfaced as unresolved rather than guessed.
