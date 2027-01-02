import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { throwIfAborted } from "../performance.js";
import type {
  EnvironmentPlatform,
  NativeDevelopmentEvidence,
  NativeDevelopmentEvidenceStatus
} from "./types.js";

export interface NativeEvidenceProbeOptions {
  platform?: EnvironmentPlatform;
  architecture?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  includeRoots?: readonly string[];
  libraryRoots?: readonly string[];
  packageConfigRoots?: readonly string[];
  /** Disable default OS-wide roots for isolated probes and deterministic tests. Defaults to true. */
  includeStandardRoots?: boolean;
  maxRoots?: number;
  /** Only inspect profiles actually referenced by the current project inventory. */
  entryIds?: readonly string[];
  signal?: AbortSignal;
}

interface NativeEvidenceProfile {
  entryId: string;
  entryName: string;
  platforms?: readonly EnvironmentPlatform[];
  headers: readonly string[];
  libraries?: readonly string[];
  packageConfigs?: readonly string[];
  versionFiles?: readonly string[];
}

const PROFILES: readonly NativeEvidenceProfile[] = [
  {
    entryId: "library.openssl",
    entryName: "OpenSSL",
    headers: ["openssl/ssl.h"],
    libraries: ["libssl.so", "libssl.so.3", "libssl.so.1.1", "libssl.dylib", "libssl.a", "libssl.lib", "ssl.lib"],
    packageConfigs: ["openssl.pc", "libssl.pc", "OpenSSLConfig.cmake"]
  },
  {
    entryId: "library.boost",
    entryName: "Boost",
    headers: ["boost/version.hpp"],
    packageConfigs: ["BoostConfig.cmake", "boost-config.cmake", "boost.pc"]
  },
  {
    entryId: "library.eigen",
    entryName: "Eigen",
    headers: ["eigen3/Eigen/Core", "Eigen/Core"],
    packageConfigs: ["Eigen3Config.cmake", "eigen3-config.cmake"]
  },
  {
    entryId: "library.qt",
    entryName: "Qt",
    headers: ["QtCore/qglobal.h", "qt6/QtCore/qglobal.h", "qt5/QtCore/qglobal.h"],
    libraries: ["libQt6Core.so", "libQt6Core.dylib", "Qt6Core.lib", "libQt5Core.so", "libQt5Core.dylib", "Qt5Core.lib"],
    packageConfigs: ["Qt6Config.cmake", "Qt5Config.cmake"]
  },
  {
    entryId: "library.sdl",
    entryName: "SDL",
    headers: ["SDL2/SDL.h", "SDL3/SDL.h"],
    libraries: ["libSDL2.so", "libSDL2-2.0.so", "libSDL2.dylib", "SDL2.lib", "SDL3.lib"],
    packageConfigs: ["sdl2.pc", "sdl3.pc", "sdl2-config.cmake", "SDL2Config.cmake", "SDL3Config.cmake"]
  },
  {
    entryId: "library.zlib",
    entryName: "zlib",
    headers: ["zlib.h"],
    libraries: ["libz.so", "libz.so.1", "libz.dylib", "zlib.lib", "zlibstatic.lib"],
    packageConfigs: ["zlib.pc", "ZLIBConfig.cmake"]
  },
  {
    entryId: "library.curl",
    entryName: "libcurl",
    headers: ["curl/curl.h"],
    libraries: ["libcurl.so", "libcurl.so.4", "libcurl.dylib", "libcurl.lib", "curl.lib"],
    packageConfigs: ["libcurl.pc", "CURLConfig.cmake"]
  },
  {
    entryId: "library.protobuf",
    entryName: "Protocol Buffers C++ library",
    headers: ["google/protobuf/message.h"],
    libraries: ["libprotobuf.so", "libprotobuf.so.32", "libprotobuf.dylib", "libprotobuf.lib", "protobuf.lib"],
    packageConfigs: ["protobuf.pc", "protobuf-config.cmake", "ProtobufConfig.cmake"]
  },
  {
    entryId: "library.sqlite",
    entryName: "SQLite development library",
    headers: ["sqlite3.h"],
    libraries: ["libsqlite3.so", "libsqlite3.so.0", "libsqlite3.dylib", "sqlite3.lib"],
    packageConfigs: ["sqlite3.pc", "SQLite3Config.cmake"]
  },
  {
    entryId: "sdk.cuda",
    entryName: "CUDA Toolkit",
    headers: ["cuda.h", "cuda_runtime.h"],
    libraries: ["libcudart.so", "libcudart.so.12", "libcudart.dylib", "cudart.lib", "cudart_static.lib"],
    packageConfigs: ["CUDAToolkitConfig.cmake"]
  },
  {
    entryId: "sdk.windows",
    entryName: "Windows SDK",
    platforms: ["windows"],
    headers: ["Windows.h", "stdio.h", "sal.h"],
    libraries: ["kernel32.lib", "onecore.lib"],
    versionFiles: ["WindowsTargetPlatformVersion.txt"]
  }
];

