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
  conan: { tool: "conan", executable: "conan", args: ["--version"] },
  java: { tool: "java", executable: "java", args: ["-version"] },
  javac: { tool: "javac", executable: "javac", args: ["--version"] },
  cargo: { tool: "cargo", executable: "cargo", args: ["--version"] },
  rustc: { tool: "rustc", executable: "rustc", args: ["--version"] },
  rustup: { tool: "rustup", executable: "rustup", args: ["--version"] },
  mise: { tool: "mise", executable: "mise", args: ["--version"] },
  asdf: { tool: "asdf", executable: "asdf", args: ["version"] },
  fnm: { tool: "fnm", executable: "fnm", args: ["--version"] },
  pyenv: { tool: "pyenv", executable: "pyenv", args: ["--version"] },
  "pyenv-win": { tool: "pyenv", executable: "pyenv", args: ["--version"] },
  volta: { tool: "volta", executable: "volta", args: ["--version"] },
  nodenv: { tool: "nodenv", executable: "nodenv", args: ["--version"] },
  rbenv: { tool: "rbenv", executable: "rbenv", args: ["--version"] },
  goenv: { tool: "goenv", executable: "goenv", args: ["--version"] },
  jenv: { tool: "jenv", executable: "jenv", args: ["--version"] },
  nvm: { tool: "nvm", executable: "nvm", args: ["version"] },
  n: { tool: "n", executable: "n", args: ["--version"] },
  go: { tool: "go", executable: "go", args: ["version"] },
  dotnet: { tool: "dotnet", executable: "dotnet", args: ["--version"] },
  php: { tool: "php", executable: "php", args: ["--version"] },
  ruby: { tool: "ruby", executable: "ruby", args: ["--version"] },
  dart: { tool: "dart", executable: "dart", args: ["--version"] },
  adb: { tool: "adb", executable: "adb", args: ["version"] },
  nvcc: { tool: "nvcc", executable: "nvcc", args: ["--version"] },
  "nvidia-smi": { tool: "nvidia-smi", executable: "nvidia-smi", args: ["--version"] },
  msbuild: { tool: "msbuild", executable: "msbuild", args: ["/version", "/nologo"] },
  gradle: { tool: "gradle", executable: "gradle", args: ["--version"] },
  mvn: { tool: "mvn", executable: "mvn", args: ["--version"] },
  brew: { tool: "brew", executable: "brew", args: ["--version"] },
  winget: { tool: "winget", executable: "winget", args: ["--version"] },
  choco: { tool: "choco", executable: "choco", args: ["--version"] },
  scoop: { tool: "scoop", executable: "scoop", args: ["--version"] },
  apt: { tool: "apt", executable: "apt", args: ["--version"] },
  "apt-get": { tool: "apt-get", executable: "apt-get", args: ["--version"] },
  dnf: { tool: "dnf", executable: "dnf", args: ["--version"] },
  pacman: { tool: "pacman", executable: "pacman", args: ["--version"] },
  zypper: { tool: "zypper", executable: "zypper", args: ["--version"] },
  apk: { tool: "apk", executable: "apk", args: ["--version"] },
  openssl: { tool: "openssl", executable: "openssl", args: ["version"] },
  psql: { tool: "psql", executable: "psql", args: ["--version"] },
  mysql: { tool: "mysql", executable: "mysql", args: ["--version"] },
  "redis-server": { tool: "redis-server", executable: "redis-server", args: ["--version"] },
  git: { tool: "git", executable: "git", args: ["--version"] },
  docker: { tool: "docker", executable: "docker", args: ["--version"] },
  podman: { tool: "podman", executable: "podman", args: ["--version"] },
  kubectl: { tool: "kubectl", executable: "kubectl", args: ["version", "--client", "--output=yaml"] },
  terraform: { tool: "terraform", executable: "terraform", args: ["version"] },
  ssh: { tool: "ssh", executable: "ssh", args: ["-V"] },
  protoc: { tool: "protoc", executable: "protoc", args: ["--version"] },
  flutter: { tool: "flutter", executable: "flutter", args: ["--version"] },
  deno: { tool: "deno", executable: "deno", args: ["--version"] },
  swift: { tool: "swift", executable: "swift", args: ["--version"] },
  scala: { tool: "scala", executable: "scala", args: ["--version"] },
  elixir: { tool: "elixir", executable: "elixir", args: ["--version"] },
  ghc: { tool: "ghc", executable: "ghc", args: ["--version"] },
  bash: { tool: "bash", executable: "bash", args: ["--version"] },
  pwsh: { tool: "pwsh", executable: "pwsh", args: ["--version"] },
  composer: { tool: "composer", executable: "composer", args: ["--version"] },
  bundle: { tool: "bundle", executable: "bundle", args: ["--version"] },
  mix: { tool: "mix", executable: "mix", args: ["--version"] },
  stack: { tool: "stack", executable: "stack", args: ["--version"] },
  wsl: { tool: "wsl", executable: "wsl", args: ["--version"] },
  zig: { tool: "zig", executable: "zig", args: ["version"] },
  nim: { tool: "nim", executable: "nim", args: ["--version"] },
  nimble: { tool: "nimble", executable: "nimble", args: ["--version"] },
  ocamlc: { tool: "ocamlc", executable: "ocamlc", args: ["-version"] },
  opam: { tool: "opam", executable: "opam", args: ["--version"] },
  dune: { tool: "dune", executable: "dune", args: ["--version"] },
  clojure: { tool: "clojure", executable: "clojure", args: ["--version"] },
  lein: { tool: "lein", executable: "lein", args: ["version"] },
  rebar3: { tool: "rebar3", executable: "rebar3", args: ["version"] },
  erl: { tool: "erl", executable: "erl", args: ["-version"] },
  julia: { tool: "julia", executable: "julia", args: ["--startup-file=no", "--version"] },
  sqlite3: { tool: "sqlite3", executable: "sqlite3", args: ["--version"] }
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

  async probeToolAtPath(
    tool: string,
    executablePath: string,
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
    if (!path.isAbsolute(executablePath)) {
      return {
        tool,
        status: "unavailable",
        durationMs: 0,
        stdout: "",
        stderr: "",
        error: "An absolute executable candidate path is required."
      };
    }
    return this.probeOperation({
      kind: "read-only-check",
      executable: executablePath,
      args: definition.args,
      cwd: workspaceRoot
    }, workspaceRoot, minimumVersion ?? definition.minimumVersion, signal);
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

const STRICT_VERSION_OUTPUT_TOOLS: ReadonlySet<string> = new Set([
  "java", "javac", "go", "php", "ruby", "dart", "flutter", "deno", "swift", "kubectl", "zig", "nim", "nimble", "ocamlc", "opam", "dune", "clojure", "lein", "rebar3", "julia", "erl"
]);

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
    conan: /Conan\s+version\s+([0-9]+(?:\.[0-9]+)+(?:[A-Za-z0-9.-]+)?)/iu,
    java: /\b(?:openjdk|java)\s+version\s+["']?([0-9]+(?:\.[0-9]+)+(?:_[0-9]+)?(?:[-+][0-9A-Za-z.-]+)?)/iu,
    javac: /\b(?:javac|Java compiler)\s+([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/iu,
    go: /\bgo\s+version\s+go([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/iu,
    php: /\bPHP\s+([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/iu,
    ruby: /\bruby\s+([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/iu,
    dart: /\bDart SDK version:\s*([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/iu,
    flutter: /^Flutter\s+([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)/imu,
    deno: /^deno\s+([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)/imu,
    swift: /\b(?:Apple )?Swift version\s+([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/iu,
    elixir: /^Elixir\s+([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)/imu,
    mix: /^Mix\s+([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)/imu,
    ghc: /version\s+([0-9]+(?:\.[0-9]+)+)\s*$/imu,
    pwsh: /^PowerShell\s+([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)/imu,
    openssl: /^OpenSSL\s+([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)/imu,
    git: /^git version\s+([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/imu,
    docker: /^Docker version\s+([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/imu,
    terraform: /^Terraform v?([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/imu,
    kubectl: /(?:gitVersion|Client Version):\s*v?([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/iu,
    psql: /\(PostgreSQL\)\s+([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/iu,
    composer: /^Composer version\s+([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/imu,
    bundle: /^Bundler version\s+([0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]+)?)/imu,
    zig: /^([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/imu,
    nim: /Nim Compiler Version\s+([0-9]+(?:\.[0-9]+)+)/iu,
    nimble: /Nimble\s+v?([0-9]+(?:\.[0-9]+)+)/iu,
    ocamlc: /^([0-9]+(?:\.[0-9]+)+)$/mu,
    opam: /^([0-9]+(?:\.[0-9]+)+)$/mu,
    dune: /^([0-9]+(?:\.[0-9]+)+)$/mu,
    clojure: /Clojure CLI version\s+([0-9]+(?:\.[0-9]+)+)/iu,
    lein: /Leiningen\s+([0-9]+(?:\.[0-9]+)+)/iu,
    rebar3: /rebar\s+([0-9]+(?:\.[0-9]+)+)/iu,
    erl: /emulator version\s+([0-9]+(?:\.[0-9]+)+)/iu,
    julia: /^julia version\s+([0-9]+(?:\.[0-9]+)+)/imu,
  };
  const match = patterns[tool]?.exec(output);
  if (match?.[1]) {
    return match[1];
  }
  // These CLIs emit multiple component/tooling versions. Never report the
  // first arbitrary number as the runtime version when its named marker is absent.
  if (STRICT_VERSION_OUTPUT_TOOLS.has(tool)) return undefined;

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
