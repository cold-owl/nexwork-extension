export type ManagedRuntimeManager = "rustup" | "fnm";
export type ManagedRuntimeTool = "rust" | "node";
export type ManagedRuntimeEntryId = "runtime.rust" | "runtime.node";

export type ManagedRuntimeTarget =
  | { entryId: "runtime.rust"; manager: "rustup"; tool: "rust" }
  | { entryId: "runtime.node"; manager: "fnm"; tool: "node" };

/** Only stable, complete semantic versions are accepted by managed installers. */
export function isExactManagedRuntimeVersion(value: string): boolean {
  return /^(?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*)$/u.test(value.trim());
}

export interface ManagedRuntimeInstallCommand {
  executable: "rustup" | "fnm";
  args: string[];
}

export interface ManagedRuntimeVerificationCommand {
  executable: "rustup" | "fnm";
  args: string[];
}

/** Fixed allowlist. No plugins, channels, aliases, arbitrary flags, tasks or activation. */
export function buildManagedRuntimeInstallCommand(input: ManagedRuntimeTarget & {
  version: string;
}): ManagedRuntimeInstallCommand {
  if (!isExactManagedRuntimeVersion(input.version)) {
    throw new Error("Managed runtime installation requires an exact stable semantic version.");
  }
  if (input.entryId === "runtime.rust" && input.manager === "rustup" && input.tool === "rust") {
    return {
      executable: "rustup",
      args: ["toolchain", "install", input.version, "--profile", "minimal"]
    };
  }
  if (input.entryId === "runtime.node" && input.manager === "fnm" && input.tool === "node") {
    return {
      executable: "fnm",
      args: ["install", input.version, "--progress=never"]
    };
  }
  throw new Error("Managed runtime install does not match a supported exact toolchain mapping.");
}

/** Run the target runtime only inside its manager; never switch the caller's shell. */
export function buildManagedRuntimeVerificationCommand(input: ManagedRuntimeTarget & {
  version: string;
}): ManagedRuntimeVerificationCommand {
  if (!isExactManagedRuntimeVersion(input.version)) {
    throw new Error("Managed runtime verification requires an exact stable semantic version.");
  }
  if (input.entryId === "runtime.rust" && input.manager === "rustup" && input.tool === "rust") {
    return {
      executable: "rustup",
      args: ["run", input.version, "rustc", "--version"]
    };
  }
  if (input.entryId === "runtime.node" && input.manager === "fnm" && input.tool === "node") {
    return {
      executable: "fnm",
      args: ["exec", "--using", input.version, "node", "--version"]
    };
  }
  throw new Error("Managed runtime verification does not match a supported exact toolchain mapping.");
}
