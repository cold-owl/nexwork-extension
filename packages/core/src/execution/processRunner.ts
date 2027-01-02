import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  ProcessRequest,
  ProcessResult,
  ProcessStatus
} from "./types.js";

export interface ProcessRunnerOptions {
  allowedExecutableNames?: readonly string[];
  allowedExecutablePaths?: readonly string[];
  allowedExecutableRoots?: readonly string[];
  allowedExecutableValidator?: (resolvedPath: string) => boolean;
  trustedExecutableRoots?: readonly string[];
  envAllowlist?: readonly string[];
  blockedArgumentPatterns?: readonly string[];
  timeoutMs?: number;
  outputLimitBytes?: number;
  pathEnv?: string;
  platform?: NodeJS.Platform;
  nodeExecutable?: string;
  now?: () => Date;
}

export interface ResolvedExecutable {
  executable: string;
  argsPrefix: string[];
}

const DEFAULT_EXECUTABLE_NAMES = [
  "node",
  "nodejs",
  "python",
  "python3",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "pip",
  "uv",
  "poetry",
  "gcc",
  "g++",
  "clang",
  "clang++",
  "cl",
  "cmake",
  "ninja",
  "make",
  "conan",
  "java",
  "javac",
  "cargo",
  "rustc",
  "rustup",
  "mise",
  "asdf",
  "fnm",
  "pyenv",
  "volta",
  "nodenv",
  "rbenv",
  "goenv",
  "jenv",
  "nvm",
  "n",
  "go",
  "dotnet",
  "php",
  "ruby",
  "dart",
  "adb",
  "nvcc",
  "nvidia-smi",
  "msbuild",
  "gradle",
  "mvn",
  "brew",
  "winget",
  "choco",
  "scoop",
  "apt",
  "apt-get",
  "dnf",
  "pacman",
  "zypper",
  "apk",
  "openssl",
  "psql",
  "mysql",
  "redis-server",
  "git",
  "docker",
  "podman",
  "kubectl",
  "terraform",
  "ssh",
  "protoc",
  "flutter",
  "deno",
  "swift",
  "scala",
  "elixir",
  "ghc",
  "bash",
  "pwsh",
  "composer",
  "bundle",
  "mix",
  "stack",
  "wsl",
  "sqlite3",
  "zig",
  "nim",
  "nimble",
  "ocamlc",
  "opam",
  "dune",
  "clojure",
  "clj",
  "lein",
  "rebar3",
  "julia",
  "erl"
] as const;

const DEFAULT_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "SystemRoot",
  "WINDIR",
  "PATHEXT",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "INCLUDE",
  "LIB",
  "LIBPATH",
  "VSINSTALLDIR",
  "VCINSTALLDIR",
  "WindowsSdkDir",
  "WindowsSDKVersion",
  "VSCMD_VER",
  "VisualStudioVersion"
] as const;

const ALLOWED_ENV_OVERRIDES = [
  "PIP_NO_INPUT",
  "PIP_DISABLE_PIP_VERSION_CHECK",
  "UV_PROJECT_ENVIRONMENT",
  "POETRY_VIRTUALENVS_IN_PROJECT",
  "POETRY_VIRTUALENVS_CREATE",
  "HOMEBREW_NO_INSTALL_UPGRADE",
  "MISE_AUTO_INSTALL"
] as const;

const BLOCKED_ARGUMENTS_BY_EXECUTABLE: Readonly<Record<string, readonly string[]>> = {
  node: ["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--loader", "--experimental-loader"],
  nodejs: ["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--loader", "--experimental-loader"],
  bun: ["-e", "--eval", "-p", "--print", "-r", "--require", "--preload"],
  python: ["-c"],
  python3: ["-c"],
  py: ["-c"],
  bash: ["-c"],
  sh: ["-c"],
  dash: ["-c"],
  zsh: ["-c"],
  pwsh: ["-c", "-command", "-enc", "-encodedcommand"],
  powershell: ["-c", "-command", "-enc", "-encodedcommand"],
  cmd: ["/c", "/k"],
  ruby: ["-e"],
  perl: ["-e"],
  php: ["-r"],
  lua: ["-e"],
  julia: ["-e", "--eval"],
  rscript: ["-e"],
  elixir: ["-e", "--eval"],
  erl: ["-eval"],
  deno: ["eval"]
} as const;

