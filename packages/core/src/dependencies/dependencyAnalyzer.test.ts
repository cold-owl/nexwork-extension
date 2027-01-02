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

  it("analyzes Go modules and Cargo manifests with their lockfiles", async () => {
    const goRoot = await fixture();
    await writeFile(path.join(goRoot, "go.mod"), [
      "module example.com/app",
      "go 1.22",
      "require (",
      "  github.com/pkg/errors v0.9.1",
      ")"
    ].join("\n"));
    await writeFile(path.join(goRoot, "go.sum"), "github.com/pkg/errors v0.9.1 h1:abc\n");
    const go = await analyze(goRoot);
    expect(go.projects[0]?.packageManager).toBe("go");
    expect(go.projects[0]?.dependencies[0]).toMatchObject({
      name: "github.com/pkg/errors",
      packageManager: "go",
      requestedRanges: ["v0.9.1"],
      lockfileStatus: "matched",
      lockfileVersion: "v0.9.1",
      status: "declared"
    });

    const cargoRoot = await fixture();
    await writeFile(path.join(cargoRoot, "Cargo.toml"), [
      "[package]",
      'name = "sample"',
      'version = "0.1.0"',
      "[dependencies]",
      'serde = "1.0"',
      'wide = "1.0"',
      "[dev-dependencies]",
      'tempfile = "3.10"'
    ].join("\n"));
    await writeFile(path.join(cargoRoot, "Cargo.lock"), [
      "[[package]]",
      'name = "serde"',
      'version = "1.0.197"',
      "[[package]]",
      'name = "tempfile"',
      'version = "3.10.1"',
      "[[package]]",
      'name = "wide"',
      'version = "1.10.0"'
    ].join("\n"));
    const cargo = await analyze(cargoRoot);
    expect(cargo.projects[0]?.packageManager).toBe("cargo");
    expect(cargo.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "serde", types: ["production"], lockfileStatus: "matched", lockfileVersion: "1.0.197" }),
      expect.objectContaining({ name: "tempfile", types: ["development"], lockfileStatus: "matched", lockfileVersion: "3.10.1" }),
      expect.objectContaining({ name: "wide", types: ["production"], lockfileStatus: "matched", lockfileVersion: "1.10.0" })
    ]));
  });

  it("analyzes Composer and Bundler manifests with lockfile correlation", async () => {
    const composerRoot = await fixture();
    await writeJson(path.join(composerRoot, "composer.json"), {
      require: { "monolog/monolog": "^3.0" },
      "require-dev": { phpunit: "^10.0" }
    });
    await writeJson(path.join(composerRoot, "composer.lock"), {
      packages: [{ name: "monolog/monolog", version: "3.0.0" }],
      "packages-dev": [{ name: "phpunit", version: "10.5.0" }]
    });
    await writeJson(path.join(composerRoot, "vendor", "composer", "installed.json"), {
      packages: [{ name: "monolog/monolog", pretty_version: "3.0.0", version: "3.0.0.0" }]
    });
    const composer = await analyze(composerRoot);
    expect(composer.projects[0]?.packageManager).toBe("composer");
    expect(composer.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "monolog/monolog",
        packageManager: "composer",
        installedStatus: "installed",
        installedVersion: "3.0.0",
        lockfileStatus: "matched",
        lockfileVersion: "3.0.0"
      }),
      expect.objectContaining({
        name: "phpunit",
        types: ["development"],
        installedStatus: "unknown",
        lockfileStatus: "matched"
      })
    ]));

    const rubyRoot = await fixture();
    await writeFile(path.join(rubyRoot, "Gemfile"), [
      'source "https://rubygems.org"',
      'gem "rails", "~> 7.0"',
      'group :development, :test do',
      '  gem "rspec", "~> 3.12"',
      "end"
    ].join("\n"));
    await writeFile(path.join(rubyRoot, "Gemfile.lock"), [
      "GEM",
      "  remote: https://rubygems.org/",
      "  specs:",
      "    rails (7.1.0)",
      "    rspec (3.12.0)",
      "PLATFORMS",
      "  ruby"
    ].join("\n"));
    const ruby = await analyze(rubyRoot);
    expect(ruby.projects[0]?.packageManager).toBe("bundler");
    expect(ruby.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "rails", packageManager: "bundler", lockfileStatus: "matched", lockfileVersion: "7.1.0" }),
      expect.objectContaining({ name: "rspec", types: ["development"], lockfileStatus: "matched", lockfileVersion: "3.12.0" })
    ]));
  });

  it("analyzes Deno and Dart Pub dependencies", async () => {
    const denoRoot = await fixture();
    await writeJson(path.join(denoRoot, "deno.json"), {
      imports: { chalk: "npm:chalk@^5.0.0" }
    });
    await writeJson(path.join(denoRoot, "deno.lock"), {
      version: "4",
      specifiers: { "npm:chalk@^5.0.0": "npm:chalk@5.3.0" }
    });
    const deno = await analyze(denoRoot);
    expect(deno.projects[0]?.packageManager).toBe("deno");
    expect(deno.projects[0]?.dependencies[0]).toMatchObject({
      name: "chalk", packageManager: "deno", lockfileStatus: "matched",
      lockfileVersion: "5.3.0", status: "declared"
    });

    const dartRoot = await fixture();
    await writeFile(path.join(dartRoot, "pubspec.yaml"), [
      "name: example",
      "dependencies:",
      "  http: ^1.2.0",
      "dev_dependencies:",
      "  test: ^1.25.0"
    ].join("\n"));
    await writeFile(path.join(dartRoot, "pubspec.lock"), [
      "packages:",
      "  http:",
      "    dependency: direct main",
      '    version: "1.2.1"',
      "  test:",
      "    dependency: direct dev",
      '    version: "1.25.2"'
    ].join("\n"));
    const dart = await analyze(dartRoot);
    expect(dart.projects[0]?.packageManager).toBe("pub");
    expect(dart.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "http", lockfileStatus: "matched", lockfileVersion: "1.2.1" }),
      expect.objectContaining({ name: "test", types: ["development"], lockfileStatus: "matched", lockfileVersion: "1.25.2" })
    ]));
  });

  it("uses NuGet project assets as installed-version evidence without guessing absent packages", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "App.csproj"), [
      "<Project>",
      "  <ItemGroup>",
      '    <PackageReference Include="Newtonsoft.Json" Version="13.0.1" />',
      '    <PackageReference Include="Serilog" Version="4.0.1" />',
      "  </ItemGroup>",
      "</Project>"
    ].join("\n"));
    await writeJson(path.join(root, "package.json"), {
      name: "mixed-workspace",
      dependencies: { react: "^19.0.0" }
    });
    await writeJson(path.join(root, "package-lock.json"), {
      name: "mixed-workspace",
      lockfileVersion: 3,
      packages: {
        "": { name: "mixed-workspace", version: "1.0.0" },
        "node_modules/react": { version: "19.0.0" }
      }
    });
    await writeJson(path.join(root, "node_modules", "react", "package.json"), {
      name: "react",
      version: "19.0.0"
    });
    // A same-named Node package must not override the NuGet restored version.
    await writeJson(path.join(root, "node_modules", "Newtonsoft.Json", "package.json"), {
      name: "Newtonsoft.Json",
      version: "99.0.0"
    });
    await writeJson(path.join(root, "obj", "project.assets.json"), {
      version: 3,
      targets: {
        "net8.0": {
          "Newtonsoft.Json/13.0.1": { type: "package" }
        }
      },
      libraries: {
        "Newtonsoft.Json/13.0.1": { type: "package", path: "newtonsoft.json/13.0.1" }
      }
    });

    const report = await analyze(root);
    const newtonsoft = report.projects[0]?.dependencies.find((item) => item.name === "Newtonsoft.Json");
    const serilog = report.projects[0]?.dependencies.find((item) => item.name === "Serilog");
    const react = report.projects[0]?.dependencies.find((item) => item.name === "react");

    expect(newtonsoft).toMatchObject({
      installedStatus: "installed",
      installedVersion: "13.0.1",
      status: "installed"
    });
    expect(newtonsoft?.installedVersion).not.toBe("99.0.0");
    expect(serilog).toMatchObject({
      installedStatus: "unknown",
      status: "unknown"
    });
    expect(react).toMatchObject({
      packageManager: "npm",
      installedStatus: "installed",
      installedVersion: "19.0.0",
      status: "installed"
    });
  });

  it("analyzes NuGet, Maven, Gradle and Swift package dependencies", async () => {
    const nugetRoot = await fixture();
    await writeFile(path.join(nugetRoot, "App.csproj"), '<Project><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.1" /></ItemGroup></Project>');
    await writeJson(path.join(nugetRoot, "packages.lock.json"), {
      dependencies: {
        "net8.0": {
          "Newtonsoft.Json": { type: "Direct", requested: "[13.0.1, )", resolved: "13.0.1" }
        }
      }
    });
    const nuget = await analyze(nugetRoot);
    expect(nuget.projects[0]?.packageManager).toBe("nuget");
    expect(nuget.projects[0]?.dependencies[0]).toMatchObject({
      name: "Newtonsoft.Json", packageManager: "nuget", lockfileStatus: "matched", lockfileVersion: "13.0.1",
      installedStatus: "unknown", status: "declared"
    });

    const mavenRoot = await fixture();
    await writeFile(path.join(mavenRoot, "pom.xml"), [
      "<project>",
      "  <properties><junit.version>5.11.0</junit.version></properties>",
      "  <dependencies>",
      "    <dependency><groupId>org.example</groupId><artifactId>client</artifactId><version>1.2.3</version></dependency>",
      "    <dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>${junit.version}</version><scope>test</scope></dependency>",
      "    <dependency><groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId><version>2.0.16</version><scope>runtime</scope></dependency>",
      "    <dependency><groupId>jakarta.servlet</groupId><artifactId>jakarta.servlet-api</artifactId><version>6.1.0</version><scope>provided</scope></dependency>",
      "  </dependencies>",
      "</project>"
    ].join("\n"));
    const maven = await analyze(mavenRoot);
    expect(maven.projects[0]?.packageManager).toBe("maven");
    expect(maven.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "org.example:client", packageManager: "maven", requestedRanges: ["1.2.3"], types: ["production"]
      }),
      expect.objectContaining({
        name: "org.junit.jupiter:junit-jupiter", requestedRanges: ["5.11.0"], types: ["development"]
      }),
      expect.objectContaining({
        name: "org.slf4j:slf4j-api", requestedRanges: ["2.0.16"], types: ["runtime"]
      }),
      expect.objectContaining({
        name: "jakarta.servlet:jakarta.servlet-api", requestedRanges: ["6.1.0"], types: ["optional"]
      })
    ]));

    const gradleRoot = await fixture();
    await writeFile(path.join(gradleRoot, "build.gradle"), 'dependencies { implementation("org.example:client:2.0.0") }');
    await writeFile(path.join(gradleRoot, "gradle.lockfile"), "org.example:client:2.0.0=runtimeClasspath\n");
    const gradle = await analyze(gradleRoot);
    expect(gradle.projects[0]?.packageManager).toBe("gradle");
    expect(gradle.projects[0]?.dependencies[0]).toMatchObject({
      name: "org.example:client", packageManager: "gradle", lockfileStatus: "matched", lockfileVersion: "2.0.0"
    });

    const swiftRoot = await fixture();
    await writeFile(path.join(swiftRoot, "Package.swift"), 'let package = Package(dependencies: [.package(url: "https://github.com/apple/swift-collections.git", from: "1.1.0")])');
    await writeJson(path.join(swiftRoot, "Package.resolved"), {
      pins: [{ identity: "swift-collections", state: { version: "1.1.2" } }]
    });
    const swift = await analyze(swiftRoot);
    expect(swift.projects[0]?.packageManager).toBe("swiftpm");
    expect(swift.projects[0]?.dependencies[0]).toMatchObject({
      name: "swift-collections", packageManager: "swiftpm", lockfileStatus: "matched", lockfileVersion: "1.1.2"
    });
  });


  it("analyzes vcpkg manifest and lockfile dependencies", async () => {
    const root = await fixture();
    await writeJson(path.join(root, "vcpkg.json"), {
      name: "native-app",
      version: "1.0.0",
      dependencies: [
        "fmt",
        { name: "boost", "version>=": "1.82.0" }
      ]
    });
    await writeJson(path.join(root, "vcpkg-lock.json"), {
      version: 1,
      dependencies: [
        { name: "fmt", version: "10.2.1" },
        { name: "boost", version: "1.83.0" }
      ]
    });
    const report = await analyze(root);
    expect(report.projects[0]?.packageManager).toBe("vcpkg");
    expect(report.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "fmt", packageManager: "vcpkg", lockfileStatus: "matched", lockfileVersion: "10.2.1" }),
      expect.objectContaining({ name: "boost", packageManager: "vcpkg", lockfileStatus: "matched", lockfileVersion: "1.83.0" })
    ]));
  });


  it("analyzes SBT, Mix and Haskell Cabal declarations", async () => {
    const sbtRoot = await fixture();
    await writeFile(path.join(sbtRoot, "build.sbt"), [
      'libraryDependencies ++= Seq("org.scalameta" %% "munit" % "0.7.29" % Test, "com.typesafe" % "config" % "1.4.2")'
    ].join("\n"));
    const sbt = await analyze(sbtRoot);
    expect(sbt.projects[0]?.packageManager).toBe("sbt");
    expect(sbt.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "org.scalameta:munit", types: ["development"], requestedRanges: ["0.7.29"] }),
      expect.objectContaining({ name: "com.typesafe:config", types: ["production"], requestedRanges: ["1.4.2"] })
    ]));

    const mixRoot = await fixture();
    await writeFile(path.join(mixRoot, "mix.exs"), [
      "defmodule Sample.MixProject do",
      "  defp deps do",
      "    [",
      '      {:phoenix, "~> 1.7"},',
      '      {:plug_cowboy, "~> 2.5", only: [:dev, :test]}',
      "    ]",
      "  end",
      "end"
    ].join("\n"));
    const mix = await analyze(mixRoot);
    expect(mix.projects[0]?.packageManager).toBe("mix");
    expect(mix.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "phoenix", types: ["production"], requestedRanges: ["~> 1.7"] }),
      expect.objectContaining({ name: "plug_cowboy", types: ["development"], requestedRanges: ["~> 2.5"] })
    ]));

    const haskellRoot = await fixture();
    await writeFile(path.join(haskellRoot, "sample.cabal"), [
      "cabal-version: 2.4",
      "name: sample",
      "library",
      "  build-depends:",
      "    base >=4.7 && <5,",
      "    text >=1.2",
      "test-suite sample-test",
      "  type: exitcode-stdio-1.0",
      "  build-depends:",
      "    base >=4.7 && <5,",
      "    hspec >=2.7"
    ].join("\n"));
    const haskell = await analyze(haskellRoot);
    expect(haskell.projects[0]?.packageManager).toBe("stack");
    expect(haskell.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "base", types: ["production", "development"], duplicate: true }),
      expect.objectContaining({ name: "hspec", types: ["development"] })
    ]));
  });


  it("analyzes Bazel MODULE.bazel dependencies and lockfile versions", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "MODULE.bazel"), [
      'module(name = "sample", version = "1.0.0")',
      'bazel_dep(name = "rules_cc", version = "0.0.9")',
      'bazel_dep(name = "platforms", version = "0.0.10", dev_dependency = True)'
    ].join("\n"));
    await writeJson(path.join(root, "MODULE.bazel.lock"), {
      lockFileVersion: 9,
      moduleDepGraph: {
        "rules_cc@0.0.9": [],
        "platforms@0.0.10": []
      }
    });
    const report = await analyze(root);
    expect(report.projects[0]?.packageManager).toBe("bazel");
    expect(report.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "rules_cc", types: ["production"], packageManager: "bazel",
        lockfileStatus: "matched", lockfileVersion: "0.0.9"
      }),
      expect.objectContaining({
        name: "platforms", types: ["development"], packageManager: "bazel",
        lockfileStatus: "matched", lockfileVersion: "0.0.10"
      })
    ]));
  });


  it("applies the selected performance profile to dependency metadata reads", async () => {
    const root = await fixture();
    const manifest = path.join(root, "package.json");
    await writeFile(
      manifest,
      JSON.stringify({ name: "large-project", version: "1.0.0" }) + " ".repeat(2 * 1024 * 1024)
    );
    const scanReport = await new WorkspaceScanner().scan(root);
    const report = await new DependencyAnalyzer().analyze(scanReport, undefined, "low-resource");

    expect(report.warnings.some((warning) =>
      warning.path === manifest && warning.message.includes("configured limit")
    )).toBe(true);
  });


  it("resolves Gradle version-catalog aliases and bundles from libs.versions.toml", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "gradle"), { recursive: true });
    await writeFile(path.join(root, "build.gradle.kts"), [
      "dependencies {",
      "  implementation(libs.guava)",
      "  testImplementation(libs.junit.jupiter)",
      "  implementation(libs.bundles.logging)",
      "}"
    ].join("\n"));
    await writeFile(path.join(root, "gradle", "libs.versions.toml"), [
      "[versions]",
      'guava = "33.3.0-jre"',
      'junit = "5.11.0"',
      'slf4j = "2.0.16"',
      "[libraries]",
      'guava = { module = "com.google.guava:guava", version.ref = "guava" }',
      'junit-jupiter = { module = "org.junit.jupiter:junit-jupiter", version.ref = "junit" }',
      'slf4j-api = { module = "org.slf4j:slf4j-api", version.ref = "slf4j" }',
      "[bundles]",
      'logging = ["slf4j-api"]'
    ].join("\n"));
    await writeFile(path.join(root, "gradle.lockfile"), [
      "com.google.guava:guava:33.3.0-jre=runtimeClasspath",
      "org.junit.jupiter:junit-jupiter:5.11.0=testRuntimeClasspath",
      "org.slf4j:slf4j-api:2.0.16=runtimeClasspath"
    ].join("\n"));

    const report = await analyze(root);
    expect(report.projects[0]?.packageManager).toBe("gradle");
    expect(report.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "com.google.guava:guava",
        types: ["production"],
        requestedRanges: ["33.3.0-jre"],
        lockfileStatus: "matched",
        lockfileVersion: "33.3.0-jre"
      }),
      expect.objectContaining({
        name: "org.junit.jupiter:junit-jupiter",
        types: ["development"],
        requestedRanges: ["5.11.0"],
        lockfileStatus: "matched"
      }),
      expect.objectContaining({
        name: "org.slf4j:slf4j-api",
        types: ["production"],
        requestedRanges: ["2.0.16"],
        lockfileStatus: "matched"
      })
    ]));
  });



  it("resolves NuGet PackageReference versions from Directory.Packages.props", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "Directory.Packages.props"), [
      "<Project>",
      "  <PropertyGroup><SerilogVersion>4.0.0</SerilogVersion></PropertyGroup>",
      "  <ItemGroup>",
      '    <PackageVersion Include="Newtonsoft.Json" Version="13.0.3" />',
      '    <PackageVersion Include="Serilog" Version="$(SerilogVersion)" />',
      "  </ItemGroup>",
      "</Project>"
    ].join("\n"));
    await writeFile(path.join(root, "src", "App.csproj"), [
      "<Project>",
      "  <ItemGroup>",
      '    <PackageReference Include="Newtonsoft.Json" />',
      '    <PackageReference Include="Serilog" />',
      '    <PackageReference Include="NUnit" Version="4.2.2" />',
      "  </ItemGroup>",
      "</Project>"
    ].join("\n"));

    const report = await analyze(root);
    expect(report.projects).toHaveLength(1);
    expect(report.projects[0]?.root).toBe(path.join(root, "src"));
    expect(report.projects[0]?.packageManager).toBe("nuget");
    expect(report.projects[0]?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "Newtonsoft.Json", requestedRanges: ["13.0.3"]
      }),
      expect.objectContaining({
        name: "Serilog", requestedRanges: ["4.0.0"]
      }),
      expect.objectContaining({
        name: "NUnit", requestedRanges: ["4.2.2"]
      })
    ]));
  });


});
