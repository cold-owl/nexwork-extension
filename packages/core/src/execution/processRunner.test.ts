import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ProcessRunner,
  blockedArgumentsForExecutable,
  defaultTrustedExecutableRoots,
  redactSecrets,
  resolveExecutablePath,
  validateArguments
} from "./processRunner.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-process-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function script(root: string, source: string): Promise<string> {
  const scriptPath = path.join(root, "fake.cjs");
  await writeFile(scriptPath, source);
  return scriptPath;
}

function runner(): ProcessRunner {
  return new ProcessRunner({
    allowedExecutablePaths: [process.execPath],
    allowedExecutableNames: ["node", "missing"],
    pathEnv: "",
    now: () => new Date("2026-01-01T00:00:00Z")
  });
}

describe("ProcessRunner", () => {
  it("trusts only the documented multi-user Linuxbrew prefix by default", () => {
    const roots = defaultTrustedExecutableRoots().map((root) => path.resolve(root));
    expect(roots).toContain(path.resolve("/home/linuxbrew/.linuxbrew"));
    expect(roots).not.toContain(path.resolve("/home"));
    expect(roots).not.toContain(path.resolve(process.env.HOME ?? "/home/user"));
  });

  it("runs a controlled executable with structured arguments", async () => {
    const root = await fixture();
    const scriptPath = await script(root, "process.stdout.write('ok')");
    const result = await runner().run({
      executable: process.execPath,
      args: [scriptPath],
      cwd: root,
      workspaceRoot: root
    });

    expect(result.status).toBe("succeeded");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("ok");
    expect(result.resolvedExecutable).toBe(process.execPath);
  });

  it("reports non-zero exit codes", async () => {
    const root = await fixture();
    const scriptPath = await script(root, "process.exit(7)");
    const result = await runner().run({
      executable: process.execPath,
      args: [scriptPath],
      cwd: root,
      workspaceRoot: root
    });

    expect(result.status).toBe("failed");
    expect(result.exitCode).toBe(7);
  });

  it("times out and terminates a controlled process", async () => {
    const root = await fixture();
    const scriptPath = await script(root, "setTimeout(() => {}, 1000)");
    const result = await runner().run({
      executable: process.execPath,
      args: [scriptPath],
      cwd: root,
      workspaceRoot: root,
      timeoutMs: 50
    });

    expect(result.status).toBe("timed-out");
    expect(result.timedOut).toBe(true);
  });

  it("supports cancellation", async () => {
    const root = await fixture();
    const scriptPath = await script(root, "setTimeout(() => {}, 1000)");
    const controller = new AbortController();
    const promise = runner().run({
      executable: process.execPath,
      args: [scriptPath],
      cwd: root,
      workspaceRoot: root,
      signal: controller.signal
    });
    setTimeout(() => controller.abort(), 25);

    const result = await promise;
    expect(result.status).toBe("cancelled");
    expect(result.cancelled).toBe(true);
  });

  it("limits captured output", async () => {
    const root = await fixture();
    const scriptPath = await script(root, "process.stdout.write('abcdefghij')");
    const result = await runner().run({
      executable: process.execPath,
      args: [scriptPath],
      cwd: root,
      workspaceRoot: root,
      outputLimitBytes: 4
    });

    expect(result.stdout).toBe("abcd");
    expect(result.stdoutTruncated).toBe(true);
  });

  it("limits evaluation arguments by executable without rejecting normal compiler flags", () => {
    expect(blockedArgumentsForExecutable("node.exe")).toContain("--eval");
    expect(blockedArgumentsForExecutable("python3")).toContain("-c");
    expect(blockedArgumentsForExecutable("C:\\Windows\\System32\\cmd.exe")).toContain("/c");
    expect(blockedArgumentsForExecutable("cmd.exe")).toContain("/k");
    expect(blockedArgumentsForExecutable("gcc")).toEqual([]);

    expect(() => validateArguments(["-e"], blockedArgumentsForExecutable("node"), "node")).toThrow();
    expect(() => validateArguments(["-c"], blockedArgumentsForExecutable("python"), "python")).toThrow();
    expect(() => validateArguments(["-c"], blockedArgumentsForExecutable("gcc"), "gcc")).not.toThrow();
    expect(() => validateArguments(["/C"], blockedArgumentsForExecutable("cmd.exe"), "cmd.exe")).toThrow();
  });

  it("blocks attached and grouped interpreter evaluation forms", () => {
    expect(() => validateArguments(
      ["-eprocess.exit(1)"],
      blockedArgumentsForExecutable("node"),
      "node"
    )).toThrow();
    expect(() => validateArguments(
      ["--eval=process.exit(1)"],
      blockedArgumentsForExecutable("node"),
      "node"
    )).toThrow();
    expect(() => validateArguments(
      ["--require=./startup.cjs"],
      blockedArgumentsForExecutable("node"),
      "node"
    )).toThrow();
    expect(() => validateArguments(
      ["--import", "./startup.mjs"],
      blockedArgumentsForExecutable("node"),
      "node"
    )).toThrow();
    expect(() => validateArguments(
      ["--preload=./startup.js"],
      blockedArgumentsForExecutable("bun"),
      "bun"
    )).toThrow();
    expect(() => validateArguments(
      ["-cprint(1)"],
      blockedArgumentsForExecutable("python"),
      "python"
    )).toThrow();
    expect(() => validateArguments(
      ["-ic", "echo unsafe"],
      blockedArgumentsForExecutable("bash"),
      "bash"
    )).toThrow();
    expect(() => validateArguments(
      ["/k", "echo unsafe"],
      blockedArgumentsForExecutable("cmd.exe"),
      "cmd.exe"
    )).toThrow();
    expect(() => validateArguments(
      ["--experimental-strip-types"],
      blockedArgumentsForExecutable("node"),
      "node"
    )).not.toThrow();
    expect(() => validateArguments(
      ["-eval=halt"],
      blockedArgumentsForExecutable("erl"),
      "erl"
    )).toThrow();
    expect(() => validateArguments(
      ["-rprint(1)"],
      blockedArgumentsForExecutable("php"),
      "php"
    )).toThrow();
  });

  it("blocks PowerShell command abbreviations and attached values", () => {
    const patterns = blockedArgumentsForExecutable("pwsh.exe");
    expect(() => validateArguments(["-Command:Write-Output unsafe"], patterns, "pwsh.exe")).toThrow();
    expect(() => validateArguments(["-EncodedCommand", "ZXZpbA=="], patterns, "pwsh.exe")).toThrow();
    expect(() => validateArguments(["-NoLogo"], patterns, "pwsh.exe")).not.toThrow();
  });

  it("blocks evaluation arguments and working-directory traversal", async () => {
    const root = await fixture();
    const evalResult = await runner().run({
      executable: process.execPath,
      args: ["-e", "process.exit(0)"],
      cwd: root,
      workspaceRoot: root
    });
    const outside = path.dirname(root);
    const traversalResult = await runner().run({
      executable: process.execPath,
      args: ["--version"],
      cwd: outside,
      workspaceRoot: root
    });

    expect(evalResult.status).toBe("invalid-request");
    expect(traversalResult.status).toBe("invalid-request");
  });

  it.runIf(process.platform === "win32")("resolves a .cmd shim only to a script inside a trusted root", async () => {
    const root = await fixture();
    const bin = path.join(root, "bin");
    const scripts = path.join(root, "scripts");
    await mkdir(bin, { recursive: true });
    await mkdir(scripts, { recursive: true });
    await writeFile(path.join(scripts, "npm.cjs"), "process.stdout.write('shim-ok')");
    await writeFile(
      path.join(bin, "npm.cmd"),
      `@echo off\r\n"%~dp0\\..\\scripts\\npm.cjs" %*\r\n`
    );

    const processRunner = new ProcessRunner({
      allowedExecutableNames: ["npm"],
      allowedExecutablePaths: [process.execPath],
      allowedExecutableRoots: [bin, scripts],
      pathEnv: bin
    });
    const result = await processRunner.run({
      executable: "npm",
      args: ["--version"],
      cwd: root,
      workspaceRoot: root
    });

    expect(result.status, result.error ?? result.status).toBe("succeeded");
    expect(result.stdout).toBe("shim-ok");
  });

  it("reports missing executables", async () => {
    const root = await fixture();
    const result = await runner().run({
      executable: "missing",
      args: [],
      cwd: root,
      workspaceRoot: root
    });

    expect(result.status).toBe("missing-executable");
  });

  it("rejects executable paths outside the allowlist", async () => {
    const root = await fixture();
    const result = await runner().run({
      executable: path.join(root, "not-allowed.exe"),
      args: [],
      cwd: root,
      workspaceRoot: root
    });

    expect(result.status).toBe("invalid-request");
  });

  it("resolves executable paths and redacts secret-like output", async () => {
    const resolved = await resolveExecutablePath("node", {
      allowedExecutableNames: ["node"],
      allowedExecutablePaths: [process.execPath],
      pathEnv: process.env.PATH,
      platform: process.platform,
      nodeExecutable: process.execPath
    });
    const redacted = redactSecrets(
      "token=abc123 Authorization: Bearer xyz password: secret"
    );

    expect(resolved.executable).toBe(process.execPath);
    expect(redacted).not.toContain("abc123");
    expect(redacted).not.toContain("xyz");
    expect(redacted).not.toContain("secret");
  });

  it("passes the user's normal home directory but still filters unrelated environment variables", async () => {
    const root = await fixture();
    const scriptPath = await script(
      root,
      "process.stdout.write(JSON.stringify({home: process.env.HOME ?? process.env.USERPROFILE ?? 'none', secret: process.env.NEXWORK_TEST_SECRET ?? 'none'}))"
    );
    process.env.NEXWORK_TEST_SECRET = "do-not-inherit";
    try {
      const result = await runner().run({
        executable: process.execPath,
        args: [scriptPath],
        cwd: root,
        workspaceRoot: root
      });
      expect(JSON.parse(result.stdout)).toEqual({
        home: process.env.HOME ?? process.env.USERPROFILE ?? "none",
        secret: "none"
      });
    } finally {
      delete process.env.NEXWORK_TEST_SECRET;
    }
  });

  it("allows only the fixed Homebrew no-upgrade override", async () => {
    const root = await fixture();
    const scriptPath = await script(
      root,
      "process.stdout.write(JSON.stringify({brew: process.env.HOMEBREW_NO_INSTALL_UPGRADE ?? 'none', secret: process.env.NEXWORK_TEST_SECRET ?? 'none'}))"
    );
    process.env.NEXWORK_TEST_SECRET = "do-not-inherit";
    try {
      const result = await runner().run({
        executable: process.execPath,
        args: [scriptPath],
        cwd: root,
        workspaceRoot: root,
        envOverrides: {
          HOMEBREW_NO_INSTALL_UPGRADE: "1",
          NEXWORK_TEST_SECRET: "must-not-pass"
        }
      });
      expect(JSON.parse(result.stdout)).toEqual({ brew: "1", secret: "none" });
    } finally {
      delete process.env.NEXWORK_TEST_SECRET;
    }
  });

  it("does not inherit unallowlisted environment variables", async () => {
    const root = await fixture();
    const scriptPath = await script(
      root,
      "process.stdout.write(process.env.NEXWORK_TEST_SECRET ?? 'none')"
    );
    process.env.NEXWORK_TEST_SECRET = "do-not-inherit";
    try {
      const result = await runner().run({
        executable: process.execPath,
        args: [scriptPath],
        cwd: root,
        workspaceRoot: root
      });
      expect(result.stdout).toBe("none");
    } finally {
      delete process.env.NEXWORK_TEST_SECRET;
    }
  });

  it("does not fall back to process.env.PATH when pathEnv is explicitly empty", async () => {
    const root = await fixture();
    const result = await runner().run({
      executable: "node",
      args: ["--version"],
      cwd: root,
      workspaceRoot: root
    });

    expect(result.status).toBe("missing-executable");
  });

  it("redacts expanded token and CLI secret patterns", () => {
    const redacted = redactSecrets(
      "GITHUB_TOKEN=ghp_1234567890abcdefghij1234 --token mysecret npm_1234567890abcdefghij1234 sk-1234567890abcdefghij1234"
    );

    expect(redacted).not.toContain("ghp_");
    expect(redacted).not.toContain("mysecret");
    expect(redacted).not.toContain("npm_");
    expect(redacted).not.toContain("sk-1234567890");
  });

  it("supports targeted executable validation without trusting entire directories", async () => {
    const root = await fixture();
    const scriptPath = await script(root, "process.stdout.write('ok')");
    const targetedRunner = new ProcessRunner({
      allowedExecutablePaths: [],
      allowedExecutableRoots: [],
      allowedExecutableValidator: (resolved) =>
        resolved.toLowerCase() === path.resolve(process.execPath).toLowerCase(),
      pathEnv: ""
    });

    const allowed = await targetedRunner.run({
      executable: process.execPath,
      args: [scriptPath],
      cwd: root,
      workspaceRoot: root
    });
    expect(allowed.status).toBe("succeeded");
  });

  it("terminates spawned descendant process trees on cancellation", async () => {
    const root = await fixture();
    const pidFile = path.join(root, "grandchild.pid");
    const grandchildScript = path.join(root, "grandchild.cjs");
    const parentScript = path.join(root, "parent.cjs");
    await writeFile(grandchildScript, "setInterval(() => {}, 1000);");
    await writeFile(
      parentScript,
      [
        "const { spawn } = require('node:child_process');",
        "const fs = require('node:fs');",
        `const child = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        "setInterval(() => {}, 1000);"
      ].join("\n")
    );

    const controller = new AbortController();
    const promise = runner().run({
      executable: process.execPath,
      args: [parentScript],
      cwd: root,
      workspaceRoot: root,
      timeoutMs: 10_000,
      signal: controller.signal
    });

    let grandchildPid: number | undefined;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const text = (await readFile(pidFile, "utf8")).trim();
        const parsed = Number.parseInt(text, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          grandchildPid = parsed;
          break;
        }
      } catch {
        // Wait for parent to spawn grandchild.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(grandchildPid).toBeDefined();
    controller.abort();

    const result = await promise;
    expect(result.status).toBe("cancelled");
    expect(result.cancelled).toBe(true);

    // Wait briefly for OS process table cleanup after termination.
    let alive = true;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        process.kill(grandchildPid!, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
        break;
      }
    }
    if (alive) {
      try {
        process.kill(grandchildPid!, "SIGKILL");
      } catch {
        // Ignore cleanup error.
      }
    }
    expect(alive).toBe(false);
  });
});