export function defaultTrustedExecutableRoots(): readonly string[] {
  const roots = [
    "/usr/local/bin",
    "/usr/bin",
    "/usr/sbin",
    "/bin",
    "/sbin",
    "/opt",
    "/opt/homebrew/bin",
    "/home/linuxbrew/.linuxbrew",
    "/opt/local/bin",
    process.env.SystemRoot,
    process.env.WINDIR,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.ProgramData
  ].filter((value): value is string => typeof value === "string");
  return [...new Set(roots.map((root) => path.resolve(root)))];
}

export class UntrustedExecutableError extends Error {
  constructor(readonly resolvedExecutable: string) {
    super(
      `Blocked by security policy: executable ${resolvedExecutable} was found, but its directory is outside Nexwork's trusted executable roots. ` +
      "Nexwork does not automatically trust %APPDATA%, %LOCALAPPDATA%, MSYS2, or arbitrary workspace executables. " +
      "To trust this tool, add its containing directory to the user-level VS Code setting `nexwork.trustedExecutableRoots` after verifying the directory contents. This setting is machine-scoped and cannot be supplied by a workspace."
    );
    this.name = "UntrustedExecutableError";
  }
}

export class ProcessRunner {
  constructor(private readonly options: ProcessRunnerOptions = {}) {}

  async run(request: ProcessRequest): Promise<ProcessResult> {
    const startedAt = (this.options.now?.() ?? new Date()).toISOString();
    const startTime = Date.now();
    try {
      validateProcessRequest(request);
      await validateWorkingDirectory(request.workspaceRoot, request.cwd);
      const pathEnv = this.options.pathEnv ?? process.env.PATH;
      const resolved = await resolveExecutablePath(request.executable, {
        allowedExecutableNames: this.options.allowedExecutableNames ?? DEFAULT_EXECUTABLE_NAMES,
        allowedExecutablePaths: this.options.allowedExecutablePaths ?? [process.execPath],
        allowedExecutableRoots: this.options.allowedExecutableRoots ?? [],
        ...(this.options.allowedExecutableValidator
          ? { allowedExecutableValidator: this.options.allowedExecutableValidator }
          : {}),
        trustedExecutableRoots:
          this.options.trustedExecutableRoots ??
          (this.options.allowedExecutableRoots?.length
            ? this.options.allowedExecutableRoots
            : defaultTrustedExecutableRoots()),
        ...(pathEnv !== undefined ? { pathEnv } : {}),
        platform: this.options.platform ?? process.platform,
        nodeExecutable: this.options.nodeExecutable ?? process.execPath
      });
      const args = [...resolved.argsPrefix, ...request.args];
      validateArguments(
        args,
        this.options.blockedArgumentPatterns ?? blockedArgumentsForExecutable(request.executable),
        request.executable
      );
      const result = await spawnProcess({
        executable: resolved.executable,
        args,
        cwd: request.cwd,
        timeoutMs: request.timeoutMs ?? this.options.timeoutMs ?? 10_000,
        outputLimitBytes: request.outputLimitBytes ??
          this.options.outputLimitBytes ??
          64 * 1024,
        ...(request.signal ? { signal: request.signal } : {}),
        env: createAllowedEnvironment(
          request.envAllowlist ?? this.options.envAllowlist ?? DEFAULT_ENV_ALLOWLIST,
          request.envOverrides
        )
      });
      return {
        ...result,
        resolvedExecutable: resolved.executable,
        durationMs: Date.now() - startTime,
        startedAt,
        finishedAt: (this.options.now?.() ?? new Date()).toISOString()
      };
    } catch (error) {
      const status = classifyRequestError(error);
      return {
        status,
        stdout: "",
        stderr: "",
        ...(error instanceof UntrustedExecutableError
          ? { resolvedExecutable: error.resolvedExecutable }
          : {}),
        durationMs: Date.now() - startTime,
        startedAt,
        finishedAt: (this.options.now?.() ?? new Date()).toISOString(),
        error: error instanceof Error ? error.message : "Process request failed",
        timedOut: false,
        cancelled: false,
        stdoutTruncated: false,
        stderrTruncated: false
      };
    }
  }
}