function platformPath(platform: EnvironmentPlatform): typeof path.posix | typeof path.win32 {
  return platform === "windows" ? path.win32 : path.posix;
}

function splitPathList(value: string | undefined, platform: EnvironmentPlatform): string[] {
  if (!value) return [];
  return value.split(platform === "windows" ? ";" : ":")
    .map((item) => item.trim().replace(/^"(.*)"$/u, "$1"))
    .filter(Boolean);
}

function isAbsolutePath(value: string, platform: EnvironmentPlatform): boolean {
  return platformPath(platform).isAbsolute(value);
}

/** Map Node's host architecture IDs to known Debian/Ubuntu multiarch triplets. */
export function linuxMultiarchTriplet(architecture: string): string | undefined {
  switch (architecture) {
    case "x64": return "x86_64-linux-gnu";
    case "arm64": return "aarch64-linux-gnu";
    case "arm": return "arm-linux-gnueabihf";
    case "ia32": return "i386-linux-gnu";
    default: return undefined;
  }
}

export function windowsSdkLibraryArchitecture(architecture: string): string | undefined {
  switch (architecture) {
    case "x64": return "x64";
    case "ia32": return "x86";
    case "arm64": return "arm64";
    case "arm": return "arm";
    default: return undefined;
  }
}

function uniqueRoots(
  values: readonly string[],
  platform: EnvironmentPlatform,
  maxRoots: number
): { roots: string[]; truncated: boolean } {
  const pathImpl = platformPath(platform);
  const seen = new Set<string>();
  const roots: string[] = [];
  let truncated = false;
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || !isAbsolutePath(trimmed, platform)) continue;
    const normalized = pathImpl.normalize(trimmed);
    const key = platform === "windows" ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    if (roots.length >= maxRoots) {
      truncated = true;
      break;
    }
    seen.add(key);
    roots.push(normalized);
  }
  return { roots, truncated };
}

