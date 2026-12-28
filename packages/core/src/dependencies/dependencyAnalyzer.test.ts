import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceScanner } from "../scanner/workspaceScanner.js";
import { DependencyAnalyzer } from "./dependencyAnalyzer.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-dependencies-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value, null, 2));
}

async function analyze(root: string) {
  const scanReport = await new WorkspaceScanner().scan(root);
  return new DependencyAnalyzer({ now: () => new Date("2026-01-01T00:00:00Z") })
    .analyze(scanReport);
}

describe("DependencyAnalyzer", () => {
  it("normalizes npm dependencies and distinguishes installed, missing, invalid and mismatched versions", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      name: "app",
      packageManager: "npm@10",
      engines: { node: ">=18" },
      dependencies: {
        react: "^19",
        express: "^5",
        missing: "^1",
        invalid: "not valid range",
        duplicate: "1.0.0"
      },
      devDependencies: {
        react: "^19",
        duplicate: "2.0.0"
      }
    });
    await writeJson(path.join(root, "package-lock.json"), {
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { react: "^19", express: "^5" } },
        "node_modules/react": { version: "18.3.0" },
        "node_modules/express": { version: "5.0.0" },
        "node_modules/duplicate": { version: "2.0.0" }
      }
    });
    await writeJson(path.join(root, "node_modules", "react", "package.json"), {
      version: "19.1.0",
      engines: { node: ">=18" }
    });
    await writeJson(path.join(root, "node_modules", "express", "package.json"), {
      version: "5.0.0"
    });
    await writeJson(path.join(root, "node_modules", "duplicate", "package.json"), {
      version: "2.0.0"
    });

    const report = await analyze(root);
    const project = report.projects[0];
    const dependencies = new Map(project?.dependencies.map((dependency) => [dependency.name, dependency]));

    expect(project?.packageManager).toBe("npm");
    expect(report.summary).toEqual({
      total: 5,
      production: 5,
      development: 2,
      missing: 1,
      mismatches: 1,
      conflicts: 1,
      invalidRanges: 1,
      unknown: 0
    });
    expect(dependencies.get("react")).toMatchObject({
      status: "mismatch",
      duplicate: true,
      conflict: false,
      installedVersion: "19.1.0"
    });
    expect(dependencies.get("express")).toMatchObject({
      status: "installed",
      installedVersion: "5.0.0",
      lockfileVersion: "5.0.0"
    });
    expect(dependencies.get("missing")).toMatchObject({
      status: "missing"
    });
    expect(dependencies.get("invalid")).toMatchObject({
      status: "invalid-range",
      invalidRange: true
    });
    expect(dependencies.get("duplicate")).toMatchObject({
      status: "conflict",
      conflict: true,
      duplicate: true
    });
  });

  it("bounds lockfile reads independently from workspace scanning", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { foo: "^1" }
    });
    const lockfilePath = path.join(root, "package-lock.json");
    await writeFile(lockfilePath, JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { foo: "^1" } },
        "node_modules/foo": { version: "1.2.0", resolved: "https://example.invalid/foo.tgz" }
      }
    }));

    const scanReport = await new WorkspaceScanner().scan(root);
    const report = await new DependencyAnalyzer({
      maxMetadataFileBytes: 64,
      now: () => new Date("2026-01-01T00:00:00Z")
    }).analyze(scanReport);

    expect(report.warnings.some((warning) =>
      warning.path === lockfilePath &&
      warning.message.includes("configured limit of 64 bytes")
    )).toBe(true);
  });

  it("checks framework peer compatibility from installed package metadata", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "npm@10",
      dependencies: { next: "15.0.0", react: "19.0.0" }
    });
    await writeJson(path.join(root, "node_modules", "next", "package.json"), {
      version: "15.0.0",
      peerDependencies: { react: "^19" }
    });
    await writeJson(path.join(root, "node_modules", "react", "package.json"), {
      version: "19.0.0"
    });

    const report = await analyze(root);
    const next = report.projects[0]?.dependencies.find((dependency) => dependency.name === "next");

    expect(next?.compatibility.framework.status).toBe("compatible");
    expect(next?.compatibility.framework.details).toContain(
      "Peer react 19.0.0 satisfies ^19."
    );
  });

  it("reports malformed manifests and lockfiles without throwing", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), "{ invalid");
    await writeFile(path.join(root, "package-lock.json"), "{ invalid");

    const report = await analyze(root);

    expect(report.projects).toHaveLength(1);
    expect(report.warnings.filter((warning) => warning.kind === "malformed").length).toBeGreaterThanOrEqual(2);
    expect(report.projects[0]?.packageManager).toBe("unknown");
  });

  it("detects multiple package managers and records the ambiguity", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "pnpm@10",
      dependencies: { react: "^19" }
    });
    await writeJson(path.join(root, "package-lock.json"), {
      lockfileVersion: 3,
      packages: { "node_modules/react": { version: "19.0.0" } }
    });

    const report = await analyze(root);

    expect(report.projects[0]?.packageManager).toBe("multiple");
    expect(report.projects[0]?.dependencies[0]?.packageManager).toBe("pnpm");
    expect(report.warnings.some((warning) => warning.kind === "multiple-package-managers")).toBe(true);
  });

  it("resolves workspace dependencies in a pnpm monorepo", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      packageManager: "pnpm@10",
      workspaces: ["packages/*"]
    });
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9'\npackages:\n  shared@2.0.0:\n");
    await writeJson(path.join(root, "packages", "api", "package.json"), {
      name: "api",
      version: "1.0.0",
      dependencies: { shared: "workspace:*" }
    });
    await writeJson(path.join(root, "packages", "shared", "package.json"), {
      name: "shared",
      version: "2.0.0"
    });

    const report = await analyze(root);
    const api = report.projects.find((project) => project.root === path.join(root, "packages", "api"));
    const shared = api?.dependencies.find((dependency) => dependency.name === "shared");

    expect(api?.packageManager).toBe("pnpm");
    expect(shared).toMatchObject({
      workspace: true,
      workspaceVersion: "2.0.0",
      installedStatus: "installed",
      status: "installed"
    });
  });

  it("correlates Python pyproject, uv lock and installed metadata", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "pyproject.toml"), [
      "[project]",
      'dependencies = ["requests>=2.31", "bad???"]',
      'requires-python = ">=3.10"',
      "[tool.uv]"
    ].join("\n"));
    await writeFile(path.join(root, "uv.lock"), [
      "[[package]]",
      'name = "requests"',
      'version = "2.31.0"'
    ].join("\n"));
    const metadataPath = path.join(
      root,
      ".venv",
      "Lib",
      "site-packages",
      "requests-2.31.dist-info",
      "METADATA"
    );
    await mkdir(path.dirname(metadataPath), { recursive: true });
    await writeFile(metadataPath, "Name: requests\nVersion: 2.31.0\nRequires-Python: >=3.8\n");

    const report = await analyze(root);
    const project = report.projects[0];
    const requests = project?.dependencies.find((dependency) => dependency.name === "requests");
    const bad = project?.dependencies.find((dependency) => dependency.name === "bad");

    expect(project?.packageManager).toBe("uv");
    expect(requests).toMatchObject({
      status: "installed",
      installedVersion: "2.31.0",
      lockfileVersion: "2.31.0",
      lockfileStatus: "matched"
    });
    expect(requests?.compatibility.runtime.status).toBe("compatible");
    expect(bad?.status).toBe("invalid-range");
  });

  it("detects pip requirements and local virtual-environment versions", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "requirements.txt"), "requests>=2.31\nbad???\n");
    const metadataPath = path.join(
      root,
      ".venv",
      "Lib",
      "site-packages",
      "requests-2.31.dist-info",
      "METADATA"
    );
    await mkdir(path.dirname(metadataPath), { recursive: true });
    await writeFile(metadataPath, "Name: requests\nVersion: 2.31.0\n");

    const report = await analyze(root);
    const requests = report.projects[0]?.dependencies.find((dependency) => dependency.name === "requests");
    const bad = report.projects[0]?.dependencies.find((dependency) => dependency.name === "bad");

    expect(report.projects[0]?.packageManager).toBe("pip");
    expect(requests).toMatchObject({
      status: "installed",
      installedVersion: "2.31.0",
      lockfileStatus: "unknown"
    });
    expect(bad?.status).toBe("invalid-range");
  });

  it("uses Poetry lock ranges without assuming a current registry version", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "pyproject.toml"), [
      "[tool.poetry]",
      'name = "api"',
      'version = "1.0.0"',
      "[tool.poetry.dependencies]",
      'python = "^3.10"',
      'requests = "^2.31"'
    ].join("\n"));
    await writeFile(path.join(root, "poetry.lock"), [
      "[[package]]",
      'name = "requests"',
      'version = "2.31.0"'
    ].join("\n"));

    const report = await analyze(root);
    const requests = report.projects[0]?.dependencies.find((dependency) => dependency.name === "requests");

    expect(report.projects[0]?.packageManager).toBe("poetry");
    expect(requests).toMatchObject({
      status: "declared",
      lockfileStatus: "matched",
      lockfileVersion: "2.31.0",
      updateStatus: "unknown"
    });
  });

  it("correlates CMake and Conan dependencies independently", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "CMakeLists.txt"), [
      "find_package(Qt6 6.5 REQUIRED)",
      "find_package(Boost REQUIRED)"
    ].join("\n"));
    await writeFile(path.join(root, "conanfile.txt"), [
      "[requires]",
      "zlib/1.3.1",
      "fmt/[>=10]"
    ].join("\n"));
    await writeJson(path.join(root, "conan.lock"), {
      requires: ["zlib/1.3.1#hash", "fmt/10.2.1#hash"]
    });

    const report = await analyze(root);
    const project = report.projects[0];
    const dependencies = new Map(project?.dependencies.map((dependency) => [dependency.name, dependency]));

    expect(project?.packageManager).toBe("multiple");
    expect(dependencies.get("Qt6")).toMatchObject({
      packageManager: "cmake",
      status: "unknown",
      lockfileStatus: "unknown"
    });
    expect(dependencies.get("zlib")).toMatchObject({
      packageManager: "conan",
      status: "declared",
      lockfileStatus: "matched",
      lockfileVersion: "1.3.1"
    });
    expect(dependencies.get("fmt")).toMatchObject({
      packageManager: "conan",
      status: "declared",
      lockfileStatus: "matched",
      lockfileVersion: "10.2.1"
    });
  });

  it("correlates Yarn and Bun lockfiles", async () => {
    const yarnRoot = await fixture();
    await writeJson(path.join(yarnRoot, "package.json"), {
      packageManager: "yarn@4",
      dependencies: { foo: "^1" }
    });
    await writeFile(path.join(yarnRoot, "yarn.lock"), [
      'foo@^1:',
      '  version "1.2.0"',
      '  resolution "foo@npm:1.2.0"'
    ].join("\n"));

    const bunRoot = await fixture();
    await writeJson(path.join(bunRoot, "package.json"), {
      packageManager: "bun@1",
      dependencies: { foo: "^1" }
    });
    await writeFile(path.join(bunRoot, "bun.lock"), [
      "{",
      '  // Bun lockfile',
      '  "packages": {',
      '    "foo": ["foo@1.2.0", "", {}, ""],',
      "  },",
      "}"
    ].join("\n"));

    const yarn = await analyze(yarnRoot);
    const bun = await analyze(bunRoot);

    expect(yarn.projects[0]?.dependencies[0]).toMatchObject({
      packageManager: "yarn",
      lockfileStatus: "matched",
      lockfileVersion: "1.2.0",
      status: "missing"
    });
    expect(bun.projects[0]?.dependencies[0]).toMatchObject({
      packageManager: "bun",
      lockfileStatus: "matched",
      lockfileVersion: "1.2.0",
      status: "missing"
    });
  });

  it("correlates workspace member dependencies with the workspace root pnpm lockfile", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      name: "monorepo",
      packageManager: "pnpm@10"
    });
    await writeFile(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await writeFile(
      path.join(root, "pnpm-lock.yaml"),
      [
        "lockfileVersion: '9.0'",
        "packages:",
        "  react@19.1.0:",
        "    resolution: {integrity: sha512-abc}"
      ].join("\n")
    );
    await writeJson(path.join(root, "packages", "web", "package.json"), {
      name: "web",
      version: "1.0.0",
      dependencies: { react: "19.1.0" }
    });
    await writeJson(path.join(root, "packages", "web", "node_modules", "react", "package.json"), {
      name: "react",
      version: "19.1.0"
    });

    const report = await analyze(root);
    const web = report.projects.find((project) => project.root === path.join(root, "packages", "web"));
    const react = web?.dependencies.find((dependency) => dependency.name === "react");

    expect(react).toMatchObject({
      status: "installed",
      installedVersion: "19.1.0",
      lockfileStatus: "matched",
      lockfileVersion: "19.1.0"
    });
  });

  it("accepts valid npm semver ranges in standalone package.json with unknown package manager", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "package.json"), {
      name: "standalone",
      dependencies: {
        "@vscode/l10n": "^0.0.18",
        "vscode-json-languageservice": "^6.0.0-next.5"
      }
    });

    const report = await analyze(root);
    const project = report.projects[0];

    expect(project?.packageManager).toBe("unknown");
    expect(project?.dependencies.every((dependency) => !dependency.invalidRange)).toBe(true);
  });
});