export async function resolveExecutablePath(
  executable: string,
  options: ProcessRunnerOptions
): Promise<ResolvedExecutable> {
  const allowedNames = options.allowedExecutableNames ?? DEFAULT_EXECUTABLE_NAMES;
  const allowedPaths = options.allowedExecutablePaths ?? [process.execPath];
  const allowedRoots = options.allowedExecutableRoots ?? [];
  const trustedRoots = options.trustedExecutableRoots ??
    options.allowedExecutableRoots ??
    defaultTrustedExecutableRoots();
  const platform = options.platform ?? process.platform;
  const nodeExecutable = options.nodeExecutable ?? process.execPath;
  const [canonicalAllowedPaths, canonicalAllowedRoots, canonicalTrustedRoots] = await Promise.all([
    canonicalizeConfiguredPaths(allowedPaths),
    canonicalizeConfiguredPaths(allowedRoots),
    canonicalizeConfiguredPaths(trustedRoots)
  ]);

  if (path.isAbsolute(executable)) {
    let resolved: string;
    try {
      resolved = await fs.realpath(executable);
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") {
        throw new Error("Executable path does not exist.");
      }
      throw error;
    }
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      throw new Error("Executable path is not a file.");
    }
    const allowed = canonicalAllowedPaths.some((allowedPath) =>
      pathsEqual(allowedPath, resolved, platform)
    ) || canonicalAllowedRoots.some((root) => isWithinRoot(root, resolved)) ||
      (options.allowedExecutableValidator?.(resolved) ?? false);
    if (!allowed) {
      throw new Error("Executable path is not in the allowed executable set.");
    }
    return resolveExecutableFile(resolved, nodeExecutable, canonicalTrustedRoots);
  }

  if (!allowedNames.includes(executable)) {
    throw new Error(`Executable ${executable} is not allowlisted.`);
  }
  const candidate = await findExecutableOnPath(
    executable,
    options.pathEnv ?? process.env.PATH,
    platform
  );
  if (!candidate) {
    throw new Error(`Executable ${executable} was not found.`);
  }
  const trusted = canonicalAllowedPaths.some((allowedPath) =>
    pathsEqual(allowedPath, candidate, platform)
  ) || canonicalTrustedRoots.some((root) => isWithinRoot(root, candidate));
  if (!trusted) {
    throw new UntrustedExecutableError(candidate);
  }
  return resolveExecutableFile(candidate, nodeExecutable, canonicalTrustedRoots);
}

async function canonicalizeConfiguredPaths(paths: readonly string[]): Promise<string[]> {
  return Promise.all(paths.map(async (candidate) => {
    try {
      return await fs.realpath(candidate);
    } catch {
      // Nonexistent configured roots cannot authorize a resolved executable,
      // but retaining their normalized path keeps the check deterministic.
      return path.resolve(candidate);
    }
  }));
}

export async function validateWorkingDirectory(
  workspaceRoot: string,
  cwd: string
): Promise<void> {
  const workspaceRealPath = await fs.realpath(workspaceRoot);
  const cwdRealPath = await fs.realpath(cwd);
  if (!isWithinRoot(workspaceRealPath, cwdRealPath)) {
    throw new Error("Working directory is outside the workspace.");
  }
  const stat = await fs.stat(cwdRealPath);
  if (!stat.isDirectory()) {
    throw new Error("Working directory is not a directory.");
  }
}

export function blockedArgumentsForExecutable(executable: string): readonly string[] {
  return BLOCKED_ARGUMENTS_BY_EXECUTABLE[normalizedExecutableName(executable)] ?? [];
}

function normalizedExecutableName(executable: string): string {
  const basename = executable.split(/[\\/]/u).filter(Boolean).at(-1) ?? executable;
  return basename.toLowerCase().replace(/\.(?:exe|cmd|bat)$/u, "");
}