function createSearchRoots(options: NativeEvidenceProbeOptions): {
  includeRoots: string[];
  libraryRoots: string[];
  configRoots: string[];
  truncated: boolean;
} {
  const platform = options.platform ?? (
    process.platform === "win32" ? "windows" :
      process.platform === "darwin" ? "macos" : "linux"
  );
  const arch = options.architecture ?? process.arch;
  const env = options.environment ?? process.env;
  const pathImpl = platformPath(platform);
  const includeRoots: string[] = [...(options.includeRoots ?? [])];
  const libraryRoots: string[] = [...(options.libraryRoots ?? [])];
  const configRoots: string[] = [...(options.packageConfigRoots ?? [])];

  includeRoots.push(
    ...splitPathList(env.INCLUDE, platform),
    ...splitPathList(env.CPATH, platform),
    ...splitPathList(env.C_INCLUDE_PATH, platform),
    ...splitPathList(env.CPLUS_INCLUDE_PATH, platform)
  );
  libraryRoots.push(
    ...splitPathList(env.LIB, platform),
    ...splitPathList(env.LIBRARY_PATH, platform),
    ...splitPathList(env.LD_LIBRARY_PATH, platform),
    ...splitPathList(env.DYLD_LIBRARY_PATH, platform)
  );

  // *_DIR variables conventionally point at the directory containing the
  // package's *Config.cmake file, not at its installation prefix.
  configRoots.push(
    ...splitPathList(env.OpenSSL_DIR, platform),
    ...splitPathList(env.Boost_DIR, platform),
    ...splitPathList(env.Eigen3_DIR, platform),
    ...splitPathList(env.Qt6_DIR, platform),
    ...splitPathList(env.Qt5_DIR, platform),
    ...splitPathList(env.SDL2_DIR, platform),
    ...splitPathList(env.CURL_DIR, platform),
    ...splitPathList(env.Protobuf_DIR, platform),
    ...splitPathList(env.ZLIB_DIR, platform),
    ...splitPathList(env.SQLite3_DIR, platform)
  );

  const prefixes = [
    ...splitPathList(env.CMAKE_PREFIX_PATH, platform),
    ...splitPathList(env.VCPKG_ROOT, platform),
    ...splitPathList(env.CUDA_PATH, platform),
    ...splitPathList(env.CUDA_HOME, platform),
    ...splitPathList(env.CUDA_ROOT, platform),
    ...splitPathList(env.CUDAToolkit_ROOT, platform),
    ...splitPathList(env.OPENSSL_ROOT_DIR, platform),
    ...splitPathList(env.BOOST_ROOT, platform),
    ...splitPathList(env.EIGEN3_ROOT, platform),
    ...splitPathList(env.Qt6_DIR, platform),
    ...splitPathList(env.Qt5_DIR, platform),
    ...splitPathList(env.SDL2_DIR, platform)
  ];
  for (const prefix of prefixes) {
    includeRoots.push(pathImpl.join(prefix, "include"));
    libraryRoots.push(
      pathImpl.join(prefix, "lib"),
      pathImpl.join(prefix, "lib64"),
      pathImpl.join(prefix, "lib", "x64")
    );
    configRoots.push(
      pathImpl.join(prefix, "lib", "cmake"),
      pathImpl.join(prefix, "lib64", "cmake"),
      pathImpl.join(prefix, "lib", "pkgconfig"),
      pathImpl.join(prefix, "lib64", "pkgconfig"),
      pathImpl.join(prefix, "share", "pkgconfig")
    );
  }

  // Explicit SDK roots from the host environment remain eligible even when
  // generic OS-wide roots are disabled for a bounded or isolated scan.
  if (platform === "macos" && env.SDKROOT && isAbsolutePath(env.SDKROOT, platform)) {
    includeRoots.push(pathImpl.join(env.SDKROOT, "usr", "include"));
    libraryRoots.push(pathImpl.join(env.SDKROOT, "usr", "lib"));
  }
  if (platform === "windows" && env.WindowsSdkDir && isAbsolutePath(env.WindowsSdkDir, platform)) {
    const sdkVersionValue = env.WindowsSDKVersion?.replace(/[\\/]+$/u, "");
    const sdkVersion = sdkVersionValue && /^[0-9]+(?:[.][0-9]+){2,3}$/u.test(sdkVersionValue)
      ? sdkVersionValue
      : undefined;
    const sdkInclude = pathImpl.join(env.WindowsSdkDir, "Include", ...(sdkVersion ? [sdkVersion] : []));
    const sdkLib = pathImpl.join(env.WindowsSdkDir, "Lib", ...(sdkVersion ? [sdkVersion] : []));
    const sdkArch = windowsSdkLibraryArchitecture(arch);
    includeRoots.push(
      pathImpl.join(sdkInclude, "um"),
      pathImpl.join(sdkInclude, "shared"),
      pathImpl.join(sdkInclude, "ucrt"),
      pathImpl.join(sdkInclude, "winrt"),
      pathImpl.join(sdkInclude, "cppwinrt")
    );
    if (sdkArch) {
      libraryRoots.push(
        pathImpl.join(sdkLib, "um", sdkArch),
        pathImpl.join(sdkLib, "ucrt", sdkArch),
        pathImpl.join(sdkLib, "onecore", sdkArch)
      );
    }
    configRoots.push(sdkInclude);
  }

  if (options.includeStandardRoots !== false) {
    if (platform === "linux") {
      const triplet = linuxMultiarchTriplet(arch);
      includeRoots.push("/usr/include", "/usr/local/include", "/opt/include");
      libraryRoots.push(
        "/usr/lib", "/usr/lib64", "/usr/local/lib", "/usr/local/lib64",
        "/lib", "/lib64"
      );
      configRoots.push(
        "/usr/lib/cmake", "/usr/local/lib/cmake", "/usr/lib/pkgconfig",
        "/usr/local/lib/pkgconfig"
      );
      if (triplet) {
        includeRoots.push("/usr/include/" + triplet);
        libraryRoots.push("/usr/lib/" + triplet, "/lib/" + triplet);
        configRoots.push(
          "/usr/lib/" + triplet + "/cmake",
          "/usr/lib/" + triplet + "/pkgconfig"
        );
      }
    } else if (platform === "macos") {
      includeRoots.push("/usr/local/include", "/opt/homebrew/include", "/opt/local/include");
      libraryRoots.push("/usr/local/lib", "/opt/homebrew/lib", "/opt/local/lib");
      configRoots.push(
        "/usr/local/lib/cmake", "/opt/homebrew/lib/cmake", "/opt/local/lib/cmake",
        "/usr/local/lib/pkgconfig", "/opt/homebrew/lib/pkgconfig", "/opt/local/lib/pkgconfig"
      );
    }
  }

  const maxRoots = Number.isFinite(options.maxRoots) ? Math.max(1, Math.min(64, Math.floor(options.maxRoots!))) : 32;
  const boundedIncludeRoots = uniqueRoots(includeRoots, platform, maxRoots);
  const boundedLibraryRoots = uniqueRoots(libraryRoots, platform, maxRoots);
  const boundedConfigRoots = uniqueRoots(configRoots, platform, maxRoots);
  return {
    includeRoots: boundedIncludeRoots.roots,
    libraryRoots: boundedLibraryRoots.roots,
    configRoots: boundedConfigRoots.roots,
    truncated: boundedIncludeRoots.truncated ||
      boundedLibraryRoots.truncated ||
      boundedConfigRoots.truncated
  };
}

