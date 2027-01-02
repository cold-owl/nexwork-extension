import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  linuxMultiarchTriplet,
  probeNativeDevelopmentEvidence,
  windowsSdkLibraryArchitecture
} from "./nativeEvidence.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nexwork-native-evidence-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("native development artifact evidence", () => {
  it("maps only known Linux host architectures to matching multiarch library roots", () => {
    expect(linuxMultiarchTriplet("x64")).toBe("x86_64-linux-gnu");
    expect(linuxMultiarchTriplet("arm64")).toBe("aarch64-linux-gnu");
    expect(linuxMultiarchTriplet("arm")).toBe("arm-linux-gnueabihf");
    expect(linuxMultiarchTriplet("ia32")).toBe("i386-linux-gnu");
    expect(linuxMultiarchTriplet("riscv64")).toBeUndefined();
  });

  it("maps Windows SDK library directories only for known host architectures", () => {
    expect(windowsSdkLibraryArchitecture("x64")).toBe("x64");
    expect(windowsSdkLibraryArchitecture("ia32")).toBe("x86");
    expect(windowsSdkLibraryArchitecture("arm64")).toBe("arm64");
    expect(windowsSdkLibraryArchitecture("arm")).toBe("arm");
    expect(windowsSdkLibraryArchitecture("riscv64")).toBeUndefined();
  });

  it("reports headers and link metadata without claiming a successful compile or link", async () => {
    const root = await fixture();
    const includeRoot = path.join(root, "include");
    const libraryRoot = path.join(root, "lib");
    const configRoot = path.join(root, "pkgconfig");
    await mkdir(path.join(includeRoot, "openssl"), { recursive: true });
    await mkdir(libraryRoot, { recursive: true });
    await mkdir(configRoot, { recursive: true });
    await writeFile(path.join(includeRoot, "openssl", "ssl.h"), "/* fixture header */");
    await writeFile(path.join(libraryRoot, "libssl.so"), "");
    await writeFile(path.join(configRoot, "openssl.pc"), "Name: OpenSSL\n");

    const evidence = await probeNativeDevelopmentEvidence({
      platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
      environment: {},
      includeRoots: [includeRoot],
      libraryRoots: [libraryRoot],
      packageConfigRoots: [configRoot],
      includeStandardRoots: false
    });
    const openssl = evidence.find((item) => item.entryId === "library.openssl");

    expect(openssl?.status).toBe("headers-and-link-metadata");
    expect(openssl?.headers).toHaveLength(1);
    expect(openssl?.libraries).toHaveLength(1);
    expect(openssl?.packageConfigs).toHaveLength(1);
    expect(openssl?.verified).toBe(false);
    expect(openssl?.summary).toContain("compile/link check is still required");
  });

  it("reports partial evidence when only headers are found", async () => {
    const root = await fixture();
    const includeRoot = path.join(root, "include");
    await mkdir(path.join(includeRoot, "eigen3", "Eigen"), { recursive: true });
    await writeFile(path.join(includeRoot, "eigen3", "Eigen", "Core"), "/* Eigen fixture */");

    const evidence = await probeNativeDevelopmentEvidence({
      platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
      environment: {},
      includeRoots: [includeRoot],
      libraryRoots: [],
      packageConfigRoots: [],
      includeStandardRoots: false
    });
    const eigen = evidence.find((item) => item.entryId === "library.eigen");
    const openssl = evidence.find((item) => item.entryId === "library.openssl");

    expect(eigen?.status).toBe("headers-only");
    expect(eigen?.summary).toContain("no matching library or package metadata");
    expect(openssl?.status).toBe("not-found");
    expect(openssl?.verified).toBe(false);
  });

  it("checks zlib, libcurl, protobuf and SQLite development artifacts by exact file evidence", async () => {
    const root = await fixture();
    const includeRoot = path.join(root, "include");
    const libraryRoot = path.join(root, "lib");
    const configRoot = path.join(root, "pkgconfig");
    const headers = [
      "zlib.h",
      "curl/curl.h",
      "google/protobuf/message.h",
      "sqlite3.h"
    ];
    for (const relative of headers) {
      const header = path.join(includeRoot, relative);
      await mkdir(path.dirname(header), { recursive: true });
      await writeFile(header, "/* fixture header */");
    }
    await mkdir(libraryRoot, { recursive: true });
    await mkdir(configRoot, { recursive: true });
    for (const name of ["libz.so", "libcurl.so", "libprotobuf.so", "libsqlite3.so"]) {
      await writeFile(path.join(libraryRoot, name), "");
    }
    for (const name of ["zlib.pc", "libcurl.pc", "protobuf.pc", "sqlite3.pc"]) {
      await writeFile(path.join(configRoot, name), "");
    }

    const entryIds = ["library.zlib", "library.curl", "library.protobuf", "library.sqlite"];
    const evidence = await probeNativeDevelopmentEvidence({
      platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
      environment: {},
      includeRoots: [includeRoot],
      libraryRoots: [libraryRoot],
      packageConfigRoots: [configRoot],
      includeStandardRoots: false,
      entryIds
    });

    expect(evidence.map((item) => item.entryId).sort()).toEqual([...entryIds].sort());
    expect(evidence.every((item) => item.status === "headers-and-link-metadata")).toBe(true);
    expect(evidence.every((item) => item.verified === false)).toBe(true);
    expect(evidence.every((item) => item.packageConfigSearchTruncated === false)).toBe(true);
    expect(evidence.every((item) => item.summary.includes("real compile/link check is still required"))).toBe(true);
  });

  it("discovers CUDA artifacts from CUDA_HOME without scanning host system roots", async () => {
    const root = await fixture();
    const includeRoot = path.join(root, "include");
    const libraryRoot = path.join(root, "lib");
    const configRoot = path.join(libraryRoot, "cmake");
    await mkdir(includeRoot, { recursive: true });
    await mkdir(libraryRoot, { recursive: true });
    await mkdir(configRoot, { recursive: true });
    await writeFile(path.join(includeRoot, "cuda.h"), "/* CUDA fixture */");
    await writeFile(path.join(libraryRoot, "libcudart.so"), "");
    await writeFile(path.join(configRoot, "CUDAToolkitConfig.cmake"), "# CUDA fixture");

    const evidence = await probeNativeDevelopmentEvidence({
      platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
      environment: { CUDA_HOME: root },
      includeStandardRoots: false
    });
    const cuda = evidence.find((item) => item.entryId === "sdk.cuda");
    expect(cuda?.status).toBe("headers-and-link-metadata");
    expect(cuda?.headers).toContain(path.join(includeRoot, "cuda.h"));
    expect(cuda?.libraries).toContain(path.join(libraryRoot, "libcudart.so"));
    expect(cuda?.packageConfigs).toContain(path.join(configRoot, "CUDAToolkitConfig.cmake"));
    expect(cuda?.verified).toBe(false);
  });

  it("honors CMake *_DIR variables that point directly to config directories", async () => {
    const root = await fixture();
    const includeRoot = path.join(root, "include");
    const configRoot = path.join(root, "qt", "lib", "cmake", "Qt6");
    await mkdir(path.join(includeRoot, "QtCore"), { recursive: true });
    await mkdir(configRoot, { recursive: true });
    await writeFile(path.join(includeRoot, "QtCore", "qglobal.h"), "/* Qt fixture */");
    await writeFile(path.join(configRoot, "Qt6Config.cmake"), "# Qt config");

    const evidence = await probeNativeDevelopmentEvidence({
      platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
      environment: { Qt6_DIR: configRoot },
      includeRoots: [includeRoot],
      libraryRoots: [],
      includeStandardRoots: false,
      entryIds: ["library.qt"]
    });
    const qt = evidence[0];

    expect(qt?.status).toBe("headers-and-link-metadata");
    expect(qt?.packageConfigs).toContain(path.join(configRoot, "Qt6Config.cmake"));
    expect(qt?.verified).toBe(false);
  });

  it("reports incomplete package-config discovery instead of claiming metadata is absent", async () => {
    const root = await fixture();
    const includeRoot = path.join(root, "include");
    const configRoot = path.join(root, "cmake");
    await mkdir(path.join(includeRoot, "openssl"), { recursive: true });
    await mkdir(configRoot, { recursive: true });
    await writeFile(path.join(includeRoot, "openssl", "ssl.h"), "/* OpenSSL fixture */");

    for (let index = 0; index < 140; index += 1) {
      await mkdir(path.join(configRoot, `package-${String(index).padStart(3, "0")}`), { recursive: true });
    }
    const lastPackage = path.join(configRoot, "zz-last-package");
    await mkdir(lastPackage, { recursive: true });
    await writeFile(path.join(lastPackage, "OpenSSLConfig.cmake"), "# deliberately beyond traversal cap");

    const evidence = await probeNativeDevelopmentEvidence({
      platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
      environment: {},
      includeRoots: [includeRoot],
      packageConfigRoots: [configRoot],
      includeStandardRoots: false,
      entryIds: ["library.openssl"]
    });
    const openssl = evidence[0];

    expect(openssl?.status).toBe("search-incomplete");
    expect(openssl?.packageConfigSearchTruncated).toBe(true);
    expect(openssl?.headers).toHaveLength(1);
    expect(openssl?.packageConfigs).toEqual([]);
    expect(openssl?.summary).toContain("No absence conclusion");
  });

  it("finds CMake package configs in package-specific subdirectories", async () => {
    const root = await fixture();
    const includeRoot = path.join(root, "include");
    const cmakeRoot = path.join(root, "lib", "cmake");
    await mkdir(path.join(includeRoot, "openssl"), { recursive: true });
    await mkdir(path.join(cmakeRoot, "OpenSSL"), { recursive: true });
    await writeFile(path.join(includeRoot, "openssl", "ssl.h"), "/* OpenSSL fixture */");
    await writeFile(path.join(cmakeRoot, "OpenSSL", "OpenSSLConfig.cmake"), "# OpenSSL config");

    const evidence = await probeNativeDevelopmentEvidence({
      platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
      environment: {},
      includeRoots: [includeRoot],
      libraryRoots: [],
      packageConfigRoots: [cmakeRoot],
      includeStandardRoots: false,
      entryIds: ["library.openssl"]
    });
    const openssl = evidence[0];

    expect(openssl?.status).toBe("headers-and-link-metadata");
    expect(openssl?.packageConfigs).toContain(path.join(cmakeRoot, "OpenSSL", "OpenSSLConfig.cmake"));
    expect(openssl?.verified).toBe(false);
    expect(openssl?.packageConfigSearchTruncated).toBe(false);
    expect(openssl?.summary).toContain("real compile/link check is still required");
  });

  it.skipIf(process.platform !== "win32")("finds the Windows SDK version marker under its selected version directory", async () => {
    const root = await fixture();
    const version = "10.0.26100.0";
    const include = path.join(root, "Include", version);
    const lib = path.join(root, "Lib", version);
    for (const directory of [
      path.join(include, "um"),
      path.join(include, "shared"),
      path.join(include, "ucrt"),
      path.join(lib, "um", "x64"),
      path.join(lib, "onecore", "x64")
    ]) {
      await mkdir(directory, { recursive: true });
    }
    await writeFile(path.join(include, "um", "Windows.h"), "");
    await writeFile(path.join(include, "shared", "sal.h"), "");
    await writeFile(path.join(include, "ucrt", "stdio.h"), "");
    await writeFile(path.join(include, "WindowsTargetPlatformVersion.txt"), version);
    await writeFile(path.join(lib, "um", "x64", "kernel32.lib"), "");
    await writeFile(path.join(lib, "onecore", "x64", "onecore.lib"), "");

    const evidence = await probeNativeDevelopmentEvidence({
      platform: "windows",
      architecture: "x64",
      environment: { WindowsSdkDir: root, WindowsSDKVersion: version + "\\" },
      includeStandardRoots: false,
      entryIds: ["sdk.windows"]
    });
    const sdk = evidence[0];

    expect(sdk?.status, JSON.stringify({ sdk, root, include, lib, version })).toBe("headers-and-link-metadata");
    expect(sdk?.versionFiles).toContain(path.join(include, "WindowsTargetPlatformVersion.txt"));
    expect(sdk?.packageConfigs).toEqual([]);
    expect(sdk?.libraries).toHaveLength(2);
    expect(sdk?.verified).toBe(false);
  });

  it.skipIf(process.platform !== "win32")("does not assume x64 SDK libraries for an unknown Windows architecture", async () => {
    const root = await fixture();
    const version = "10.0.26100.0";
    const include = path.join(root, "Include", version);
    const lib = path.join(root, "Lib", version);
    await mkdir(path.join(include, "um"), { recursive: true });
    await mkdir(path.join(lib, "um", "x64"), { recursive: true });
    await writeFile(path.join(include, "um", "Windows.h"), "");
    await writeFile(path.join(include, "WindowsTargetPlatformVersion.txt"), version);
    await writeFile(path.join(lib, "um", "x64", "kernel32.lib"), "");

    const evidence = await probeNativeDevelopmentEvidence({
      platform: "windows",
      architecture: "riscv64",
      environment: { WindowsSdkDir: root, WindowsSDKVersion: version },
      includeStandardRoots: false,
      entryIds: ["sdk.windows"]
    });
    const sdk = evidence[0];

    expect(sdk?.status).toBe("headers-only");
    expect(sdk?.libraries).toEqual([]);
    expect(sdk?.versionFiles).toContain(path.join(include, "WindowsTargetPlatformVersion.txt"));
    expect(sdk?.summary).toContain("no matching library or package metadata");
  });

  it("honours cancellation before searching native roots", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(probeNativeDevelopmentEvidence({
      platform: "linux",
      environment: {},
      includeRoots: ["/usr/include"],
      libraryRoots: [],
      packageConfigRoots: [],
      includeStandardRoots: false,
      signal: controller.signal
    })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("bounds the number of searched roots", async () => {
    const root = await fixture();
    const includeRoots = Array.from({ length: 80 }, (_, index) =>
      path.join(root, "include", String(index))
    );
    const evidence = await probeNativeDevelopmentEvidence({
      platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
      environment: {},
      includeRoots,
      libraryRoots: [],
      packageConfigRoots: [],
      includeStandardRoots: false,
      maxRoots: 3
    });
    expect(evidence.length).toBeGreaterThan(0);
    expect(evidence.every((item) => item.verified === false)).toBe(true);
    expect(evidence[0]?.status).toBe("search-incomplete");
    expect(evidence[0]?.summary).toContain("root list was truncated");
  });
});