function isBlockedArgument(
  argument: string,
  pattern: string,
  executableName: string
): boolean {
  const arg = argument.toLowerCase();
  const blocked = pattern.toLowerCase();
  if (arg === blocked) return true;

  // Long option values may be attached with '=' or ':' instead of a separate token.
  if (blocked.startsWith("--") &&
      (arg.startsWith(`${blocked}=`) || arg.startsWith(`${blocked}:`))) {
    return true;
  }
  if (blocked.startsWith("-") && !blocked.startsWith("--") &&
      arg.startsWith(blocked) && arg.length > blocked.length) {
    return true;
  }
  if (blocked.startsWith("/") && arg.startsWith(blocked) && arg.length > blocked.length) {
    return true;
  }

  // POSIX shells accept grouped short options; -ic and -xc both contain -c.
  const isPosixShell = ["bash", "sh", "dash", "zsh"].includes(executableName);
  if (isPosixShell && blocked === "-c" && /^-[^-]*c/u.test(arg)) {
    return true;
  }
  // PowerShell accepts abbreviated parameter names and ':'-attached values.
  if (["pwsh", "powershell"].includes(executableName) &&
      (arg.startsWith("-command:") || arg.startsWith("-encodedcommand:"))) {
    return true;
  }
  return false;
}

export function validateArguments(
  args: readonly string[],
  blockedPatterns: readonly string[] = [],
  executable = ""
): void {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    throw new Error("Arguments must be an array of strings.");
  }
  const executableName = normalizedExecutableName(executable);
  for (const arg of args) {
    if (arg.includes("\0")) {
      throw new Error("Arguments cannot contain null bytes.");
    }
    if (blockedPatterns.some((pattern) => isBlockedArgument(arg, pattern, executableName))) {
      throw new Error(`Argument ${arg} is blocked by the process policy.`);
    }
  }
}

