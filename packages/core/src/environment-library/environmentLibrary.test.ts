import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENVIRONMENT_CATALOG } from "./catalog.js";
import {
  buildEnvironmentInventory,
  discoverPathExecutables,
  EnvironmentLibrary,
  normalizeEnvironmentName,
  probeEnvironmentInventory,
  validateEnvironmentCatalog
} from "./environmentLibrary.js";
import { WorkspaceScanner } from "../scanner/workspaceScanner.js";
import { ProcessRunner } from "../execution/processRunner.js";
import { ToolchainProbe } from "../execution/toolchainProbe.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-environment-library-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("EnvironmentLibrary", () => {
  it("ships a valid catalogue with broad ecosystem coverage", () => {
    const validation = validateEnvironmentCatalog(ENVIRONMENT_CATALOG);

    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(ENVIRONMENT_CATALOG.length).toBeGreaterThanOrEqual(100);
    expect(ENVIRONMENT_CATALOG.some((entry) => entry.id === "package-manager.zypper")).toBe(true);
    expect(ENVIRONMENT_CATALOG.some((entry) => entry.id === "package-manager.apk")).toBe(true);
    expect(ENVIRONMENT_CATALOG.some((entry) => entry.id === "runtime.dart")).toBe(true);
    expect(ENVIRONMENT_CATALOG.some((entry) => entry.id === "runtime.swift")).toBe(true);
    expect(ENVIRONMENT_CATALOG.some((entry) => entry.id === "runtime.erlang")).toBe(true);
    for (const id of [
      "language.zig", "language.nim", "language.ocaml", "language.clojure",
      "language.erlang", "language.fsharp", "language.julia", "library.zlib", "library.curl",
      "library.protobuf", "library.sqlite", "package-manager.nimble",
      "package-manager.opam", "package-manager.clojure-cli", "package-manager.leiningen",
      "package-manager.rebar3", "package-manager.julia", "build.dune", "build.zig",
      "developer-tool.nodenv", "developer-tool.rbenv", "developer-tool.goenv", "developer-tool.jenv",
      "developer-tool.nvm-windows", "developer-tool.n"
    ]) {
      expect(ENVIRONMENT_CATALOG.some((entry) => entry.id === id)).toBe(true);
    }
    expect(new Set(ENVIRONMENT_CATALOG.map((entry) => entry.id)).size)
      .toBe(ENVIRONMENT_CATALOG.length);
  });

  it("keeps version managers on their dedicated inventory path without duplicate catalogue probes", () => {
    const library = new EnvironmentLibrary();
    for (const id of [
      "developer-tool.mise", "developer-tool.asdf", "developer-tool.fnm",
      "developer-tool.pyenv", "developer-tool.volta", "developer-tool.rustup",
      "developer-tool.nodenv", "developer-tool.rbenv", "developer-tool.goenv",
      "developer-tool.jenv", "developer-tool.nvm-windows", "developer-tool.n"
    ]) {
      expect(library.find(id)?.probeIds, id).toEqual([]);
    }
  });

  it("registers a read-only Deno runtime probe for inventory and provisioning verification", () => {
    const library = new EnvironmentLibrary();
    const deno = library.find("runtime.deno");
    const guide = library.resolveGuide("runtime.deno", "windows");

    expect(deno?.lifecycle).toBe("partial");
    expect(deno?.probeIds).toEqual(["deno"]);
    expect(guide?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        step: expect.objectContaining({ kind: "probe", probeId: "deno" }),
        executableProbeAvailable: true
      })
    ]));
  });

  it("matches executable aliases, project markers, languages and dependencies", () => {
    const library = new EnvironmentLibrary();
    const result = library.match([
      { name: "node.exe", source: "executable", location: "C:/Tools/node.exe" },
      { name: "CMakeLists.txt", source: "project-file", location: "project/CMakeLists.txt" },
      { name: "C++", source: "language" },
      { name: "openssl", source: "dependency" },
      { name: "unknown-compiler", source: "executable" }
    ]);
    const ids = result.matches.map((entry) => entry.entryId);

    expect(ids).toContain("runtime.node");
    expect(ids).toContain("build.cmake");
    expect(ids).toContain("language.cpp");
    expect(ids).toContain("library.openssl");
    expect(result.unmatched).toHaveLength(1);
    expect(result.unmatched[0]?.name).toBe("unknown-compiler");
    expect(result.ambiguous).toEqual([]);
  });

  it("keeps matches from different categories instead of treating related evidence as ambiguous", () => {
    const result = new EnvironmentLibrary().match([
      { name: "Cargo.toml", source: "project-file" },
      { name: "Cargo.lock", source: "project-file" }
    ]);
    const ids = result.matches.map((entry) => entry.entryId);

    expect(ids).toContain("language.rust");
    expect(ids).toContain("package-manager.cargo");
    expect(result.ambiguous).toEqual([]);
  });

  it("resolves platform-specific guides and only advertises registered read-only probes", () => {
    const library = new EnvironmentLibrary();
    const guide = library.resolveGuide("runtime.node", "windows");

    expect(guide?.platform).toBe("windows");
    expect(guide?.canRunReadOnlyProbes).toBe(true);
    expect(guide?.steps.some((item) =>
      item.step.kind === "probe" && item.step.probeId === "node" && item.executableProbeAvailable
    )).toBe(true);
    expect(guide?.requiresManualOrApprovedSetup).toBe(true);
    expect(library.resolveGuide("not-in-catalogue", "linux")).toBeUndefined();
    const aptOnWindows = library.resolveGuide("package-manager.apt", "windows");
    expect(aptOnWindows?.steps.some((item) => item.step.kind === "probe" && item.step.probeId === "apt" && item.executableProbeAvailable)).toBe(false);
  });

  it("rejects provider alternatives that reference unknown or non-compiler entries", () => {
    const gcc = ENVIRONMENT_CATALOG.find((entry) => entry.id === "compiler.gcc")!;
    const invalidUnknown = {
      ...gcc,
      providerAlternatives: ["compiler.gcc", "compiler.not-real"]
    };
    const invalidRuntime = {
      ...gcc,
      providerAlternatives: ["compiler.gcc", "runtime.node"]
    };

    expect(validateEnvironmentCatalog([gcc, invalidUnknown]).valid).toBe(false);
    expect(validateEnvironmentCatalog([gcc, invalidRuntime, ENVIRONMENT_CATALOG.find((entry) =>
      entry.id === "runtime.node"
    )!]).errors.some((error) => error.includes("non-compiler provider"))).toBe(true);
  });

  it("rejects duplicate catalogue identifiers", () => {
    const entry = ENVIRONMENT_CATALOG[0];
    expect(entry).toBeDefined();
    const validation = validateEnvironmentCatalog([entry, entry]);

    expect(validation.valid).toBe(false);
    expect(validation.errors.some((error) => error.includes("Duplicate catalogue id"))).toBe(true);
  });

  it("rejects probe guide steps that contain arbitrary command fields", () => {
    const entry = ENVIRONMENT_CATALOG.find((item) => item.id === "runtime.node")!;
    const invalid = {
      ...entry,
      guides: {
        ...entry.guides,
        windows: { ...entry.guides.windows, steps: [{ id: "unsafe", kind: "probe", probeId: "node", description: "Probe", command: "arbitrary" }] }
      }
    };
    const result = validateEnvironmentCatalog([invalid]);
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.includes("invalid probe step"))).toBe(true);
  });

  it("normalizes executable names without losing package names", () => {
    expect(normalizeEnvironmentName("C:/Dev/Node.EXE")).toBe("node");
    expect(normalizeEnvironmentName("C++")).toBe("c++");
    expect(normalizeEnvironmentName("@scope/package")).toBe("@scope/package");
  });

  it("discovers PATH executable names without executing them", async () => {
    const root = await fixture();
    const executableName = process.platform === "win32" ? "nexwork-library-probe.exe" : "nexwork-library-probe";
    const executablePath = path.join(root, executableName);
    await writeFile(executablePath, "not executed");
    if (process.platform !== "win32") {
      await chmod(executablePath, 0o755);
    }

    const result = await discoverPathExecutables({
      environment: {
        PATH: root,
        PATHEXT: ".COM;.EXE;.BAT;.CMD"
      },
      platform: process.platform,
      maxDirectories: 5
    });

    expect(result.observations.some((observation) =>
      observation.name === "nexwork-library-probe" && observation.source === "executable"
    )).toBe(true);
    expect(result.scannedDirectories).toBe(1);
  });


  it("bounds PATH directory enumeration and reports truncation", async () => {
    const root = await fixture();
    const extension = process.platform === "win32" ? ".exe" : "";
    for (const name of ["z-last", "a-first", "m-middle"]) {
      const executable = path.join(root, name + extension);
      await writeFile(executable, "not executed");
      if (process.platform !== "win32") await chmod(executable, 0o755);
    }

    const result = await discoverPathExecutables({
      environment: { PATH: root, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      platform: process.platform,
      maxDirectories: 1,
      maxFilesPerDirectory: 2
    });

    expect(result.truncated).toBe(true);
    expect(result.observations.map((item) => item.name)).toEqual(["a-first", "m-middle"]);
    expect(result.warnings.some((warning) => warning.includes("entry limit"))).toBe(true);
  });

  it("discovers executable files with suffixes on POSIX instead of only extensionless files and .sh", async () => {
    if (process.platform === "win32") return;
    const root = await fixture();
    const scriptPath = path.join(root, "tool.py");
    await writeFile(scriptPath, "#!/usr/bin/env python3\\nprint('not executed')\\n");
    await chmod(scriptPath, 0o755);

    const result = await discoverPathExecutables({
      environment: { PATH: root },
      platform: process.platform
    });

    expect(result.observations.some((item) =>
      item.name === "tool.py" && item.location === scriptPath
    )).toBe(true);
  });

  it("reports PATH precedence, duplicate command candidates and installation-scope hints", async () => {
    const root = await fixture();
    const home = path.join(root, "home");
    const first = path.join(home, "first");
    const second = path.join(home, "second");
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    const suffix = process.platform === "win32" ? ".exe" : "";
    const command = "nexwork-shadow" + suffix;
    for (const directory of [first, second]) {
      const executable = path.join(directory, command);
      await writeFile(executable, "not executed");
      if (process.platform !== "win32") await chmod(executable, 0o755);
    }

    const result = await discoverPathExecutables({
      environment: {
        PATH: [first, second, first].join(path.delimiter),
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        HOME: home,
        USERPROFILE: home,
        APPDATA: path.join(home, "AppData", "Roaming"),
        LOCALAPPDATA: path.join(home, "AppData", "Local")
      },
      platform: process.platform
    });

    expect(result.pathDirectories?.map((item) => item.path)).toEqual([first, second]);
    expect(result.observations.filter((item) => item.name === "nexwork-shadow")
      .map((item) => item.pathOrder)).toEqual([0, 1]);
    expect(result.observations.filter((item) => item.name === "nexwork-shadow")
      .every((item) => item.installationScope === "user")).toBe(true);
    expect(result.conflicts).toEqual([
      expect.objectContaining({
        name: "nexwork-shadow",
        effectivePath: path.join(first, command),
        shadowedPaths: [path.join(second, command)]
      })
    ]);
  });

  it("records missing PATH directories instead of silently skipping them", async () => {
    const root = await fixture();
    const missing = path.join(root, "missing-bin");
    const result = await discoverPathExecutables({
      environment: { PATH: missing },
      platform: process.platform
    });

    expect(result.pathDirectories).toEqual([
      expect.objectContaining({ path: missing, status: "missing" })
    ]);
    expect(result.warnings.some((warning) => warning.includes("missing"))).toBe(true);
  });

  it("includes static source environment-variable references without retaining source values", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "server.ts"), "const connection = process.env.DATABASE_URL;\nconst privateValue = \"private-database-password\";\n");
    const scan = await new WorkspaceScanner().scan(root);
    const inventory = buildEnvironmentInventory(scan);
    const reference = inventory.observations.find((item) =>
      item.name === "DATABASE_URL" && item.source === "environment-variable"
    );
    expect(reference?.location).toBe(path.join(root, "server.ts"));
    expect(JSON.stringify(inventory)).not.toContain("private-database-password");
  });

  it("collects environment variable names without collecting values", async () => {
    const result = await discoverPathExecutables({
      environment: {
        PATH: "",
        SECRET_TOKEN: "this-value-must-never-be-recorded",
        JAVA_HOME: "C:/Java"
      },
      platform: "win32"
    });
    const variableNames = result.environmentVariables?.map((item) => item.name) ?? [];

    expect(variableNames).toContain("SECRET_TOKEN");
    expect(variableNames).toContain("JAVA_HOME");
    expect(JSON.stringify(result)).not.toContain("this-value-must-never-be-recorded");

    const matches = new EnvironmentLibrary().match(result.environmentVariables ?? []);
    expect(matches.matches.some((match) => match.entryId === "infrastructure.environment-variables" &&
      match.observations.some((observation) => observation.name === "JAVA_HOME"))).toBe(true);
    expect(matches.unmatched.some((observation) => observation.name === "SECRET_TOKEN")).toBe(true);
  });


  it("does not emit native artifact warnings for libraries unrelated to the workspace", async () => {
    const root = await fixture();
    const scan = await new WorkspaceScanner().scan(root);
    const inventory = buildEnvironmentInventory(scan);
    const enriched = await probeEnvironmentInventory(
      inventory,
      new EnvironmentLibrary(),
      new ToolchainProbe(),
      "linux"
    );

    const knownNativeNames = ["OpenSSL", "Boost", "Eigen", "Qt", "SDL", "CUDA Toolkit", "Windows SDK"];
    expect(enriched.nativeEvidence).toHaveLength(0);
    expect(enriched.warnings.some((warning) =>
      knownNativeNames.some((name) => warning.startsWith(name + ":"))
    )).toBe(false);
  });

  it("resolves platform guides and probes only registered tools from matched entries", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "Cargo.toml"), '[package]\\nname = "sample"\\nversion = "0.1.0"\\n');
    const scan = await new WorkspaceScanner().scan(root);
    const inventory = buildEnvironmentInventory(scan);
    const runner = {
      run: async (request: { executable: string }) => ({
        status: "succeeded" as const,
        exitCode: 0,
        stdout: `${request.executable} 1.80.0`,
        stderr: "",
        resolvedExecutable: `/usr/bin/${request.executable}`,
        durationMs: 1,
        startedAt: new Date(0).toISOString(),
        finishedAt: new Date(1).toISOString(),
        timedOut: false,
        cancelled: false,
        stdoutTruncated: false,
        stderrTruncated: false
      })
    } as unknown as ProcessRunner;
    const enriched = await probeEnvironmentInventory(
      inventory,
      new EnvironmentLibrary(),
      new ToolchainProbe({ processRunner: runner }),
      "linux",
      undefined,
      8
    );

    expect(enriched.matches.some((match) => match.guide !== undefined)).toBe(true);
    expect(enriched.probes.map((item) => item.probeId)).toContain("cargo");
    expect(enriched.probes.every((item) => item.status === "available")).toBe(true);
    expect(enriched.probes.filter((item) => item.probeId === "cargo").map((item) => item.entryId))
      .toEqual(expect.arrayContaining(["runtime.rust", "package-manager.cargo"]));
  });

  it("inspects only PATH-detected version managers with fixed read-only commands", async () => {
    const root = await fixture();
    const scan = await new WorkspaceScanner().scan(root);
    const inventory = buildEnvironmentInventory(scan, undefined, {
      scannedDirectories: 1, scannedFiles: 2, truncated: false,
      observations: [
        { name: "mise", source: "executable", location: "/usr/bin/mise" },
        { name: "rustup", source: "executable", location: "/usr/bin/rustup" }
      ], warnings: []
    });
    const calls: Array<{executable:string;args:readonly string[]}> = [];
    let activeManagerCommands = 0;
    let maximumActiveManagerCommands = 0;
    const fake = { run: async (request:{executable:string;args:readonly string[]}) => {
      calls.push(request);
      activeManagerCommands += 1;
      maximumActiveManagerCommands = Math.max(maximumActiveManagerCommands, activeManagerCommands);
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeManagerCommands -= 1;
      const managerName = request.executable.split(/[\\/]/u).at(-1);
      const isMise = managerName === "mise";
      const stdout = request.args[0] === "--version"
        ? (isMise ? "mise 2025.12.0" : "rustup 1.28.2")
        : isMise
          ? JSON.stringify({node:[{version:"22.14.0"}],python:[{version:"3.13.1"}]})
          : request.args[0] === "toolchain"
            ? "stable-x86_64-unknown-linux-gnu (default)\nnightly-2025-01-01-x86_64-unknown-linux-gnu"
            : "nightly-2025-01-01-x86_64-unknown-linux-gnu (overridden by '/workspace/rust-toolchain.toml')";
      return {
        status:"succeeded" as const, exitCode:0, stdout, stderr:"",
        resolvedExecutable:isMise?"/usr/bin/mise":"/usr/bin/rustup",
        durationMs:1, startedAt:new Date(0).toISOString(), finishedAt:new Date(1).toISOString(),
        timedOut:false, cancelled:false, stdoutTruncated:false, stderrTruncated:false
      };
    }} as unknown as ProcessRunner;
    const report = await probeEnvironmentInventory(inventory,new EnvironmentLibrary(),new ToolchainProbe({processRunner:fake}),"linux");
    expect(report.versionManagers).toEqual(expect.arrayContaining([
      expect.objectContaining({id:"mise",status:"available",version:"2025.12.0",managedVersions:expect.arrayContaining([
        {tool:"node",version:"22.14.0",state:"installed"},{tool:"python",version:"3.13.1",state:"installed"}
      ])}),
      expect.objectContaining({
        id:"rustup",
        status:"available",
        summary: expect.stringContaining("workspace-active toolchain is selected"),
        managedVersions:[
          {tool:"rust",version:"stable-x86_64-unknown-linux-gnu",state:"installed"},
          {tool:"rust",version:"nightly-2025-01-01-x86_64-unknown-linux-gnu",state:"selected"}
        ]
      })
    ]));
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({executable:"/usr/bin/mise",args:["--no-config","ls","--installed","--json"]}),
      expect.objectContaining({executable:"/usr/bin/rustup",args:["toolchain","list"]}),
      expect.objectContaining({executable:"/usr/bin/rustup",args:["show","active-toolchain"]})
    ]));
    expect(calls.some(call=>call.args.includes("install")||call.args.includes("use"))).toBe(false);
    expect(maximumActiveManagerCommands).toBe(2);
  });

  it("does not run Rustup toolchain listing on old or unrecognized manager versions", async () => {
    const root = await fixture();
    const scan = await new WorkspaceScanner().scan(root);
    const inventory = buildEnvironmentInventory(scan, undefined, {
      scannedDirectories: 1,
      scannedFiles: 1,
      truncated: false,
      observations: [{
        name: "rustup",
        source: "executable",
        location: "/usr/bin/rustup"
      }],
      warnings: []
    });
    let managerVersion = "rustup 1.27.1";
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const fake = {
      run: async (request: { executable: string; args: readonly string[] }) => {
        calls.push(request);
        return {
          status: "succeeded" as const,
          exitCode: 0,
          stdout: managerVersion,
          stderr: "",
          resolvedExecutable: "/usr/bin/rustup",
          durationMs: 1,
          startedAt: new Date(0).toISOString(),
          finishedAt: new Date(1).toISOString(),
          timedOut: false,
          cancelled: false,
          stdoutTruncated: false,
          stderrTruncated: false
        };
      }
    } as unknown as ProcessRunner;
    const probe = new ToolchainProbe({ processRunner: fake });

    const oldVersion = await probeEnvironmentInventory(
      inventory, new EnvironmentLibrary(), probe, "linux"
    );
    expect(oldVersion.versionManagers?.[0]).toMatchObject({
      status: "unknown",
      version: "1.27.1",
      managedVersions: [],
      summary: expect.stringContaining("toolchain listing was skipped")
    });
    expect(calls.some((call) =>
      call.executable === "/usr/bin/rustup" && call.args[0] === "--version"
    )).toBe(true);
    expect(calls.every((call) => call.args[0] === "--version")).toBe(true);

    managerVersion = "rustup development build";
    calls.length = 0;
    const unrecognized = await probeEnvironmentInventory(
      inventory, new EnvironmentLibrary(), probe, "linux"
    );
    expect(unrecognized.versionManagers?.[0]).toMatchObject({
      status: "unknown",
      managedVersions: [],
      summary: expect.stringContaining("toolchain listing was skipped")
    });
    expect(calls.some((call) =>
      call.executable === "/usr/bin/rustup" && call.args[0] === "--version"
    )).toBe(true);
    expect(calls.every((call) => call.args[0] === "--version")).toBe(true);
  });

  it("reuses the selected Windows command shim instead of its underlying Node host executable", async () => {
    const root = await fixture();
    const scan = await new WorkspaceScanner().scan(root);
    const shimPath = path.join(root, "tools", "mise.cmd");
    const inventory = buildEnvironmentInventory(scan, undefined, {
      scannedDirectories: 1,
      scannedFiles: 1,
      truncated: false,
      observations: [
        {
          name: "mise.cmd",
          source: "executable",
          location: shimPath,
          pathOrder: 0,
          extensionOrder: 1
        },
        {
          name: "mise.exe",
          source: "executable",
          location: path.join(root, "later", "mise.exe"),
          pathOrder: 1,
          extensionOrder: 0
        }
      ],
      warnings: []
    });
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const fake = {
      run: async (request: { executable: string; args: readonly string[] }) => {
        calls.push(request);
        return {
          status: "succeeded" as const,
          exitCode: 0,
          stdout: request.args[0] === "--version"
            ? "mise 2025.12.0"
            : JSON.stringify({ node: [{ version: "22.14.0" }] }),
          stderr: "",
          // On Windows a .cmd shim is launched through node.exe internally.
          // That low-level path must not replace the manager entry-point path.
          resolvedExecutable: "C:\\Program Files\\nodejs\\node.exe",
          durationMs: 1,
          startedAt: new Date(0).toISOString(),
          finishedAt: new Date(1).toISOString(),
          timedOut: false,
          cancelled: false,
          stdoutTruncated: false,
          stderrTruncated: false
        };
      }
    } as unknown as ProcessRunner;

    const report = await probeEnvironmentInventory(
      inventory,
      new EnvironmentLibrary(),
      new ToolchainProbe({ processRunner: fake }),
      "windows"
    );

    expect(report.versionManagers?.[0]).toMatchObject({
      id: "mise",
      status: "available",
      resolvedExecutable: shimPath,
      managedVersions: [{ tool: "node", version: "22.14.0", state: "installed" }]
    });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.executable === shimPath)).toBe(true);
    expect(calls[1]?.args).toEqual(["--no-config", "ls", "--installed", "--json"]);
  });

  it("keeps valid empty listings distinct from empty or unrecognized output", async () => {
    const root = await fixture();
    const scan = await new WorkspaceScanner().scan(root);
    const inventory = buildEnvironmentInventory(scan, undefined, {
      scannedDirectories: 1,
      scannedFiles: 0,
      truncated: false,
      observations: [{ name: "mise", source: "executable", location: "/usr/bin/mise" }],
      warnings: []
    });
    let listingOutput = "{}";
    const fake = {
      run: async (request: { executable: string; args: readonly string[] }) => {
        const listing = request.args.includes("ls");
        return {
          status: "succeeded" as const,
          exitCode: 0,
          stdout: listing ? listingOutput : "mise 2025.12.0",
          stderr: listing ? "warning: optional config unavailable" : "",
          resolvedExecutable: "/usr/bin/mise",
          durationMs: 1,
          startedAt: new Date(0).toISOString(),
          finishedAt: new Date(1).toISOString(),
          timedOut: false,
          cancelled: false,
          stdoutTruncated: false,
          stderrTruncated: false
        };
      }
    } as unknown as ProcessRunner;
    const probe = new ToolchainProbe({ processRunner: fake });

    const validEmpty = await probeEnvironmentInventory(
      inventory, new EnvironmentLibrary(), probe, "linux"
    );
    expect(validEmpty.versionManagers?.[0]).toMatchObject({
      status: "available",
      managedVersions: [],
      summary: "mise reported no installed versions."
    });
    expect(validEmpty.versionManagers?.[0]?.error).toBeUndefined();

    listingOutput = "";
    const emptyOutput = await probeEnvironmentInventory(
      inventory, new EnvironmentLibrary(), probe, "linux"
    );
    expect(emptyOutput.versionManagers?.[0]).toMatchObject({
      status: "unknown",
      managedVersions: [],
      summary: expect.stringContaining("managed versions could not be verified")
    });

    listingOutput = JSON.stringify({ unexpected: [{ version: "99.0.0" }] });
    const unknownShape = await probeEnvironmentInventory(
      inventory, new EnvironmentLibrary(), probe, "linux"
    );
    expect(unknownShape.versionManagers?.[0]).toMatchObject({
      status: "unknown",
      managedVersions: [],
      summary: expect.stringContaining("unrecognized listing output")
    });
  });

  it("does not treat generic asdf headings as an empty installed inventory", async () => {
    const root = await fixture();
    const scan = await new WorkspaceScanner().scan(root);
    const inventory = buildEnvironmentInventory(scan, undefined, {
      scannedDirectories: 1,
      scannedFiles: 1,
      truncated: false,
      observations: [{
        name: "asdf",
        source: "executable",
        location: "/usr/bin/asdf",
        pathOrder: 0,
        extensionOrder: 0
      }],
      warnings: []
    });
    let listingOutput = "Name Version Source";
    const fake = {
      run: async (request: { executable: string; args: readonly string[] }) => ({
        status: "succeeded" as const,
        exitCode: 0,
        stdout: request.args[0] === "version" ? "asdf 0.16.5" : listingOutput,
        stderr: "",
        resolvedExecutable: "/usr/bin/asdf",
        durationMs: 1,
        startedAt: new Date(0).toISOString(),
        finishedAt: new Date(1).toISOString(),
        timedOut: false,
        cancelled: false,
        stdoutTruncated: false,
        stderrTruncated: false
      })
    } as unknown as ProcessRunner;

    const probe = new ToolchainProbe({ processRunner: fake });
    const unknown = await probeEnvironmentInventory(
      inventory, new EnvironmentLibrary(), probe, "linux"
    );
    expect(unknown.versionManagers?.[0]).toMatchObject({
      status: "unknown",
      summary: expect.stringContaining("unrecognized listing output")
    });

    listingOutput = "nodejs system /workspace/.tool-versions";
    const systemFallback = await probeEnvironmentInventory(
      inventory, new EnvironmentLibrary(), probe, "linux"
    );
    expect(systemFallback.versionManagers?.[0]).toMatchObject({
      status: "available",
      managedVersions: [],
      summary: "asdf reported no selected versions."
    });
  });

  it("inventories NVM for Windows with local-only version and list commands", async () => {
    const root = await fixture();
    const scan = await new WorkspaceScanner().scan(root);
    const executablePath = path.join(root, "tools", "nvm.exe");
    const inventory = buildEnvironmentInventory(scan, undefined, {
      scannedDirectories: 1,
      scannedFiles: 1,
      truncated: false,
      observations: [{
        name: "nvm.exe",
        source: "executable",
        location: executablePath,
        pathOrder: 0,
        extensionOrder: 0
      }],
      warnings: []
    });
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const fake = {
      run: async (request: { executable: string; args: readonly string[] }) => {
        calls.push(request);
        const listing = request.args[0] === "list";
        return {
          status: "succeeded" as const,
          exitCode: 0,
          stdout: listing
            ? "* 24.1.0 (default)\n  22.14.0"
            : "1.1.12",
          stderr: "",
          resolvedExecutable: executablePath,
          durationMs: 1,
          startedAt: new Date(0).toISOString(),
          finishedAt: new Date(1).toISOString(),
          timedOut: false,
          cancelled: false,
          stdoutTruncated: false,
          stderrTruncated: false
        };
      }
    } as unknown as ProcessRunner;

    const report = await probeEnvironmentInventory(
      inventory,
      new EnvironmentLibrary(),
      new ToolchainProbe({ processRunner: fake }),
      "windows"
    );

    expect(report.versionManagers).toEqual([
      expect.objectContaining({
        id: "nvm-windows",
        status: "available",
        version: "1.1.12",
        resolvedExecutable: executablePath,
        managedVersions: [
          { tool: "node", version: "24.1.0", state: "selected" },
          { tool: "node", version: "22.14.0", state: "installed" }
        ]
      })
    ]);
    expect(calls.map((call) => call.args)).toEqual([["version"], ["list"]]);
    expect(calls.every((call) => call.executable === executablePath)).toBe(true);
    expect(calls.some((call) => [
      "available", "install", "use", "uninstall", "on", "off"
    ].includes(call.args[1] ?? ""))).toBe(false);
  });

  it("recognizes NVM for Windows when its manager version command is unavailable", async () => {
    const root = await fixture();
    const scan = await new WorkspaceScanner().scan(root);
    const executablePath = path.join(root, "tools", "nvm.exe");
    const inventory = buildEnvironmentInventory(scan, undefined, {
      scannedDirectories: 1,
      scannedFiles: 1,
      truncated: false,
      observations: [{
        name: "nvm.exe",
        source: "executable",
        location: executablePath,
        pathOrder: 0,
        extensionOrder: 0
      }],
      warnings: []
    });
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const fake = {
      run: async (request: { executable: string; args: readonly string[] }) => {
        calls.push(request);
        const versionCommand = request.args[0] === "version";
        return {
          status: versionCommand ? "failed" as const : "succeeded" as const,
          exitCode: versionCommand ? 1 : 0,
          stdout: versionCommand
            ? "Unknown command: version"
            : "* 24.1.0 (default)\n  22.14.0",
          stderr: "",
          resolvedExecutable: executablePath,
          durationMs: 1,
          startedAt: new Date(0).toISOString(),
          finishedAt: new Date(1).toISOString(),
          timedOut: false,
          cancelled: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          ...(versionCommand ? { error: "Unsupported manager subcommand." } : {})
        };
      }
    } as unknown as ProcessRunner;

    const report = await probeEnvironmentInventory(
      inventory,
      new EnvironmentLibrary(),
      new ToolchainProbe({ processRunner: fake }),
      "windows"
    );

    expect(report.versionManagers?.[0]).toMatchObject({
      id: "nvm-windows",
      status: "available",
      resolvedExecutable: executablePath,
      managedVersions: [
        { tool: "node", version: "24.1.0", state: "selected" },
        { tool: "node", version: "22.14.0", state: "installed" }
      ]
    });
    expect(report.versionManagers?.[0]?.version).toBeUndefined();
    expect(report.versionManagers?.[0]?.error).toBeUndefined();
    expect(calls.map((call) => call.args)).toEqual([["version"], ["list"]]);
  });

  it("inventories pyenv-win on Windows using its native versions command", async () => {
    const root = await fixture();
    const scan = await new WorkspaceScanner().scan(root);
    const executablePath = path.join(root, "tools", "pyenv.exe");
    const inventory = buildEnvironmentInventory(scan, undefined, {
      scannedDirectories: 1,
      scannedFiles: 1,
      truncated: false,
      observations: [{
        name: "pyenv.exe",
        source: "executable",
        location: executablePath,
        pathOrder: 0,
        extensionOrder: 0
      }],
      warnings: []
    });
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const fake = {
      run: async (request: { executable: string; args: readonly string[] }) => {
        calls.push(request);
        return {
          status: "succeeded" as const,
          exitCode: 0,
          stdout: request.args[0] === "versions"
            ? "  3.12.0\n* 3.13.1 (set by C:\\Users\\user\\.python-version)"
            : "pyenv 3.1.1",
          stderr: "",
          resolvedExecutable: executablePath,
          durationMs: 1,
          startedAt: new Date(0).toISOString(),
          finishedAt: new Date(1).toISOString(),
          timedOut: false,
          cancelled: false,
          stdoutTruncated: false,
          stderrTruncated: false
        };
      }
    } as unknown as ProcessRunner;

    const report = await probeEnvironmentInventory(
      inventory,
      new EnvironmentLibrary(),
      new ToolchainProbe({ processRunner: fake }),
      "windows"
    );

    expect(report.versionManagers).toEqual([
      expect.objectContaining({
        id: "pyenv-win",
        status: "available",
        version: "3.1.1",
        resolvedExecutable: executablePath,
        managedVersions: [
          { tool: "python", version: "3.12.0", state: "installed" },
          { tool: "python", version: "3.13.1", state: "selected" }
        ]
      })
    ]);
    expect(calls.map((call) => call.args)).toEqual([["--version"], ["versions"]]);
  });

  it("reports n versions as cached without treating them as installed", async () => {
    const root = await fixture();
    const scan = await new WorkspaceScanner().scan(root);
    const executablePath = path.join(root, "tools", "n");
    const inventory = buildEnvironmentInventory(scan, undefined, {
      scannedDirectories: 1,
      scannedFiles: 1,
      truncated: false,
      observations: [{
        name: "n",
        source: "executable",
        location: executablePath,
        pathOrder: 0,
        extensionOrder: 0
      }],
      warnings: []
    });
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const fake = {
      run: async (request: { executable: string; args: readonly string[] }) => {
        calls.push(request);
        const listing = request.args[0] === "ls";
        return {
          status: "succeeded" as const,
          exitCode: 0,
          stdout: listing ? "v22.14.0\nnode/20.19.1\n" : "n 11.0.0",
          stderr: "",
          resolvedExecutable: executablePath,
          durationMs: 1,
          startedAt: new Date(0).toISOString(),
          finishedAt: new Date(1).toISOString(),
          timedOut: false,
          cancelled: false,
          stdoutTruncated: false,
          stderrTruncated: false
        };
      }
    } as unknown as ProcessRunner;

    const report = await probeEnvironmentInventory(
      inventory,
      new EnvironmentLibrary(),
      new ToolchainProbe({ processRunner: fake }),
      "linux"
    );

    expect(report.versionManagers?.[0]).toMatchObject({
      id: "n",
      status: "available",
      version: "11.0.0",
      resolvedExecutable: executablePath,
      managedVersions: [
        { tool: "node", version: "22.14.0", state: "cached" },
        { tool: "node", version: "20.19.1", state: "cached" }
      ]
    });
    expect(calls.map((call) => call.args)).toEqual([["--version"], ["ls"]]);
  });

  it("recognises and probes version-suffixed Python executables at their exact paths", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "main.py"), "print('fixture')\\n");
    const versionedPath = path.join(root, "python-bin", "python3.12");
    const scan = await new WorkspaceScanner().scan(root);
    const inventory = buildEnvironmentInventory(scan, undefined, {
      scannedDirectories: 1,
      scannedFiles: 1,
      truncated: false,
      observations: [{
        name: "python3.12",
        source: "executable",
        location: versionedPath,
        pathOrder: 0,
        extensionOrder: 0,
        installationScope: "user"
      }],
      warnings: []
    });
    expect(inventory.matches.some((match) => match.entryId === "runtime.python")).toBe(true);

    const calls: string[] = [];
    const runner = {
      run: async (request: { executable: string }) => {
        calls.push(request.executable);
        const stdout = request.executable === versionedPath
          ? "Python 3.12.3"
          : request.executable === "python3"
            ? "Python 3.11.8"
            : "Python 3.10.0";
        return {
          status: "succeeded" as const,
          exitCode: 0,
          stdout,
          stderr: "",
          resolvedExecutable: request.executable,
          durationMs: 1,
          startedAt: new Date(0).toISOString(),
          finishedAt: new Date(1).toISOString(),
          timedOut: false,
          cancelled: false,
          stdoutTruncated: false,
          stderrTruncated: false
        };
      }
    } as unknown as ProcessRunner;
    const enriched = await probeEnvironmentInventory(
      inventory,
      new EnvironmentLibrary(),
      new ToolchainProbe({ processRunner: runner }),
      "linux",
      undefined,
      8
    );

    expect(calls).toContain(versionedPath);
    expect(enriched.probes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: "runtime.python",
        probeId: "python3",
        version: "3.12.3",
        candidatePath: versionedPath,
        pathOrder: 0,
        status: "available"
      })
    ]));
  });

  it("probes shadowed PATH candidates for multiple versions using registered toolchain probes", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "Cargo.toml"), '[package]\\nname = "sample"\\nversion = "0.1.0"\\n');
    const scan = await new WorkspaceScanner().scan(root);
    const baseInventory = buildEnvironmentInventory(scan);
    const firstPath = path.join(root, "first", "cargo");
    const secondPath = path.join(root, "second", "cargo");
    const inventory = {
      ...baseInventory,
      pathConflicts: [{
        name: "cargo",
        effectivePath: firstPath,
        shadowedPaths: [secondPath],
        candidates: [
          { path: firstPath, pathOrder: 0, extensionOrder: 0, installationScope: "user" as const },
          { path: secondPath, pathOrder: 1, extensionOrder: 0, installationScope: "system" as const }
        ]
      }]
    };
    const calls: string[] = [];
    const runner = {
      run: async (request: { executable: string }) => {
        calls.push(request.executable);
        const version = request.executable === secondPath ? "1.75.0" : "1.80.0";
        return {
          status: "succeeded" as const,
          exitCode: 0,
          stdout: `cargo ${version}`,
          stderr: "",
          resolvedExecutable: request.executable,
          durationMs: 1,
          startedAt: new Date(0).toISOString(),
          finishedAt: new Date(1).toISOString(),
          timedOut: false,
          cancelled: false,
          stdoutTruncated: false,
          stderrTruncated: false
        };
      }
    } as unknown as ProcessRunner;
    const enriched = await probeEnvironmentInventory(
      inventory,
      new EnvironmentLibrary(),
      new ToolchainProbe({ processRunner: runner }),
      "linux",
      undefined,
      8
    );

    expect(calls).toContain("cargo");
    expect(calls).toContain(secondPath);
    expect(enriched.probes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entryId: "package-manager.cargo",
        probeId: "cargo",
        version: "1.75.0",
        candidatePath: secondPath,
        pathOrder: 1,
        isShadowed: true,
        status: "available"
      })
    ]));
    expect(enriched.probes.length).toBeLessThanOrEqual(8);
  });

  it("includes multiple alternative compilers when C++ source requires a toolchain", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "main.cpp"), "int main() { return 0; }\\n");
    const scan = await new WorkspaceScanner().scan(root);
    const inventory = buildEnvironmentInventory(scan);
    const compilerIds = inventory.matches.filter((match) => match.category === "compiler").map((match) => match.entryId);
    expect(compilerIds).toEqual(expect.arrayContaining(["compiler.gcc", "compiler.gxx", "compiler.clang", "compiler.msvc"]));
    expect(inventory.ambiguous).toEqual([]);
  });

  it("combines workspace requirements and machine executables into one inventory", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "sample"\nversion = "0.1.0"\n');
    await writeFile(path.join(root, "Cargo.lock"), "# generated lockfile\n");
    await writeFile(path.join(root, ".env.example"), "DATABASE_URL=postgres://localhost/sample\nSECRET_TOKEN=example-only-placeholder\n# COMMENTED_OUT=value\n");

    const scan = await new WorkspaceScanner().scan(root);
    const inventory = buildEnvironmentInventory(scan, undefined, {
      scannedDirectories: 0,
      scannedFiles: 0,
      truncated: false,
      observations: [{ name: "cargo", source: "executable", location: "/usr/bin/cargo" }],
      warnings: []
    });
    const ids = inventory.matches.map((entry) => entry.entryId);

    expect(scan.projects.some((project) =>
      project.inferredLanguages?.includes("rust") &&
      project.manifests.some((manifest) => manifest.kind === "cargo")
    )).toBe(true);
    expect(ids).toContain("language.rust");
    expect(ids).toContain("package-manager.cargo");
    const projectVariables = inventory.observations.filter((item) =>
      item.source === "environment-variable"
    );
    expect(projectVariables.map((item) => item.name)).toContain("DATABASE_URL");
    expect(projectVariables.map((item) => item.name)).toContain("SECRET_TOKEN");
    expect(projectVariables.map((item) => item.name)).not.toContain("COMMENTED_OUT");
    expect(JSON.stringify(inventory)).not.toContain("example-only-placeholder");
    expect(inventory.summary.unrecognizedObservations).toBeGreaterThanOrEqual(0);
  });
});
