# Roadmap

1. Foundation and real read-only scanner - implemented
2. Dependency normalization and compatibility analysis - implemented
3. Approval-gated setup planner - implemented as a pure planning engine
4. Secure execution foundation - implemented for read-only probes, policy, approvals, coordination, journal, and recovery
5. Production hardening, unified validation, recovery audit, and Extension Host verification - implemented
6. Release candidate readiness (Windows process-tree termination, isolated multi-root Extension Host tests, cross-platform CI, UX polish, documentation, clean VSIX verification) - implemented
7. Environment Repair Engine v2 (unified pipeline, provenance-preserving requirement extraction, dependency-graph resolver, repair plan metadata, `environment-provision` execution integration, post-install verification) - implemented
8. Read-only native artifact evidence for selected libraries/SDKs - implemented (file presence only; library/SDK-specific compile/link and ABI verification remain outstanding)
9. Curated provisioning expansion for Bun, Deno, PHP, Ruby, Git, Terraform, kubectl and Protocol Buffers across selected WinGet, Homebrew and Linux package-manager mappings - implemented
10. Focused VS Code Setup surface with four task areas, ecosystem coverage summary, workbench theme integration, and simplified Activity Bar navigation - implemented
11. Read-only version-manager inventory for mise, asdf, fnm, pyenv/pyenv-win, Volta, rustup, uv, nodenv, rbenv, goenv, jenv, NVM for Windows and n, plus literal mise.toml [tools] pin extraction - implemented. C/C++ compiler/linker smoke preflight using generated temporary source - implemented. Exact stable Rust (rustup), Node.js (fnm), and Python (uv) installations with approval binding and post-install runtime verification - implemented. Exact stable Rust/Node.js/Python mise fallback installs are implemented when the matching dedicated manager is unavailable; all mise invocations use --no-config and never write project/global selections or run tasks/hooks. uv Python installs use --no-bin and isolated verification, without PATH shims or project dependency syncing. Other manager-driven installs/activation, library/SDK-specific compile/link and ABI verification, controlled real-machine provisioning smoke tests, and public Marketplace release - planned
