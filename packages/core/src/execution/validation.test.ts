import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessRunner } from "./processRunner.js";
import type { ProcessRequest, ProcessResult } from "./types.js";
import { ValidationEngine } from "./validation.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-validation-"));
  temporaryDirectories.push(directory);
  return directory;
}

class FakeProcessRunner extends ProcessRunner {
  readonly requests: ProcessRequest[] = [];

  override async run(request: ProcessRequest): Promise<ProcessResult> {
    this.requests.push(request);
    const args = request.args;
    if (args.includes("-S")) {
      const build = args[args.indexOf("-B") + 1];
      await mkdir(build ?? path.join(request.cwd, "build"), { recursive: true });
      await writeFile(
        path.join(build ?? path.join(request.cwd, "build"), "CMakeCache.txt"),
        "CMAKE_PROJECT_NAME=test"
      );
    }
    return {
      status: "succeeded",
      exitCode: 0,
      stdout: args.includes("--version")
        ? "v22.0.0"
        : "verified",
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

describe("ValidationEngine", () => {
  it("validates JavaScript runtime, manager and dependency state", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      packageManager: "npm@10",
      engines: { node: ">=22" }
    }));
    await writeFile(path.join(root, "package-lock.json"), "{}");
    const report = await new ValidationEngine(new FakeProcessRunner()).validate({
      kind: "javascript",
      workspaceRoot: root,
      projectRoot: root,
      packageManager: "npm"
    });

    expect(report.status).toBe("passed");
    expect(report.checks.map((check) => check.id)).toEqual(expect.arrayContaining([
      "runtime-compatibility",
      "package-manager-consistency",
      "lockfile-consistency",
      "dependency-installation"
    ]));
  });

  it("distinguishes Python validation and skipped import checks", async () => {
    const root = await fixture();
    const python = path.join(root, ".venv", "bin", "python");
    await mkdir(path.dirname(python), { recursive: true });
    await writeFile(python, "fake");
    await writeFile(path.join(root, "requirements.txt"), "requests>=2\n");
    const report = await new ValidationEngine(new FakeProcessRunner()).validate({
      kind: "python",
      workspaceRoot: root,
      projectRoot: root,
      packageManager: "pip",
      allowHostProcessExecution: false
    });

    expect(report.status).toBe("passed");
    expect(report.checks.find((check) => check.id === "import-check")?.status)
      .toBe("skipped");
  });

