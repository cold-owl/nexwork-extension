import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SetupPlanAction } from "../planner/types.js";
import {
  buildManagedRuntimeInstallCommand,
  buildManagedRuntimeVerificationCommand,
  isExactManagedRuntimeVersion
} from "./managedRuntime.js";
import { arePipRequirementsSafe, OperationRegistry } from "./operationRegistry.js";
import { ProcessRunner } from "./processRunner.js";
import { RecoverySnapshotManager } from "./recovery.js";
import { ToolchainProbe } from "./toolchainProbe.js";
import type { ProcessRequest, ProcessResult } from "./types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-operation-"));
  temporaryDirectories.push(directory);
  return directory;
}

function action(
  root: string,
  operation: SetupPlanAction["operation"]
): SetupPlanAction {
  return {
    id: "action",
    type: "install-dependencies",
    title: "Test action",
    explanation: "Test",
    targetWorkspace: root,
    targetProject: root,
    ecosystem: "javascript",
    risk: "medium",
    approval: "required",
    prerequisites: [],
    expectedOutcome: "Test",
    operation,
    affectedFiles: [],
    reversibility: "unknown",
    rollbackStrategy: "Test",
    diagnostic: {
      status: "informational",
      evidence: ["Test"],
      source: "planner"
    },
    excludable: false,
    optional: false,
    excluded: false,
    blockedBy: []
  };
}

async function commandDirectory(root: string): Promise<string> {
  const directory = path.join(root, "commands");
  await mkdir(directory, { recursive: true });
  return directory;
}

async function fakeCommand(
  directory: string,
  name: string,
  source: string
): Promise<void> {
  if (process.platform === "win32") {
    await writeFile(
      path.join(directory, `${name}.cmd`),
      `@echo off\r\n"%~dp0\\${name}.cjs" %*\r\n`
    );
    await writeFile(path.join(directory, `${name}.cjs`), source);
    return;
  }
  const executable = path.join(directory, name);
  await writeFile(executable, `#!/usr/bin/env node\n${source}`);
  await chmod(executable, 0o755);
}

function runner(root: string, commandDir: string, names: string[]): ProcessRunner {
  return new ProcessRunner({
    allowedExecutableNames: names,
    allowedExecutablePaths: [process.execPath],
    allowedExecutableRoots: [commandDir || root],
    pathEnv: commandDir
  });
}

function registryContext(
  root: string,
  processRunner: ProcessRunner,
  setupAction: SetupPlanAction
) {
  return {
    workspaceRoot: root,
    action: setupAction,
    processRunner,
    toolchainProbe: new ToolchainProbe({ processRunner }),
    recoveryManager: new RecoverySnapshotManager(path.join(root, "snapshots"))
  };
}

describe("managed runtime install command", () => {
  it("accepts only exact stable versions and produces fixed rustup arguments", () => {
    expect(isExactManagedRuntimeVersion("1.88.0")).toBe(true);
    expect(isExactManagedRuntimeVersion("stable")).toBe(false);
    expect(isExactManagedRuntimeVersion("1.88")).toBe(false);
    expect(isExactManagedRuntimeVersion("1.88.0; whoami")).toBe(false);
    expect(buildManagedRuntimeInstallCommand({
      entryId: "runtime.rust", manager: "rustup", tool: "rust", version: "1.88.0"
    })).toEqual({ executable: "rustup", args: ["toolchain", "install", "1.88.0", "--profile", "minimal"] });
    expect(buildManagedRuntimeInstallCommand({
      entryId: "runtime.node", manager: "fnm", tool: "node", version: "22.14.0"
    })).toEqual({ executable: "fnm", args: ["install", "22.14.0", "--progress=never"] });
    expect(buildManagedRuntimeVerificationCommand({
      entryId: "runtime.node", manager: "fnm", tool: "node", version: "22.14.0"
    })).toEqual({ executable: "fnm", args: ["exec", "--using", "22.14.0", "node", "--version"] });
    expect(buildManagedRuntimeInstallCommand({
      entryId: "runtime.python", manager: "uv", tool: "python", version: "3.12.8"
    })).toEqual({ executable: "uv", args: ["python", "install", "3.12.8", "--no-bin", "--no-progress", "--no-config"] });
    expect(buildManagedRuntimeVerificationCommand({
      entryId: "runtime.python", manager: "uv", tool: "python", version: "3.12.8"
    })).toEqual({
      executable: "uv",
      args: ["run", "--no-project", "--no-sync", "--no-python-downloads", "--no-config", "--no-env-file", "--managed-python", "--python", "3.12.8", "--", "python", "--version"]
    });
    expect(buildManagedRuntimeInstallCommand({
      entryId: "runtime.node", manager: "mise", tool: "node", version: "22.14.0"
    })).toEqual({ executable: "mise", args: ["--no-config", "install", "node@22.14.0"] });
    expect(buildManagedRuntimeVerificationCommand({
      entryId: "runtime.node", manager: "mise", tool: "node", version: "22.14.0"
    })).toEqual({
      executable: "mise",
      args: ["--no-config", "exec", "node@22.14.0", "--", "node", "--version"]
    });
    expect(buildManagedRuntimeInstallCommand({
      entryId: "runtime.python", manager: "mise", tool: "python", version: "3.12.8"
    })).toEqual({ executable: "mise", args: ["--no-config", "install", "python@3.12.8"] });
    expect(buildManagedRuntimeVerificationCommand({
      entryId: "runtime.rust", manager: "mise", tool: "rust", version: "1.88.0"
    })).toEqual({
      executable: "mise",
      args: ["--no-config", "exec", "rust@1.88.0", "--", "rustc", "--version"]
    });
    expect(() => buildManagedRuntimeInstallCommand({
      entryId: "runtime.rust", manager: "rustup", tool: "rust", version: "stable"
    })).toThrow(/exact stable semantic version/);
    expect(() => buildManagedRuntimeInstallCommand({
      entryId: "runtime.rust", manager: "rustup", tool: "rust", version: "1.88.0; whoami"
    })).toThrow(/exact stable semantic version/);
  });
});

