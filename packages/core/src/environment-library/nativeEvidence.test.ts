import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeNativeDevelopmentEvidence } from "./nativeEvidence.js";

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
  });
});
