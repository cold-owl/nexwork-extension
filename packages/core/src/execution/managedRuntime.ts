export type ManagedRuntimeManager = "rustup";
export type ManagedRuntimeTool = "rust";
/** Only stable, complete semantic versions are accepted by managed installers. */
export function isExactManagedRuntimeVersion(value: string): boolean {
  return /^(?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*)$/u.test(value.trim());
}
export interface ManagedRuntimeInstallCommand { executable: "rustup"; args: string[]; }
/** Fixed allowlist. No plugins, channels, arbitrary flags, tasks or default changes. */
export function buildManagedRuntimeInstallCommand(input: {
  manager: ManagedRuntimeManager; tool: ManagedRuntimeTool; version: string;
}): ManagedRuntimeInstallCommand {
  if (input.manager !== "rustup" || input.tool !== "rust" || !isExactManagedRuntimeVersion(input.version)) {
    throw new Error("Managed runtime install does not match a supported exact toolchain mapping.");
  }
  return { executable: "rustup", args: ["toolchain", "install", input.version, "--profile", "minimal"] };
}