describe("pip requirements safety", () => {
  it("rejects pip options that can override binary-only installation", () => {
    expect(arePipRequirementsSafe("requests>=2.31\n")).toBe(true);
    expect(arePipRequirementsSafe("--no-binary=:all:\nrequests==2.31\n")).toBe(false);
    expect(arePipRequirementsSafe("requests==2.31 --no-binary=:all:\n")).toBe(false);
    expect(arePipRequirementsSafe("--only-binary=:none:\nrequests==2.31\n")).toBe(false);
    expect(arePipRequirementsSafe("-r other-requirements.txt\n")).toBe(false);
    expect(arePipRequirementsSafe("example @ https://example.invalid/pkg.whl\n")).toBe(false);
  });
});

describe("OperationRegistry", () => {
  it("installs and independently verifies an exact Rust toolchain through rustup", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await fakeCommand(commands, "rustup", `
      const args = process.argv.slice(2);
      if (args[0] === "toolchain" && args[1] === "install" && args[2] === "1.88.0" &&
          args[3] === "--profile" && args[4] === "minimal") process.stdout.write("installed");
      else if (args[0] === "toolchain" && args[1] === "list") process.stdout.write("1.88.0-x86_64-unknown-linux-gnu (default)");
      else if (args[0] === "run" && args[1] === "1.88.0" && args[2] === "rustc" && args[3] === "--version") {
        process.stdout.write("rustc 1.88.0 (abc 2026-01-01)");
      } else process.exit(9);
    `);
    const setupAction = action(root, {
      kind: "managed-runtime-install", entryId: "runtime.rust", manager: "rustup", tool: "rust", version: "1.88.0", cwd: root
    });
    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, commands, ["rustup"]), setupAction)
    );
    expect(result.status).toBe("succeeded");
    expect(result.commandCompleted).toBe(true);
    expect(result.verificationStatus).toBe("verified");
    expect(result.verificationDetails).toContain("global default toolchain was not changed");
  });

  it("fails verification if rustup runs a compiler with a different version", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await fakeCommand(commands, "rustup", `
      const args = process.argv.slice(2);
      if (args[0] === "toolchain" && args[1] === "install") process.stdout.write("installed");
      else if (args[0] === "toolchain" && args[1] === "list") process.stdout.write("1.88.0-x86_64-unknown-linux-gnu");
      else if (args[0] === "run") process.stdout.write("rustc 1.87.0 (different)");
      else process.exit(9);
    `);
    const setupAction = action(root, {
      kind: "managed-runtime-install", entryId: "runtime.rust", manager: "rustup", tool: "rust", version: "1.88.0", cwd: root
    });
    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, commands, ["rustup"]), setupAction)
    );
    expect(result.status).toBe("failed");
    expect(result.commandCompleted).toBe(true);
    expect(result.verificationStatus).toBe("failed");
  });

  it("installs and verifies an exact Node.js version with fnm without switching the active version", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await fakeCommand(commands, "fnm", `
      const args = process.argv.slice(2);
      if (process.env.FNM_COREPACK_ENABLED !== undefined) process.exit(8);
      if (args[0] === "install" && args[1] === "22.14.0" && args[2] === "--progress=never") {
        process.stdout.write("installed");
      } else if (args[0] === "list") {
        process.stdout.write("v22.14.0");
      } else if (args[0] === "exec" && args[1] === "--using" && args[2] === "22.14.0" &&
          args[3] === "node" && args[4] === "--version") {
        process.stdout.write("v22.14.0");
      } else {
        process.exit(9);
      }
    `);
    const previousCorepack = process.env.FNM_COREPACK_ENABLED;
    process.env.FNM_COREPACK_ENABLED = "1";
    try {
      const setupAction = action(root, {
        kind: "managed-runtime-install",
        entryId: "runtime.node",
        manager: "fnm",
        tool: "node",
        version: "22.14.0",
        cwd: root
      });
      const result = await new OperationRegistry().execute(
        setupAction.operation,
        registryContext(root, runner(root, commands, ["fnm"]), setupAction)
      );
      expect(result.status).toBe("succeeded");
      expect(result.commandCompleted).toBe(true);
      expect(result.verificationStatus).toBe("verified");
      expect(result.verificationDetails).toContain("active shell version and PATH were not changed");
    } finally {
      if (previousCorepack === undefined) delete process.env.FNM_COREPACK_ENABLED;
      else process.env.FNM_COREPACK_ENABLED = previousCorepack;
    }
  });

  it("installs and independently verifies an exact uv-managed Python runtime without PATH changes", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await fakeCommand(commands, "uv", `
      const args = process.argv.slice(2);
      if (args[0] === "python" && args[1] === "install" && args[2] === "3.12.8" &&
          args.includes("--no-bin") && args.includes("--no-progress") && args.includes("--no-config")) {
        process.stdout.write("installed");
      } else if (args.join(" ") === "python list --only-installed --managed-python --no-config --output-format json") {
        process.stdout.write(JSON.stringify([{ implementation: "cpython", version: "3.12.8" }]));
      } else if (args.join(" ") === "run --no-project --no-sync --no-python-downloads --no-config --no-env-file --managed-python --python 3.12.8 -- python --version") {
        process.stdout.write("Python 3.12.8");
      } else {
        process.exit(9);
      }
    `);
    const setupAction = action(root, {
      kind: "managed-runtime-install",
      entryId: "runtime.python",
      manager: "uv",
      tool: "python",
      version: "3.12.8",
      cwd: root
    });
    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, commands, ["uv"]), setupAction)
    );
    expect(result.status).toBe("succeeded");
    expect(result.commandCompleted).toBe(true);
    expect(result.verificationStatus).toBe("verified");
    expect(result.verificationDetails).toContain("no global Python alias or PATH entry was created");
  });

  it("installs and verifies an exact mise runtime without loading config or selecting a default", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await fakeCommand(commands, "mise", `
      const args = process.argv.slice(2);
      if (args.join(" ") === "--no-config install node@22.14.0") {
        process.stdout.write("installed");
      } else if (args.join(" ") === "--no-config ls --installed --json") {
        process.stdout.write(JSON.stringify({ node: [{ version: "22.14.0" }] }));
      } else if (args.join(" ") === "--no-config exec node@22.14.0 -- node --version") {
        if (process.env.MISE_AUTO_INSTALL !== "0") process.exit(8);
        process.stdout.write("v22.14.0");
      } else {
        process.exit(9);
      }
    `);
    const setupAction = action(root, {
      kind: "managed-runtime-install",
      entryId: "runtime.node",
      manager: "mise",
      tool: "node",
      version: "22.14.0",
      cwd: root
    });
    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, commands, ["mise"]), setupAction)
    );
    expect(result.status).toBe("succeeded");
    expect(result.commandCompleted).toBe(true);
    expect(result.verificationStatus).toBe("verified");
    expect(result.verificationDetails).toContain("Mise was run with --no-config");
  });

  it("fails Node.js verification if fnm executes a different runtime version", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await fakeCommand(commands, "fnm", `
      const args = process.argv.slice(2);
      if (args[0] === "install") process.stdout.write("installed");
      else if (args[0] === "list") process.stdout.write("v22.14.0");
      else if (args[0] === "exec") process.stdout.write("v22.13.0");
      else process.exit(9);
    `);
    const setupAction = action(root, {
      kind: "managed-runtime-install",
      entryId: "runtime.node",
      manager: "fnm",
      tool: "node",
      version: "22.14.0",
      cwd: root
    });
    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, commands, ["fnm"]), setupAction)
    );
    expect(result.status).toBe("failed");
    expect(result.commandCompleted).toBe(true);
    expect(result.verificationStatus).toBe("failed");
  });

  it("rejects provisioning verification probes that do not match the trusted catalogue entry", async () => {
    const root = await fixture();
    const setupAction = action(root, {
      kind: "environment-provision",
      entryId: "runtime.python",
      displayName: "Python 3",
      platform: "windows",
      manager: "winget",
      packageId: "Python.Python.3.14",
      requiresElevation: false,
      probeIds: ["node"],
      cwd: root
    });
    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, "", []), setupAction)
    );
    expect(result.status).toBe("blocked");
    expect(result.error).toContain("failed input validation");
  });

  it("accepts a Deno install only with its registered runtime verification probe", () => {
    const registry = new OperationRegistry();
    const operation = {
      kind: "environment-provision" as const,
      entryId: "runtime.deno",
      displayName: "Deno",
      platform: "windows" as const,
      manager: "winget" as const,
      packageId: "DenoLand.Deno",
      requiresElevation: false,
      probeIds: ["deno"],
      cwd: "C:\\workspace",
      version: "2.1.4"
    };

    expect(registry.get("environment-provision")?.validate(operation)).toBe(true);
    expect(registry.get("environment-provision")?.validate({
      ...operation,
      probeIds: ["node"]
    })).toBe(false);
  });

  it("prevents unified Homebrew provisioning from upgrading existing formulas", async () => {
    const root = await fixture();
    const requests: ProcessRequest[] = [];
    const recordingRunner = {
      run: async (request: ProcessRequest): Promise<ProcessResult> => {
        requests.push(request);
        return {
          status: "succeeded",
          exitCode: 0,
          stdout: request.executable === "node" ? "v22.14.0" : "",
          stderr: "",
          resolvedExecutable: request.executable,
          durationMs: 1,
          startedAt: "2027-01-02T00:00:00.000Z",
          finishedAt: "2027-01-02T00:00:01.000Z",
          timedOut: false,
          cancelled: false,
          stdoutTruncated: false,
          stderrTruncated: false
        };
      }
    } as unknown as ProcessRunner;
    const setupAction = action(root, {
      kind: "environment-provision",
      entryId: "runtime.node",
      displayName: "Node.js LTS",
      platform: "macos",
      manager: "brew",
      packageId: "node",
      requiresElevation: false,
      probeIds: ["node"],
      cwd: root
    });
    const result = await new OperationRegistry().execute(
      setupAction.operation,
      {
        ...registryContext(root, recordingRunner, setupAction),
        toolchainProbe: new ToolchainProbe({ processRunner: recordingRunner })
      }
    );

    expect(result.status).toBe("succeeded");
    expect(requests[0]).toMatchObject({
      executable: "brew",
      args: ["install", "node"],
      envOverrides: { HOMEBREW_NO_INSTALL_UPGRADE: "1" }
    });
    expect(requests[1]).toMatchObject({
      executable: "node",
      args: ["--version"]
    });
  });

  it("blocks machine-scope WinGet installs unless the VS Code host is already elevated", async () => {
    const root = await fixture();
    const setupAction = action(root, {
      kind: "environment-provision",
      entryId: "runtime.php",
      displayName: "PHP 8.4 runtime",
      platform: "windows",
      manager: "winget",
      packageId: "PHP.PHP.8.4",
      requiresElevation: true,
      probeIds: ["php"],
      cwd: root
    });
    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, "", []), setupAction)
    );

    expect(result.status).toBe("blocked");
    expect(result.error).toContain("will not invoke sudo, UAC, or an elevation prompt");
    expect(result.commandCompleted).toBe(false);
  });

  it("rejects a package provider that is not an allowed alternative for the logical requirement", () => {
    const registry = new OperationRegistry();
    const operation = {
      kind: "environment-provision" as const,
      entryId: "compiler.gcc",
      catalogEntryId: "runtime.node",
      displayName: "Node.js",
      platform: "windows" as const,
      manager: "winget" as const,
      packageId: "OpenJS.NodeJS.LTS",
      requiresElevation: false,
      probeIds: ["node"],
      cwd: "C:\\workspace"
    };
    expect(registry.get("environment-provision")?.validate(operation)).toBe(false);
  });

  it("runs npm install with lifecycle scripts disabled and verifies installation", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      packageManager: "npm@10",
      dependencies: { example: "1.0.0" }
    }));
    await writeFile(path.join(root, "package-lock.json"), "{}");
    await fakeCommand(commands, "npm", `
      const fs = require("node:fs");
      const path = require("node:path");
      const args = process.argv.slice(2);
      if (args[0] === "ci") {
        if (!args.includes("--ignore-scripts")) process.exit(4);
        fs.writeFileSync(path.join(process.cwd(), "package-lock.json"), '{"changed":true}');
        process.stdout.write("installed");
      } else if (args[0] === "ls") {
        process.stdout.write("{}");
      } else if (args[0] === "--version") {
        process.stdout.write("10.0.0");
      } else {
        process.exit(5);
      }
    `);
    const processRunner = runner(root, commands, ["npm"]);
    const setupAction = action(root, {
      kind: "dependency-install",
      packageManager: "npm",
      args: ["install"],
      cwd: root
    });

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, processRunner, setupAction)
    );
    expect(result.status, result.error ?? result.verificationDetails ?? result.status).toBe("succeeded");
    expect(result.commandCompleted).toBe(true);
    expect(result.setupOperationCompleted).toBe(true);
    expect(result.verificationStatus).toBe("verified");
    expect(result.stdout).toContain("installed");
    expect(await readFile(path.join(root, "package-lock.json"), "utf8"))
      .toBe('{"changed":true}');
  });

  it("marks a successful install as failed when post-install validation fails", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      packageManager: "npm@10",
      dependencies: { example: "1.0.0" }
    }));
    await writeFile(path.join(root, "package-lock.json"), "{}");
    await fakeCommand(commands, "npm", `
      const fs = require("node:fs");
      const path = require("node:path");
      const args = process.argv.slice(2);
      if (args[0] === "ci") {
        if (!args.includes("--ignore-scripts")) process.exit(4);
        fs.writeFileSync(path.join(process.cwd(), "package-lock.json"), '{"changed":true}');
        process.stdout.write("installed");
      } else if (args[0] === "ls") {
        process.exit(7);
      } else if (args[0] === "--version") {
        process.stdout.write("10.0.0");
      } else {
        process.exit(5);
      }
    `);
    const processRunner = runner(root, commands, ["npm"]);
    const setupAction = action(root, {
      kind: "dependency-install",
      packageManager: "npm",
      args: ["install"],
      cwd: root
    });

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, processRunner, setupAction)
    );

    expect(result.status).toBe("failed");
    expect(result.commandCompleted).toBe(true);
    expect(result.setupOperationCompleted).toBe(true);
    expect(result.verificationStatus).toBe("failed");
    expect(result.verificationDetails).toContain("verification failed");
  });

  it("blocks package-manager mismatch and unsupported managers", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      packageManager: "pnpm@10"
    }));
    const setupAction = action(root, {
      kind: "dependency-install",
      packageManager: "npm",
      args: ["install"],
      cwd: root
    });
    const processRunner = runner(root, "", ["npm"]);
    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, processRunner, setupAction)
    );

    expect(result.status).toBe("blocked");
    expect(result.error).toContain("pnpm");
  });

  it.each([
      ["npm", "package-lock.json", "ls"],
      ["pnpm", "pnpm-lock.yaml", "list"],
      ["yarn", "yarn.lock", "list"],
      ["bun", "bun.lock", "pm"]
    ] as const)(
      "runs %s install with lifecycle scripts disabled",
      async (manager, lockfileName, verifyCommand) => {
        const root = await fixture();
        const commands = await commandDirectory(root);
        await writeFile(path.join(root, "package.json"), JSON.stringify({
          packageManager: `${manager}@10`,
          dependencies: { example: "1.0.0" }
        }));
        await writeFile(path.join(root, lockfileName), manager === "yarn"
          ? "# yarn lockfile v1\n"
          : "{}");
        await fakeCommand(commands, manager, `
          const fs = require("node:fs");
          const path = require("node:path");
          const args = process.argv.slice(2);
          if (args[0] === ${JSON.stringify(manager === "npm" ? "ci" : "install")}) {
            if (!args.includes("--ignore-scripts")) process.exit(4);
            fs.writeFileSync(path.join(process.cwd(), ${JSON.stringify(lockfileName)}), "updated");
            process.stdout.write("installed");
          } else if (args[0] === ${JSON.stringify(verifyCommand)}) {
            process.stdout.write("{}");
          } else if (args[0] === "--version") {
            process.stdout.write("10.0.0");
          } else {
            process.exit(5);
          }
        `);
        const setupAction = action(root, {
          kind: "dependency-install",
          packageManager: manager,
          args: ["install"],
          cwd: root
        });
        const result = await new OperationRegistry().execute(
          setupAction.operation,
          registryContext(
            root,
            runner(root, commands, [manager]),
            setupAction
          )
        );
        expect(result.status).toBe("succeeded");
        expect(result.verificationStatus).toBe("verified");
        expect(await readFile(path.join(root, lockfileName), "utf8")).toBe("updated");
      }
  );

  it("reports a failed package-manager install without claiming verification", async () => {
      const root = await fixture();
      const commands = await commandDirectory(root);
      await writeFile(path.join(root, "package.json"), JSON.stringify({
        packageManager: "npm@10"
      }));
      await writeFile(path.join(root, "package-lock.json"), "{}");
      await fakeCommand(commands, "npm", `
        const args = process.argv.slice(2);
        if (args[0] === "ci") process.exit(7);
        process.exit(5);
      `);
      const setupAction = action(root, {
        kind: "dependency-install",
        packageManager: "npm",
        args: ["install"],
        cwd: root
      });
      const result = await new OperationRegistry().execute(
        setupAction.operation,
        registryContext(root, runner(root, commands, ["npm"]), setupAction)
      );

      expect(result.status).toBe("failed");
      expect(result.commandCompleted).toBe(true);
      expect(result.setupOperationCompleted).toBe(false);
      expect(result.verificationStatus).toBe("failed");
  });

  it.each(["pip", "uv", "poetry"] as const)(
      "verifies %s dependencies in the project-local environment",
      async (manager) => {
        const root = await fixture();
        const venv = path.join(root, ".venv");
        const python = process.platform === "win32"
          ? path.join(venv, "Scripts", "python.exe")
          : path.join(venv, "bin", "python");
        await mkdir(path.dirname(python), { recursive: true });
        await writeFile(python, "fake");
        if (process.platform !== "win32") await chmod(python, 0o755);
        if (manager === "pip") {
          await writeFile(path.join(root, "requirements.txt"), "example==1.0\n");
        } else if (manager === "uv") {
          await writeFile(path.join(root, "uv.lock"), "version = 1");
        } else {
          await writeFile(path.join(root, "poetry.lock"), "content-hash = \"test\"");
        }
        class FakeProcessRunner extends ProcessRunner {
          readonly requests: ProcessRequest[] = [];
          override async run(request: ProcessRequest): Promise<ProcessResult> {
            this.requests.push(request);
            return {
              status: "succeeded",
              exitCode: 0,
              stdout: "verified",
              stderr: "",
              durationMs: 1,
              startedAt: "2026-01-01T00:00:00Z",
              finishedAt: "2026-01-01T00:00:01Z",
              timedOut: false,
              cancelled: false,
              stdoutTruncated: false,
              stderrTruncated: false
            };
          }
        }
        const fakeRunner = new FakeProcessRunner();
        const setupAction = action(root, {
          kind: "dependency-install",
          packageManager: manager,
          args: ["install"],
          cwd: root
        });
        const result = await new OperationRegistry().execute(
          setupAction.operation,
          registryContext(root, fakeRunner, setupAction)
        );
        expect(result.status).toBe("succeeded");
        expect(result.verificationStatus).toBe("verified");
        expect(fakeRunner.requests).toHaveLength(3);
        if (manager === "pip") {
          expect(fakeRunner.requests[0]?.args).toContain("-r");
        } else if (manager === "uv") {
          expect(fakeRunner.requests[0]?.args).toContain("--frozen");
        } else {
          expect(fakeRunner.requests[0]?.args).toContain("--no-root");
        }
      }
  );

  it("creates and verifies a project-local Python virtual environment", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await fakeCommand(commands, "python", `
      const fs = require("node:fs");
      const path = require("node:path");
      const args = process.argv.slice(2);
      if (args[0] === "-m" && args[1] === "venv") {
        const target = args[2];
        const scripts = path.join(target, process.platform === "win32" ? "Scripts" : "bin");
        fs.mkdirSync(scripts, { recursive: true });
        const executable = path.join(scripts, process.platform === "win32" ? "python.exe" : "python");
        fs.writeFileSync(executable, "fixture python executable");
        if (process.platform !== "win32") fs.chmodSync(executable, 0o755);
      } else {
        process.exit(5);
      }
    `);
    const processRunner = runner(root, commands, ["python"]);
    const setupAction = action(root, {
      kind: "python-virtual-environment",
      executable: "python",
      path: path.join(root, ".venv"),
      cwd: root
    });

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, processRunner, setupAction)
    );

    expect(result.status).toBe("succeeded");
    expect(result.verificationStatus).toBe("verified");
    expect(result.affectedFiles.length).toBeGreaterThan(0);
  });

  it("rejects a directory masquerading as the venv Python executable and removes the partial environment", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await fakeCommand(commands, "python", `
      const fs = require("node:fs");
      const path = require("node:path");
      const args = process.argv.slice(2);
      if (args[0] === "-m" && args[1] === "venv") {
        const target = args[2];
        const scripts = path.join(target, process.platform === "win32" ? "Scripts" : "bin");
        fs.mkdirSync(path.join(scripts, process.platform === "win32" ? "python.exe" : "python"), { recursive: true });
      } else {
        process.exit(5);
      }
    `);
    const processRunner = runner(root, commands, ["python"]);
    const setupAction = action(root, {
      kind: "python-virtual-environment",
      executable: "python",
      path: path.join(root, ".venv"),
      cwd: root
    });

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, processRunner, setupAction)
    );

    expect(result.status).toBe("failed");
    expect(result.setupOperationCompleted).toBe(false);
    expect(result.verificationStatus).toBe("failed");
    expect(result.recoveryStatus).toBe("restored");
    await expect(stat(path.join(root, ".venv"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("creates a file with snapshot-backed verification and blocks real .env writes", async () => {
    const root = await fixture();
    const processRunner = runner(root, "", []);
    const createAction = action(root, {
      kind: "file-change",
      operation: "create",
      path: path.join(root, ".env.example"),
      content: "API_URL=\n"
    });
    const createResult = await new OperationRegistry().execute(
      createAction.operation,
      registryContext(root, processRunner, createAction)
    );
    const envAction = action(root, {
      kind: "file-change",
      operation: "create",
      path: path.join(root, ".env"),
      content: "API_URL=secret\n"
    });
    const envResult = await new OperationRegistry().execute(
      envAction.operation,
      registryContext(root, processRunner, envAction)
    );

    expect(createResult.status).toBe("succeeded");
    expect(await readFile(path.join(root, ".env.example"), "utf8")).toBe("API_URL=\n");
    expect(envResult.status).toBe("blocked");
  });

  it("restricts environment-template actions to blank root .env.example files", async () => {
    const root = await fixture();
    const processRunner = runner(root, "", []);
    const valid = action(root, {
      kind: "file-change",
      operation: "create",
      path: path.join(root, ".env.example"),
      content: "API_URL=\nDATABASE_URL=\nprivateKey=\n"
    });
    valid.type = "create-environment-template";

    const validResult = await new OperationRegistry().execute(
      valid.operation,
      registryContext(root, processRunner, valid)
    );
    expect(validResult.status).toBe("succeeded");
    expect(await readFile(path.join(root, ".env.example"), "utf8")).toBe("API_URL=\nDATABASE_URL=\nprivateKey=\n");

    const secretValue = action(root, {
      kind: "file-change",
      operation: "create",
      path: path.join(root, ".env.example"),
      content: "API_KEY=not-blank\n"
    });
    secretValue.type = "create-environment-template";

    const nestedPath = action(root, {
      kind: "file-change",
      operation: "create",
      path: path.join(root, "config", ".env.example"),
      content: "API_KEY=\n"
    });
    nestedPath.type = "create-environment-template";

    const duplicateNames = action(root, {
      kind: "file-change",
      operation: "create",
      path: path.join(root, ".env.example"),
      content: "API_URL=\napi_url=\n"
    });
    duplicateNames.type = "create-environment-template";

    const overwrite = action(root, {
      kind: "file-change",
      operation: "update",
      path: path.join(root, ".env.example"),
      content: "API_URL=\n"
    });
    overwrite.type = "create-environment-template";

    const invalidResults = await Promise.all(
      [secretValue, nestedPath, overwrite, duplicateNames].map((candidate) =>
        new OperationRegistry().execute(
          candidate.operation,
          registryContext(root, processRunner, candidate)
        )
      )
    );
    expect(invalidResults.every((result) => result.status === "blocked")).toBe(true);
  });

  it("blocks concurrent file modifications before overwrite", async () => {
    const root = await fixture();
    const target = path.join(root, "config.json");
    await writeFile(target, "original");
    class ConcurrentRecoveryManager extends RecoverySnapshotManager {
      override async createSnapshot(
        workspaceRoot: string,
        filePath: string,
        workspaceId: string
      ) {
        const snapshot = await super.createSnapshot(workspaceRoot, filePath, workspaceId);
        await writeFile(filePath, "concurrent");
        return snapshot;
      }
    }
    const setupAction = action(root, {
      kind: "file-change",
      operation: "update",
      path: target,
      content: "approved"
    });
    const context = registryContext(root, runner(root, "", []), setupAction);
    context.recoveryManager = new ConcurrentRecoveryManager(path.join(root, "snapshots"));

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      context
    );

    expect(result.status).toBe("blocked");
    expect(await readFile(target, "utf8")).toBe("concurrent");
  });

  it("configures CMake in a project-local build directory", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await writeFile(path.join(root, "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.20)");
    await fakeCommand(commands, "cmake", `
      const fs = require("node:fs");
      const path = require("node:path");
      const args = process.argv.slice(2);
      const build = args[args.indexOf("-B") + 1];
      fs.mkdirSync(build, { recursive: true });
      fs.writeFileSync(path.join(build, "CMakeCache.txt"), "CMAKE_PROJECT_NAME=test");
    `);
    const processRunner = runner(root, commands, ["cmake"]);
    const buildDirectory = path.join(root, "build");
    const setupAction = action(root, {
      kind: "cmake-configure",
      executable: "cmake",
      args: ["-S", root, "-B", buildDirectory],
      cwd: root,
      buildDirectory
    });

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, processRunner, setupAction)
    );

    expect(result.status).toBe("succeeded");
    expect(result.verificationStatus).toBe("verified");
    expect(await readFile(path.join(buildDirectory, "CMakeCache.txt"), "utf8"))
      .toContain("CMAKE_PROJECT_NAME");
  });

  it("validates an actual CMake build exit status", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await mkdir(path.join(root, "build"), { recursive: true });
    await fakeCommand(commands, "cmake", `
      const fs = require("node:fs");
      const path = require("node:path");
      const args = process.argv.slice(2);
      if (args[0] !== "--build") process.exit(5);
      fs.writeFileSync(path.join(args[1], process.platform === "win32" ? "app.exe" : "app"), "bin");
      process.stdout.write("build completed");
    `);
    const processRunner = runner(root, commands, ["cmake"]);
    const setupAction = action(root, {
      kind: "build-validation",
      executable: "cmake",
      args: ["--build", "build"],
      cwd: root
    });

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, processRunner, setupAction)
    );

    expect(result.status).toBe("succeeded");
    expect(result.verificationStatus).toBe("verified");
  });

  it("runs an explicitly approved project script through structured arguments", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      scripts: { build: "echo build" }
    }));
    await fakeCommand(commands, "npm", `
      const args = process.argv.slice(2);
      if (args[0] !== "run" || args[1] !== "build") process.exit(5);
      process.stdout.write("build script completed");
    `);
    const setupAction = action(root, {
      kind: "script-run",
      packageManager: "npm",
      script: "build",
      cwd: root
    });

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, commands, ["npm"]), setupAction)
    );

    expect(result.status).toBe("succeeded");
    expect(result.verificationStatus).toBe("verified");
  });

  it("rejects workspace traversal targets", async () => {
    const root = await fixture();
    const outside = path.join(path.dirname(root), "outside.txt");
    await writeFile(outside, "outside");
    temporaryDirectories.push(outside);
    const setupAction = action(root, {
      kind: "file-change",
      operation: "create",
      path: outside,
      content: "blocked"
    });

    await expect(new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, "", []), setupAction)
    )).rejects.toThrow("outside the workspace");
  });

  it.runIf(process.platform !== "win32")(
    "rejects symlink targets before file writes",
    async () => {
      const root = await fixture();
      const outside = path.join(path.dirname(root), "outside-symlink.txt");
      await writeFile(outside, "outside");
      temporaryDirectories.push(outside);
      const target = path.join(root, "linked.txt");
      await symlink(outside, target);
      const setupAction = action(root, {
        kind: "file-change",
        operation: "update",
        path: target,
        content: "blocked"
      });

      await expect(new OperationRegistry().execute(
        setupAction.operation,
        registryContext(root, runner(root, "", []), setupAction)
      )).rejects.toThrow("Symbolic-link targets are unsupported");
      expect(await readFile(outside, "utf8")).toBe("outside");
    }
  );

  it("rejects symlinks to another file inside the workspace", async ({ skip }) => {
    const root = await fixture();
    const real = path.join(root, "real.txt");
    const link = path.join(root, "linked.txt");
    await writeFile(real, "original");
    try {
      await symlink(real, link);
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
      if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP" || code === "ENOSYS") {
        skip();
      }
      throw error;
    }
    const setupAction = action(root, {
      kind: "file-change",
      operation: "update",
      path: link,
      content: "changed"
    });

    await expect(new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, "", []), setupAction)
    )).rejects.toThrow("Symbolic-link targets are unsupported");
    expect(await readFile(real, "utf8")).toBe("original");
  });

  it.each([
    "-r other.txt",
    "-c constraints.txt",
    "--index-url https://evil.example/simple",
    "--extra-index-url https://evil.example/simple",
    "-e .",
    "git+https://example.com/repo.git",
    "pkg @ https://example.com/pkg.whl"
  ])("blocks unsafe pip requirement entry: %s", async (entry) => {
    const root = await fixture();
    const venv = path.join(root, ".venv");
    const python = process.platform === "win32"
      ? path.join(venv, "Scripts", "python.exe")
      : path.join(venv, "bin", "python");
    await mkdir(path.dirname(python), { recursive: true });
    await writeFile(python, "fake");
    await writeFile(path.join(root, "requirements.txt"), `${entry}\n`);
    const setupAction = action(root, {
      kind: "dependency-install",
      packageManager: "pip",
      args: ["install"],
      cwd: root
    });

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, "", []), setupAction)
    );
    expect(result.status).toBe("blocked");
  });

  it("blocks .env.local writes while allowing .env.template", async () => {
    const root = await fixture();
    const localEnv = action(root, {
      kind: "file-change",
      operation: "create",
      path: path.join(root, ".env.local"),
      content: "SECRET=1\n"
    });
    const templateEnv = action(root, {
      kind: "file-change",
      operation: "create",
      path: path.join(root, ".env.template"),
      content: "SECRET=\n"
    });

    const localResult = await new OperationRegistry().execute(
      localEnv.operation,
      registryContext(root, runner(root, "", []), localEnv)
    );
    const templateResult = await new OperationRegistry().execute(
      templateEnv.operation,
      registryContext(root, runner(root, "", []), templateEnv)
    );

    expect(localResult.status).toBe("blocked");
    expect(templateResult.status).toBe("succeeded");
  });

  it("restores deleted lockfile accurately when JS install fails", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      packageManager: "npm@10"
    }));
    await writeFile(path.join(root, "package-lock.json"), '{"lockfileVersion":3}');
    await fakeCommand(commands, "npm", `
      const fs = require("node:fs");
      const path = require("node:path");
      fs.rmSync(path.join(process.cwd(), "package-lock.json"));
      process.exit(9);
    `);
    const setupAction = action(root, {
      kind: "dependency-install",
      packageManager: "npm",
      args: ["install"],
      cwd: root
    });

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, commands, ["npm"]), setupAction)
    );
    expect(result.status).toBe("failed");
    expect(result.recoveryStatus).toBe("partial");
    expect(await readFile(path.join(root, "package-lock.json"), "utf8"))
      .toBe('{"lockfileVersion":3}');
  });

  it("reports unchanged lockfile honestly when JS install fails without touching it", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      packageManager: "npm@10"
    }));
    await writeFile(path.join(root, "package-lock.json"), '{"lockfileVersion":3}');
    await fakeCommand(commands, "npm", `process.exit(9);`);
    const setupAction = action(root, {
      kind: "dependency-install",
      packageManager: "npm",
      args: ["install"],
      cwd: root
    });

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      registryContext(root, runner(root, commands, ["npm"]), setupAction)
    );
    expect(result.status).toBe("failed");
    expect(result.recoveryStatus).toBe("partial");
    expect(result.recoveryDetails).toContain("unchanged");
  });

  it("forwards cancellation signal into validation-backed script execution", async () => {
    const root = await fixture();
    const commands = await commandDirectory(root);
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      scripts: { slow: "node -e setTimeout(()=>{},5000)" }
    }));
    await fakeCommand(commands, "npm", `setTimeout(() => {}, 5000);`);
    const setupAction = action(root, {
      kind: "script-run",
      packageManager: "npm",
      script: "slow",
      cwd: root
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);

    const result = await new OperationRegistry().execute(
      setupAction.operation,
      {
        ...registryContext(root, runner(root, commands, ["npm"]), setupAction),
        signal: controller.signal
      }
    );
    expect(result.status).toBe("cancelled");
  });
});
