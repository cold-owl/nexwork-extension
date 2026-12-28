import path from "node:path";
import semver from "semver";
import type { ProposedOperation } from "../planner/types.js";
import { ProcessRunner, redactSecrets } from "./processRunner.js";
import type {
  ToolchainProbeResult,
  ToolchainStatus
} from "./types.js";

export interface ToolchainDefinition {
  tool: string;
  executable: string;
  args: string[];
  minimumVersion?: string;
}

export interface ToolchainProbeOptions {
  processRunner?: ProcessRunner;
}

export const TOOLCHAIN_DEFINITIONS: Readonly<Record<string, ToolchainDefinition>> = {
  node: { tool: "node", executable: "node", args: ["--version"] },
  nodejs: { tool: "nodejs", executable: "nodejs", args: ["--version"] },
  python: { tool: "python", executable: "python", args: ["--version"] },
  python3: { tool: "python3", executable: "python3", args: ["--version"] },
  npm: { tool: "npm", executable: "npm", args: ["--version"] },
  pnpm: { tool: "pnpm", executable: "pnpm", args: ["--version"] },
  yarn: { tool: "yarn", executable: "yarn", args: ["--version"] },
  bun: { tool: "bun", executable: "bun", args: ["--version"] },
  pip: { tool: "pip", executable: "python", args: ["-m", "pip", "--version"] },
  uv: { tool: "uv", executable: "uv", args: ["--version"] },
  poetry: { tool: "poetry", executable: "poetry", args: ["--version"] },
  gcc: { tool: "gcc", executable: "gcc", args: ["--version"] },
  "g++": { tool: "g++", executable: "g++", args: ["--version"] },
  clang: { tool: "clang", executable: "clang", args: ["--version"] },
  "clang++": { tool: "clang++", executable: "clang++", args: ["--version"] },
  cl: { tool: "cl", executable: "cl", args: ["/Bv"] },
  cmake: { tool: "cmake", executable: "cmake", args: ["--version"] },
  ninja: { tool: "ninja", executable: "ninja", args: ["--version"] },
  make: { tool: "make", executable: "make", args: ["--version"] },
  conan: { tool: "conan", executable: "conan", args: ["--version"] }
};

export class ToolchainProbe {
  private readonly processRunner: ProcessRunner;

  constructor(options: ToolchainProbeOptions = {}) {
    this.processRunner = options.processRunner ?? new ProcessRunner();
  }

  async probeTool(
    tool: string,
    workspaceRoot: string,
    minimumVersion?: string,
    signal?: AbortSignal
  ): Promise<ToolchainProbeResult> {
    const definition = TOOLCHAIN_DEFINITIONS[tool];
    if (!definition) {
      return {
        tool,
        status: "unavailable",
        durationMs: 0,
        stdout: "",
        stderr: "",
        error: `Tool ${tool} is not supported by the probe registry.`
      };
    }
    return this.probeOperation(
      {
        kind: "read-only-check",
        executable: definition.executable,
        args: definition.args,
        cwd: workspaceRoot
      },
      workspaceRoot,
      minimumVersion ?? definition.minimumVersion,
      signal
    );
  }

  async probeTools(
    tools: readonly string[],
    workspaceRoot: string,
    signal?: AbortSignal
  ): Promise<ToolchainProbeResult[]> {
    return Promise.all(tools.map((tool) => this.probeTool(tool, workspaceRoot, undefined, signal)));
  }

