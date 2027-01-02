import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessRunner } from "./processRunner.js";
import {
  parseVersionOutput,
  ToolchainProbe,
  TOOLCHAIN_DEFINITIONS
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

  it("probes a specific PATH candidate using only registered read-only arguments", async () => {
    const root = await fixture();
    const candidate = path.join(root, process.platform === "win32" ? "node.exe" : "node");
    const requests: Array<{ executable: string; args: readonly string[] }> = [];
    const runner = {
      run: async (request: { executable: string; args: readonly string[] }) => {
        requests.push(request);
        return {
          status: "succeeded" as const,
          exitCode: 0,
          stdout: "v22.4.1",
          stderr: "",
          resolvedExecutable: candidate,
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
    const result = await new ToolchainProbe({ processRunner: runner })
      .probeToolAtPath("node", candidate, root);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ executable: candidate, args: ["--version"] });
    expect(result.status).toBe("available");
    expect(result.version).toBe("22.4.1");
    expect(result.resolvedExecutable).toBe(candidate);
  });

  it("rejects relative executable candidate paths", async () => {
    const root = await fixture();
    const result = await new ToolchainProbe().probeToolAtPath("node", "node", root);
    expect(result.status).toBe("unavailable");
    expect(result.error).toContain("absolute executable candidate path");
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
    expect(parseVersionOutput("mise", "mise 2025.12.0")).toBe("2025.12.0");
    expect(parseVersionOutput("asdf", "v0.16.5")).toBe("0.16.5");
    expect(parseVersionOutput("fnm", "fnm 1.38.1")).toBe("1.38.1");
    expect(parseVersionOutput("pyenv", "pyenv 2.5.3")).toBe("2.5.3");
    expect(parseVersionOutput("volta", "2.0.2")).toBe("2.0.2");
    expect(parseVersionOutput("rustup", "rustup 1.28.2 (e4f3ad6f8 2025-04-28)")).toBe("1.28.2");
    expect(parseVersionOutput("kubectl", [
      "clientVersion:",
      "  major: \"1\"",
      "  minor: \"38\"",
      "  gitVersion: v1.38.0"
    ].join("\n"))).toBe("1.38.0");
    expect(parseVersionOutput("kubectl", [
      "clientVersion:",
      "  major: \"1\"",
      "  minor: \"38\""
    ].join("\n"))).toBeUndefined();
  });


  it("parses runtime versions from Deno, Dart, Swift, Flutter, Go, Java, PHP and Ruby output", () => {
    expect(parseVersionOutput("deno", [
      "deno 2.1.4 (stable, release, x86_64-pc-windows-msvc)",
      "v8 13.0.245.12",
      "typescript 5.6.2"
    ].join("\n"))).toBe("2.1.4");
    expect(parseVersionOutput("dart", 'Dart SDK version: 3.6.1 (stable) (Wed Dec 11 2024) on "windows_x64"'))
      .toBe("3.6.1");
    expect(parseVersionOutput("swift", [
      "swift-driver version: 1.115.1 Apple Swift version 6.0.2 (swiftlang-6.0.2.1.2 clang-1700.0.13.3)",
      "Target: x86_64-unknown-linux-gnu"
    ].join("\n"))).toBe("6.0.2");
    expect(parseVersionOutput("flutter", [
      "Flutter 3.27.1 • channel stable • https://github.com/flutter/flutter.git",
      "Framework • revision abcdefg",
      "Engine • revision abcdefg",
      "Tools • Dart 3.6.0 • DevTools 2.40.2"
    ].join("\n"))).toBe("3.27.1");
    expect(parseVersionOutput("go", "go version go1.23.4 windows/amd64")).toBe("1.23.4");
    expect(parseVersionOutput("java", 'openjdk version "21.0.5" 2024-10-15'))
      .toBe("21.0.5");
    expect(parseVersionOutput("javac", "javac 21.0.5")).toBe("21.0.5");
    expect(parseVersionOutput("php", "PHP 8.3.6 (cli) (built: Dec 2024)")).toBe("8.3.6");
    expect(parseVersionOutput("ruby", "ruby 3.3.6 (2024-11-05 revision abc) [x64-mingw-ucrt]"))
      .toBe("3.3.6");
    expect(parseVersionOutput("zig", "0.14.0-dev.2145+abc123")).toBe("0.14.0-dev.2145+abc123");
    expect(parseVersionOutput("nim", "Nim Compiler Version 2.2.4 [Windows: amd64]")).toBe("2.2.4");
    expect(parseVersionOutput("nimble", "nimble v0.13.1")).toBe("0.13.1");
    expect(parseVersionOutput("ocamlc", "5.2.0")).toBe("5.2.0");
    expect(parseVersionOutput("opam", "2.3.0")).toBe("2.3.0");
    expect(parseVersionOutput("dune", "3.19.1")).toBe("3.19.1");
    expect(parseVersionOutput("clojure", "Clojure CLI version 1.12.0.1530")).toBe("1.12.0.1530");
    expect(parseVersionOutput("lein", "Leiningen 2.11.2 on Java 21.0.5")).toBe("2.11.2");
    expect(parseVersionOutput("rebar3", "rebar 3.25.0 on Erlang/OTP 27 Erts 15.2.5")).toBe("3.25.0");
    expect(parseVersionOutput("julia", "julia version 1.11.3")).toBe("1.11.3");
    expect(parseVersionOutput("erl", "Erlang (SMP,ASYNC_THREADS) (BEAM) emulator version 15.2.5")).toBe("15.2.5");
    expect(parseVersionOutput("zig", "0.14.0-dev.2145+abc123")).toBe("0.14.0-dev.2145+abc123");
    expect(parseVersionOutput("zig", "0.14.0-dev.2145")).toBe("0.14.0-dev.2145");
    expect(parseVersionOutput("zig", "not a compiler version")).toBeUndefined();
  });

  it("uses fixed, read-only version arguments for expanded toolchain probes", () => {
    const expected: Record<string, { executable: string; args: string[] }> = {
      zig: { executable: "zig", args: ["version"] },
      nim: { executable: "nim", args: ["--version"] },
      nimble: { executable: "nimble", args: ["--version"] },
      ocamlc: { executable: "ocamlc", args: ["-version"] },
      opam: { executable: "opam", args: ["--version"] },
      dune: { executable: "dune", args: ["--version"] },
      clojure: { executable: "clojure", args: ["--version"] },
      lein: { executable: "lein", args: ["version"] },
      rebar3: { executable: "rebar3", args: ["version"] },
      erl: { executable: "erl", args: ["-version"] },
      julia: { executable: "julia", args: ["--startup-file=no", "--version"] }
    };
    for (const [id, value] of Object.entries(expected)) {
      expect(TOOLCHAIN_DEFINITIONS[id]).toMatchObject(value);
      expect(TOOLCHAIN_DEFINITIONS[id]?.args.some((arg) =>
        /install|update|upgrade|build|compile|run|eval|exec|task/iu.test(arg)
      )).toBe(false);
    }
  });

  it("does not mistake the Swift driver version for the Swift language version", () => {
    const output = "swift-driver version: 1.115.1 Apple Swift version 6.0.2";
    expect(parseVersionOutput("swift", output)).toBe("6.0.2");
  });

  it("does not treat unrelated component versions as runtime versions", () => {
    expect(parseVersionOutput("swift", "swift-driver version: 1.115.1")).toBeUndefined();
    expect(parseVersionOutput("deno", "v8 13.0.245.12\ntypescript 5.6.2")).toBeUndefined();
    expect(parseVersionOutput("flutter", "Dart 3.6.0 · DevTools 2.40.2")).toBeUndefined();
    expect(parseVersionOutput("go", "gcc version 13.2.0")).toBeUndefined();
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