async function findFiles(
  roots: readonly string[],
  candidates: readonly string[],
  platform: EnvironmentPlatform,
  signal?: AbortSignal
): Promise<string[]> {
  const pathImpl = platformPath(platform);
  const found: string[] = [];
  for (const root of roots) {
    throwIfAborted(signal, "Native evidence scan cancelled.");
    for (const relative of candidates) {
      throwIfAborted(signal, "Native evidence scan cancelled.");
      try {
        const candidate = pathImpl.join(root, relative);
        const info = await stat(candidate);
        if (info.isFile()) found.push(candidate);
      } catch {
        // Missing or inaccessible evidence is intentionally not treated as proof.
      }
    }
  }
  return [...new Set(found)];
}

/**
 * CMake package files are commonly nested one or two levels below lib/cmake
 * (for example lib/cmake/Qt6/Qt6Config.cmake). Search directory entries only,
 * never follow symlinks, and cap the total directories visited so a large or
 * unusual system prefix cannot turn this probe into an unbounded filesystem walk.
 */
interface PackageConfigSearchResult {
  files: string[];
  truncated: boolean;
}

async function findPackageConfigs(
  roots: readonly string[],
  candidates: readonly string[],
  platform: EnvironmentPlatform,
  signal?: AbortSignal
): Promise<PackageConfigSearchResult> {
  const pathImpl = platformPath(platform);
  if (roots.length === 0 || candidates.length === 0) {
    return { files: [], truncated: false };
  }
  const candidateNames = new Set(candidates.map((candidate) =>
    platform === "windows" ? candidate.toLowerCase() : candidate
  ));
  const found = new Set<string>();
  const maxDirectories = 128;
  const maxDepth = 3;
  let visitedDirectories = 0;
  let truncated = false;

  const visit = async (directory: string, depth: number): Promise<void> => {
    throwIfAborted(signal, "Native evidence scan cancelled.");
    if (visitedDirectories >= maxDirectories) {
      truncated = true;
      return;
    }
    visitedDirectories += 1;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    const orderedEntries = [...entries].sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    );
    for (const entry of orderedEntries) {
      throwIfAborted(signal, "Native evidence scan cancelled.");
      const candidate = pathImpl.join(directory, entry.name);
      const key = platform === "windows" ? entry.name.toLowerCase() : entry.name;
      if (entry.isFile() && candidateNames.has(key)) found.add(candidate);
    }

    const directories = orderedEntries.filter((entry) => entry.isDirectory());
    if (depth >= maxDepth) {
      if (directories.length > 0) truncated = true;
      return;
    }
    for (const entry of directories) {
      if (visitedDirectories >= maxDirectories) {
        truncated = true;
        break;
      }
      await visit(pathImpl.join(directory, entry.name), depth + 1);
    }
  };

  for (const root of roots) {
    if (visitedDirectories >= maxDirectories) {
      truncated = true;
      break;
    }
    await visit(root, 0);
  }
  return { files: [...found].sort(), truncated };
}

