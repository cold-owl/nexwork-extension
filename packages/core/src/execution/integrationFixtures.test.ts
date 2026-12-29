import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DependencyAnalyzer } from "../dependencies/dependencyAnalyzer.js";
import { SetupPlanner } from "../planner/setupPlanner.js";
import { WorkspaceScanner } from "../scanner/workspaceScanner.js";
import { ProcessRunner } from "./processRunner.js";
import { ValidationEngine } from "./validation.js";

function findExecutable(name: string): string | undefined {
  const pathEnv = process.env.PATH;
  if (!pathEnv) {
    return undefined;
  }
  const directories = pathEnv.split(process.platform === "win32" ? ";" : ":");
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")
    : [""];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${name}${extension.toLowerCase()}`);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

const cmakePath = findExecutable("cmake");
const ninjaPath = findExecutable("ninja");
const gccPath = findExecutable("gcc");
const realCmakeReady = Boolean(cmakePath && ninjaPath && gccPath);

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-fixture-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, JSON.stringify(value, null, 2), "utf8");
}

async function analyze(root: string) {
  const scanner = new WorkspaceScanner();
  const scanReport = await scanner.scan(root);
  const dependencyAnalysis = await new DependencyAnalyzer().analyze(scanReport);
  const plan = new SetupPlanner().generatePlan(scanReport, dependencyAnalysis);
  return { scanReport, dependencyAnalysis, plan };
}

describe("isolated integration fixture collection", () => {
  it.each([
    ["npm", "package-lock.json", "npm@10"],
    ["pnpm", "pnpm-lock.yaml", "pnpm@10"],
    ["yarn", "yarn.lock", "yarn@4"],
    ["bun", "bun.lock", "bun@1"]
  ] as const)(
    "analyzes an isolated %s project",
    async (manager, lockfile, packageManager) => {
      const root = await fixture();
      await writeJson(path.join(root, "package.json"), {
        packageManager,
        dependencies: { example: "1.0.0" }
      });
      await writeFile(path.join(root, lockfile), manager === "yarn"
        ? "# yarn lockfile v1\n"
        : "{}");
      const result = await analyze(root);

      expect(result.scanReport.projects).toHaveLength(1);
      expect(result.dependencyAnalysis.projects[0]?.packageManager).toBe(manager);
      expect(result.plan.actions.length).toBeGreaterThan(0);
    }
  );

  it("analyzes an isolated pip project", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "requirements.txt"), "requests>=2.31\n");
    const result = await analyze(root);

    expect(result.dependencyAnalysis.projects[0]?.packageManager).toBe("pip");
    expect(result.plan.actions.some((action) =>
      action.type === "create-virtual-environment"
    )).toBe(true);
  });

  it("analyzes isolated uv and Poetry projects", async () => {
    for (const [manager, lockfile] of [
      ["uv", "uv.lock"],
      ["poetry", "poetry.lock"]
    ] as const) {
      const root = await fixture();
      await writeFile(path.join(root, "pyproject.toml"), `
[project]
name = "fixture"
requires-python = ">=3.11"
dependencies = ["requests>=2"]
[tool.${manager}]
enabled = true
`);
      await writeFile(path.join(root, lockfile), "version = 1");
      const result = await analyze(root);

      expect(result.dependencyAnalysis.projects[0]?.packageManager).toBe(manager);
      expect(result.plan.actions.some((action) =>
        action.type === "create-virtual-environment"
      )).toBe(true);
    }
  });

  it("analyzes an isolated CMake project", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "CMakeLists.txt"), `
cmake_minimum_required(VERSION 3.20)
project(fixture CXX)
add_executable(fixture main.cpp)
`);
    await writeFile(path.join(root, "main.cpp"), "int main() { return 0; }");
    const result = await analyze(root);

    expect(result.plan.actions.some((action) =>
      action.type === "configure-cmake"
    )).toBe(true);
  });

  it("analyzes a mixed-language monorepo", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: {}
    });
    await writeFile(path.join(root, "package-lock.json"), "{}");
    await writeFile(path.join(root, "main.py"), "print('hello')");
    await writeFile(path.join(root, "main.js"), "console.log('hello')");
    await writeFile(path.join(root, "main.cpp"), "int main() { return 0; }");
    await writeFile(path.join(root, "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.20)");
    const result = await analyze(root);

    expect(result.scanReport.languages).toEqual(expect.arrayContaining([
      "javascript",
      "python",
      "cpp"
    ]));
    expect(result.plan.actions.some((action) =>
      action.type === "configure-cmake"
    )).toBe(true);
  });

  it("handles malformed and broken projects without executing code", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), "{ invalid");
    await writeFile(path.join(root, "requirements.txt"), "not valid @");
    const result = await analyze(root);

    expect(result.scanReport.warnings.length).toBeGreaterThan(0);
    expect(result.plan.actions.length).toBeGreaterThan(0);
  });

  it.skipIf(!realCmakeReady)(
    "configures, builds, and verifies a real CMake executable artifact when tools are available",
    async () => {
      const root = await fixture();
      const build = path.join(root, "build");
      await writeFile(path.join(root, "CMakeLists.txt"), [
        "cmake_minimum_required(VERSION 3.16)",
        "project(nexwork_smoke C)",
        "add_executable(nexwork_smoke main.c)"
      ].join("\n"));
      await writeFile(path.join(root, "main.c"), "int main(void) { return 0; }\n");

      // Homebrew exposes tools through symlinks in bin directories. ProcessRunner
      // authorizes the resolved executable, so trust the canonical tool directories.
      const allowedRoots = [...new Set([
        cmakePath!,
        ninjaPath!,
        gccPath!
      ].map((executable) => path.dirname(realpathSync(executable))))];
      const runner = new ProcessRunner({
        allowedExecutableNames: ["cmake", "ninja", "gcc"],
        allowedExecutableRoots: allowedRoots,
        trustedExecutableRoots: allowedRoots,
        pathEnv: process.env.PATH ?? ""
      });
      const engine = new ValidationEngine(runner);
      const configure = await engine.validate({
        kind: "cmake-configure",
        workspaceRoot: root,
        projectRoot: root,
        buildDirectory: build,
        args: ["-S", root, "-B", build, "-G", "Ninja"]
      });
      expect(configure.status, configure.details).toBe("passed");

      const buildReport = await engine.validate({
        kind: "cmake-build",
        workspaceRoot: root,
        projectRoot: root,
        buildDirectory: build,
        args: ["--build", build]
      });
      expect(buildReport.status).toBe("passed");
      expect(buildReport.checks.find((item) => item.id === "build-artifacts")?.status)
        .toBe("passed");
    },
    60_000
  );

  it("analyzes a React + Vite project with missing dependencies and scripts", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeJson(path.join(root, "package.json"), {
      name: "nexwork-react-vite",
      packageManager: "npm@10",
      dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
      devDependencies: { vite: "^6.0.0", typescript: "^5.8.0" },
      scripts: { build: "vite build", test: "vitest run", lint: "eslint ." }
    });
    await writeFile(path.join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }));
    await writeFile(path.join(root, "src", "main.tsx"), "export const app = true;\n");

    const result = await analyze(root);
    expect(result.scanReport.projects[0]?.frameworks).toEqual(expect.arrayContaining(["React", "Vite"]));
    expect(result.dependencyAnalysis.summary.missing).toBeGreaterThan(0);
    expect(result.plan.actions.some((action) => action.type === "install-dependencies")).toBe(true);
    expect(result.plan.actions.some((action) => action.type === "validate-build")).toBe(true);
    expect(result.plan.actions.some((action) => action.type === "validate-lint")).toBe(true);
  });

  it("detects conflicting npm and pnpm lockfiles without claiming readiness", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      name: "nexwork-conflict",
      packageManager: "npm@10",
      dependencies: { example: "1.0.0" }
    });
    await writeFile(path.join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }));
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

    const result = await analyze(root);
    expect(result.plan.summary.readiness).not.toBe("ready");
    expect(result.dependencyAnalysis.projects[0]?.warnings.length).toBeGreaterThan(0);
  });

  it("distinguishes existing vs missing Python .venv in analysis", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "requirements.txt"), "requests>=2.31\n");
    const missing = await analyze(root);
    expect(missing.dependencyAnalysis.projects[0]?.pythonEnvironmentStatus).toBe("missing");

    const venvPython = process.platform === "win32"
      ? path.join(root, ".venv", "Scripts", "python.exe")
      : path.join(root, ".venv", "bin", "python");
    await mkdir(path.dirname(venvPython), { recursive: true });
    await writeFile(venvPython, "placeholder");
    const present = await analyze(root);
    expect(present.dependencyAnalysis.projects[0]?.pythonEnvironmentStatus).toBe("available");
  });

  it.skipIf(!realCmakeReady)(
    "reports real CMake build failure honestly without claiming artifacts",
    async () => {
      const root = await fixture();
      const build = path.join(root, "build");
      await writeFile(path.join(root, "CMakeLists.txt"), [
        "cmake_minimum_required(VERSION 3.16)",
        "project(nexwork_broken C)",
        "add_executable(nexwork_broken broken.c)"
      ].join("\n"));
      await writeFile(path.join(root, "broken.c"), "int main(void) { SYNTAX ERROR }\n");

      // Homebrew exposes tools through symlinks in bin directories. ProcessRunner
      // authorizes the resolved executable, so trust the canonical tool directories.
      const allowedRoots = [...new Set([
        cmakePath!,
        ninjaPath!,
        gccPath!
      ].map((executable) => path.dirname(realpathSync(executable))))];
      const runner = new ProcessRunner({
        allowedExecutableNames: ["cmake", "ninja", "gcc"],
        allowedExecutableRoots: allowedRoots,
        trustedExecutableRoots: allowedRoots,
        pathEnv: process.env.PATH ?? ""
      });
      const engine = new ValidationEngine(runner);
      const configure = await engine.validate({
        kind: "cmake-configure",
        workspaceRoot: root,
        projectRoot: root,
        buildDirectory: build,
        args: ["-S", root, "-B", build, "-G", "Ninja"]
      });
      expect(configure.status, configure.details).toBe("passed");

      const buildReport = await engine.validate({
        kind: "cmake-build",
        workspaceRoot: root,
        projectRoot: root,
        buildDirectory: build,
        args: ["--build", build]
      });
      expect(buildReport.status).toBe("failed");
      expect(buildReport.checks.find((item) => item.id === "cmake-build")?.status).toBe("failed");
      expect(buildReport.checks.find((item) => item.id === "build-artifacts")?.status).toBe("failed");
    },
    60_000
  );
});
