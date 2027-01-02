export type ManagedRuntimeManager = "rustup" | "fnm" | "uv" | "mise";
export type ManagedRuntimeTool = "rust" | "node" | "python";
export type ManagedRuntimeEntryId = "runtime.rust" | "runtime.node" | "runtime.python";

export type ManagedRuntimeTarget =
  | { entryId: "runtime.rust"; manager: "rustup" | "mise"; tool: "rust" }
  | { entryId: "runtime.node"; manager: "fnm" | "mise"; tool: "node" }
  | { entryId: "runtime.python"; manager: "uv" | "mise"; tool: "python" };

/** Only stable, complete semantic versions are accepted by managed installers. */
export function isExactManagedRuntimeVersion(value: string): boolean {
  return /^(?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*)$/u.test(value.trim());
}

export interface ManagedRuntimeInstallCommand {
  executable: "rustup" | "fnm" | "uv";
  args: string[];
}

export interface ManagedRuntimeVerificationCommand {
  executable: "rustup" | "fnm" | "uv";
  args: string[];
}

/** Fixed allowlist. No plugins, channels, aliases, arbitrary flags, tasks or activation. */
export function buildManagedRuntimeInstallCommand(input: ManagedRuntimeTarget & {
  version: string;
}): ManagedRuntimeInstallCommand {
  if (!isExactManagedRuntimeVersion(input.version)) {
    throw new Error("Managed runtime installation requires an exact stable semantic version.");
  }
  if (input.manager === "mise" && (
    (input.entryId === "runtime.rust" && input.tool === "rust") ||
    (input.entryId === "runtime.node" && input.tool === "node") ||
    (input.entryId === "runtime.python" && input.tool === "python")
  )) {
    return {
      executable: "mise",
      args: ["--no-config", "install", `${input.tool}@${input.version}`]
    };
  }
  if (input.manager === "mise" && (
    (input.entryId === "runtime.rust" && input.tool === "rust") ||
    (input.entryId === "runtime.node" && input.tool === "node") ||
    (input.entryId === "runtime.python" && input.tool === "python")
  )) {
    const executable = input.tool === "rust" ? "rustc" : input.tool === "node" ? "node" : "python";
    return {
      executable: "mise",
      args: ["--no-config", "exec", `${input.tool}@${input.version}`, "--", executable, "--version"]
    };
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
  if (input.entryId === "runtime.python" && input.manager === "uv" && input.tool === "python") {
    return {
      executable: "uv",
      args: ["python", "install", input.version, "--no-bin", "--no-progress", "--no-config"]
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
  if (input.entryId === "runtime.python" && input.manager === "uv" && input.tool === "python") {
    return {
      executable: "uv",
      args: ["run", "--no-project", "--no-sync", "--no-python-downloads", "--no-config", "--no-env-file", "--managed-python", "--python", input.version, "--", "python", "--version"]
    };
  }
  throw new Error("Managed runtime verification does not match a supported exact toolchain mapping.");
}
