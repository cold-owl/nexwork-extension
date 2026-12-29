import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessRunner } from "./processRunner.js";
import {
  parseVersionOutput,
  ToolchainProbe
} from "./toolchainProbe.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-probe-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("ToolchainProbe", () => {
  it("probes the actual Node.js executable", async () => {
    const root = await fixture();
    const probe = new ToolchainProbe();
    const result = await probe.probeTool("node", root);

    expect(result.status).toBe("available");
    expect(result.version).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+/u);
  });

  it("parses versions from a controlled read-only operation", async () => {
    const root = await fixture();
    const scriptPath = path.join(root, "version.cjs");
    await writeFile(scriptPath, "process.stdout.write('v20.1.0')");
    const probe = new ToolchainProbe({
      processRunner: new ProcessRunner({
        allowedExecutablePaths: [process.execPath],
        allowedExecutableNames: ["missing"],
        pathEnv: ""
      })
    });
    const result = await probe.probeOperation({
      kind: "read-only-check",
      executable: process.execPath,
      args: [scriptPath],
      cwd: root
    }, root);

    expect(result.status).toBe("available");
    expect(result.version).toBe("20.1.0");
  });

  it("detects incompatible versions", async () => {
    const root = await fixture();
    const scriptPath = path.join(root, "version.cjs");
    await writeFile(scriptPath, "process.stdout.write('v18.20.0')");
    const probe = new ToolchainProbe({
      processRunner: new ProcessRunner({
        allowedExecutablePaths: [process.execPath],
        pathEnv: ""
      })
    });
    const result = await probe.probeOperation({
      kind: "read-only-check",
      executable: process.execPath,
      args: [scriptPath],
      cwd: root
    }, root, "20.0.0");

    expect(result.status).toBe("incompatible");
  });

  it("distinguishes unavailable tools", async () => {
    const root = await fixture();
    const probe = new ToolchainProbe({
      processRunner: new ProcessRunner({
        allowedExecutableNames: ["missing"],
        pathEnv: ""
      })
    });
    const result = await probe.probeOperation({
      kind: "read-only-check",
      executable: "missing",
      args: [],
      cwd: root
    }, root);

    expect(result.status).toBe("unavailable");
  });

  it("parses common toolchain version formats", () => {
    expect(parseVersionOutput("python", "Python 3.11.9")).toBe("3.11.9");
    expect(parseVersionOutput("pip", "pip 24.0")).toBe("24.0");
    expect(parseVersionOutput("cmake", "cmake version 3.30.1")).toBe("3.30.1");
    expect(parseVersionOutput("clang", "clang version 17.0.6")).toBe("17.0.6");
    expect(parseVersionOutput("make", "GNU Make 4.4.1")).toBe("4.4.1");
    expect(parseVersionOutput("zypper", "zypper 1.14.72")).toBe("1.14.72");
    expect(parseVersionOutput("apk", "apk-tools 2.14.4")).toBe("2.14.4");
  });

  it("reports executables outside trusted roots as blocked-by-policy with the resolved path", async () => {
    const root = await fixture();
    const fakeTool = path.join(root, process.platform === "win32" ? "node.exe" : "node");
    await writeFile(fakeTool, "fake");
    const probe = new ToolchainProbe({
      processRunner: new ProcessRunner({
        allowedExecutableNames: ["node"],
        allowedExecutablePaths: [],
        trustedExecutableRoots: [path.join(root, "trusted-only")],
        pathEnv: root
      })
    });

    const result = await probe.probeTool("node", root);
    const canonicalFakeTool = await realpath(fakeTool);

    expect(result.status).toBe("blocked-by-policy");
    expect(result.resolvedExecutable).toBe(canonicalFakeTool);
    expect(result.error).toContain("Blocked by security policy");
    expect(result.error).toContain(canonicalFakeTool);
    expect(result.error).toContain("trustedExecutableRoots");
  });
});
