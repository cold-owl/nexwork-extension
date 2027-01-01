import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceScanner } from "./workspaceScanner.js";
import { combineScanReports } from "./combineReports.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, {
    recursive: true,
    force: true
  })));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("WorkspaceScanner", () => {

  it("supports immediate scan cancellation", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "main.ts"), "export {};");
    const controller = new AbortController();
    controller.abort();

    await expect(new WorkspaceScanner().scan(root, { signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
  });


  it("bounds directory entries and keeps the lexicographically first entries", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "z-last.ts"), "export {};");
    await writeFile(path.join(root, "a-first.js"), "export {};");
    await writeFile(path.join(root, "m-middle.py"), "pass");

    const report = await new WorkspaceScanner({ maxDirectoryEntries: 2 }).scan(root);

    expect(report.truncated).toBe(true);
    expect(report.filesScanned).toBe(2);
    expect(report.languages).toEqual(["javascript", "python"]);
    expect(report.warnings.some((warning) => warning.message.includes("Directory entry limit"))).toBe(true);
  });

  it("stops the entire traversal when the global file budget is reached", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "a-first"));
    await mkdir(path.join(root, "b-second"));
    await writeFile(path.join(root, "a-first", "main.ts"), "export {};");
    await writeFile(path.join(root, "b-second", "main.py"), "pass");

    const report = await new WorkspaceScanner({ maxFiles: 1 }).scan(root);

    expect(report.filesScanned).toBe(1);
    expect(report.directoriesScanned).toBe(2);
    expect(report.languages).toEqual(["typescript"]);
    expect(report.truncated).toBe(true);
  });

  it("bounds total directory traversal even when directories contain no files", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "alpha"));
    await mkdir(path.join(root, "beta"));
    await mkdir(path.join(root, "gamma"));

    const report = await new WorkspaceScanner({ maxDirectories: 2 }).scan(root);

    expect(report.filesScanned).toBe(0);
    expect(report.directoriesScanned).toBe(2);
    expect(report.truncated).toBe(true);
    expect(report.warnings.some((warning) => warning.message.includes("Workspace directory limit"))).toBe(true);
  });

  it("returns an empty report for an empty workspace", async () => {
    const root = await fixture();
    const report = await new WorkspaceScanner().scan(root);

    expect(report.projects).toEqual([]);
    expect(report.languages).toEqual([]);
    expect(report.filesScanned).toBe(0);
  });



  it("attaches Gradle version catalogs to the parent Gradle project", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "gradle"), { recursive: true });
    await writeFile(path.join(root, "build.gradle.kts"), "dependencies {}");
    await writeFile(path.join(root, "gradle", "libs.versions.toml"), [
      "[versions]",
      'guava = "33.3.0"',
      "[libraries]",
      'guava = { module = "com.google.guava:guava", version.ref = "guava" }'
    ].join("\n"));

    const report = await new WorkspaceScanner().scan(root);

    expect(report.projects).toHaveLength(1);
    expect(report.projects[0]?.root).toBe(root);
    expect(report.projects[0]?.manifests.map((manifest) => manifest.kind))
      .toEqual(expect.arrayContaining(["gradle", "gradle-version-catalog"]));
    expect(report.projects[0]?.packageManagers).toContain("gradle");
  });

  it("detects Deno, Dart and Swift version files and infers their ecosystems", async () => {
    const root = await fixture();
    const denoRoot = path.join(root, "deno");
    const dartRoot = path.join(root, "dart");
    const swiftRoot = path.join(root, "swift");
    await mkdir(denoRoot, { recursive: true });
    await mkdir(dartRoot, { recursive: true });
    await mkdir(swiftRoot, { recursive: true });
    await writeFile(path.join(denoRoot, ".deno-version"), "2.1.4\n");
    await writeFile(path.join(denoRoot, "deno.json"), "{}");
    await writeFile(path.join(dartRoot, ".dart-version"), "3.6.1\n");
    await writeFile(path.join(dartRoot, "pubspec.yaml"), "name: sample\n");
    await writeFile(path.join(swiftRoot, ".swift-version"), "6.0.2\n");
    await writeFile(path.join(swiftRoot, "Package.swift"), "// swift-tools-version: 5.10\n");

    const report = await new WorkspaceScanner().scan(root);
    const projectFor = (projectRoot: string) =>
      report.projects.find((project) => project.root === projectRoot);

    expect(projectFor(denoRoot)?.manifests.map((manifest) => manifest.kind))
      .toEqual(expect.arrayContaining(["deno-version", "deno"]));
    expect(projectFor(denoRoot)?.inferredLanguages).toContain("javascript");
    expect(projectFor(dartRoot)?.manifests.map((manifest) => manifest.kind))
      .toEqual(expect.arrayContaining(["dart-version", "pubspec"]));
    expect(projectFor(dartRoot)?.inferredLanguages).toContain("dart");
    expect(projectFor(swiftRoot)?.manifests.map((manifest) => manifest.kind))
      .toEqual(expect.arrayContaining(["swift-version", "swift-package"]));
    expect([
      ...(projectFor(swiftRoot)?.languages ?? []),
      ...(projectFor(swiftRoot)?.inferredLanguages ?? [])
    ]).toContain("swift");
  });

  it("detects mixed ecosystems and frameworks without executing project code", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "src"));
    await mkdir(path.join(root, "native"));
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "mixed",
      dependencies: { react: "^19.0.0", express: "^5.0.0" }
    }));
    await writeFile(path.join(root, "src", "index.ts"), "export const value = 1;");
    await writeFile(path.join(root, "pyproject.toml"), "[project]\nname='api'");
    await writeFile(path.join(root, "main.py"), "print('hello')");
    await writeFile(path.join(root, "native", "main.cpp"), "int main() {}");
    await writeFile(path.join(root, "native", "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.20)");

    const report = await new WorkspaceScanner().scan(root);

    expect(report.languages).toEqual(["cpp", "python", "typescript"]);
    expect(report.projects).toHaveLength(2);
    expect(report.projects.find((project) => project.root === root)?.frameworks).toEqual(["Express", "React"]);
  });

  it("attaches nested source folders to the nearest manifest project", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "packages", "api", "src"), { recursive: true });
    await writeFile(path.join(root, "packages", "api", "package.json"), JSON.stringify({ name: "api" }));
    await writeFile(path.join(root, "packages", "api", "pnpm-lock.yaml"), "");
    await writeFile(path.join(root, "packages", "api", "src", "index.ts"), "export {}");

    const report = await new WorkspaceScanner().scan(root);

    expect(report.projects).toHaveLength(1);
    expect(report.projects[0]?.root).toBe(path.join(root, "packages", "api"));
    expect(report.projects[0]?.packageManagers).toEqual(["pnpm"]);
  });

  it("excludes dependency directories and reports malformed manifests", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "node_modules"));
    await writeFile(path.join(root, "node_modules", "index.js"), "throw new Error()");
    await writeFile(path.join(root, "package.json"), "{ invalid");

    const report = await new WorkspaceScanner().scan(root);

    expect(report.filesScanned).toBe(1);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]?.path).toBe(path.join(root, "package.json"));
  });

  it("skips oversized manifests without reading their contents", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "oversized",
      dependencies: { react: "^19" }
    }) + " ".repeat(128));

    const report = await new WorkspaceScanner({ maxMetadataFileBytes: 32 }).scan(root);
    const manifest = report.projects[0]?.manifests[0];

    expect(manifest?.contentFingerprint).toBeUndefined();
    expect(report.projects[0]?.frameworks).toEqual([]);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]?.message).toContain("configured limit of 32 bytes");
  });

  it("stops at configured limits instead of scanning indefinitely", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "nested"));
    await writeFile(path.join(root, "nested", "main.py"), "print(1)");

    const report = await new WorkspaceScanner({ maxDepth: 0 }).scan(root);

    expect(report.truncated).toBe(true);
    expect(report.filesScanned).toBe(0);
  });

  it("bounds nested-project inspection across generated folders and reports truncation", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "build", "alpha"), { recursive: true });
    await mkdir(path.join(root, "build", "beta"), { recursive: true });
    await mkdir(path.join(root, "build", "gamma"), { recursive: true });

    const report = await new WorkspaceScanner({
      maxNestedProjectProbeEntries: 2
    }).scan(root);

    expect(report.projects).toHaveLength(0);
    expect(report.truncated).toBe(true);
    expect(report.warnings.some((warning) =>
      warning.message.includes("Nested-project inspection was truncated")
    )).toBe(true);
  });

  it("shares the nested-project probe budget across generated folders", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "build", "alpha"), { recursive: true });
    await mkdir(path.join(root, "build", "beta"), { recursive: true });
    await mkdir(path.join(root, "dist", "gamma"), { recursive: true });
    await mkdir(path.join(root, "dist", "delta"), { recursive: true });

    const report = await new WorkspaceScanner({
      maxNestedProjectProbeEntries: 2
    }).scan(root);

    expect(report.truncated).toBe(true);
    expect(report.warnings.some((warning) =>
      warning.message.includes("scan-wide nested-project inspection budget")
    )).toBe(true);
  });

  it("bounds directory handles opened by nested-project checks", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "build", "nested"), { recursive: true });
    await writeFile(path.join(root, "build", "nested", "package.json"), JSON.stringify({ name: "nested" }));

    const report = await new WorkspaceScanner({
      maxNestedProjectProbeDirectories: 1
    }).scan(root);

    expect(report.projects).toHaveLength(0);
    expect(report.truncated).toBe(true);
    expect(report.warnings.some((warning) =>
      warning.message.includes("Nested-project inspection was truncated")
    )).toBe(true);
  });

  it("preserves nested projects inside generated directories", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "build", "nested", "src"), { recursive: true });
    await writeFile(path.join(root, "build", "nested", "package.json"), JSON.stringify({ name: "nested" }));
    await writeFile(path.join(root, "build", "nested", "src", "index.ts"), "export {}");

    const report = await new WorkspaceScanner().scan(root);

    expect(report.projects).toHaveLength(1);
    expect(report.projects[0]?.root).toBe(path.join(root, "build", "nested"));
  });

  it("counts exactly the configured maximum number of files", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "first.py"), "print(1)");
    await writeFile(path.join(root, "second.py"), "print(2)");

    const report = await new WorkspaceScanner({ maxFiles: 1 }).scan(root);

    expect(report.filesScanned).toBe(1);
    expect(report.truncated).toBe(true);
  });

  it("changes the workspace fingerprint when manifest content changes", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      dependencies: { react: "^19" }
    }));
    const first = await new WorkspaceScanner().scan(root);

    await writeFile(path.join(root, "package.json"), JSON.stringify({
      dependencies: { react: "^20" }
    }));
    const second = await new WorkspaceScanner().scan(root);

    expect(second.workspaceStateFingerprint).not.toBe(first.workspaceStateFingerprint);
  });

  it("combines reports from multiple workspace folders", async () => {
    const first = await fixture();
    const second = await fixture();
    await writeFile(path.join(first, "main.py"), "print(1)");
    await writeFile(path.join(second, "main.ts"), "export {}");

    const reports = await Promise.all([
      new WorkspaceScanner().scan(first),
      new WorkspaceScanner().scan(second)
    ]);
    const combined = combineScanReports(reports);

    expect(combined.workspaceRoots).toEqual([first, second]);
    expect(combined.languages).toEqual(["python", "typescript"]);
    expect(combined.filesScanned).toBe(2);
  });

  it("excludes .vscode-test even when it contains nested package.json manifests and excludes dist-test", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "packages", "vscode", ".vscode-test", "vscode-win32", "resources", "app"), {
      recursive: true
    });
    await writeFile(
      path.join(root, "packages", "vscode", ".vscode-test", "vscode-win32", "resources", "app", "package.json"),
      JSON.stringify({ name: "code-oss" })
    );
    await mkdir(path.join(root, "packages", "vscode", ".vscode-test", "ext"), { recursive: true });
    await writeFile(
      path.join(root, "packages", "vscode", ".vscode-test", "ext", "package.json"),
      JSON.stringify({ name: "bundled-ext" })
    );
    await mkdir(path.join(root, "packages", "vscode", "dist-test"), { recursive: true });
    await writeFile(
      path.join(root, "packages", "vscode", "dist-test", "test.js"),
      "module.exports = {};"
    );
    await writeFile(
      path.join(root, "packages", "vscode", "package.json"),
      JSON.stringify({ name: "my-extension" })
    );

    const report = await new WorkspaceScanner().scan(root);

    expect(report.projects).toHaveLength(1);
    expect(report.projects[0]?.root).toBe(path.join(root, "packages", "vscode"));
    expect(report.languages).toEqual([]);
  });

  it("exposes TypeScript configs, CI workflows, and documentation dirs as metadata without creating projects", async () => {
    const root = await fixture();
    await mkdir(path.join(root, ".github", "workflows"), { recursive: true });
    await mkdir(path.join(root, "docs"), { recursive: true });
    await writeFile(path.join(root, "tsconfig.json"), JSON.stringify({ files: [] }));
    await writeFile(path.join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: {} }));
    await writeFile(path.join(root, ".github", "workflows", "ci.yml"), "name: CI\n");
    await writeFile(path.join(root, "docs", "ARCHITECTURE.md"), "# Architecture\n");

    const report = await new WorkspaceScanner().scan(root);

    expect(report.projects).toEqual([]);
    expect(report.metadata).toEqual({
      typescriptConfigs: [
        path.join(root, "tsconfig.base.json"),
        path.join(root, "tsconfig.json")
      ],
      ciWorkflows: [path.join(root, ".github", "workflows", "ci.yml")],
      documentationDirs: [path.join(root, "docs")],
      environmentVariableNames: [],
      environmentMarkers: [path.join(root, "tsconfig.json")]
    });
  });

  it("records static environment-variable references without reading or retaining values", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "index.ts"),
      "const token = process.env.API_TOKEN;\nconst database = process.env[\"DATABASE_URL\"];\nconst mode = import.meta.env.VITE_MODE;\nconst apiKey = process.env.apiKey;\nconst privateValue = \"secret-value-must-not-be-recorded\";\n");
    await writeFile(path.join(root, "service.py"),
      "import os\n token = os.getenv('SERVICE_TOKEN')\n region = os.environ.get('AWS_REGION')\n");
    await writeFile(path.join(root, "compose.yaml"),
      "services:\n  app:\n    environment:\n      - REDIS_URL=" + "$" + "{REDIS_URL}\n");
    const report = await new WorkspaceScanner().scan(root);
    const references = report.metadata?.environmentVariableReferences ?? [];
    const names = references.map((reference) => reference.name);
    expect(names).toEqual(expect.arrayContaining([
      "API_TOKEN", "DATABASE_URL", "VITE_MODE", "apiKey", "SERVICE_TOKEN", "AWS_REGION", "REDIS_URL"
    ]));
    expect(references.some((reference) => reference.location.endsWith("index.ts"))).toBe(true);
    expect(JSON.stringify(report)).not.toContain("secret-value-must-not-be-recorded");
  });

  it("bounds static environment-reference inspection on low-resource workspaces", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "a.ts"), "const token = process.env.API_TOKEN;\n");
    await writeFile(path.join(root, "b.py"), "import os\nos.getenv('SERVICE_TOKEN')\n");
    const report = await new WorkspaceScanner({ maxEnvironmentSourceFiles: 1 }).scan(root);
    expect(report.metadata?.environmentVariableReferences?.length ?? 0).toBeLessThanOrEqual(1);
    expect(report.truncated).toBe(true);
    expect(report.warnings.some((warning) => warning.message.includes("environment-variable reference inspection"))).toBe(true);
  });

  it("reads only explicitly named environment templates and never real .env files", async () => {
    const root = await fixture();
    await writeFile(path.join(root, ".env"), "SECRET_DATABASE_PASSWORD=private-value\n");
    await writeFile(path.join(root, ".env.dist"), "DIST_DATABASE_URL=\n");
    await writeFile(path.join(root, ".env.defaults"), "DEFAULT_LOG_LEVEL=info\n");
    await writeFile(path.join(root, "env.example"), "PUBLIC_API_URL=\n");
    await writeFile(path.join(root, "example.env"), "EXAMPLE_FEATURE_FLAG=true\n");

    const report = await new WorkspaceScanner().scan(root);
    const names = report.metadata?.environmentVariableNames ?? [];

    expect(names).toEqual(["DEFAULT_LOG_LEVEL", "DIST_DATABASE_URL", "EXAMPLE_FEATURE_FLAG", "PUBLIC_API_URL"]);
    expect(report.metadata?.environmentTemplatePaths).toEqual([
      ".env.defaults",
      ".env.dist",
      "env.example",
      "example.env"
    ].map((name) => path.join(root, name)));
    expect(JSON.stringify(report)).not.toContain("SECRET_DATABASE_PASSWORD");
    expect(JSON.stringify(report)).not.toContain("private-value");
  });

  it("preserves safe environment template paths when combining workspace scans", async () => {
    const firstRoot = await fixture();
    const secondRoot = await fixture();
    await writeFile(path.join(firstRoot, ".env.example"), "FIRST_KEY=\\n");
    await writeFile(path.join(secondRoot, "env.example"), "SECOND_KEY=\\n");

    const [first, second] = await Promise.all([
      new WorkspaceScanner().scan(firstRoot),
      new WorkspaceScanner().scan(secondRoot)
    ]);
    const combined = combineScanReports([first, second]);

    expect(combined.metadata?.environmentTemplatePaths).toEqual([
      path.join(firstRoot, ".env.example"),
      path.join(secondRoot, "env.example")
    ].sort());
  });

  it("discovers markers declared by the environment catalogue", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "MODULE.bazel"), "module(name = \"sample\")\\n");
    await writeFile(path.join(root, "kustomization.yaml"), "resources: []\\n");
    await writeFile(path.join(root, "terraform.tfvars"), "region = \"test\"\\n");
    const report = await new WorkspaceScanner().scan(root);
    expect(report.metadata?.environmentMarkers).toEqual([
      path.join(root, "kustomization.yaml"),
      path.join(root, "terraform.tfvars")
    ]);
    expect(report.projects.flatMap((project) => project.manifests.map((manifest) => manifest.kind)))
      .toContain("bazel");
  });

  it("recognises standard version-manager manifest files", async () => {
    const root = await fixture();
    await writeFile(path.join(root, ".tool-versions"), "nodejs 22.13.1\npython 3.12.3\nruby 3.3.6\n");
    await writeFile(path.join(root, "mise.toml"), '[tools]\nnode = "22.14.0"\npython = "3.13.1"\n');
    await writeFile(path.join(root, ".java-version"), "21.0.2\n");
    await writeFile(path.join(root, ".go-version"), "1.23.4\n");

    const report = await new WorkspaceScanner().scan(root);
    const manifests = report.projects[0]?.manifests ?? [];
    expect(manifests.map((manifest) => manifest.kind)).toEqual(expect.arrayContaining([
      "tool-versions", "mise-config", "java-version", "go-version"
    ]));
    expect(report.inferredLanguages).toEqual(expect.arrayContaining(["java", "go"]));
  });

  it("detects Zig, Nim, OCaml, Clojure, Erlang, F# and Julia ecosystems", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "main.zig"), "pub fn main() void {}\n");
    await writeFile(path.join(root, "build.zig"), "pub fn build() void {}\n");
    await writeFile(path.join(root, "sample.nim"), "echo \"hello\"\n");
    await writeFile(path.join(root, "sample.nimble"), "version = \"0.1.0\"\n");
    await writeFile(path.join(root, "main.ml"), "let main = print_endline \"hello\"\n");
    await writeFile(path.join(root, "dune-project"), "(lang dune 3.0)\n");
    await writeFile(path.join(root, "app.clj"), "(ns app)\n");
    await writeFile(path.join(root, "deps.edn"), "{}\n");
    await writeFile(path.join(root, "main.erl"), "-module(main).\n");
    await writeFile(path.join(root, "rebar.config"), "{}.\n");
    await writeFile(path.join(root, "Program.fs"), "printfn \"hello\"\n");
    await writeFile(path.join(root, "main.jl"), "println(\"hello\")\n");
    await writeFile(path.join(root, "Project.toml"), "name = \"Sample\"\n");

    const report = await new WorkspaceScanner().scan(root);
    expect(report.languages).toEqual(expect.arrayContaining([
      "zig", "nim", "ocaml", "clojure", "erlang", "fsharp", "julia"
    ]));
    const manifests = report.projects.flatMap((project) => project.manifests.map((manifest) => manifest.kind));
    expect(manifests).toEqual(expect.arrayContaining([
      "zig-build", "nimble", "ocaml-dune", "clojure-deps", "erlang-rebar", "julia-project"
    ]));
    const managers = report.projects.flatMap((project) => project.packageManagers);
    expect(managers).toEqual(expect.arrayContaining([
      "nimble", "clojure", "rebar3", "julia"
    ]));
  });

  it("infers JavaScript from package.json without claiming confirmed source files", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "js-only" }));

    const report = await new WorkspaceScanner().scan(root);

    expect(report.languages).toEqual([]);
    expect(report.inferredLanguages).toEqual(["javascript"]);
    expect(report.projects[0]?.languages).toEqual([]);
    expect(report.projects[0]?.inferredLanguages).toEqual(["javascript"]);
  });

  it("infers Python from requirements.txt without claiming confirmed source files", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "requirements.txt"), "requests>=2.31\n");

    const report = await new WorkspaceScanner().scan(root);

    expect(report.languages).toEqual([]);
    expect(report.inferredLanguages).toEqual(["python"]);
    expect(report.projects[0]?.languages).toEqual([]);
    expect(report.projects[0]?.inferredLanguages).toEqual(["python"]);
  });

  it("distinguishes inferred languages for a mixed manifest-only JavaScript and Python project", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "mixed-manifests" }));
    await writeFile(path.join(root, "requirements.txt"), "flask>=3.0\n");

    const report = await new WorkspaceScanner().scan(root);

    expect(report.languages).toEqual([]);
    expect(report.inferredLanguages).toEqual(["javascript", "python"]);
    expect(report.projects[0]?.languages).toEqual([]);
    expect(report.projects[0]?.inferredLanguages).toEqual(["javascript", "python"]);
  });

  it("marks languages as confirmed and not inferred when actual source files exist", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "ts-app" }));
    await writeFile(path.join(root, "index.ts"), "export const ok = true;\n");
    await writeFile(path.join(root, "requirements.txt"), "pytest>=8\n");
    await writeFile(path.join(root, "main.py"), "print('ok')\n");

    const report = await new WorkspaceScanner().scan(root);

    expect(report.languages).toEqual(["python", "typescript"]);
    expect(report.inferredLanguages).toEqual([]);
    expect(report.projects[0]?.languages).toEqual(["python", "typescript"]);
    expect(report.projects[0]?.inferredLanguages).toEqual([]);
  });

  it("does not infer languages for an unknown project with no useful language evidence", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "Makefile"), "all:\n\t@echo ok\n");

    const report = await new WorkspaceScanner().scan(root);

    expect(report.projects).toHaveLength(1);
    expect(report.languages).toEqual([]);
    expect(report.inferredLanguages).toEqual([]);
    expect(report.projects[0]?.languages).toEqual([]);
    expect(report.projects[0]?.inferredLanguages).toEqual([]);
  });
});
