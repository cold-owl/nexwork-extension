# Roadmap

1. Foundation and real read-only scanner - implemented
2. Dependency normalization and compatibility analysis - implemented
3. Approval-gated setup planner - implemented as a pure planning engine
4. Secure execution foundation - implemented for read-only probes, policy, approvals, coordination, journal, and recovery
5. Production hardening, unified validation, recovery audit, and Extension Host verification - implemented
6. Release candidate readiness (Windows process-tree termination, isolated multi-root Extension Host tests, cross-platform CI, UX polish, documentation, clean VSIX verification) - implemented
7. Environment Repair Engine v2 (unified pipeline, provenance-preserving requirement extraction, dependency-graph resolver, repair plan metadata, `environment-provision` execution integration, post-install verification) - implemented
8. Read-only native artifact evidence for selected libraries/SDKs - implemented (file presence only; compile/link and ABI verification remain outstanding)
9. Selected Zypper and Alpine apk provisioning adapters plus exact WinGet Node.js version pins - implemented; broader distro/package coverage, version-manager integration, native compile/link verification, controlled real-machine smoke tests, and public Marketplace release - planned
10. VS Code dashboard navigation, ecosystem coverage summary, workbench theme integration, native detected-project tree, and separate lazy Files tree - implemented
11. Optional Windows NTFS metadata index service - source adapter seam implemented; privileged helper and USN/MFT index remain proposal/planned