  it("validates CMake configuration output", async () => {
    const root = await fixture();
    const build = path.join(root, "build");
    await writeFile(path.join(root, "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.20)");
    const report = await new ValidationEngine(new FakeProcessRunner()).validate({
      kind: "cmake-configure",
      workspaceRoot: root,
      projectRoot: root,
      buildDirectory: build,
      args: ["-S", root, "-B", build]
    });

    expect(report.status).toBe("passed");
    expect(report.checks.find((check) => check.id === "cmake-cache")?.status)
      .toBe("passed");
  });

  it("blocks project script validation without host-process approval", async () => {
    const root = await fixture();
    const report = await new ValidationEngine(new FakeProcessRunner()).validate({
      kind: "script",
      workspaceRoot: root,
      projectRoot: root,
      packageManager: "npm",
      script: "build",
      allowHostProcessExecution: false
    });

    expect(report.status).toBe("blocked");
  });

  it("validates an explicitly approved Python build/test/lint command", async () => {
    const root = await fixture();
    const report = await new ValidationEngine(new FakeProcessRunner()).validate({
      kind: "python-command",
      workspaceRoot: root,
      projectRoot: root,
      executable: "python",
      args: ["-m", "pytest"],
      allowHostProcessExecution: true
    });

    expect(report.status).toBe("passed");
    expect(report.checks[0]?.id).toBe("python-command");
  });

  it("detects conflicting JavaScript lockfiles and skips unapproved scripts", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      packageManager: "npm@10",
      scripts: { build: "echo build", lint: "echo lint" }
    }));
    await writeFile(path.join(root, "package-lock.json"), "{}");
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: 9");
    const report = await new ValidationEngine(new FakeProcessRunner()).validate({
      kind: "javascript",
      workspaceRoot: root,
      projectRoot: root,
      packageManager: "npm",
      allowHostProcessExecution: false
    });

    expect(report.checks.find((item) => item.id === "lockfile-consistency")?.status).toBe("failed");
    expect(report.checks.find((item) => item.id === "build-validation")?.status).toBe("skipped");
    expect(report.checks.find((item) => item.id === "lint-validation")?.status).toBe("skipped");
    expect(report.checks.find((item) => item.id === "test-validation")?.status).toBe("not-applicable");
  });

  it("reports missing Python .venv once and blocks pip consistency check", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "requirements.txt"), "requests>=2\n");
    const report = await new ValidationEngine(new FakeProcessRunner()).validate({
      kind: "python",
      workspaceRoot: root,
      projectRoot: root,
      packageManager: "pip",
      allowHostProcessExecution: false
    });

    const venvChecks = report.checks.filter((item) => item.id === "virtual-environment-integrity");
    expect(venvChecks).toHaveLength(1);
    expect(venvChecks[0]?.status).toBe("failed");
    expect(report.checks.find((item) => item.id === "dependency-consistency")?.status).toBe("blocked");
  });

  it("passes compiler detection when at least one compiler is found", async () => {
    const root = await fixture();
    class OneCompilerRunner extends ProcessRunner {
      readonly smokeSources: string[] = [];
      override async run(request: ProcessRequest): Promise<ProcessResult> {
        const found = request.executable === "gcc";
        const outputIndex = request.args.indexOf("-o");
        if (found && outputIndex >= 0) {
          this.smokeSources.push(request.args[2] ?? "");
          await writeFile(request.args[outputIndex + 1]!, "generated-linked-test-binary");
        }
        return {
          status: found ? "succeeded" : "missing-executable",
          ...(found ? { exitCode: 0 } : {}),
          stdout: found ? (outputIndex >= 0 ? "linked" : "gcc 14.0") : "",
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
    const runner = new OneCompilerRunner();
    const report = await new ValidationEngine(runner).validate({
      kind: "compiler-detection",
      workspaceRoot: root,
      projectRoot: root
    });

    expect(report.status).toBe("passed");
    expect(report.checks.find((item) => item.id === "compiler-gcc")?.status).toBe("passed");
    expect(report.checks.find((item) => item.id === "compiler-link-gcc")?.status).toBe("passed");
    expect(report.checks.find((item) => item.id === "compiler-clang")?.status).toBe("not-applicable");
    expect(runner.smokeSources).toHaveLength(1);
    expect(await stat(runner.smokeSources[0]!).then(() => true, () => false)).toBe(false);
  });

  it("distinguishes verified CMake build artifacts from empty metadata-only build dirs", async () => {
    const root = await fixture();
    const build = path.join(root, "build");
    await mkdir(build, { recursive: true });
    await writeFile(path.join(build, "CMakeCache.txt"), "CMAKE_PROJECT_NAME=test");
    const metadataOnly = await new ValidationEngine(new FakeProcessRunner()).validate({
      kind: "cmake-build",
      workspaceRoot: root,
      projectRoot: root,
      buildDirectory: build,
      args: ["--build", build]
    });
    expect(metadataOnly.checks.find((item) => item.id === "build-artifacts")?.status).toBe("unknown");

    await writeFile(path.join(build, "app.exe"), "binary");
    const withArtifact = await new ValidationEngine(new FakeProcessRunner()).validate({
      kind: "cmake-build",
      workspaceRoot: root,
      projectRoot: root,
      buildDirectory: build,
      args: ["--build", build]
    });
    expect(withArtifact.checks.find((item) => item.id === "build-artifacts")?.status).toBe("passed");
  });

  it("reports missing package.json scripts as not-applicable", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: {} }));
    const report = await new ValidationEngine(new FakeProcessRunner()).validate({
      kind: "script",
      workspaceRoot: root,
      projectRoot: root,
      packageManager: "npm",
      script: "lint",
      allowHostProcessExecution: true
    });

    expect(report.status).toBe("not-applicable");
  });

  it("accepts a workspace-root lockfile when validating a monorepo member", async () => {
    const root = await fixture();
    const member = path.join(root, "packages", "core");
    await mkdir(member, { recursive: true });
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    await writeFile(path.join(member, "package.json"), JSON.stringify({ name: "@nexwork/core" }));

    const report = await new ValidationEngine(new FakeProcessRunner()).validate({
      kind: "javascript",
      workspaceRoot: root,
      projectRoot: member,
      packageManager: "pnpm",
      allowHostProcessExecution: false
    });

    const lockCheck = report.checks.find((item) => item.id === "lockfile-consistency");
    expect(lockCheck?.status).toBe("passed");
    expect(lockCheck?.details).toContain("workspace root");
  });

  it("reports a compiler as unusable when its generated smoke program cannot link", async () => {
    const root = await fixture();
    class BrokenLinkRunner extends ProcessRunner {
      override async run(request: ProcessRequest): Promise<ProcessResult> {
        const found = request.executable === "gcc";
        const linking = request.args.includes("-o");
        return {
          status: !found ? "missing-executable" : linking ? "failed" : "succeeded",
          ...(!found ? {} : { exitCode: linking ? 1 : 0 }),
          stdout: found && !linking ? "gcc 14.0" : "",
          stderr: linking ? "ld: missing runtime" : "",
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
    const report = await new ValidationEngine(new BrokenLinkRunner()).validate({
      kind: "compiler-detection",
      workspaceRoot: root,
      projectRoot: root
    });
    expect(report.status).toBe("failed");
    expect(report.checks.find((item) => item.id === "compiler-gcc")?.status).toBe("passed");
    expect(report.checks.find((item) => item.id === "compiler-link-gcc")?.status).toBe("failed");
  });

  it("reports policy-blocked compiler honestly instead of claiming it was not detected", async () => {
    const root = await fixture();
    class PolicyBlockedCompilerRunner extends ProcessRunner {
      override async run(request: ProcessRequest): Promise<ProcessResult> {
        const isGcc = request.executable === "gcc";
        return {
          status: isGcc ? "blocked-by-policy" : "missing-executable",
          ...(isGcc ? { resolvedExecutable: "C:\\msys64\\ucrt64\\bin\\gcc.exe" } : {}),
          stdout: "",
          stderr: "",
          error: isGcc
            ? "Blocked by security policy: executable C:\\msys64\\ucrt64\\bin\\gcc.exe is outside trusted roots."
            : `Executable ${request.executable} was not found.`,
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

    const report = await new ValidationEngine(new PolicyBlockedCompilerRunner()).validate({
      kind: "compiler-detection",
      workspaceRoot: root,
      projectRoot: root
    });

    expect(report.status).toBe("blocked");
    expect(report.details).toContain("blocked by security policy");
    expect(report.checks.find((item) => item.id === "compiler-gcc")).toMatchObject({
      status: "blocked",
      resolvedExecutable: "C:\\msys64\\ucrt64\\bin\\gcc.exe",
      commandCompleted: false
    });
  });
});
