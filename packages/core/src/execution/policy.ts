import type {
  ApprovalScope,
  ExecutionPolicyDecision,
  OperationCategory
} from "./types.js";
import type { ProposedOperation } from "../planner/types.js";

export class ExecutionPolicy {
  evaluate(operation: ProposedOperation): ExecutionPolicyDecision {
    switch (operation.kind) {
      case "read-only-check":
        return {
          allowed: true,
          category: "read-only-probe",
          approvalRequirement: "automatic",
          requiresNetwork: false,
          executesRepositoryCode: false,
          executesThirdPartyCode: false,
          networkAccess: "none",
          reason: "Read-only runtime and toolchain probes may run automatically."
        };
      case "compiler-detection":
        return {
          allowed: true,
          category: "read-only-probe",
          approvalRequirement: "automatic",
          requiresNetwork: false,
          executesRepositoryCode: false,
          executesThirdPartyCode: false,
          networkAccess: "none",
          reason: "Compiler detection runs only version probes."
        };
      case "file-change":
        return {
          allowed: true,
          category: "project-file-change",
          approvalRequirement: "explicit",
          requiresNetwork: false,
          executesRepositoryCode: false,
          executesThirdPartyCode: false,
          networkAccess: "none",
          reason: "Project file changes require explicit approval."
        };
      case "dependency-install": {
        const executesThirdPartyCode = operation.packageManager === "pip" ||
          operation.packageManager === "uv" ||
          operation.packageManager === "poetry";
        return {
          allowed: true,
          category: "dependency-install",
          approvalRequirement: "explicit",
          requiresNetwork: true,
          executesRepositoryCode: false,
          executesThirdPartyCode,
          networkAccess: "required",
          reason: executesThirdPartyCode
            ? "Python dependency installation accesses the network and may execute third-party package build backends without OS-level sandboxing."
            : "JavaScript dependency installation accesses the network and downloads third-party packages; lifecycle scripts are disabled, but no OS-level sandbox is applied."
        };
      }
      case "workspace-bootstrap":
        return {
          allowed: true,
          category: "dependency-install",
          approvalRequirement: "explicit",
          requiresNetwork: true,
          executesRepositoryCode: false,
          executesThirdPartyCode: false,
          networkAccess: "required",
          reason: "Workspace bootstrap downloads packages over the network with lifecycle scripts disabled; no OS-level sandbox is applied."
        };
      case "build-validation":
        return {
          allowed: true,
          category: "host-process-execution",
          approvalRequirement: "explicit",
          requiresNetwork: false,
          executesRepositoryCode: true,
          executesThirdPartyCode: true,
          networkAccess: "possible",
          reason: "Build validation executes repository-controlled build logic on the host (no OS-level sandbox) and may write project-local output."
        };
      case "python-virtual-environment":
        return {
          allowed: true,
          category: "project-file-change",
          approvalRequirement: "explicit",
          requiresNetwork: false,
          executesRepositoryCode: false,
          executesThirdPartyCode: false,
          networkAccess: "none",
          reason: "Creating a project-local virtual environment runs the selected Python interpreter and writes files inside the workspace."
        };
      case "cmake-configure":
        return {
          allowed: true,
          category: "host-process-execution",
          approvalRequirement: "explicit",
          requiresNetwork: true,
          executesRepositoryCode: true,
          executesThirdPartyCode: true,
          networkAccess: "possible",
          reason: "CMake configuration executes repository-controlled CMake logic on the host without OS-level sandboxing and may run commands or access a network."
        };
      case "script-run":
        return {
          allowed: true,
          category: "host-process-execution",
          approvalRequirement: "explicit",
          requiresNetwork: true,
          executesRepositoryCode: true,
          executesThirdPartyCode: true,
          networkAccess: "possible",
          reason: "Project scripts execute arbitrary repository-controlled code on the host without OS-level sandboxing."
        };
      case "python-validation":
        return {
          allowed: true,
          category: "host-process-execution",
          approvalRequirement: "explicit",
          requiresNetwork: true,
          executesRepositoryCode: true,
          executesThirdPartyCode: true,
          networkAccess: "possible",
          reason: "Python build/test/lint validation executes repository-controlled code on the host without OS-level sandboxing."
        };
      case "manual-review":
        return {
          allowed: false,
          category: "destructive-operation",
          approvalRequirement: "explicit",
          requiresNetwork: false,
          executesRepositoryCode: false,
          executesThirdPartyCode: false,
          networkAccess: "none",
          reason: "Manual review actions are not executable operations."
        };
      case "managed-runtime-install":
        return {
          allowed: true, category: "global-system-change", approvalRequirement: "explicit",
          requiresNetwork: true, executesRepositoryCode: false, executesThirdPartyCode: true,
          networkAccess: "required",
          reason: operation.manager === "rustup"
            ? `Installs exact Rust ${operation.version} through the already-installed rustup manager. It does not run project code, install plugins, change the global default, or edit PATH. Explicit approval and verification are required.`
            : operation.manager === "fnm"
              ? `Installs exact Node.js ${operation.version} through the already-installed fnm manager. It does not run project code, enable Corepack, change the active version, or edit PATH. Explicit approval and verification are required.`
              : `Installs exact Python ${operation.version} into the existing uv-managed Python directory with --no-bin. It does not create global Python aliases, modify PATH, sync project dependencies, or run project code. Explicit approval and verification are required.`
        };
      case "environment-provision":
        return {
          allowed: true,
          category: "global-system-change",
          approvalRequirement: "explicit",
          requiresNetwork: true,
          executesRepositoryCode: false,
          executesThirdPartyCode: true,
          networkAccess: "required",
          reason: operation.requiresElevation
            ? `Installs curated package ${operation.packageId} via ${operation.manager} using an already-elevated host process. Requires explicit approval.`
            : `Installs curated package ${operation.packageId} via ${operation.manager} in user scope. Requires explicit approval and post-install read-only verification.`
        };
    }
  }

  classify(operation: ProposedOperation): OperationCategory {
    return this.evaluate(operation).category;
  }

  isExecutable(operation: ProposedOperation): boolean {
    return this.evaluate(operation).allowed;
  }

  approvalScope(operation: ProposedOperation): ApprovalScope {
    const decision = this.evaluate(operation);
    if (decision.category === "read-only-probe") {
      return "read-only";
    }
    if (decision.category === "host-process-execution") {
      return "host-process";
    }
    if (decision.requiresNetwork) {
      return "network";
    }
    if (decision.category === "global-system-change") {
      return "global";
    }
    if (decision.category === "destructive-operation") {
      return "destructive";
    }
    return "project";
  }
}