  async probeOperation(
    operation: ProposedOperation,
    workspaceRoot: string,
    minimumVersion?: string,
    signal?: AbortSignal
  ): Promise<ToolchainProbeResult> {
    if (operation.kind !== "read-only-check") {
      throw new Error("Only read-only checks can be probed.");
    }
    const tool = inferToolName(operation.executable);
    const processResult = await this.processRunner.run({
      executable: operation.executable,
      args: operation.args,
      cwd: operation.cwd,
      workspaceRoot,
      ...(signal ? { signal } : {})
    });
    const stdout = redactSecrets(processResult.stdout);
    const stderr = redactSecrets(processResult.stderr);
    const error = processResult.error ? redactSecrets(processResult.error) : undefined;
    const output = `${stdout}\n${stderr}`;
    const version = parseVersionOutput(tool, output);
    const status = probeStatus(processResult.status, version, minimumVersion);
    return {
      tool,
      status,
      ...(version ? { version } : {}),
      ...(processResult.resolvedExecutable
        ? { resolvedExecutable: processResult.resolvedExecutable }
        : {}),
      ...(processResult.exitCode !== undefined
        ? { exitCode: processResult.exitCode }
        : {}),
      durationMs: processResult.durationMs,
      stdout,
      stderr,
      ...(error ? { error } : {})
    };
  }
}

export function parseVersionOutput(tool: string, output: string): string | undefined {
  const patterns: Readonly<Record<string, RegExp>> = {
    node: /v([0-9]+(?:\.[0-9]+)+(?:-[0-9A-Za-z.-]+)?)/iu,
    nodejs: /v([0-9]+(?:\.[0-9]+)+(?:-[0-9A-Za-z.-]+)?)/iu,
    python: /Python\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    python3: /Python\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    npm: /(?:npm\s+)?([0-9]+(?:\.[0-9]+)+(?:-[0-9A-Za-z.-]+)?)/iu,
    pnpm: /([0-9]+(?:\.[0-9]+)+(?:-[0-9A-Za-z.-]+)?)/iu,
    yarn: /([0-9]+(?:\.[0-9]+)+(?:-[0-9A-Za-z.-]+)?)/iu,
    bun: /([0-9]+(?:\.[0-9]+)+(?:-[0-9A-Za-z.-]+)?)/iu,
    pip: /pip\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    uv: /uv\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    poetry: /Poetry\s+\(version\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)\)/iu,
    gcc: /(?:gcc|\(GCC\))\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    "g++": /(?:g\+\+|\(GCC\))\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    clang: /clang\s+version\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    "clang++": /clang\s+version\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    cl: /Compiler\s+Version\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    cmake: /cmake\s+version\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    ninja: /([0-9]+(?:\.[0-9]+)+(?:-[0-9A-Za-z.-]+)?)/iu,
    make: /GNU\s+Make\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    conan: /Conan\s+version\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu
  };
  const match = patterns[tool]?.exec(output);
  if (match?.[1]) {
    return match[1];
  }
  const fallback = /([0-9]+(?:\.[0-9]+)+(?:-[0-9A-Za-z.-]+)?)/u.exec(output);
  return fallback?.[1];
}

function probeStatus(
  processStatus: string,
  version: string | undefined,
  minimumVersion?: string
): ToolchainStatus {
  if (processStatus === "missing-executable") {
    return "unavailable";
  }
  if (processStatus === "blocked-by-policy") {
    return "blocked-by-policy";
  }
  if (processStatus === "permission-error") {
    return "inaccessible";
  }
  if (processStatus === "cancelled") {
    return "cancelled";
  }
  if (processStatus === "timed-out") {
    return "timed-out";
  }
  if (processStatus !== "succeeded" || !version) {
    return "unknown";
  }
  if (minimumVersion) {
    const current = semver.coerce(version);
    const minimum = semver.coerce(minimumVersion);
    if (!current || !minimum) {
      return "unknown";
    }
    if (semver.lt(current, minimum)) {
      return "incompatible";
    }
  }
  return "available";
}

function inferToolName(executable: string): string {
  const name = path.basename(executable).toLowerCase()
    .replace(/\.exe$/u, "")
    .replace(/\.cmd$/u, "")
    .replace(/\.bat$/u, "")
    .replace(/\.js$/u, "")
    .replace(/\.cjs$/u, "")
    .replace(/\.mjs$/u, "");
  return name;
}