export function redactSecrets(text: string): string {
  return text
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/giu, "$1[REDACTED]")
    .replace(
      /((?:api[_-]?key|access[_-]?key|secret[_-]?key|token|secret|password|passwd|authorization|npm_token|github_token|gh_token|aws_secret_access_key|aws_session_token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "$1[REDACTED]"
    )
    .replace(/(--(?:token|password|api-key|auth-token)\s+)([^\s]+)/giu, "$1[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:/\s]+:)[^@\s]+(@)/giu, "$1[REDACTED]$2")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/gu, "[REDACTED]");
}

function validateProcessRequest(request: ProcessRequest): void {
  if (!request.executable || typeof request.executable !== "string") {
    throw new Error("An executable is required.");
  }
  if (!request.cwd || !request.workspaceRoot) {
    throw new Error("Workspace and working directories are required.");
  }
  validateArguments(request.args);
  if (request.timeoutMs !== undefined &&
      (!Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0)) {
    throw new Error("Timeout must be a positive number.");
  }
  if (request.outputLimitBytes !== undefined &&
      (!Number.isFinite(request.outputLimitBytes) || request.outputLimitBytes <= 0)) {
    throw new Error("Output limit must be a positive number.");
  }
}

async function resolveExecutableFile(
  executablePath: string,
  nodeExecutable: string,
  trustedExecutableRoots: readonly string[]
): Promise<ResolvedExecutable> {
  const extension = path.extname(executablePath).toLowerCase();
  if (extension === ".cmd" || extension === ".bat") {
    if (extension === ".bat") {
      throw new Error("Batch executables are unsupported without a shell.");
    }
    return parseCmdExecutable(executablePath, nodeExecutable, trustedExecutableRoots);
  }
  if (extension === ".ps1") {
    throw new Error("PowerShell scripts are unsupported.");
  }
  if (extension === ".js" || extension === ".cjs" || extension === ".mjs") {
    return {
      executable: nodeExecutable,
      argsPrefix: [executablePath]
    };
  }
  return {
    executable: executablePath,
    argsPrefix: []
  };
}

async function parseCmdExecutable(
  executablePath: string,
  nodeExecutable: string,
  trustedExecutableRoots: readonly string[]
): Promise<ResolvedExecutable> {
  const text = await fs.readFile(executablePath, "utf8");
  const matches = [...text.matchAll(
    /(?:%~dp0|%dp0%)\\([^"'\r\n]+?\.(?:js|cjs|mjs|exe))/giu
  )];
  const match = matches.find((candidate) =>
    /(?:cli|pnpm|yarn)/iu.test(candidate[1] ?? "")
  ) ?? matches[0];
  if (!match) {
    throw new Error("The .cmd executable did not resolve to a supported script.");
  }
  const scriptPath = path.resolve(path.dirname(executablePath), match[1]?.replace(/\\/gu, path.sep) ?? "");
  const realPath = await fs.realpath(scriptPath);
  if (!trustedExecutableRoots.some((root) => isWithinRoot(root, realPath))) {
    throw new UntrustedExecutableError(realPath);
  }
  const stat = await fs.stat(realPath);
  if (!stat.isFile()) {
    throw new Error("The .cmd script path is not a file.");
  }
  const targetExtension = path.extname(realPath).toLowerCase();
  if (targetExtension === ".exe") {
    return {
      executable: realPath,
      argsPrefix: []
    };
  }
  return {
    executable: nodeExecutable,
    argsPrefix: [realPath]
  };
}

async function findExecutableOnPath(
  executable: string,
  pathEnv: string | undefined,
  platform: NodeJS.Platform
): Promise<string | undefined> {
  if (!pathEnv) {
    return undefined;
  }
  const paths = pathEnv.split(platform === "win32" ? ";" : ":")
    .filter(Boolean);
  const extensions = platform === "win32"
    ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")
    : [""];
  for (const directory of paths) {
    for (const extension of extensions) {
      const candidate = path.join(directory, executable + extension.toLowerCase());
      try {
        const realPath = await fs.realpath(candidate);
        const stat = await fs.stat(realPath);
        if (stat.isFile()) {
          return realPath;
        }
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

function pathsEqual(left: string, right: string, platform: NodeJS.Platform): boolean {
  return platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function createAllowedEnvironment(
  allowlist: readonly string[],
  overrides?: Readonly<Record<string, string>>
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of allowlist) {
    const value = process.env[key];
    if (value !== undefined) {
      environment[key] = value;
    }
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (ALLOWED_ENV_OVERRIDES.includes(key as (typeof ALLOWED_ENV_OVERRIDES)[number])) {
        environment[key] = value;
      }
    }
  }
  return environment;
}

async function spawnProcess(request: {
  executable: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  outputLimitBytes: number;
  signal?: AbortSignal;
  env: NodeJS.ProcessEnv;
}): Promise<Omit<ProcessResult, "resolvedExecutable" | "durationMs" | "startedAt" | "finishedAt">> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let streamDrainTimer: ReturnType<typeof setTimeout> | undefined;
    let terminating = false;
    let child;
    try {
      child = spawn(request.executable, request.args, {
        cwd: request.cwd,
        env: request.env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      resolve(processErrorResult(error, stdout, stderr));
      return;
    }

    const closeStreams = (): void => {
      try {
        child.stdout?.destroy();
      } catch {
        // Ignore stream cleanup failures.
      }
      try {
        child.stderr?.destroy();
      } catch {
        // Ignore stream cleanup failures.
      }
    };

    const finish = (status: ProcessStatus, exitCode?: number, error?: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (streamDrainTimer) {
        clearTimeout(streamDrainTimer);
      }
      request.signal?.removeEventListener("abort", abort);
      resolve({
        status,
        ...(exitCode !== undefined ? { exitCode } : {}),
        stdout,
        stderr,
        ...(error ? { error } : {}),
        timedOut,
        cancelled,
        stdoutTruncated,
        stderrTruncated
      });
    };

    const terminate = (): void => {
      if (terminating || settled) {
        return;
      }
      terminating = true;
      const pid = child.pid;
      const forceKillFallback = (): void => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may already have exited.
        }
      };

      if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
        // Note: Not a Windows Job Object or OS sandbox. taskkill /T /F terminates
        // the spawned process tree without invoking cmd.exe.
        terminateWindowsProcessTree(pid, forceKillFallback);
      } else if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          forceKillFallback();
        }
      } else {
        forceKillFallback();
      }

      // Ensure lingering inherited stdio handles cannot hang completion forever.
      streamDrainTimer = setTimeout(() => {
        if (!settled) {
          closeStreams();
          finish(cancelled ? "cancelled" : timedOut ? "timed-out" : "process-error");
        }
      }, 2_000);
      streamDrainTimer.unref?.();
    };

    const abort = (): void => {
      if (!settled) {
        cancelled = true;
        terminate();
      }
    };
    const timeout = setTimeout(() => {
      if (!settled) {
        timedOut = true;
        terminate();
      }
    }, request.timeoutMs);

    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) {
      abort();
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      const result = appendLimited(stdout, chunk.toString("utf8"), request.outputLimitBytes);
      stdout = result.text;
      stdoutTruncated ||= result.truncated;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const result = appendLimited(stderr, chunk.toString("utf8"), request.outputLimitBytes);
      stderr = result.text;
      stderrTruncated ||= result.truncated;
    });
    child.on("error", (error) => {
      const code = isRecord(error) ? error.code : undefined;
      if (code === "ENOENT") {
        finish("missing-executable", undefined, error.message);
      } else if (code === "EACCES") {
        finish("permission-error", undefined, error.message);
      } else {
        finish("process-error", undefined, error.message);
      }
    });
    child.on("close", (exitCode) => {
      if (cancelled) {
        finish("cancelled", exitCode ?? undefined);
      } else if (timedOut) {
        finish("timed-out", exitCode ?? undefined);
      } else if (exitCode === 0) {
        finish("succeeded", exitCode);
      } else {
        finish("failed", exitCode ?? undefined);
      }
    });
  });
}