function summarize(
  headers: readonly string[],
  libraries: readonly string[],
  packageConfigs: readonly string[],
  versionFiles: readonly string[],
  packageConfigSearchTruncated: boolean,
  rootSearchTruncated: boolean
): { status: NativeDevelopmentEvidenceStatus; summary: string } {
  const linkMetadataFound = libraries.length > 0 || packageConfigs.length > 0;
  const searchTruncated = packageConfigSearchTruncated || rootSearchTruncated;
  if (headers.length > 0 && linkMetadataFound) {
    return {
      status: "headers-and-link-metadata",
      summary: searchTruncated
        ? "Header and link metadata files were found, but one or more bounded root/package-config searches reached a cap. A real compile/link check is still required."
        : "Header files and library/package metadata were found. A real compile/link check is still required."
    };
  }
  if (searchTruncated) {
    return {
      status: "search-incomplete",
      summary: rootSearchTruncated
        ? "The bounded include, library or package-config root list was truncated. No absence conclusion can be drawn from the incomplete search."
        : "Package-config discovery reached its depth or directory cap. No absence conclusion can be drawn from the incomplete search."
    };
  }
  if (headers.length > 0) {
    return {
      status: "headers-only",
      summary: versionFiles.length > 0
        ? "Header files and an SDK version marker were found, but no matching library or package metadata was found in the searched roots."
        : "Header files were found, but no matching library or package metadata was found in the searched roots."
    };
  }
  if (linkMetadataFound) {
    return {
      status: "link-metadata-only",
      summary: "Library or package metadata was found, but no matching headers were found in the searched roots."
    };
  }
  if (versionFiles.length > 0) {
    return {
      status: "version-marker-only",
      summary: "An SDK version marker was found, but no matching headers or link metadata were found in the searched roots."
    };
  }
  return {
    status: "not-found",
    summary: "No known header, library, package metadata or SDK version marker files were found in the bounded search roots."
  };
}

/**
 * Read-only evidence check for selected native SDK/library artifacts.
 * It checks exact files in bounded standard roots and never invokes a compiler,
 * package manager, shell, or project-controlled build script. Presence is not
 * interpreted as proof of ABI compatibility or successful linking.
 */
export async function probeNativeDevelopmentEvidence(
  options: NativeEvidenceProbeOptions = {}
): Promise<NativeDevelopmentEvidence[]> {
  const platform = options.platform ?? (
    process.platform === "win32" ? "windows" :
      process.platform === "darwin" ? "macos" : "linux"
  );
  const roots = createSearchRoots({ ...options, platform });
  const requested = options.entryIds ? new Set(options.entryIds) : undefined;
  const profiles = PROFILES.filter((profile) =>
    (!requested || requested.has(profile.entryId)) &&
    (!profile.platforms || profile.platforms.includes(platform))
  );
  throwIfAborted(options.signal, "Native evidence scan cancelled.");
  const results = [];
  for (const profile of profiles) {
    throwIfAborted(options.signal, "Native evidence scan cancelled.");
    const [headers, libraries, packageConfigSearch, versionFiles] = await Promise.all([
      findFiles(roots.includeRoots, profile.headers, platform, options.signal),
      findFiles(roots.libraryRoots, profile.libraries ?? [], platform, options.signal),
      findPackageConfigs(roots.configRoots, profile.packageConfigs ?? [], platform, options.signal),
      findFiles([...roots.configRoots, ...roots.includeRoots], profile.versionFiles ?? [], platform, options.signal)
    ]);
    const packageConfigs = packageConfigSearch.files;
    const result = summarize(
      headers,
      libraries,
      packageConfigs,
      versionFiles,
      packageConfigSearch.truncated,
      roots.truncated
    );
    results.push({
      entryId: profile.entryId,
      entryName: profile.entryName,
      status: result.status,
      headers,
      libraries,
      packageConfigs,
      versionFiles,
      packageConfigSearchTruncated: packageConfigSearch.truncated,
      summary: result.summary,
      verified: false as const
    });
  }
  throwIfAborted(options.signal, "Native evidence scan cancelled.");
  return results;
}