function terminateWindowsProcessTree(pid: number, fallback: () => void): void {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  const taskkill = path.join(systemRoot, "System32", "taskkill.exe");
  try {
    const killer = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
      stdio: "ignore"
    });
    let fallbackCalled = false;
    const runFallback = (): void => {
      if (!fallbackCalled) {
        fallbackCalled = true;
        fallback();
      }
    };
    killer.on("error", runFallback);
    killer.on("close", (code) => {
      if (code !== 0) {
        runFallback();
      }
    });
    killer.unref?.();
  } catch {
    fallback();
  }
}

function appendLimited(
  current: string,
  chunk: string,
  limit: number
): { text: string; truncated: boolean } {
  const combined = current + chunk;
  if (Buffer.byteLength(combined, "utf8") <= limit) {
    return { text: combined, truncated: false };
  }
  const truncated = Buffer.from(combined, "utf8").subarray(0, limit).toString("utf8");
  return { text: truncated, truncated: true };
}

function processErrorResult(
  error: unknown,
  stdout: string,
  stderr: string
): Omit<ProcessResult, "resolvedExecutable" | "durationMs" | "startedAt" | "finishedAt"> {
  const code = isRecord(error) ? error.code : undefined;
  const status = code === "ENOENT"
    ? "missing-executable"
    : code === "EACCES"
      ? "permission-error"
      : "process-error";
  return {
    status,
    stdout,
    stderr,
    error: error instanceof Error ? error.message : "Process spawn failed",
    timedOut: false,
    cancelled: false,
    stdoutTruncated: false,
    stderrTruncated: false
  };
}

function classifyRequestError(error: unknown): ProcessStatus {
  if (error instanceof UntrustedExecutableError) {
    return "blocked-by-policy";
  }
  const code = isRecord(error) ? error.code : undefined;
  if (code === "ENOENT") {
    return "missing-executable";
  }
  if (code === "EACCES") {
    return "permission-error";
  }
  if (error instanceof Error && error.message.includes("was not found")) {
    return "missing-executable";
  }
  if (error instanceof Error && error.message.includes("does not exist")) {
    return "invalid-request";
  }
  if (error instanceof Error &&
      (error.message.includes("Argument") ||
       error.message.includes("Executable") ||
       error.message.includes("Working directory") ||
       error.message.includes("Timeout") ||
       error.message.includes("Output limit"))) {
    return "invalid-request";
  }
  return "process-error";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
